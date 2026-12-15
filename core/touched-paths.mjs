import { normalize, relative, resolve } from 'node:path';
import { withinPath } from './state.mjs';

export function canonicalizeTouchedPath(rawPath, { cwd = null, repoRoot = null } = /** @type {Record<string, any>} */ ({})) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  if (/^[a-z][a-z\d+.-]+:/i.test(rawPath)) return rawPath;
  const path = normalize(rawPath.replaceAll('\\', '/'));
  if (path === '.') return null;
  const base = repoRoot || cwd;
  if (!base) return path.replaceAll('\\', '/');
  const absolute = resolve(cwd || base, path);
  const canonical = withinPath(absolute, base) ? relative(base, absolute) : absolute;
  return canonical.replaceAll('\\', '/') || null;
}

export function dedupeTouchedPaths(paths, context = /** @type {Record<string, any>} */ ({})) {
  const seen = new Set();
  for (const raw of Array.isArray(paths) ? paths : []) {
    const canonical = canonicalizeTouchedPath(raw, context);
    if (canonical) seen.add(canonical);
  }
  return [...seen];
}
