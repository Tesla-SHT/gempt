import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_GIT_TIMEOUT_MS = 5000;
const MAX_GIT_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_INLINE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 5000;
const MAX_UNTRACKED_TOTAL_BYTES = 64 * 1024 * 1024;
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;

function runGitRaw(cwd, args, { env = process.env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, deadlineMs = null } = /** @type {Record<string, any>} */ ({})) {
  const effectiveTimeout = deadlineMs !== null
    ? Math.min(timeoutMs, Math.floor(deadlineMs - Date.now()))
    : timeoutMs;
  if (effectiveTimeout <= 0) return null;
  const cleanEnv = Object.fromEntries(Object.entries(env || process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env: cleanEnv,
    encoding: 'buffer',
    timeout: effectiveTimeout,
    maxBuffer: MAX_GIT_BUFFER_BYTES,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.signal) return null;
  return {
    status: result.status,
    stdout: result.stdout ? Buffer.from(result.stdout) : Buffer.alloc(0),
    stderr: result.stderr ? Buffer.from(result.stderr) : Buffer.alloc(0),
  };
}

function updateChunk(hash, label, buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf ?? ''), 'utf8');
  hash.update(label, 'utf8');
  hash.update('\0', 'utf8');
  hash.update(String(data.length), 'utf8');
  hash.update('\0', 'utf8');
  hash.update(data);
  hash.update('\0', 'utf8');
}

/**
 * Compute a deterministic SHA-256 fingerprint of staged + unstaged + untracked
 * git workspace state. Returns `null` safely if `cwd` is not a git repo or
 * cannot be inspected, so callers skip anti-stall early-stop instead of false-triggering.
 */
export function computeWorkspaceFingerprint(cwd, { env = process.env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = /** @type {Record<string, any>} */ ({})) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const budgetMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_GIT_TIMEOUT_MS;
  const deadlineMs = Date.now() + budgetMs;
  const gitOpts = { env, timeoutMs: budgetMs, deadlineMs };

  const topRes = runGitRaw(cwd, ['rev-parse', '--show-toplevel'], gitOpts);
  if (!topRes || topRes.status !== 0) return null;
  const repoRoot = topRes.stdout.toString('utf8').trim();
  if (!repoRoot) return null;

  const headRes = runGitRaw(repoRoot, ['rev-parse', '--verify', 'HEAD'], gitOpts);
  if (!headRes) return null;
  const headRef = headRes.status === 0 ? headRes.stdout.toString('utf8').trim() : 'UNBORN_HEAD';

  const statusRes = runGitRaw(repoRoot, ['status', '--porcelain=v1', '-z', '-uall'], gitOpts);
  if (!statusRes || statusRes.status !== 0) return null;

  const stagedRes = runGitRaw(repoRoot, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary'], gitOpts);
  if (!stagedRes || stagedRes.status !== 0) return null;

  const unstagedRes = runGitRaw(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--binary'], gitOpts);
  if (!unstagedRes || unstagedRes.status !== 0) return null;

  const untrackedRes = runGitRaw(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'], gitOpts);
  if (!untrackedRes || untrackedRes.status !== 0) return null;

  const untrackedPaths = untrackedRes.stdout
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .sort();
  if (untrackedPaths.length > MAX_UNTRACKED_FILES) return null;

  const hash = createHash('sha256');
  updateChunk(hash, 'v1', 'workspace-fingerprint');
  updateChunk(hash, 'head', headRef);
  updateChunk(hash, 'status', statusRes.stdout);
  updateChunk(hash, 'staged', stagedRes.stdout);
  updateChunk(hash, 'unstaged', unstagedRes.stdout);

  let totalUntrackedBytes = 0;
  for (const relPath of untrackedPaths) {
    if (Date.now() >= deadlineMs) return null;
    const absPath = join(repoRoot, relPath);
    let stat;
    try {
      stat = lstatSync(absPath);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) {
      let target;
      try {
        target = readlinkSync(absPath, 'utf8');
      } catch {
        return null;
      }
      updateChunk(hash, `untracked:symlink:${relPath}`, target);
    } else if (stat.isFile()) {
      totalUntrackedBytes += stat.size;
      if (totalUntrackedBytes > MAX_UNTRACKED_TOTAL_BYTES) return null;
      if (stat.size <= MAX_INLINE_FILE_BYTES) {
        let content;
        try {
          content = readFileSync(absPath);
        } catch {
          return null;
        }
        updateChunk(hash, `untracked:file:${relPath}`, content);
      } else {
        const blobRes = runGitRaw(repoRoot, ['hash-object', '--', absPath], gitOpts);
        if (!blobRes || blobRes.status !== 0) return null;
        updateChunk(hash, `untracked:blob:${relPath}:${stat.size}`, blobRes.stdout.toString('utf8').trim());
      }
    } else {
      updateChunk(hash, `untracked:other:${relPath}`, `${stat.mode}:${stat.size}`);
    }
  }

  return hash.digest('hex');
}

export function normalizeVerifyCommand(command) {
  return String(command || '').trim().replace(/\s+/g, ' ');
}

/**
 * Strip volatile timestamps, PIDs, temp paths, UUIDs, hex pointers, and durations
 * so repeated identical verification failures hash identically while genuine error
 * changes produce distinct hashes.
 */
export function normalizeVerifyErrorTail(output) {
  let text = String(output || '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n?/g, '\n');

  // ISO-8601 timestamps and wall-clock times
  text = text.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<TS>');
  text = text.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<TIME>');

  // UUIDs and temp directory paths
  text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>');
  text = text.replace(/(?:\/tmp|\/var\/folders|\/private\/tmp|\/private\/var\/folders)\/[^\s:'"`)\]]+/gi, '<TMP_PATH>');
  text = text.replace(/[A-Za-z]:\\Users\\[^\\\s]+\\AppData\\Local\\Temp\\[^\s:'"`)\]]+/gi, '<TMP_PATH>');

  // PIDs and bracketed process/worker IDs
  text = text.replace(/\b(?:pid|ppid|process(?:_id)?)\s*[:= ]\s*\d+\b/gi, '<PID>');

  // Durations like 123ms, 1.23s, 0.45 sec, duration_ms: 123
  text = text.replace(/\b(?:duration_ms|elapsed_ms|time_ms)\s*[:=]\s*\d+(?:\.\d+)?\b/gi, '<DURATION>');
  text = text.replace(/\b\d+(?:\.\d+)?\s*(?:ms|msec|msecs|s|sec|secs|seconds?)\b/gi, '<DURATION>');

  // Memory addresses
  text = text.replace(/\b0x[0-9a-f]{6,16}\b/gi, '<ADDR>');

  return text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(-2048);
}

export function classifyVerifyExitCategory(exitCode, signal) {
  if (signal) return `signal:${String(signal).trim().toUpperCase()}`;
  if (Number.isInteger(exitCode)) return `exit:${exitCode}`;
  return 'error:unknown';
}

export function computeVerifyFailureFingerprint({
  command = '',
  cwd = null,
  exitCode = null,
  signal = null,
  output = '',
  env = process.env,
  workspaceFingerprint = undefined,
} = /** @type {Record<string, any>} */ ({})) {
  const wsFp = workspaceFingerprint === undefined
    ? computeWorkspaceFingerprint(cwd, { env })
    : (typeof workspaceFingerprint === 'string' && workspaceFingerprint.trim() ? workspaceFingerprint.trim() : null);
  const normalizedCommand = normalizeVerifyCommand(command);
  const exitCategory = classifyVerifyExitCategory(exitCode, signal);
  const normalizedTail = normalizeVerifyErrorTail(output);
  const normalizedErrorTailHash = createHash('sha256').update(normalizedTail, 'utf8').digest('hex');

  if (!wsFp) {
    return {
      fingerprint: null,
      workspace_fingerprint: null,
      normalized_command: normalizedCommand,
      exit_category: exitCategory,
      normalized_error_tail_hash: normalizedErrorTailHash,
    };
  }

  const fingerprint = createHash('sha256')
    .update(`${normalizedCommand}\0${wsFp}\0${exitCategory}\0${normalizedErrorTailHash}`, 'utf8')
    .digest('hex');

  return {
    fingerprint,
    workspace_fingerprint: wsFp,
    normalized_command: normalizedCommand,
    exit_category: exitCategory,
    normalized_error_tail_hash: normalizedErrorTailHash,
  };
}
