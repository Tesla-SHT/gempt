import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveConfigPath } from '../magpie_plugin/lib/backend.mjs';
import { resolvePath, withinPath } from './state.mjs';

const SAFE_FLOW_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
let loaderRegistered = false;

const TEXT_ASSET_LOADER_SOURCE = `
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export async function load(url, context, nextLoad) {
  if (url.startsWith('file://') && /\\.(?:md|txt)(?:\\?.*)?$/i.test(url)) {
    const cleanUrl = url.split('?')[0];
    const content = await readFile(fileURLToPath(cleanUrl), 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(content) + ';',
    };
  }
  return nextLoad(url, context);
}
`;

export function registerFlowTextLoader() {
  if (loaderRegistered) return;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(TEXT_ASSET_LOADER_SOURCE, 'utf8').toString('base64')}`;
  register(dataUrl);
  loaderRegistered = true;
}

function isWithinCanonical(candidate, boundary) {
  if (!boundary) return true;
  const a = process.platform === 'win32' ? resolvePath(candidate).toLowerCase() : resolvePath(candidate);
  const b = process.platform === 'win32' ? resolvePath(boundary).toLowerCase() : resolvePath(boundary);
  return withinPath(a, b);
}

export function flowRoots({ cwd, configPath, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const repoRoot = cwd ? join(resolvePath(cwd), '.gempt', 'flows') : null;
  const cfgPath = resolveConfigPath(configPath || env.GEMPT_CONFIG);
  const globalRoot = join(dirname(cfgPath), 'flows');
  return { repoRoot, globalRoot };
}

function resolveFlowInRoot(rootDir, name) {
  if (!rootDir || !existsSync(rootDir)) return null;
  const dirEntry = join(rootDir, name, 'flow.mjs');
  if (existsSync(dirEntry) && statSync(dirEntry).isFile()) {
    const resolved = resolvePath(dirEntry);
    if (!isWithinCanonical(resolved, rootDir)) {
      throw new Error(`Flow '${name}' symlink escaped flows directory '${rootDir}'.`);
    }
    return resolved;
  }
  const fileEntry = join(rootDir, `${name}.mjs`);
  if (existsSync(fileEntry) && statSync(fileEntry).isFile()) {
    const resolved = resolvePath(fileEntry);
    if (!isWithinCanonical(resolved, rootDir)) {
      throw new Error(`Flow '${name}' symlink escaped flows directory '${rootDir}'.`);
    }
    return resolved;
  }
  return null;
}

export function resolveNamedFlow(nameOrPath, { cwd = process.cwd(), root = null, configPath, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const raw = String(nameOrPath || '').trim();
  if (!raw) throw new Error('Flow name or path must not be empty.');
  const resolvedCwd = resolvePath(cwd);
  const resolvedRoot = root ? resolvePath(root) : null;

  // 1. Named lookup in repo-local `.gempt/flows/` then global `~/.config/gempt/flows/`
  if (SAFE_FLOW_NAME_RE.test(raw) && !raw.endsWith('.mjs') && !raw.endsWith('.js')) {
    const { repoRoot, globalRoot } = flowRoots({ cwd: resolvedCwd, configPath, env });
    const repoHit = resolveFlowInRoot(repoRoot, raw);
    if (repoHit) {
      if (resolvedRoot && !isWithinCanonical(repoHit, resolvedRoot)) {
        throw new Error(`Flow '${raw}' resolved outside workspace root '${resolvedRoot}'.`);
      }
      return { path: repoHit, name: raw, scope: 'repo' };
    }
    const globalHit = resolveFlowInRoot(globalRoot, raw);
    if (globalHit) {
      return { path: globalHit, name: raw, scope: 'global' };
    }
  }

  // 2. Explicit file path fallback
  const explicit = resolvePath(resolve(resolvedCwd, raw));
  if (resolvedRoot && !isWithinCanonical(explicit, resolvedRoot)) {
    throw new Error(`Workflow script_path '${explicit}' is outside workspace root '${resolvedRoot}'.`);
  }
  if (!existsSync(explicit)) {
    throw new Error(`Flow or script not found: '${raw}' (checked .gempt/flows/, global flows/, and '${explicit}').`);
  }
  return { path: explicit, name: null, scope: 'explicit' };
}

export function listAvailableFlows({ cwd = process.cwd(), configPath, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const { repoRoot, globalRoot } = flowRoots({ cwd, configPath, env });
  const seen = new Set();
  const items = [];
  for (const [scope, dir] of [['repo', repoRoot], ['global', globalRoot]]) {
    if (!dir || !existsSync(dir)) continue;
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const candidateName = entry.name.endsWith('.mjs') ? entry.name.slice(0, -4) : entry.name;
      if (!candidateName || !SAFE_FLOW_NAME_RE.test(candidateName) || seen.has(candidateName)) continue;
      let resolvedPath = null;
      try { resolvedPath = resolveFlowInRoot(dir, candidateName); } catch { continue; }
      if (resolvedPath) {
        seen.add(candidateName);
        items.push({ name: candidateName, scope, path: resolvedPath });
      }
    }
  }
  return items.sort((a, b) => a.name.localeCompare(b.name));
}

export function isFlowModuleSource(code) {
  const text = String(code || '');
  if (!/\b(?:export|import)\b/.test(text)) return false;
  try {
    new AsyncFunction(text);
    return false;
  } catch (err) {
    if (err instanceof SyntaxError) {
      return /Unexpected token ['"]?export|Cannot use import statement/i.test(err.message);
    }
    return false;
  }
}

export async function loadFlowDefaultExport(filePath) {
  registerFlowTextLoader();
  const abs = resolvePath(filePath);
  const mtime = statSync(abs).mtimeMs;
  const href = `${pathToFileURL(abs).href}?t=${Math.trunc(mtime)}`;
  const mod = await import(href);
  if (typeof mod?.default !== 'function') {
    throw new Error(`Flow module '${abs}' must export a default async function.`);
  }
  return mod.default;
}

export function readFlowSourceSafe(filePath) {
  return readFileSync(resolvePath(filePath), 'utf8');
}
