import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expandUser, loadConfig, normalizeGatewayUrl, readJsonSafe, resolveMagpieConfigDir } from './config.mjs';
import { buildMagpieCliEnv, classifyModelModality, defaultGatewayFromEnv, findMagpieCli, matchesMagpieConfigDir,
  probeMagpie, resolveExcludedTokens, resolveMagpieApiKey, resolveMediaSettings } from './magpie.mjs';
import { resolvePath, withinPath } from './state.mjs';

const endpoints = { image: 'images', music: 'music', video: 'videos' };
const formats = { image: ['png', 'jpeg', 'webp'], music: ['mp3', 'mp4'], video: ['mp4', 'gif'] };
const execFileAsync = promisify(execFile);
const maxResponseBytes = 64 * 1024 * 1024;

function validateRequest(args) {
  const { modality, prompt, format, reference_images: references = [] } = args;
  if (typeof modality !== 'string' || !Object.hasOwn(endpoints, modality)) throw new Error('Invalid media modality.');
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('A non-empty prompt is required.');
  for (const key of ['model', 'resolution', 'size', 'aspect_ratio', 'format', 'output_path']) {
    if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim() || args[key].includes('\0'))) {
      throw new Error(`Invalid ${key}.`);
    }
  }
  if (args.model && !/^\S{1,256}$/u.test(args.model)) throw new Error('Invalid model.');
  if (format && !formats[modality].includes(format)) throw new Error(`Invalid format for ${modality}.`);
  if (args.resolution && (modality !== 'image' || !['1K', '2K', '4K'].includes(args.resolution))) throw new Error('Invalid resolution.');
  if (args.size && (modality !== 'image' || !/^\d+x\d+$/i.test(args.size))) throw new Error('Invalid image size.');
  if (args.aspect_ratio && (modality === 'music' || !/^\d+:\d+$/.test(args.aspect_ratio))) throw new Error('Invalid aspect_ratio.');
  const limit = { image: 4, music: 0, video: 3 }[modality];
  if (!Array.isArray(references) || references.length > limit || references.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`Invalid reference_images. At most ${limit} allowed for ${modality}.`);
  }
}

function detectMedia(bytes, modality) {
  const head = bytes.toString('latin1', 0, 16);
  if (!bytes.length) throw new Error('Empty media file.');
  if (modality === 'image') {
    if (head.startsWith('\x89PNG\r\n\x1a\n')) return ['image/png', 'png'];
    if (head.startsWith('\xff\xd8\xff')) return ['image/jpeg', 'jpg'];
    if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return ['image/webp', 'webp'];
  }
  if (modality !== 'music' && /^GIF8[79]a/.test(head)) return ['image/gif', 'gif'];
  if (modality !== 'image' && head.slice(4, 8) === 'ftyp' && !/^(avif|avis|heic|heif|mif1)/.test(head.slice(8))) {
    if (head.slice(8, 11) !== 'M4A') return ['video/mp4', 'mp4'];
    if (modality === 'music') return ['audio/mp4', 'mp4'];
  }
  if (modality === 'music' && (head.startsWith('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe6) === 0xe2))) {
    return ['audio/mpeg', 'mp3'];
  }
  throw new Error(`Invalid ${modality} file signature.`);
}

function decodePayload(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Missing base64 media payload.');
  const data = raw.trim().replace(/^data:[^,]+;base64,/i, '').replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 === 1 || (data.endsWith('=') && data.length % 4)) {
    throw new Error('Invalid base64 media payload.');
  }
  return Buffer.from(data, 'base64');
}

function localPath(path, root) {
  const absolute = resolve(root || process.cwd(), expandUser(path));
  if (root && !withinPath(resolvePath(absolute), resolvePath(root))) throw new Error('Media path outside workspace root.');
  return absolute;
}

async function readReferences(inputs, root) {
  const images = [];
  let total = 0;
  for (const input of inputs) {
    let bytes;
    if (/^data:image\//i.test(input)) bytes = decodePayload(input);
    else {
      if (/^https?:/i.test(input)) throw new Error('Use a local path or image data URL for reference_images.');
      const path = localPath(input, root);
      const info = await stat(path);
      if (!info.isFile() || info.size > 20 * 1024 * 1024) throw new Error('Invalid reference image file or size.');
      bytes = await readFile(path);
    }
    total += bytes.length;
    if (total > 20 * 1024 * 1024) throw new Error('Reference images exceed 20 MiB.');
    const [mime, extension] = detectMedia(bytes, 'image');
    images.push({ bytes, extension, url: `data:${mime};base64,${bytes.toString('base64')}` });
  }
  return images;
}

function providerEndpoint(dir, model) {
  const [id, ...rest] = model.split('/');
  if (!rest.length) return;
  const providers = readJsonSafe(join(dir, 'providers.json'))?.providers;
  const provider = Array.isArray(providers) && providers.find(item => item?.id === id);
  if (!provider || provider.noModels) return;
  const base = normalizeGatewayUrl(provider.chat || provider.base_url || provider.baseURL || provider.baseAPI);
  if (!base) return;
  return { base: base.replace(/\/chat\/completions$/, ''), key: provider.key || '', model: rest.join('/') };
}

async function postMedia(target, args, images, signal) {
  const { modality, prompt, format, size, resolution, aspect_ratio } = args;
  const body = { model: target.model, prompt, format, size, resolution, aspect_ratio,
    ...(modality === 'image' && { response_format: 'b64_json' }),
    ...(images.length && { images: images.map(image => image.url) }) };
  const url = `${target.base.replace(/\/v1$/, '')}/v1/${endpoints[modality]}/generations`;
  const headers = { 'Content-Type': 'application/json', ...(target.key && { Authorization: `Bearer ${target.key}` }) };
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error' });
  const chunks = [];
  let sizeBytes = 0;
  for await (const chunk of response.body || []) {
    sizeBytes += chunk.length;
    if (sizeBytes > maxResponseBytes) throw new Error('Media response exceeds 64 MiB.');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let result;
  try { result = JSON.parse(text); } catch {
    if (response.ok) throw new Error('Invalid media response JSON.');
  }
  if (!response.ok || result?.error) {
    const detail = result?.error?.message || result?.message || result?.error || text;
    const message = String(detail).replaceAll(target.key || '\0', '[redacted]').replace(/Bearer\s+\S+/gi, '[redacted]').slice(0, 500);
    const unsupported = [404, 405, 501].includes(response.status) || ([400, 422].includes(response.status)
      && /unsupported_(model|provider|endpoint)|model_not_found|(?:provider|model|endpoint).*not supported/i.test(`${result?.error?.code} ${message}`));
    throw Object.assign(new Error(`Media HTTP ${response.status}: ${message}`), { unsupported });
  }
  const item = Array.isArray(result?.data) ? result.data[0] : result?.data ?? result;
  const primary = modality === 'music' ? item?.audio_b64 : modality === 'video' ? item?.video_b64 : null;
  return decodePayload(primary ?? item?.b64_json ?? item?.data_url ?? item?.url ?? item);
}

async function runMagpie(cli, args, images, base, dir, signal) {
  const temp = await mkdtemp(join(tmpdir(), 'gempt-media-'));
  try {
    const output = join(temp, `result.${args.modality === 'image' ? 'png' : 'mp4'}`);
    const params = ['tool', `generate_${args.modality}`, '--prompt', args.prompt, '--model', args.model, '-o', output];
    if (args.size || args.aspect_ratio) params.push('--size', args.size || args.aspect_ratio);
    if (args.resolution) params.push('--resolution', args.resolution);
    for (const [index, image] of images.entries()) {
      const path = join(temp, `ref-${index}.${image.extension}`);
      await writeFile(path, image.bytes);
      params.push('--reference_images', path);
    }
    const env = { ...buildMagpieCliEnv(), MAGPIE_GATEWAY: base, MAGPIE_CONFIG_DIR: dir };
    try {
      await execFileAsync(cli, params, { env, signal, windowsHide: true });
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Magpie generate_${args.modality} failed (${error.code || 'unknown'}).`);
    }
    return await readFile(output);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function generateMedia(args, options = {}) {
  const started = performance.now();
  validateRequest(args);
  const { modality } = args;
  const config = options.config || loadConfig(options.configPath);
  const base = normalizeGatewayUrl(config.magpie?.base_url || defaultGatewayFromEnv());
  if (!base) throw new Error('Invalid Magpie gateway URL.');
  const dir = resolveMagpieConfigDir(options.magpieConfigDir);
  const local = matchesMagpieConfigDir(base, dir);
  const key = resolveMagpieApiKey({ magpie: { ...config.magpie, base_url: base } });
  const field = `${modality}Gen`;
  const probe = args.model || config.media?.[field]
    ? { media_settings: local ? readJsonSafe(join(dir, 'settings.json')) : null }
    : await probeMagpie(base, key, 2000, resolveExcludedTokens(config), { magpieConfigDir: dir });
  const media = resolveMediaSettings(config, probe);
  const model = args.model?.trim() || media[field];
  if (!model) throw new Error(`No ${modality} model available. Configure media.${field} or supply model.`);
  const kind = classifyModelModality(model);
  if (kind !== 'text' && kind !== modality) throw new Error(`Model modality does not match ${modality}.`);
  const output = args.output_path && localPath(args.output_path, options.root);
  if (output && await lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
    throw new Error('Media output file already exists.');
  }
  const folder = output ? dirname(output) : localPath(media.outputDir || 'media', options.root);
  const images = await readReferences(args.reference_images || [], options.root);
  const request = { ...args, model, resolution: args.resolution || (modality === 'image' && media.imageResolution) || undefined };
  const timeout = (modality === 'image' && media.imageTimeout) || 600;
  const signal = AbortSignal.timeout(timeout * 1000);
  const targets = [{ base, key, model }];
  const provider = local && providerEndpoint(dir, model);
  if (provider && provider.base.replace(/\/v1$/, '') !== base.replace(/\/v1$/, '')) targets.push(provider);
  let bytes;
  let lastError;
  for (const target of targets) {
    try {
      bytes = await postMedia(target, request, images, signal);
      break;
    } catch (error) {
      const offline = target === targets[0] && targets.length > 1 && error.cause?.code === 'ECONNREFUSED';
      if (!error.unsupported && !offline) throw error;
      lastError = error;
    }
  }
  if (!bytes) {
    const cli = modality !== 'music' && findMagpieCli(config.magpie?.cli_path);
    if (!cli) throw lastError;
    try {
      bytes = await runMagpie(cli, request, images, base, dir, signal);
    } catch (error) {
      throw new Error(`${lastError.message}. ${error.message}`);
    }
  }
  const [mime, extension] = detectMedia(bytes, modality);
  const path = output || join(folder, `${modality}-${randomUUID()}.${extension}`);
  await mkdir(folder, { recursive: true });
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  return { ok: true, modality, model, output_path: path, mime, bytes: bytes.length, elapsed_ms: Math.round(performance.now() - started) };
}
