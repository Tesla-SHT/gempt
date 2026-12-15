import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { DEFAULT_MEDIA, loadConfig, normalizeConfig } from '../core/config.mjs';
import { classifyModelModality, pickDelegatePlan, probeMagpie, resolveMediaSettings } from '../core/magpie.mjs';
import { generateMedia } from '../core/media.mjs';
import { handleTool, TOOLS } from '../core/mcp-server.mjs';
import { initSubscriptionConfig, readPageMagpieStatus, updateSettings } from '../magpie_plugin/lib/backend.mjs';
import { createGemptTools } from '../magpie_plugin/lib/tools/registration.mjs';

const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const mp3 = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00');
const mp4 = Buffer.from('000000186674797069736f6d', 'hex');
const imageUrl = `data:image/png;base64,${png.toString('base64')}`;
const models = ['gemini-app/nano-banana-3', 'gemini-app/lyria-3.5', 'gemini-app/veo-3'];
const save = (path, data) => writeFileSync(path, JSON.stringify(data));

async function mockServer(context, handler) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const [status, payload] = handler(request.url, body, request.headers.authorization);
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(payload));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(context, ids = models) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-media-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const posts = [];
  const state = { ids, reply: () => [200, { data: [{ b64_json: png.toString('base64') }] }] };
  const base = await mockServer(context, (url, body, authorization) => {
    if (url === '/v1/models') return [200, { data: state.ids.map(id => ({ id })) }];
    posts.push({ url, body, authorization });
    return state.reply(url, body);
  });
  const configPath = join(root, 'config.json');
  const config = { magpie: { base_url: base, api_key: 'mock-gateway' } };
  save(configPath, config);
  save(join(root, 'gateway.json'), { addr: base });
  const options = { root, configPath, magpieConfigDir: root };
  return { state, posts, root, base, options, configPath, config,
    probe: () => probeMagpie(base, 'mock-gateway', 1000, [], options),
    generate: args => generateMedia({ prompt: 'A quiet dawn', ...args }, options) };
}

test('modality is determined by model name, independent of provider and case', () => {
  const families = {
    image: ['nano-banana', 'nano-banana-3', 'gemini-nano-banana-2.1', 'gpt-image-2', 'imagen-4', 'seedream-5.5', 'grok-imagine-image-2', 'gemini-3.1-flash-image'],
    video: ['veo', 'VEO-3', 'sora-2', 'seedance-2.5', 'grok-imagine-video-1', 'happywan-lite', 'wan-2.1'],
    music: ['lyria-3.5', 'lyria', 'music-1', 'suno-v4'],
    embedding: ['text-embedding-3-small', 'rerank-v3'], audio_stt: ['whisper-1', 'gpt-4o-transcribe', 'stt-1'],
    audio_tts: ['tts-1', 'gemini-flash-preview-tts'], text: ['gemini-3.8-flash', 'vision-pro', 'qwen-vl', 'gpt-6.2-sol'],
  };
  for (const [expected, names] of Object.entries(families)) {
    for (const name of names) assert.equal(classifyModelModality(`music-provider/${name}`), expected, name);
  }
});

test('catalog isolates text candidates and merges only active local media models', async context => {
  const ids = ['codex/gpt-image-2', 'openai/sora-2', 'antigravity/gemini-3.1-flash-image', 'free/seedream-free',
    'free/whisper-free', 'free/text-embedding-flash', 'gemini-app/tts-1', 'free/deepseek-flash', 'gemini-app/gemini-neon', 'codex/gpt-6.2-sol'];
  const { root, probe } = await fixture(context, ids);
  save(join(root, 'providers.json'), { providers: [
    { id: 'gemini-app', key: 'mock-private', models: ['nano-banana', 'nano-banana-3', 'lyria-3.5', 'veo-3', 'veo'], delisted: ['veo'] },
    { id: 'disabled', models: ['veo'], noModels: true },
  ] });
  const result = await probe();
  assert.deepEqual(result.text_models, ids.slice(-3));
  assert.deepEqual(result.utility_candidates, [ids.at(-3)]);
  assert.deepEqual(result.gemini_models, [ids.at(-2)]);
  assert.deepEqual(result.codex_models, [ids.at(-1)]);
  assert.deepEqual(result.openai_models, []);
  assert.deepEqual(result.media_models.video, [models[2], 'openai/sora-2']);
  assert.deepEqual(result.media_models.music, [models[1]]);
  assert.ok(result.media_models.image.includes(ids[2]));
  assert.equal(resolveMediaSettings({}, result).imageGen, models[0]);
  assert.equal(pickDelegatePlan({ models: ids.slice(0, -3) }), null);
  assert.ok(!JSON.stringify(result).includes('mock-private'));
});

test('settings inherit only from matching Magpie, refresh from disk, and support explicit overrides and reset', async context => {
  const { root, options, configPath, probe } = await fixture(context, [...models, 'codex/gpt-6.2-sol']);
  const settings = { imageGen: 'codex/gpt-image-2', videoGen: 'other/veo', musicGen: 'other/lyria',
    vision: 'gemini-app/gemini-neon', imageResolution: '2K', imageTimeout: 75 };
  save(join(root, 'settings.json'), { ...settings, unrelated: 'private', outputDir: '/ignored' });
  assert.deepEqual((await probe()).media_settings, settings);
  assert.deepEqual(normalizeConfig({}).media, DEFAULT_MEDIA);
  assert.equal((await initSubscriptionConfig(options)).ok, true);
  const overrides = { imageGen: models[0], outputDir: 'art', imageTimeout: 20 };
  assert.ok((await updateSettings({ media: overrides }, options)).ok);
  assert.deepEqual(loadConfig(configPath).media, { ...DEFAULT_MEDIA, ...overrides });
  const first = await readPageMagpieStatus(options);
  assert.deepEqual(first.overview.media, { ...settings, ...overrides });
  save(join(root, 'settings.json'), { ...settings, imageGen: 'brand/nano-banana-3' });
  assert.ok((await updateSettings({ media: { imageGen: '' } }, options)).ok);
  assert.equal((await readPageMagpieStatus(options)).overview.media.imageGen, 'brand/nano-banana-3');
  for (const media of [{ imageResolution: '8K' }, { imageTimeout: -1 }, { outputDir: 9 }, { musicGen: 'bad id' }, { unknown: 1 }]) {
    assert.equal((await updateSettings({ media }, options)).status, 400);
  }
  assert.equal(loadConfig(configPath).media.outputDir, 'art');
  save(join(root, 'gateway.json'), { addr: '127.0.0.1:1' });
  assert.equal((await probe()).media_settings.vision, '');
});

test('gpt_media schema, MCP and native Magpie tool use the same three generation endpoints', async context => {
  const { state, posts, root, options } = await fixture(context);
  const schema = TOOLS.find(tool => tool.name === 'gpt_media').inputSchema;
  assert.deepEqual(schema.required, ['modality', 'prompt']);
  assert.deepEqual(schema.properties.modality.enum, ['image', 'music', 'video']);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties), ['modality', 'prompt', 'model', 'resolution', 'size', 'aspect_ratio', 'format', 'reference_images', 'output_path']);
  const plugin = createGemptTools(options);
  assert.deepEqual(plugin.media.args, schema);
  save(join(root, 'settings.json'), { imageResolution: '2K' });
  writeFileSync(join(root, 'ref.png'), png);
  const cases = [
    ['image', 'images', { size: '1024x1024', reference_images: ['ref.png'] }, { b64_json: png.toString('base64') }, png, 'image/png'],
    ['music', 'music', { format: 'mp3', output_path: 'audio/song.mp3' }, { audio_b64: mp3.toString('base64'), b64_json: imageUrl }, mp3, 'audio/mpeg'],
    ['video', 'videos', { format: 'mp4', aspect_ratio: '16:9', reference_images: [imageUrl] }, { video_b64: `data:video/mp4;base64,${mp4.toString('base64')}` }, mp4, 'video/mp4'],
  ];
  for (const [index, [modality, resource, params, payload, bytes, mime]] of cases.entries()) {
    state.reply = () => [200, { data: [payload] }];
    const args = { modality, prompt: 'Test scene', ...params };
    const receipt = index === 1 ? await plugin.media.execute(args) : JSON.parse((await handleTool('gpt_media', args, {}, options)).content[0].text);
    assert.equal(receipt.model, models[index]);
    assert.equal(receipt.mime, mime);
    assert.equal(receipt.bytes, bytes.length);
    assert.ok(receipt.elapsed_ms >= 0 && isAbsolute(receipt.output_path));
    assert.deepEqual(readFileSync(receipt.output_path), bytes);
    assert.equal(posts[index].url, `/v1/${resource}/generations`);
    assert.equal(posts[index].authorization, 'Bearer mock-gateway');
    assert.equal(posts[index].body.model, models[index]);
    if (params.reference_images) assert.deepEqual(posts[index].body.images, [imageUrl]);
  }
  assert.equal(posts[0].body.resolution, '2K');
  assert.deepEqual(posts[1].body, { prompt: 'Test scene', model: models[1], format: 'mp3' });
  assert.equal(posts[2].body.aspect_ratio, '16:9');
});

test('unsupported gateway routes to provider.chat with a bare model and isolated authentication', async context => {
  const { root, state, generate } = await fixture(context);
  const calls = [];
  const provider = await mockServer(context, (url, body, auth) => {
    calls.push({ url, body, auth });
    return [200, { data: [{ b64_json: mp3.toString('base64') }] }];
  });
  save(join(root, 'providers.json'), { providers: [{ id: 'gemini-app', baseAPI: 'chat', chat: provider + '/v1', key: 'mock-provider' }] });
  state.reply = () => [404, { error: 'endpoint not found' }];
  const result = await generate({ modality: 'music', model: models[1] });
  assert.equal(result.mime, 'audio/mpeg');
  assert.deepEqual(calls, [{ url: '/v1/music/generations', body: { model: 'lyria-3.5', prompt: 'A quiet dawn' }, auth: 'Bearer mock-provider' }]);
  state.reply = () => [401, { error: { message: 'denied mock-gateway' } }];
  await assert.rejects(generate({ modality: 'music' }), error => /401.*denied/.test(error.message) && !error.message.includes('mock-gateway'));
  assert.equal(calls.length, 1);
});

test('offline gateway retains local media discovery and supports direct provider generation', async context => {
  const { root, config, configPath, generate } = await fixture(context);
  const offline = createServer();
  await new Promise(resolve => offline.listen(0, '127.0.0.1', resolve));
  config.magpie.base_url = `http://127.0.0.1:${offline.address().port}`;
  await new Promise(resolve => offline.close(resolve));
  save(configPath, config);
  save(join(root, 'gateway.json'), { addr: config.magpie.base_url });
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00');
  const requests = [];
  const provider = await mockServer(context, (url, body, auth) => {
    requests.push({ url, body, auth });
    return [200, { data: [{ b64_json: gif.toString('base64') }] }];
  });
  save(join(root, 'providers.json'), { providers: [{ id: 'gemini-app', models: ['veo-3'], chat: provider + '/v1' }] });
  const receipt = await generate({ modality: 'video', aspect_ratio: '9:16', format: 'gif' });
  assert.equal(receipt.mime, 'image/gif');
  assert.deepEqual(readFileSync(receipt.output_path), gif);
  assert.deepEqual(requests, [{ url: '/v1/videos/generations', auth: undefined,
    body: { model: 'veo-3', prompt: 'A quiet dawn', format: 'gif', aspect_ratio: '9:16' } }]);
});

test('CLI fallback stages and validates image and video output in isolation', { skip: process.platform === 'win32' }, async context => {
  const { state, root, config, configPath, generate } = await fixture(context);
  const cli = join(root, 'mock-magpie');
  writeFileSync(cli, `#!/usr/bin/env node
    const args = process.argv.slice(2);
    if (args[0] !== 'tool' || !args.includes('--model') || !args.includes('--reference_images')) process.exit(2);
    const payload = args[1] === 'generate_image' ? '${png.toString('hex')}' : '${mp4.toString('hex')}';
    require('node:fs').writeFileSync(args[args.indexOf('-o') + 1], Buffer.from(payload, 'hex'));
  `, { mode: 0o700 });
  config.magpie.cli_path = cli;
  config.media = { outputDir: 'generated' };
  save(configPath, config);
  state.reply = () => [405, {}];
  for (const modality of ['image', 'video']) {
    const result = await generate({ modality, reference_images: [imageUrl] });
    assert.deepEqual(readFileSync(result.output_path), modality === 'image' ? png : mp4);
  }
  assert.equal(readdirSync(join(root, 'generated')).length, 2);
});

test('rejects invalid requests, bad signatures, empty payloads, unsafe paths and clobbering', async context => {
  const { generate, state, root, posts } = await fixture(context);
  for (const invalid of [{ modality: 'text' }, { prompt: ' ' }, { resolution: '8K' }, { model: 'vendor/veo-3' },
    { modality: 'video', reference_images: Array(4).fill(imageUrl) }, { format: 'mp3' }, { output_path: '../out.png' }]) {
    await assert.rejects(generate({ modality: 'image', ...invalid }));
  }
  if (process.platform !== 'win32') {
    symlinkSync(tmpdir(), join(root, 'outside'));
    await assert.rejects(generate({ modality: 'image', output_path: 'outside/new.png' }), /outside workspace/);
  }
  assert.equal(posts.length, 0);
  for (const payload of ['', '???', mp3.toString('base64'), 'data:image/png;base64,']) {
    state.reply = () => [200, { data: [{ b64_json: payload }] }];
    await assert.rejects(generate({ modality: 'image' }), /base64|signature/);
  }
  assert.ok(!readdirSync(root).includes('media'));
  state.reply = () => [200, { data: [{ url: imageUrl }] }];
  await generate({ modality: 'image', output_path: 'final.png' });
  await assert.rejects(generate({ modality: 'image', output_path: 'final.png' }), /already exists/);
  assert.deepEqual(readFileSync(join(root, 'final.png')), png);
});
