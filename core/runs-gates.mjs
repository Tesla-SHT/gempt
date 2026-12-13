import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe } from '../magpie_plugin/lib/backend.mjs';
import { resolveNodeExecutable } from './node-executable.mjs';
import { atomicJson } from './state.mjs';
import { checkOwnedPaths } from './worktrees.mjs';

const workerPath = fileURLToPath(new URL('../magpie_plugin/lib/exec-worker.mjs', import.meta.url));
const VERIFY_OUTPUT_BYTES = 4096;

function tailOutput(value) {
  const text = Buffer.from(value || '').subarray(-VERIFY_OUTPUT_BYTES).toString('utf8');
  return text.replace(/[\uD800-\uDBFF]$/u, '');
}

export function inferVerifyCommand(cwd) {
  if (!cwd || typeof cwd !== 'string') return null;
  const pkg = readJsonSafe(join(cwd, 'package.json'));
  const npmTest = typeof pkg?.scripts?.test === 'string' ? pkg.scripts.test.trim() : '';
  if (npmTest && !/no test specified/i.test(npmTest)) return 'npm test';
  if (existsSync(join(cwd, 'pytest.ini')) || existsSync(join(cwd, 'conftest.py'))) return 'pytest';
  if (existsSync(join(cwd, 'pyproject.toml'))) {
    try {
      const py = readFileSync(join(cwd, 'pyproject.toml'), 'utf8');
      if (/\[tool\.pytest|\bpytest\b/i.test(py)) return 'pytest';
    } catch { /* ignore */ }
  }
  if (existsSync(join(cwd, 'Cargo.toml'))) return 'cargo test';
  if (existsSync(join(cwd, 'go.mod'))) return 'go test ./...';
  return null;
}

function verificationSpec(record) {
  const raw = typeof record.verify_cmd === 'string' ? record.verify_cmd.trim() : '';
  const auto = raw.toLowerCase() === 'auto';
  const command = auto ? (inferVerifyCommand(record.worktree_path || record.cwd) || '') : raw;
  const requested = Number(record.max_verify_retries ?? 1);
  return { command, auto, retries: Number.isInteger(requested) ? Math.max(0, Math.min(10, requested)) : 1 };
}

export function hasQualityGates(record) {
  const spec = verificationSpec(record);
  return Boolean(spec.command || spec.auto || (Array.isArray(record.owned_paths) && record.owned_paths.length));
}

function markQualityFailure(record, reason, message) {
  record.state = 'failed';
  record.error = message;
  record.error_reason = reason;
  record.finished_at = new Date().toISOString();
  record.waiting_since = record.pending_tool_call = null;
  delete record.pending_tool_calls;
  record.progress = { ...record.progress, phase: 'failed', updated_at: record.finished_at };
  return record;
}

export function runVerificationCommand(record, { env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const { command } = verificationSpec(record);
  if (!command) return null;
  const result = spawnSync(command, { cwd: record.worktree_path || record.cwd, env, shell: true, encoding: 'utf8',
    timeout: 120_000, maxBuffer: 1024 * 1024, windowsHide: true });
  const output = tailOutput(`${result.stdout || ''}${result.stderr || ''}${result.error?.message || ''}`);
  return { command, exit_code: result.status, signal: result.signal || null, output, ok: result.status === 0 };
}

function retryVerificationWorker(record, file, failure, env) {
  const packetPath = join(dirname(file), 'worker-packet.json');
  const packet = readJsonSafe(packetPath);
  if (!packet || packet.record.run_id !== record.run_id) {
    throw new Error('Verification retry requires the original worker dispatch packet.');
  }
  const feedback = ['Verification failed. Fix the issue and rerun the check before completing.',
    `Command: ${failure.command}`, `Exit: ${failure.exit_code ?? 'signal'}`, failure.output].join('\n');
  const queued = { ...record, state: 'queued', quality_gates_complete: true, finished_at: null };
  delete queued.error;
  delete queued.error_reason;
  atomicJson(file, queued);
  packet.record = queued;
  packet.args = {
    ...packet.args,
    ...(record.session_id ? { session_id: record.session_id } : {}),
    goal: `${packet.args.goal}\n\n${feedback}`,
  };
  atomicJson(packetPath, packet);
  const result = spawnSync(resolveNodeExecutable({ env }), [workerPath, '--packet', packetPath], {
    cwd: process.cwd(), env, encoding: 'utf8', maxBuffer: 1024 * 1024, windowsHide: true,
    timeout: Math.max(1, Math.min(3600, record.execution_timeout_sec || 120)) * 1000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Verification repair turn failed: ${tailOutput(result.stderr || result.stdout)}`);
  const repaired = readJsonSafe(file);
  if (!repaired || repaired.run_id !== record.run_id || repaired.state !== 'finished') {
    throw new Error('Verification repair turn did not finish successfully.');
  }
  return repaired;
}

export function finalizeQualityGates(record, { env = process.env, file, retryTurn = retryVerificationWorker } = /** @type {Record<string, any>} */ ({})) {
  const spec = verificationSpec(record);
  let current = record;
  if (spec.auto && !spec.command) {
    current.verify_status = 'skipped_no_runner';
  } else if (spec.command) {
    for (;;) {
      const check = runVerificationCommand(current, { env });
      const attempts = (current.verify_attempts || 0) + 1;
      current.verify_attempts = attempts;
      current.verification = { ...(current.verification || {}), status: check.ok ? 'passed' : 'failed',
        command: check.command, exit_code: check.exit_code, output: check.output };
      if (check.ok) {
        current.verify_status = 'passed';
        break;
      }
      current.verify_status = attempts > spec.retries ? 'failed' : 'retrying';
      if (attempts > spec.retries) {
        return markQualityFailure(current, 'verify_failed',
          `Verification failed after ${attempts} attempt(s): ${check.command}\n${check.output}`.trim());
      }
      try { current = retryTurn(current, file, check, env); }
      catch (error) {
        return markQualityFailure(current, 'verify_failed', `Verification repair turn failed: ${error.message}`);
      }
    }
  }
  if (Array.isArray(current.owned_paths) && current.owned_paths.length) {
    let owned;
    const touchedFiles = Array.isArray(current.touched_files)
      ? current.touched_files
      : (Array.isArray(current.progress?.touched_files)
        ? current.progress.touched_files
        : (Array.isArray(current.result?.touched_files) ? current.result.touched_files : undefined));
    const workspaceMode = current.workspace_mode || current.workspace || (current.worktree_path ? 'share' : 'inherit');
    const ownedOpts = {
      baseline: current.owned_paths_baseline,
      ...(touchedFiles ? { touchedFiles } : {}),
      workspaceMode,
    };
    try {
      owned = checkOwnedPaths(current.worktree_path || current.cwd, current.owned_paths, current.owned_base_ref, env, ownedOpts);
    } catch (error) {
      return markQualityFailure(current, 'owned_paths_violation', `Owned-path check failed: ${error.message}`);
    }
    if (!owned.ok) {
      current.owned_paths_result = owned;
      return markQualityFailure(current, 'owned_paths_violation', `Owned-path violation: ${owned.violations.join(', ')}`);
    }
  }
  current.state = 'finished';
  current.quality_gates_complete = true;
  current.finished_at = new Date().toISOString();
  current.progress = { ...current.progress, phase: 'finished', updated_at: current.finished_at };
  delete current.error;
  return current;
}

export function removeVerificationPacket(file) {
  rmSync(join(dirname(file), 'worker-packet.json'), { force: true });
}
