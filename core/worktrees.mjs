import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { listActiveRoster } from './runs.mjs';
import { resolveSessionsDir } from './config.mjs';
import { atomicJson, resolvePath, validateSessionId, withLockSync, withinPath } from './state.mjs';

const sameOrWithin = (candidate, root) => {
  const fold = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
  return withinPath(fold(candidate), fold(root));
};

export const samePath = (a, b) => relative(a, b) === '';

export function resolveExternalWorktreeSourceCwd(cwd) {
  try {
    if (typeof cwd !== 'string' || !cwd.trim()) return null;
    const resolvedCwd = resolvePath(cwd);
    if (!statSync(resolvedCwd).isDirectory()) return null;
    for (let root = resolvedCwd; ; root = dirname(root)) {
      const marker = join(root, '.git');
      const entry = lstatSync(marker, { throwIfNoEntry: false });
      if (entry) {
        if (!entry.isFile()) return null;
        const match = /^gitdir: ([^\r\n]+)$/.exec(readFileSync(marker, 'utf8').trimEnd());
        if (!match) return null;
        const gitDir = resolvePath(resolve(root, match[1]));
        const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trimEnd();
        if (!common) return null;
        const commonDir = resolvePath(resolve(gitDir, common));
        const adminRoot = join(commonDir, 'worktrees');
        if (!sameOrWithin(gitDir, adminRoot) || !relative(adminRoot, gitDir)
            || relative(join(dirname(commonDir), '.git'), commonDir) || !statSync(commonDir).isDirectory()) return null;
        // A copied .git file must not grant its directory access to someone else's workspace.
        const backlink = readFileSync(join(gitDir, 'gitdir'), 'utf8').trimEnd();
        if (!backlink || relative(resolvePath(resolve(gitDir, backlink)), marker)) return null;
        const mainRoot = dirname(commonDir);
        if (!statSync(mainRoot).isDirectory()) return null;
        // Keep the logical subdirectory even when it only exists on the linked branch.
        const mapped = resolvePath(join(mainRoot, relative(root, resolvedCwd)));
        return sameOrWithin(mapped, mainRoot) && relative(mapped, resolvedCwd) ? mapped : null;
      }
      if (dirname(root) === root) return null;
    }
  } catch {
    return null;
  }
}

const externalSources = new Map();

export function recordSourceCwd({ cwd, source_cwd }) {
  if (typeof source_cwd === 'string' && source_cwd.trim()) return source_cwd;
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null;
  const key = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
  const now = performance.now();
  const hit = externalSources.get(key);
  if (hit && now < hit.expires) return hit.source;
  const source = resolveExternalWorktreeSourceCwd(cwd);
  externalSources.delete(key);
  if (externalSources.size >= 512) externalSources.delete(externalSources.keys().next().value);
  externalSources.set(key, { source, expires: now + 5000 });
  return source;
}

function inWorkspace(cwd, roots) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return false;
  if (!roots) return true;
  const path = resolvePath(cwd);
  return roots.some((root) => sameOrWithin(path, root));
}

export function recordInWorkspace(record, roots) {
  return inWorkspace(record.cwd, roots) || inWorkspace(recordSourceCwd(record), roots);
}

export function workspaceFileRoots(record, roots, env = process.env) {
  const cwd = inWorkspace(record.cwd, null) ? resolvePath(record.cwd) : null;
  if (!roots) {
    if (!cwd) return [];
    const source = recordSourceCwd(record);
    return inWorkspace(source, null) ? [cwd, resolvePath(source)] : [cwd];
  }
  const allowed = [...roots];
  // Visibility may use persisted or cached metadata. External file links need current Git ownership.
  if (record.worktree_path) {
    if (!inWorkspace(record.worktree_path, null) || !inWorkspace(record.source_cwd, roots)) return allowed;
    const tree = resolvePath(record.worktree_path);
    const managed = worktreesRoot(env);
    if ((sameOrWithin(tree, managed) && !samePath(tree, managed))
        || inWorkspace(resolveExternalWorktreeSourceCwd(tree), roots)) allowed.push(tree);
    // The tree already covers its cwd and must never grant access to a sibling cwd.
  } else if (cwd && !inWorkspace(cwd, roots) && inWorkspace(resolveExternalWorktreeSourceCwd(cwd), roots)) {
    allowed.push(cwd);
  }
  return allowed;
}

export function worktreesRoot(env = process.env) {
  const override = env.GEMPT_WORKTREES_DIR?.trim();
  const base = process.platform === 'win32' ? env.LOCALAPPDATA || tmpdir() : join(homedir(), '.cache');
  return resolvePath(override || join(base, 'gempt-worktrees'));
}

function git(cwd, args, env, timeout = 30_000, input = undefined) {
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = spawnSync('git', ['-C', cwd, '--no-optional-locks', '-c', 'core.fsmonitor=false',
    '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, ...args], {
    encoding: 'utf8', env: gitEnv, timeout, input, windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

function gitPath(cwd, flag, env) {
  const result = git(cwd, ['rev-parse', '--path-format=absolute', flag], env);
  return result.status === 0 && result.stdout.trim() ? resolvePath(result.stdout.trim()) : null;
}

export function assertShareWorktree(sourceCwd, path, env = process.env) {
  const root = worktreesRoot(env);
  const target = resolvePath(path);
  const sourceCommon = gitPath(sourceCwd, '--git-common-dir', env);
  const gitDir = gitPath(target, '--git-dir', env);
  if (target === root || !withinPath(target, root) || !sourceCommon || !gitDir
      || gitDir === join(sourceCommon, 'worktrees') || !withinPath(gitDir, join(sourceCommon, 'worktrees'))
      || gitPath(target, '--git-common-dir', env) !== sourceCommon
      || gitPath(target, '--show-toplevel', env) !== target) {
    throw new Error(`Worktree does not belong to the requested Git repository: ${path}`);
  }
  return target;
}

export function ensureShareWorktree(cwd, sessionId, env = process.env) {
  // The run dispatcher has a single isolated-workspace allocation path.
  // Swarm marks an independent clone here while keeping normal resumable
  // worktree metadata in run and session records.
  if (env.GEMPT_SWARM_WORKSPACE_MODE === 'branch') return ensureBranchWorkspace(cwd, sessionId, env);
  const sid = validateSessionId(sessionId);
  const sourceCwd = resolvePath(cwd);
  if (!statSync(sourceCwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`\`cwd\` does not exist or is not a directory: ${sourceCwd}`);
  }
  const repoRoot = gitPath(sourceCwd, '--show-toplevel', env);
  if (!repoRoot) throw new Error(`workspace='share' requires a Git repository: ${sourceCwd}`);
  const root = worktreesRoot(env);
  mkdirSync(root, { recursive: true });
  const worktreeRoot = join(root, sid);
  const existing = lstatSync(worktreeRoot, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new Error('Invalid worktree target path.');
  if (!existing) {
    const add = git(repoRoot, ['worktree', 'add', '--detach', worktreeRoot, 'HEAD'], env, 60_000);
    if (add.status !== 0) throw new Error(`Failed to create isolated git worktree: ${(add.stderr || add.stdout).trim()}`);
  }
  assertShareWorktree(repoRoot, worktreeRoot, env);
  const sourceStatus = git(repoRoot, ['status', '--porcelain', '--untracked-files=all'], env);
  if (sourceStatus.status !== 0) throw new Error(`Failed to inspect source Git status: ${(sourceStatus.stderr || sourceStatus.stdout).trim()}`);
  const dirtyCount = sourceStatus.stdout.split(/\r?\n/).filter(Boolean).length;
  const subdir = withinPath(sourceCwd, repoRoot) ? relative(repoRoot, sourceCwd) : '';
  const worktreeCwd = resolvePath(join(worktreeRoot, subdir));
  return {
    worktree_root: worktreeRoot,
    cwd: withinPath(worktreeCwd, worktreeRoot) && statSync(worktreeCwd, { throwIfNoEntry: false })?.isDirectory() ? worktreeCwd : worktreeRoot,
    source_repo: repoRoot,
    source_cwd: sourceCwd,
    ...(dirtyCount ? { dirty_source_warning: `${dirtyCount} dirty source file(s); share checks out committed HEAD without uncommitted edits.` } : {}),
  };
}

function shareWorktreeRoot(worktreePath, sourceCwd, env) {
  const source = resolvePath(sourceCwd);
  const root = gitPath(worktreePath, '--show-toplevel', env);
  if (!root) throw new Error(`Share worktree is not a Git repository: ${worktreePath}`);
  return assertShareWorktree(source, root, env);
}

function ownedPathMatches(file, pattern) {
  let value = file.replaceAll('\\', '/').replace(/^\.\//, '');
  let rule = pattern.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rule || rule === '.') return false;
  if (rule.includes('*') || rule.includes('?') || rule.includes('[')) {
    let expression = '';
    for (let index = 0; index < rule.length; index++) {
      const char = rule[index];
      if (char === '*' && rule[index + 1] === '*') {
        index++;
        if (rule[index + 1] === '/') { expression += '(?:.*/)?'; index++; }
        else expression += '.*';
      } else if (char === '*') expression += '[^/]*';
      else if (char === '?') expression += '[^/]';
      else expression += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    try { return new RegExp(`^${expression}(?:/.*)?$`).test(value); } catch { return false; }
  }
  return value === rule || value.startsWith(`${rule}/`);
}

function dirtyPaths(root, env) {
  const untracked = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], env);
  if (untracked.status !== 0) throw new Error(`Failed to inspect worktree status: ${(untracked.stderr || untracked.stdout).trim()}`);
  const files = new Set();
  const entries = untracked.stdout.split('\0').filter(Boolean);
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const status = entry.slice(0, 2), file = entry.slice(3);
    if (status.includes('R') || status.includes('C')) index++;
    if (status !== '!!') files.add(file);
  }
  return files;
}

function dirtyFingerprint(root, file) {
  const stat = lstatSync(join(root, file), { throwIfNoEntry: false });
  return stat ? `${stat.mtimeMs}:${stat.size}` : 'missing';
}

export function captureDirtyBaseline(cwd, env = process.env) {
  const root = gitPath(cwd, '--show-toplevel', env);
  if (!root) throw new Error(`Owned-path check requires a Git worktree: ${cwd}`);
  return Object.fromEntries([...dirtyPaths(root, env)].map((file) => [file, dirtyFingerprint(root, file)]));
}

export function ownedPathSettings(args, prior, cwd, env) {
  const paths = args.owned_paths ?? prior?.owned_paths;
  const baseRef = args.owned_base_ref ?? prior?.owned_base_ref;
  return {
    ...(paths ? { owned_paths: paths } : {}),
    ...(baseRef ? { owned_base_ref: baseRef } : {}),
    ...(paths?.length ? { owned_paths_baseline: captureDirtyBaseline(cwd, env) } : {}),
  };
}

export function checkOwnedPaths(worktreeDir, ownedPaths, baseRef, env = process.env, { baseline = null } = {}) {
  const patterns = Array.isArray(ownedPaths) ? ownedPaths.filter((path) => typeof path === 'string' && path.trim()) : [];
  if (!patterns.length) return { ok: true, violations: [] };
  const root = gitPath(worktreeDir, '--show-toplevel', env);
  if (!root) throw new Error(`Owned-path check requires a Git worktree: ${worktreeDir}`);
  const changed = git(root, ['diff', '--name-only', '-z', ...(baseRef ? [baseRef, '--'] : []), '--'], env);
  if (changed.status !== 0) throw new Error(`Failed to inspect changed paths: ${(changed.stderr || changed.stdout).trim()}`);
  const files = dirtyPaths(root, env);
  for (const file of changed.stdout.split('\0')) if (file) files.add(file);
  if (baseline) {
    for (const file of files) {
      if (Object.hasOwn(baseline, file) && baseline[file] === dirtyFingerprint(root, file)) files.delete(file);
    }
  }
  const violations = [...files].filter((file) => !patterns.some((pattern) => ownedPathMatches(file, pattern))).sort();
  return { ok: violations.length === 0, violations };
}

export function diffShareWorktree(worktreePath, sourceCwd, env = process.env) {
  const root = shareWorktreeRoot(worktreePath, sourceCwd, env);
  const diff = git(root, ['diff', '--binary', 'HEAD', '--'], env);
  if (diff.status !== 0) throw new Error(`Failed to diff share worktree: ${(diff.stderr || diff.stdout).trim()}`);
  const status = git(root, ['status', '--porcelain', '--untracked-files=all'], env);
  if (status.status !== 0) throw new Error(`Failed to inspect share worktree: ${(status.stderr || status.stdout).trim()}`);
  const stat = git(root, ['diff', '--stat', 'HEAD', '--'], env);
  if (stat.status !== 0) throw new Error(`Failed to stat share worktree: ${(stat.stderr || stat.stdout).trim()}`);
  const untrackedFiles = status.stdout.split(/\r?\n/).filter(Boolean)
    .filter((line) => line.startsWith('??')).map((line) => line.slice(3));
  return { diff: diff.stdout, stat: stat.stdout, untracked_files: untrackedFiles };
}

export function applyShareWorktree(worktreePath, sourceCwd, { checkOnly = false, includeUntracked = false, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const root = shareWorktreeRoot(worktreePath, sourceCwd, env);
  const { diff, untracked_files: untrackedFiles } = diffShareWorktree(root, sourceCwd, env);
  if (untrackedFiles.length && !includeUntracked) {
    throw new Error(`Cannot apply share worktree with ${untrackedFiles.length} untracked file(s); add them to Git first: ${untrackedFiles.slice(0, 5).join(', ')}`);
  }
  const additions = includeUntracked ? untrackedFiles.map((file) => {
    const result = git(root, ['diff', '--binary', '--no-index', '--', '/dev/null', file], env);
    if (![0, 1].includes(result.status)) throw new Error(`Failed to diff untracked file ${file}: ${result.stderr.trim()}`);
    return result.stdout;
  }).join('') : '';
  const patchText = diff + additions;
  if (!patchText.trim()) return { ok: true, checked: true, applied: false, changed: false };
  const source = gitPath(sourceCwd, '--show-toplevel', env);
  if (!source) throw new Error(`Share worktree source is not a Git repository: ${sourceCwd}`);
  const patch = ['apply', ...(checkOnly ? ['--check'] : []), '-'];
  const checked = git(source, ['apply', '--check', '-'], env, 30_000, patchText);
  if (checked.status !== 0) {
    throw new Error(`Share worktree changes conflict with the source working tree; no changes applied. ${(checked.stderr || checked.stdout).trim()}`);
  }
  if (!checkOnly) {
    const applied = git(source, patch, env, 30_000, patchText);
    if (applied.status !== 0) {
      throw new Error(`Share worktree changes could not be applied; resolve source conflicts and retry. ${(applied.stderr || applied.stdout).trim()}`);
    }
  }
  return { ok: true, checked: true, applied: !checkOnly, changed: true };
}

export function syncPrunedWorktreeSessions(sourceRepo, worktreeRoot, sessionsDir) {
  const updated = [];
  if (!sessionsDir) return updated;
  const repoRoot = resolvePath(sourceRepo);
  const target = resolvePath(worktreeRoot);
  let entries;
  try {
    entries = readdirSync(sessionsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return updated;
    throw error;
  }
  const nowIso = new Date().toISOString();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const file = join(sessionsDir, entry.name);
    let session;
    try {
      session = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!session || typeof session !== 'object' || Array.isArray(session)) continue;
    const wtPath = typeof session.worktree_path === 'string' && session.worktree_path.trim()
      ? resolvePath(session.worktree_path) : '';
    const cwdPath = typeof session.cwd === 'string' && session.cwd.trim()
      ? resolvePath(session.cwd) : '';
    const refsWorktree = (wtPath && sameOrWithin(wtPath, target)) || (cwdPath && sameOrWithin(cwdPath, target));
    if (!refsWorktree) continue;
    let fallbackCwd = repoRoot;
    if (typeof session.source_cwd === 'string' && session.source_cwd.trim()) {
      const src = resolvePath(session.source_cwd);
      if (sameOrWithin(src, repoRoot) && statSync(src, { throwIfNoEntry: false })?.isDirectory()) {
        fallbackCwd = src;
      }
    } else if (cwdPath && sameOrWithin(cwdPath, target)) {
      const subdir = relative(target, cwdPath);
      const mapped = resolvePath(join(repoRoot, subdir));
      if (sameOrWithin(mapped, repoRoot) && statSync(mapped, { throwIfNoEntry: false })?.isDirectory()) {
        fallbackCwd = mapped;
      }
    }
    atomicJson(file, {
      ...session,
      cwd: fallbackCwd,
      worktree_path: null,
      worktree_pruned_at: nowIso,
      pruned_worktree_path: session.worktree_path || target,
      updated_at: nowIso,
    });
    updated.push(session.session_id || entry.name.slice(0, -5));
  }
  return updated;
}

export function removeShareWorktree(sourceRepo, worktreeRoot, env = process.env, { sessionsDir } = /** @type {Record<string, any>} */ ({})) {
  const root = worktreesRoot(env);
  if (!lstatSync(worktreeRoot, { throwIfNoEntry: false })?.isDirectory()) return false;
  const target = resolvePath(worktreeRoot);
  if (target === root || !withinPath(target, root)) return false;
  assertShareWorktree(sourceRepo, target, env);
  const source = resolvePath(sourceRepo);
  const status = git(target, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching'], env);
  const head = git(target, ['rev-parse', 'HEAD'], env);
  if (status.status !== 0 || status.stdout || head.status !== 0
      || git(source, ['merge-base', '--is-ancestor', head.stdout.trim(), 'HEAD'], env).status !== 0) return false;
  const removed = git(source, ['worktree', 'remove', target], env).status === 0;
  if (removed) {
    const repoRoot = gitPath(source, '--show-toplevel', env) || source;
    syncPrunedWorktreeSessions(repoRoot, target, sessionsDir ?? resolveSessionsDir(env.GEMPT_SESSIONS_DIR));
  }
  return removed;
}

export function pruneWorktreeMetadata(cwd, env = process.env) {
  try { return git(cwd, ['worktree', 'prune', '--expire=now'], env).status === 0; }
  catch { return false; }
}

export function worktreeCommonDir(cwd, env = process.env) {
  return gitPath(cwd, '--git-common-dir', env);
}

export function pruneShareWorktrees(sourceRepo, { activePaths = new Set(), maxAgeMs = 7 * 24 * 3600 * 1000, env = process.env,
  sessionsDir = resolveSessionsDir(env.GEMPT_SESSIONS_DIR) } = /** @type {Record<string, any>} */ ({})) {
  const root = worktreesRoot(env);
  const repoRoot = gitPath(resolvePath(sourceRepo), '--show-toplevel', env);
  if (!repoRoot) return { removed: [], kept: [], metadata_pruned: false };
  const active = new Set([...activePaths].filter(Boolean).map((p) => resolvePath(p)));
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    entries = [];
  }
  const removed = [];
  const kept = [];
  const nowMs = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = resolvePath(join(root, entry.name));
    try {
      assertShareWorktree(repoRoot, candidate, env);
    } catch {
      continue;
    }
    const stat = statSync(candidate, { throwIfNoEntry: false });
    if (active.has(candidate) || (maxAgeMs > 0 && stat && nowMs - stat.mtimeMs < maxAgeMs)) {
      kept.push(candidate);
      continue;
    }
    const pruned = withLockSync(join(sessionsDir, `${entry.name}.dispatch.lock`), () => {
      const busy = listActiveRoster({ limit: Infinity, sessionsDir, includeUnconfirmed: true }).some(({ worktree_path: path, cwd: runCwd }) =>
        (path && sameOrWithin(resolvePath(path), candidate)) || (runCwd && sameOrWithin(resolvePath(runCwd), candidate)));
      return !busy && removeShareWorktree(repoRoot, candidate, env, { sessionsDir });
    }, { staleMs: 120_000 });
    if (pruned) removed.push(candidate);
    else kept.push(candidate);
  }
  return { removed, kept, metadata_pruned: pruneWorktreeMetadata(repoRoot, env) };
}

export { pruneShareWorktrees as pruneWorktrees };

export function ensureBranchWorkspace(cwd, sessionId, env = process.env) {
  const sid = validateSessionId(sessionId);
  const sourceCwd = resolvePath(cwd);
  const repo = gitPath(sourceCwd, '--show-toplevel', env);
  if (!repo) throw new Error(`workspace='branch' requires a Git repository: ${sourceCwd}`);
  const root = join(worktreesRoot(env), 'branches');
  mkdirSync(root, { recursive: true });
  if (resolvePath(root) !== root) throw new Error('Invalid branch workspace root.');
  const target = join(root, sid);
  mkdirSync(target);
  try {
    const cloned = git(repo, ['clone', '--no-local', '--no-checkout', '--', repo, target], env, 60_000);
    if (cloned.status !== 0) throw new Error(`Failed to clone isolated git repository: ${cloned.stderr.trim()}`);
    const head = git(repo, ['rev-parse', 'HEAD'], env);
    const checkout = head.status === 0 && git(target, ['checkout', '--detach', head.stdout.trim()], env);
    if (!checkout || checkout.status !== 0) throw new Error('Failed to check out the source Git revision.');
    const subdirectory = resolvePath(join(target, relative(repo, sourceCwd)));
    return { worktree_root: target, cwd: withinPath(subdirectory, target) &&
      statSync(subdirectory, { throwIfNoEntry: false })?.isDirectory() ? subdirectory : target, source_cwd: sourceCwd };
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

// A detached checkout can look clean even when a stash, another ref, or a
// recently detached commit is the only remaining copy of someone's work.
function cloneHistoryPreserved(source, target, env) {
  const stash = git(target, ['stash', 'list'], env);
  if (stash.status !== 0 || stash.stdout) return false;
  const refs = git(target, ['for-each-ref', '--format=%(objectname) %(objecttype)'], env);
  const reflog = git(target, ['reflog', 'show', '--all', '--format=%H'], env);
  const sourceRefs = git(source, ['for-each-ref', '--format=%(objectname)'], env);
  if ([refs, reflog, sourceRefs].some((result) => result.status !== 0)) return false;
  const known = new Set(sourceRefs.stdout.trim().split(/\s+/));
  const commits = new Set(reflog.stdout.trim().split(/\s+/).filter(Boolean));
  for (const ref of refs.stdout.trim().split(/\r?\n/).filter(Boolean)) {
    const [oid, type] = ref.split(' ');
    if (known.has(oid)) continue;
    if (type !== 'commit') return false;
    commits.add(oid);
  }
  for (const oid of commits) {
    if (known.has(oid)) continue;
    if (git(source, ['merge-base', '--is-ancestor', oid, 'HEAD'], env).status === 0) continue;
    const containing = git(source, ['for-each-ref', '--count=1', '--format=%(refname)', '--contains', oid], env);
    if (containing.status !== 0 || !containing.stdout.trim()) return false;
  }
  return true;
}

export function removeBranchWorkspace(sourceCwd, workspace, env = process.env, { sessionsDir } = /** @type {Record<string, any>} */ ({})) {
  const root = join(worktreesRoot(env), 'branches');
  const target = resolvePath(workspace);
  const source = gitPath(sourceCwd, '--show-toplevel', env);
  if (!source || dirname(target) !== root || target !== workspace || gitPath(target, '--show-toplevel', env) !== target) return false;
  const origin = git(target, ['remote', 'get-url', 'origin'], env);
  const status = git(target, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching'], env);
  const head = git(target, ['rev-parse', 'HEAD'], env);
  if (origin.status !== 0 || !isAbsolute(origin.stdout.trim()) || !samePath(resolvePath(origin.stdout.trim()), source) || status.status !== 0 || status.stdout || head.status !== 0 ||
      git(source, ['merge-base', '--is-ancestor', head.stdout.trim(), 'HEAD'], env).status !== 0 || !cloneHistoryPreserved(source, target, env)) return false;
  rmSync(target, { recursive: true });
  syncPrunedWorktreeSessions(source, target, sessionsDir ?? resolveSessionsDir(env.GEMPT_SESSIONS_DIR));
  return true;
}
