import { spawnSync } from 'node:child_process';
import { resolvePath, withinPath } from '../../core/state.mjs';
import { diffUntrackedFiles, discardShareWorktree, recordInWorkspace } from '../../core/worktrees.mjs';

const MAX_DIFF_BYTES = 1024 * 1024;
const MAX_FILE_PATCH_BYTES = 256 * 1024;
const MAX_SINGLE_FILE_PATCH_BYTES = 512 * 1024;
const MAX_FILES = 500;

function errorResult(status, code, message, run_id, extra = null) {
  return {
    status,
    body: {
      ok: false,
      error: message,
      code,
      ...(run_id ? { run_id } : {}),
      ...(extra && typeof extra === 'object' ? extra : {}),
    },
  };
}

function validRunId(id) {
  return typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
}

function sameOrWithin(candidate, root) {
  const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
  return withinPath(fold(candidate), fold(root));
}

function resolveWorkspaceScopeRoots(deps) {
  const raw = deps?.workspaceScope ?? deps?.workspaceRoots ?? (deps?.root ? [deps.root] : null);
  if (!Array.isArray(raw) || !raw.length) return null;
  return raw
    .filter((entry) => typeof entry === 'string' && entry.trim())
    .map((entry) => resolvePath(entry));
}

function assertWorkspaceScope(run, source, deps) {
  const roots = resolveWorkspaceScopeRoots(deps);
  if (!roots) return;
  const checkRecord = deps?.recordInWorkspace ?? recordInWorkspace;
  const sourceResolved = resolvePath(source);
  const inScope = Boolean(checkRecord(run, roots)) && roots.some((root) => sameOrWithin(sourceResolved, root));
  if (!inScope) {
    throw Object.assign(
      new Error('Run worktree is outside the active workspace scope.'),
      { status: 403, code: 'workspace_out_of_scope' },
    );
  }
}

function worktreeRun(id, deps) {
  if (!validRunId(id)) throw Object.assign(new Error('invalid run_id'), { status: 400, code: 'invalid_run_id' });
  const run = deps.readRun(id, deps.sessionsDir);
  if (!run?.worktree_path) throw Object.assign(new Error('Run has no worktree.'), { status: 409, code: 'no_worktree' });
  const source = run.source_cwd || run.cwd;
  if (!source) throw Object.assign(new Error('Run has no target workspace.'), { status: 409, code: 'no_target' });
  assertWorkspaceScope(run, source, deps);
  return { run, worktree: run.worktree_path, source };
}

function bounded(text, limit = MAX_DIFF_BYTES) {
  if (typeof text !== 'string' || Buffer.byteLength(text) <= limit) return text || '';
  return Buffer.from(text).subarray(0, limit).toString('utf8').replace(/[\uD800-\uDBFF]$/u, '') + '\n[diff truncated]';
}

function unquoteGitPath(raw) {
  if (!raw || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
}

function parseDiffHeaderPaths(headerLine) {
  const quoted = /^diff --git ("(?:[^"\\]|\\.)+") ("(?:[^"\\]|\\.)+")$/.exec(headerLine);
  if (quoted) {
    const oldPath = unquoteGitPath(quoted[1]).replace(/^a\//, '');
    const newPath = unquoteGitPath(quoted[2]).replace(/^b\//, '');
    return { oldPath, newPath };
  }
  const simple = /^diff --git a\/(.+?) b\/(.+)$/.exec(headerLine);
  if (simple) return { oldPath: simple[1], newPath: simple[2] };
  return { oldPath: '', newPath: '' };
}

export function parseStructuredDiff(diffText, { maxPatchBytes = MAX_FILE_PATCH_BYTES } = /** @type {Record<string, any>} */ ({})) {
  if (typeof diffText !== 'string' || !diffText.trim()) return [];
  const chunks = diffText.split(/(?=^diff --git )/m).filter((chunk) => chunk.startsWith('diff --git '));
  const entries = [];
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const header = lines[0] || '';
    let { oldPath, newPath } = parseDiffHeaderPaths(header);
    let status = 'modified';
    let binary = false;
    let added = 0;
    let removed = 0;
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('new file mode ')) status = 'added';
      else if (line.startsWith('deleted file mode ')) status = 'deleted';
      else if (line.startsWith('rename from ')) {
        status = 'renamed';
        oldPath = unquoteGitPath(line.slice('rename from '.length).trim());
      } else if (line.startsWith('rename to ')) {
        status = 'renamed';
        newPath = unquoteGitPath(line.slice('rename to '.length).trim());
      } else if (line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) {
        binary = true;
      } else if (line.startsWith('+') && !line.startsWith('+++ ')) {
        added++;
      } else if (line.startsWith('-') && !line.startsWith('--- ')) {
        removed++;
      }
    }
    const path = newPath || oldPath;
    if (!path) continue;
    const bytes = Buffer.byteLength(chunk);
    const truncated = bytes > maxPatchBytes;
    entries.push({
      path,
      ...(oldPath && oldPath !== path ? { old_path: oldPath } : {}),
      status,
      added,
      removed,
      binary,
      bytes,
      truncated,
      patch: truncated ? bounded(chunk, maxPatchBytes) : chunk,
    });
  }
  return entries;
}

export function extractDiffPaths(diffText, untrackedFiles = []) {
  const paths = new Set();
  for (const entry of parseStructuredDiff(diffText, { maxPatchBytes: 4096 })) {
    paths.add(entry.path);
    if (entry.old_path) paths.add(entry.old_path);
  }
  for (const file of Array.isArray(untrackedFiles) ? untrackedFiles : []) {
    if (typeof file === 'string' && file) paths.add(file);
  }
  return [...paths];
}

function inspectSourceDirtyPaths(sourceCwd, env) {
  const status = spawnSync('git', ['-C', sourceCwd, '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    encoding: 'utf8',
    env,
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  if (status.error) throw status.error;
  if (status.status !== 0) {
    return { ok: false, error: (status.stderr || status.stdout).trim(), files: [] };
  }
  const files = new Set();
  const entries = status.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    if (code.includes('R') || code.includes('C')) {
      const oldFile = entries[i + 1];
      i++;
      if (oldFile) files.add(oldFile);
    }
    if (code !== '!!' && file) files.add(file);
  }
  return { ok: true, error: '', files: [...files].sort() };
}

function normalizeRequestedFiles(rawFiles) {
  if (rawFiles === undefined || rawFiles === null) return null;
  if (!Array.isArray(rawFiles)) {
    throw Object.assign(new Error('`files` must be an array of relative file paths.'), { status: 400, code: 'invalid_files' });
  }
  const cleaned = [];
  const seen = new Set();
  for (const item of rawFiles) {
    if (typeof item !== 'string' || !item.trim()) {
      throw Object.assign(new Error('`files` entries must be non-empty strings.'), { status: 400, code: 'invalid_files' });
    }
    const normalized = item.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) {
      throw Object.assign(new Error(`Invalid relative file path: ${item}`), { status: 400, code: 'invalid_files' });
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      cleaned.push(normalized);
    }
  }
  return cleaned;
}

export function createWorktreeHandlers(deps) {
  async function diff(id, options = /** @type {Record<string, any>} */ ({})) {
    let target;
    try { target = worktreeRun(id, deps); }
    catch (error) { return errorResult(error.status || 500, error.code || 'worktree_unavailable', error.message, id); }
    try {
      const singleFile = typeof options?.file === 'string' && options.file.trim() ? options.file.trim() : null;
      const requestedFiles = singleFile ? normalizeRequestedFiles([singleFile]) : normalizeRequestedFiles(options?.files);
      const maxPatchBytes = Number.isFinite(Number(options?.maxPatchBytes)) && Number(options.maxPatchBytes) > 0
        ? Math.min(MAX_DIFF_BYTES, Math.floor(Number(options.maxPatchBytes)))
        : (singleFile ? MAX_SINGLE_FILE_PATCH_BYTES : MAX_FILE_PATCH_BYTES);
      const offset = Number.isInteger(Number(options?.offset)) && Number(options.offset) >= 0 ? Number(options.offset) : 0;
      const limit = Number.isInteger(Number(options?.limit)) && Number(options.limit) > 0
        ? Math.min(MAX_FILES, Number(options.limit))
        : MAX_FILES;

      const preview = requestedFiles
        ? deps.diffShareWorktree(target.worktree, target.source, deps.env, { files: requestedFiles, baseOid: target.run.worktree_base_oid })
        : deps.diffShareWorktree(target.worktree, target.source, deps.env);

      const trackedEntries = parseStructuredDiff(preview.diff || '', { maxPatchBytes });
      const trackedSet = new Set(trackedEntries.map((entry) => entry.path));
      const untrackedList = Array.isArray(preview.untracked_files) ? preview.untracked_files : [];
      const untrackedOnly = untrackedList.filter((file) => !trackedSet.has(file));

      let untrackedEntries = [];
      if (untrackedOnly.length && options?.includeUntrackedPatches !== false) {
        try {
          const diffUntracked = deps.diffUntrackedFiles ?? diffUntrackedFiles;
          const untrackedPatch = preview.untracked_diff ?? diffUntracked(target.worktree, untrackedOnly.slice(0, MAX_FILES), deps.env);
          untrackedEntries = parseStructuredDiff(untrackedPatch, { maxPatchBytes }).map((entry) => ({
            ...entry,
            status: 'untracked',
          }));
        } catch {
          untrackedEntries = [];
        }
      }
      const untrackedByPath = new Map(untrackedEntries.map((entry) => [entry.path, entry]));
      const fallbackUntrackedEntries = untrackedOnly.map((file) => untrackedByPath.get(file) || ({
        path: file,
        status: 'untracked',
        added: 0,
        removed: 0,
        binary: false,
        bytes: 0,
        truncated: false,
        patch: '',
      }));

      const allFileDiffs = [...trackedEntries, ...fallbackUntrackedEntries];
      const pageFileDiffs = allFileDiffs.slice(offset, offset + limit);
      const files = allFileDiffs.map((entry) => entry.path).slice(0, MAX_FILES);
      const totalAdded = allFileDiffs.reduce((sum, entry) => sum + entry.added, 0);
      const totalRemoved = allFileDiffs.reduce((sum, entry) => sum + entry.removed, 0);

      return {
        status: 200,
        body: {
          ok: true,
          run_id: id,
          worktree: target.worktree,
          diff: bounded(preview.diff),
          stat: bounded(preview.stat || ''),
          files,
          untracked_files: untrackedList.slice(0, MAX_FILES),
          file_diffs: pageFileDiffs,
          total_files: allFileDiffs.length,
          offset,
          limit,
          has_more: offset + pageFileDiffs.length < allFileDiffs.length,
          summary: {
            files_changed: allFileDiffs.length,
            added: totalAdded,
            removed: totalRemoved,
            untracked: untrackedList.length,
            commits_ahead: Number(preview.commits_ahead || 0),
          },
          ...(preview.base_oid ? { base_oid: preview.base_oid } : {}),
          ...(preview.head_oid ? { head_oid: preview.head_oid } : {}),
          ...(preview.commits_ahead !== undefined ? { commits_ahead: preview.commits_ahead } : {}),
          truncated: Buffer.byteLength(preview.diff || '') > MAX_DIFF_BYTES,
        },
      };
    } catch (error) {
      return errorResult(error.status || 500, error.code || 'diff_failed', error.message, id);
    }
  }

  async function apply(id, body = /** @type {Record<string, any>} */ ({})) {
    let target;
    try { target = worktreeRun(id, deps); }
    catch (error) { return errorResult(error.status || 500, error.code || 'worktree_unavailable', error.message, id); }
    let selectedFiles;
    try { selectedFiles = normalizeRequestedFiles(body?.files); }
    catch (error) { return errorResult(error.status || 400, error.code || 'invalid_files', error.message, id); }

    const exportBranch = typeof body?.exportBranch === 'string' && body.exportBranch.trim()
      ? body.exportBranch.trim()
      : null;
    const threeWay = body?.threeWay === true;
    const includeUntracked = body?.includeUntracked !== false;

    try {
      let disjointDirtyFiles = [];
      if (!exportBranch) {
        const dirtyCheck = inspectSourceDirtyPaths(target.source, deps.env);
        if (!dirtyCheck.ok) return errorResult(409, 'target_unavailable', dirtyCheck.error, id);
        if (dirtyCheck.files.length > 0) {
          const preview = selectedFiles
            ? deps.diffShareWorktree(target.worktree, target.source, deps.env, { files: selectedFiles, baseOid: target.run.worktree_base_oid })
            : deps.diffShareWorktree(target.worktree, target.source, deps.env);
          const touched = new Set(extractDiffPaths(preview.diff || '', includeUntracked ? preview.untracked_files : []));
          const overlapping = dirtyCheck.files.filter((file) => touched.has(file));
          if (overlapping.length > 0) {
            return errorResult(
              409,
              'target_dirty',
              `Target workspace has conflicting uncommitted changes in: ${overlapping.slice(0, 10).join(', ')}. Commit, stash, or exclude those files before applying.`,
              id,
              { conflicting_files: overlapping, dirty_files: dirtyCheck.files },
            );
          }
          disjointDirtyFiles = dirtyCheck.files;
        }
      }

      const result = await deps.applyShareWorktree(target.worktree, target.source, {
        source_kind: 'http_apply', run_id: id, host_conversation_id: target.run.host_conversation_id,
        sessionsDir: deps.sessionsDir, configPath: deps.configPath || target.run.config_path,
        owned_paths: target.run.owned_paths ?? body.owned_paths,
        approval_policy: body.approval_policy, require_approval: body.require_approval === true,
        checkOnly: body?.check === true,
        includeUntracked,
        threeWay,
        files: selectedFiles,
        exportBranch,
        forceBranch: body?.forceBranch === true,
        baseOid: target.run.worktree_base_oid,
        env: deps.env,
      });
      return {
        status: 200,
        body: {
          ok: true,
          run_id: id,
          worktree: target.worktree,
          ...result,
          ...(disjointDirtyFiles.length ? { disjoint_dirty_files: disjointDirtyFiles } : {}),
        },
      };
    } catch (error) {
      const conflict = /conflict|could not be applied|untracked file|already exists/i.test(error.message);
      return errorResult(error.status || (conflict ? 409 : 500), error.code || (conflict ? 'apply_conflict' : 'apply_failed'), error.message, id,
        error.receipt_id ? { receipt_id: error.receipt_id, publish_receipt: error.publish_receipt } : null);
    }
  }

  async function discard(id, body = /** @type {Record<string, any>} */ ({})) {
    let target;
    try { target = worktreeRun(id, deps); }
    catch (error) { return errorResult(error.status || 500, error.code || 'worktree_unavailable', error.message, id); }
    try {
      const discardFn = deps.discardShareWorktree ?? discardShareWorktree;
      const result = discardFn(target.worktree, target.source, {
        allowActive: body?.allowActive === true,
        runHooks: body?.runHooks !== false,
        sessionsDir: deps.sessionsDir,
        env: deps.env,
      });
      return {
        status: 200,
        body: {
          ok: true,
          run_id: id,
          worktree: target.worktree,
          ...result,
        },
      };
    } catch (error) {
      const status = error.status || (/active/i.test(error.message) ? 409 : /outside managed|does not belong/i.test(error.message) ? 403 : 500);
      const code = error.code || (status === 409 ? 'worktree_active' : status === 403 ? 'invalid_worktree' : 'discard_failed');
      return errorResult(status, code, error.message, id);
    }
  }

  return { diff, apply, discard };
}

export async function loadWorktreeHandlers({ sessionsDir, configPath, env = process.env, root, workspaceRoots, workspaceScope } = /** @type {Record<string, any>} */ ({})) {
  const [{ readRun }, worktrees] = await Promise.all([
    import('../../core/runs.mjs'), import('../../core/worktrees.mjs'),
  ]);
  return createWorktreeHandlers({ readRun, sessionsDir, configPath, env, root, workspaceRoots, workspaceScope, ...worktrees });
}
