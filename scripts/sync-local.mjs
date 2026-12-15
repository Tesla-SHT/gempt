#!/usr/bin/env node
/**
 * Sync local GemPT checkout to installed Antigravity plugin and reload Magpie plugin.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { agyInstallPaths, resolveHomeDir } from '../core/bundle-paths.mjs';
import { buildMagpieCliEnv, findMagpieCli } from '../core/magpie.mjs';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const isWin = process.platform === 'win32';
const npm = process.env.npm_execpath;

function run(cmd, args, opts = {}) {
  const isBatch = isWin && /\.(cmd|bat)$/i.test(cmd);
  const bin = isBatch ? (process.env.COMSPEC || 'cmd.exe') : cmd;
  const fullArgs = isBatch ? ['/d', '/c', cmd, ...args] : args;
  execFileSync(bin, fullArgs, { stdio: 'inherit', cwd: ROOT, windowsHide: true, ...opts });
}

function normalizeSpecPath(value) {
  return resolve(String(value || '')).toLowerCase();
}

export const BUNDLE_PARITY_FILES = Object.freeze([
  'core/assets/http-ui/app.js',
  'core/fresh-policy.mjs',
  'core/media.mjs',
  'core/run-journal.mjs',
  'magpie_plugin/lib/page-api.mjs',
]);

function sha256(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function verifyInstalledBundleParity(target, env = process.env) {
  const installed = agyInstallPaths(target, undefined, env).target;
  const mismatches = [];
  for (const file of BUNDLE_PARITY_FILES) {
    const workspaceHash = sha256(join(ROOT, file));
    const installedHash = sha256(join(installed, 'runtime', file));
    if (!workspaceHash || !installedHash || workspaceHash !== installedHash) {
      mismatches.push(`${file}: workspace=${workspaceHash || 'missing'} installed=${installedHash || 'missing'}`);
    }
  }
  if (mismatches.length) {
    throw new Error(`[sync:local] Installed bundle SHA-256 parity check failed for ${installed}:\n${mismatches.join('\n')}`);
  }
  return { target: installed, files: [...BUNDLE_PARITY_FILES] };
}

function findLocalMagpieSpec(env = process.env) {
  const dir = env.MAGPIE_CONFIG_DIR || join(resolveHomeDir(env), '.config', 'magpie');
  const file = join(dir, 'plugins.json');
  if (!existsSync(file)) return '';
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
    const want = normalizeSpecPath(ROOT);
    const match = plugins.find((entry) => {
      const spec = String(entry?.spec || '').trim();
      if (!spec || spec.startsWith('@') || spec.startsWith('github:') || spec.startsWith('npm:')) return false;
      try {
        return normalizeSpecPath(spec) === want;
      } catch {
        return false;
      }
    });
    return match ? String(match.spec) : '';
  } catch {
    return '';
  }
}

function resolveMagpieCli() {
  const found = findMagpieCli();
  if (found) return found;
  if (isWin) {
    try {
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', "(Get-Process -Name 'magpie' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)"],
        { encoding: 'utf8', windowsHide: true, timeout: 4000 },
      ).trim();
      if (out) {
        const com = join(dirname(out), 'magpie.com');
        if (existsSync(com)) return com;
      }
    } catch {
      // Ignore process probe errors.
    }
  }
  return '';
}

export function buildMagpieReloadEnv(env = process.env) {
  const home = resolveHomeDir(env);
  return { ...buildMagpieCliEnv(), HOME: home, USERPROFILE: home };
}

export function shouldSkipMagpieSelfReload(env = process.env) {
  if (String(env?.GEMPT_ALLOW_SELF_RELOAD || '').trim() === '1') return false;
  return Boolean(String(env?.GEMPT_RUN_ID || '').trim() || String(env?.GEMPT_WORKER_CONTEXT || '').trim());
}

export function syncLocal({ env = process.env, target } = {}) {
  console.log('[sync:local] 1/3 Building HTTP UI bundle...');
  if (npm) {
    run(process.execPath, [npm, 'run', 'build:mcp-app'], { env });
  } else {
    run(isWin ? 'npm.cmd' : 'npm', ['run', 'build:mcp-app'], { env });
  }

  console.log('[sync:local] 2/3 Installing Antigravity plugin & shims...');
  const installArgs = target ? ['--target', target] : [];
  run(process.execPath, [join(ROOT, 'bin', 'gempt.mjs'), 'install-agy', ...installArgs], { env });
  const parity = verifyInstalledBundleParity(target, env);
  console.log(`[sync:local] Installed bundle SHA-256 parity verified (${parity.files.length} files).`);

  const localSpec = findLocalMagpieSpec(env);
  const magpieCli = localSpec ? resolveMagpieCli() : '';
  if (localSpec && magpieCli && shouldSkipMagpieSelfReload(env)) {
    console.log(`[sync:local] 3/3 Skipped Magpie reload (running inside GemPT worker ${env.GEMPT_RUN_ID || ''}; reloading Magpie plugin from inside a worker kills the host. Run \`magpie plugin off/on\` outside GemPT or set GEMPT_ALLOW_SELF_RELOAD=1).`);
  } else if (localSpec && magpieCli) {
    console.log(`[sync:local] 3/3 Reloading Magpie plugin (${localSpec})...`);
    const cliEnv = buildMagpieReloadEnv(env);
    run(magpieCli, ['plugin', 'off', localSpec], { env: cliEnv });
    run(magpieCli, ['plugin', 'on', localSpec], { env: cliEnv });
  } else if (localSpec) {
    console.log('[sync:local] 3/3 Skipped Magpie reload (magpie CLI not found; UI assets still hot-reload via mtime).');
  } else {
    console.log('[sync:local] 3/3 Skipped Magpie reload (this repo is not registered as a local Magpie plugin spec).');
  }

  console.log('[sync:local] Done.');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { target: { type: 'string' } },
    allowPositionals: false,
  });
  if (values.target !== undefined && !values.target.trim()) throw new Error('--target must not be empty.');
  syncLocal({ target: values.target });
}
