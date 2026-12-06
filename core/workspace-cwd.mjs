import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { expandUser, resolveConfigPath, resolveMagpieConfigDir } from './config.mjs';

export function realOrResolve(target) {
  const expanded = resolve(expandUser(String(target || '')));
  try {
    return realpathSync(expanded);
  } catch {
    return expanded;
  }
}

export function foldCase(p) {
  return process.platform === 'win32' ? String(p).toLowerCase() : String(p);
}

export function isSameOrInside(candidate, root) {
  const rel = relative(foldCase(root), foldCase(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function normalizeWorkspaceCwd(rawCwd, { configPath, magpieConfigDir, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
    throw new Error('cwd is required and must be a non-empty directory path.');
  }
  const resolved = realOrResolve(rawCwd.trim());
  let st;
  try {
    st = statSync(resolved);
  } catch {
    throw new Error(`Working directory does not exist: ${resolved}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${resolved}`);
  }

  const fsRoot = realOrResolve(parse(resolved).root);
  const homeRoot = realOrResolve(homedir());
  if (foldCase(resolved) === foldCase(fsRoot) || foldCase(resolved) === foldCase(homeRoot)) {
    throw new Error(`Refused blocked workspace root: ${resolved}`);
  }

  const sensitiveRoots = [
    realOrResolve(resolveMagpieConfigDir(magpieConfigDir)),
    realOrResolve(dirname(resolveConfigPath(configPath))),
    realOrResolve(join(homedir(), '.ssh')),
    realOrResolve(join(homedir(), '.aws')),
    realOrResolve(join(homedir(), '.gnupg')),
  ];
  for (const sensitive of sensitiveRoots) {
    if (isSameOrInside(resolved, sensitive) || isSameOrInside(sensitive, resolved)) {
      throw new Error(`Refused sensitive directory as workspace: ${resolved}`);
    }
  }

  const workspaceRootEnv = String(env?.GEMPT_WORKSPACE_ROOT || '').trim();
  if (workspaceRootEnv) {
    const allowedRoot = realOrResolve(workspaceRootEnv);
    if (!isSameOrInside(resolved, allowedRoot)) {
      throw new Error(`cwd is outside GEMPT_WORKSPACE_ROOT (${allowedRoot}): ${resolved}`);
    }
  }
  return resolved;
}
