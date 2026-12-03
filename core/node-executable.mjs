import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

function nvmNodeBinDirs(home) {
  const root = join(home, '.nvm', 'versions', 'node');
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))
      .map((name) => join(root, name, 'bin'));
  } catch {
    return [];
  }
}

export function getExecutablePath(env, platform) {
  if (platform !== 'win32') return env.PATH || env.Path || '';
  const [key] = Object.keys(env).filter((name) => name.toUpperCase() === 'PATH').sort();
  return key === undefined ? '' : env[key] ?? '';
}

export function resolveNodeExecutable({
  execPath = process.execPath,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  systemDirs = ['/opt/homebrew/bin', '/usr/local/bin'],
} = {}) {
  if (/^node(?:\.exe)?$/i.test(basename(execPath))) return execPath;
  const name = platform === 'win32' ? 'node.exe' : 'node';
  const dirs = getExecutablePath(env, platform).split(platform === 'win32' ? ';' : ':').filter(Boolean);
  if (platform !== 'win32') {
    dirs.push(
      ...systemDirs,
      join(home, '.local', 'bin'),
      join(home, '.volta', 'bin'),
      join(home, '.fnm', 'current', 'bin'),
      ...nvmNodeBinDirs(home),
    );
  }
  for (const dir of dirs) {
    const candidate = resolve(dir.replace(/^"|"$/g, ''), name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return execPath;
}
