import { spawnSync } from 'node:child_process';

const MAX_DIFF_BYTES = 1024 * 1024;
const MAX_FILES = 500;

function errorResult(status, code, message, run_id) {
  return { status, body: { ok: false, error: message, code, ...(run_id ? { run_id } : {}) } };
}

function validRunId(id) {
  return typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
}

function worktreeRun(id, deps) {
  if (!validRunId(id)) throw Object.assign(new Error('invalid run_id'), { status: 400, code: 'invalid_run_id' });
  const run = deps.readRun(id, deps.sessionsDir);
  if (!run.worktree_path) throw Object.assign(new Error('Run has no worktree.'), { status: 409, code: 'no_worktree' });
  const source = run.source_cwd || run.cwd;
  if (!source) throw Object.assign(new Error('Run has no target workspace.'), { status: 409, code: 'no_target' });
  return { run, worktree: run.worktree_path, source };
}

function bounded(text, limit = MAX_DIFF_BYTES) {
  if (typeof text !== 'string' || Buffer.byteLength(text) <= limit) return text || '';
  return Buffer.from(text).subarray(0, limit).toString('utf8').replace(/[\uD800-\uDBFF]$/u, '') + '\n[diff truncated]';
}

export function createWorktreeHandlers(deps) {
  async function diff(id) {
    let target;
    try { target = worktreeRun(id, deps); }
    catch (error) { return errorResult(error.status || 500, error.code || 'worktree_unavailable', error.message, id); }
    try {
      const preview = deps.diffShareWorktree(target.worktree, target.source, deps.env);
      const files = [...new Set([...(preview.diff.match(/^diff --git a\/(.*?) b\//gm) || [])
        .map((line) => line.slice('diff --git a/'.length, -' b/'.length)), ...preview.untracked_files])].slice(0, MAX_FILES);
      return { status: 200, body: { ok: true, run_id: id, worktree: target.worktree,
        diff: bounded(preview.diff), stat: bounded(preview.stat || ''), files,
        untracked_files: preview.untracked_files.slice(0, MAX_FILES), truncated: Buffer.byteLength(preview.diff) > MAX_DIFF_BYTES } };
    } catch (error) {
      return errorResult(500, 'diff_failed', error.message, id);
    }
  }

  async function apply(id, body = {}) {
    let target;
    try { target = worktreeRun(id, deps); }
    catch (error) { return errorResult(error.status || 500, error.code || 'worktree_unavailable', error.message, id); }
    try {
      const status = spawnSync('git', ['-C', target.source, 'status', '--porcelain', '--untracked-files=all'], {
        encoding: 'utf8', env: deps.env, timeout: 30_000, windowsHide: true,
      });
      if (status.error) throw status.error;
      if (status.status !== 0) return errorResult(409, 'target_unavailable', (status.stderr || status.stdout).trim(), id);
      if (status.stdout.trim()) return errorResult(409, 'target_dirty', 'Target workspace has uncommitted changes; commit or stash them before applying.', id);
      const result = deps.applyShareWorktree(target.worktree, target.source, {
        checkOnly: body?.check === true, includeUntracked: true, env: deps.env,
      });
      return { status: 200, body: { ok: true, run_id: id, worktree: target.worktree, ...result } };
    } catch (error) {
      const conflict = /conflict|could not be applied|untracked file/i.test(error.message);
      return errorResult(conflict ? 409 : 500, conflict ? 'apply_conflict' : 'apply_failed', error.message, id);
    }
  }
  return { diff, apply };
}

export async function loadWorktreeHandlers({ sessionsDir, env = process.env } = {}) {
  const runtime = new URL('../../../', import.meta.url);
  const [{ readRun }, worktrees] = await Promise.all([
    import(new URL('core/runs.mjs', runtime)), import(new URL('core/worktrees.mjs', runtime)),
  ]);
  return createWorktreeHandlers({ readRun, sessionsDir, env, ...worktrees });
}
