import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolvePath, withinPath } from './state.mjs';

const OID_RE = /^[0-9a-f]{7,64}$/i;

function git(cwd, args, env = process.env, { timeout = 30_000, input = undefined, extraGitEnv = null } = /** @type {Record<string, any>} */ ({})) {
  const cleanEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_/i.test(key)));
  const finalEnv = extraGitEnv ? { ...cleanEnv, ...extraGitEnv } : cleanEnv;
  const result = spawnSync('git', [
    '-C', cwd,
    '--no-optional-locks',
    '-c', 'core.fsmonitor=false',
    '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
    ...args,
  ], {
    encoding: 'utf8',
    env: finalEnv,
    timeout,
    input,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

function resolveRepoRoot(cwd, env) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new Error('Checkpoint requires a valid workspace directory.');
  }
  const resolved = resolvePath(cwd);
  const res = git(resolved, ['rev-parse', '--path-format=absolute', '--show-toplevel'], env);
  if (res.status !== 0 || !res.stdout.trim()) {
    throw new Error(`Workspace checkpoints require a Git repository: ${resolved}`);
  }
  return resolvePath(res.stdout.trim());
}

function validateOid(oid) {
  if (typeof oid !== 'string' || !OID_RE.test(oid.trim())) {
    throw new Error(`Invalid checkpoint OID: ${oid}`);
  }
  return oid.trim();
}

function resolveTreeOid(repoRoot, oid, env) {
  const cleanOid = validateOid(oid);
  const res = git(repoRoot, ['rev-parse', '--verify', `${cleanOid}^{tree}`], env);
  if (res.status !== 0 || !res.stdout.trim()) {
    throw new Error(`Checkpoint OID not found in repository: ${cleanOid}`);
  }
  return res.stdout.trim();
}

function snapshotWorkingTreeOid(repoRoot, env, { includeUntracked = true } = {}) {
  const tempIndex = join(tmpdir(), `gempt-cp-idx-${randomUUID()}`);
  const extraGitEnv = { GIT_INDEX_FILE: tempIndex };
  try {
    if (includeUntracked) {
      const add = git(repoRoot, ['add', '-A'], env, { extraGitEnv });
      if (add.status !== 0) {
        throw new Error(`Failed to stage working tree snapshot: ${(add.stderr || add.stdout).trim()}`);
      }
    } else {
      const head = git(repoRoot, ['rev-parse', '--verify', 'HEAD'], env);
      if (head.status === 0) {
        const readTree = git(repoRoot, ['read-tree', 'HEAD'], env, { extraGitEnv });
        if (readTree.status !== 0) {
          throw new Error(`Failed to initialize checkpoint index: ${(readTree.stderr || readTree.stdout).trim()}`);
        }
      }
      const add = git(repoRoot, ['add', '-u'], env, { extraGitEnv });
      if (add.status !== 0) {
        throw new Error(`Failed to stage tracked snapshot: ${(add.stderr || add.stdout).trim()}`);
      }
    }
    const tree = git(repoRoot, ['write-tree'], env, { extraGitEnv });
    if (tree.status !== 0 || !tree.stdout.trim()) {
      throw new Error(`Failed to write checkpoint tree: ${(tree.stderr || tree.stdout).trim()}`);
    }
    return tree.stdout.trim();
  } finally {
    rmSync(tempIndex, { force: true });
  }
}

function parseNameStatusZ(output) {
  if (!output) return [];
  const parts = output.split('\0').filter((part) => part.length > 0);
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    const letter = code[0];
    if (letter === 'R' || letter === 'C') {
      const oldPath = parts[i + 1];
      const newPath = parts[i + 2];
      i += 2;
      if (newPath) {
        files.push({
          status: letter === 'R' ? 'renamed' : 'copied',
          code,
          old_path: oldPath,
          path: newPath,
        });
      }
    } else {
      const filePath = parts[i + 1];
      i += 1;
      if (filePath) {
        const status = letter === 'A' ? 'added'
          : letter === 'D' ? 'deleted'
          : letter === 'M' ? 'modified'
          : letter === 'T' ? 'typechange'
          : 'modified';
        files.push({ status, code, path: filePath });
      }
    }
  }
  return files;
}

function pruneEmptyParentDirs(startDir, repoRoot) {
  let current = startDir;
  while (current !== repoRoot && withinPath(current, repoRoot)) {
    try {
      const entries = readdirSync(current);
      if (entries.length > 0) break;
      rmdirSync(current);
      current = dirname(current);
    } catch {
      break;
    }
  }
}

/**
 * Create a lightweight workspace checkpoint without mutating Git history,
 * branches, refs/stash, index, or the working tree.
 */
export function createWorkspaceCheckpoint(cwd, { env = process.env, includeUntracked = true, captureIndex = false } = /** @type {Record<string, any>} */ ({})) {
  const repoRoot = resolveRepoRoot(cwd, env);
  const index = captureIndex && git(repoRoot, ['write-tree'], env);
  if (index && index.status !== 0) throw new Error(`Failed to snapshot index: ${index.stderr}`);
  const head = git(repoRoot, ['rev-parse', '--verify', 'HEAD'], env);
  const headOid = head.status === 0 ? head.stdout.trim() : null;

  // Capture git stash create when tracked modifications exist (pure object write, never mutates refs/stash).
  let stashOid = null;
  if (headOid) {
    const stash = git(repoRoot, ['stash', 'create', 'gempt-checkpoint'], env);
    if (stash.status === 0 && stash.stdout.trim()) stashOid = stash.stdout.trim();
  }

  const treeOid = snapshotWorkingTreeOid(repoRoot, env, { includeUntracked });
  const commitArgs = [
    '-c', 'user.name=GemPT',
    '-c', 'user.email=checkpoint@gempt.local',
    '-c', 'commit.gpgsign=false',
    'commit-tree', treeOid,
    ...(headOid ? ['-p', headOid] : []),
    '-m', 'gempt-workspace-checkpoint',
  ];
  const committed = git(repoRoot, commitArgs, env);
  if (committed.status !== 0 || !committed.stdout.trim()) {
    throw new Error(`Failed to persist checkpoint commit object: ${(committed.stderr || committed.stdout).trim()}`);
  }

  return {
    ok: true,
    oid: committed.stdout.trim(),
    tree_oid: treeOid,
    ...(index ? { index_oid: index.stdout.trim() } : {}),
    head_oid: headOid,
    stash_oid: stashOid,
    repo_root: repoRoot,
    include_untracked: Boolean(includeUntracked),
    created_at: new Date().toISOString(),
  };
}

function parseNumstatZ(output) {
  const stats = new Map();
  if (!output) return stats;
  const parts = output.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const [addedRaw, removedRaw, ...rest] = entry.split('\t');
    let path = rest.join('\t');
    if (!path) {
      // Rename/copy entry in --numstat -z: "added\tremoved\t" followed by oldPath\0newPath\0
      i += 2;
      path = parts[i] || '';
    }
    if (!path) continue;
    const added = addedRaw === '-' ? 0 : (Number.parseInt(addedRaw, 10) || 0);
    const removed = removedRaw === '-' ? 0 : (Number.parseInt(removedRaw, 10) || 0);
    stats.set(path, { added, removed });
  }
  return stats;
}

/**
 * Inspect changes made since a workspace checkpoint OID.
 */
export function diffWorkspaceCheckpoint(cwd, oid, { env = process.env, includeUntracked = true, includePatch = true } = /** @type {Record<string, any>} */ ({})) {
  const repoRoot = resolveRepoRoot(cwd, env);
  const checkpointTreeOid = resolveTreeOid(repoRoot, oid, env);
  const currentTreeOid = snapshotWorkingTreeOid(repoRoot, env, { includeUntracked });

  let diffText = '';
  let statText = '';
  if (includePatch) {
    const diff = git(repoRoot, ['diff', '--binary', checkpointTreeOid, currentTreeOid], env);
    if (diff.status !== 0) {
      throw new Error(`Failed to diff workspace checkpoint: ${(diff.stderr || diff.stdout).trim()}`);
    }
    diffText = diff.stdout;
    const stat = git(repoRoot, ['diff', '--stat', checkpointTreeOid, currentTreeOid], env);
    if (stat.status !== 0) {
      throw new Error(`Failed to stat workspace checkpoint: ${(stat.stderr || stat.stdout).trim()}`);
    }
    statText = stat.stdout;
  }
  const nameStatus = git(repoRoot, ['diff', '--name-status', '-z', checkpointTreeOid, currentTreeOid], env);
  if (nameStatus.status !== 0) {
    throw new Error(`Failed to list checkpoint changed files: ${(nameStatus.stderr || nameStatus.stdout).trim()}`);
  }
  const numstat = git(repoRoot, ['diff', '--numstat', '-z', checkpointTreeOid, currentTreeOid], env);
  const counts = numstat.status === 0 ? parseNumstatZ(numstat.stdout) : new Map();
  const files = parseNameStatusZ(nameStatus.stdout).map((entry) => {
    const lineStats = counts.get(entry.path);
    return lineStats ? { ...entry, added: lineStats.added, removed: lineStats.removed } : entry;
  });
  return {
    ok: true,
    oid: validateOid(oid),
    checkpoint_tree_oid: checkpointTreeOid,
    current_tree_oid: currentTreeOid,
    repo_root: repoRoot,
    changed: Boolean(diffText.trim() || files.length > 0),
    diff: diffText,
    stat: statText,
    files,
  };
}

/**
 * Roll back the working tree to a previously created workspace checkpoint OID
 * without mutating Git commit history or deleting gitignored artifacts.
 */
export function rollbackWorkspaceCheckpoint(cwd, oid, { env = process.env, includeUntracked = true, resetIndex = true, indexOid = null } = /** @type {Record<string, any>} */ ({})) {
  const repoRoot = resolveRepoRoot(cwd, env);
  const cleanOid = validateOid(oid);
  const checkpointTreeOid = resolveTreeOid(repoRoot, cleanOid, env);
  const currentTreeOid = snapshotWorkingTreeOid(repoRoot, env, { includeUntracked });

  const addedRes = git(repoRoot, ['diff', '--no-renames', '--name-only', '-z', '--diff-filter=A', checkpointTreeOid, currentTreeOid], env);
  if (addedRes.status !== 0) {
    throw new Error(`Failed to identify added files since checkpoint: ${(addedRes.stderr || addedRes.stdout).trim()}`);
  }
  const changedRes = git(repoRoot, ['diff', '--name-only', '-z', '--diff-filter=MDTR', checkpointTreeOid, currentTreeOid], env);
  if (changedRes.status !== 0) {
    throw new Error(`Failed to identify modified files since checkpoint: ${(changedRes.stderr || changedRes.stdout).trim()}`);
  }

  const addedFiles = addedRes.stdout.split('\0').filter(Boolean);
  const restoredFiles = changedRes.stdout.split('\0').filter(Boolean);

  // Remove newly added files (and prune empty parent directories up to repoRoot) BEFORE
  // restoring checkpoint entries so file <-> directory typechanges roll back cleanly.
  const removedFiles = [];
  for (const relFile of addedFiles) {
    const absPath = resolve(repoRoot, relFile);
    if (!withinPath(absPath, repoRoot) || absPath === join(repoRoot, '.git')) continue;
    if (lstatSync(absPath, { throwIfNoEntry: false })) {
      rmSync(absPath, { recursive: true, force: true });
      pruneEmptyParentDirs(dirname(absPath), repoRoot);
      removedFiles.push(relFile);
    }
  }

  // Restore checkpoint tree files onto disk using a temporary index so real .git/index is not polluted.
  const tempIndex = join(tmpdir(), `gempt-cp-restore-${randomUUID()}`);
  const extraGitEnv = { GIT_INDEX_FILE: tempIndex };
  try {
    const readTree = git(repoRoot, ['read-tree', checkpointTreeOid], env, { extraGitEnv });
    if (readTree.status !== 0) {
      throw new Error(`Failed to load checkpoint tree: ${(readTree.stderr || readTree.stdout).trim()}`);
    }
    const checkout = git(repoRoot, ['checkout-index', '-f', '-a'], env, { extraGitEnv });
    if (checkout.status !== 0) {
      throw new Error(`Failed to restore checkpoint files: ${(checkout.stderr || checkout.stdout).trim()}`);
    }
  } finally {
    rmSync(tempIndex, { force: true });
  }

  if (indexOid) {
    const restored = git(repoRoot, ['read-tree', validateOid(indexOid)], env);
    if (restored.status !== 0) throw new Error(`Failed to restore index: ${restored.stderr}`);
    if (snapshotWorkingTreeOid(repoRoot, env, { includeUntracked }) !== checkpointTreeOid) {
      throw new Error('Restored workspace does not match the checkpoint tree.');
    }
  } else if (resetIndex) {
    const head = git(repoRoot, ['rev-parse', '--verify', 'HEAD'], env);
    if (head.status === 0) {
      git(repoRoot, ['reset', '--quiet', '--mixed', 'HEAD', '--'], env);
    }
  }

  return {
    ok: true,
    rolled_back: true,
    oid: cleanOid,
    checkpoint_tree_oid: checkpointTreeOid,
    repo_root: repoRoot,
    restored_files: restoredFiles,
    removed_files: removedFiles,
  };
}
