import { existsSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { resolvePath } from './state.mjs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RUNTIME_ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));

const ISOLATED_WORKER_HOME = /(?:^|[/\\])step-home(?:[/\\]|$)|[/\\]\.cache[/\\]gempt-/i;

export function resolveHomeDir(env = process.env) {
  const configured = String(env.HOME || env.USERPROFILE || '').trim();
  const home = configured || homedir();
  return ISOLATED_WORKER_HOME.test(home) ? userInfo().homedir : home;
}

export function agyInstallPaths(target, binDir, env = process.env) {
  const home = resolveHomeDir(env);
  return {
    target: resolvePath(target || env.GEMPT_AGY_PLUGIN_DIR || join(home, '.gemini', 'config', 'plugins', 'gempt')),
    binDir: resolvePath(binDir || env.GEMPT_BIN_DIR || join(home, 'bin')),
  };
}

export function resolvePluginRoot(runtimeRoot = RUNTIME_ROOT) {
  const sourcePlugin = join(runtimeRoot, 'plugin');
  const bundlePlugin = join(runtimeRoot, '..');
  return [sourcePlugin, bundlePlugin].find((root) => existsSync(join(root, 'plugin.json'))) ?? sourcePlugin;
}
