import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe } from '../magpie_plugin/lib/backend.mjs';
import { resolveNodeExecutable } from './node-executable.mjs';
import { isInterruptedError } from './run-pipeline.mjs';
import { normalizeTerminalRecord, saveRun } from './runs-io.mjs';
import { atomicJson, resolvePath, withinPath } from './state.mjs';
import { deadlineForTimeout } from './timeout.mjs';
import { computeVerifyFailureFingerprint } from './workspace-fingerprint.mjs';
import { checkOwnedPaths, dedupeTouchedPaths } from './worktrees.mjs';

const workerPath = fileURLToPath(new URL('../magpie_plugin/lib/exec-worker.mjs', import.meta.url));
const VERIFY_OUTPUT_BYTES = 4096;

function tailOutput(value) {
  const text = Buffer.from(value || '').subarray(-VERIFY_OUTPUT_BYTES).toString('utf8');
  return text.replace(/[\uD800-\uDBFF]$/u, '');
}

function unquoteToken(token) {
  if (!token) return '';
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    return token.slice(1, -1);
  }
  return token;
}

function detectVenvRootForVerifyCommand(command, cwd, env) {
  const tokens = String(command || '').match(/'[^']*'|"[^"]*"|\S+/g) || [];
  for (const raw of tokens) {
    const token = unquoteToken(raw);
    if (!token || token.includes('=')) continue;
    if (!/(?:^|[\\/])(?:python(?:\d+(?:\.\d+)?)?|pytest)(?:\.exe)?$/i.test(token)) continue;
    if (!token.includes('/') && !token.includes('\\')) {
      if (typeof env?.VIRTUAL_ENV === 'string' && env.VIRTUAL_ENV.trim()) {
        const venvRoot = resolvePath(env.VIRTUAL_ENV.trim());
        if (existsSync(join(venvRoot, 'pyvenv.cfg'))) return venvRoot;
      }
      break;
    }
    const candidate = isAbsolute(token) ? token : (cwd ? resolve(cwd, token) : null);
    if (!candidate) continue;
    const venvRoot = dirname(dirname(candidate));
    if (existsSync(join(venvRoot, 'pyvenv.cfg'))) return venvRoot;
    break;
  }
  return null;
}

function venvIsolatesSystemSitePackages(venvRoot) {
  try {
    const cfg = readFileSync(join(venvRoot, 'pyvenv.cfg'), 'utf8');
    const match = cfg.match(/^\s*include-system-site-packages\s*=\s*(\S+)/im);
    return !match || match[1].toLowerCase() !== 'true';
  } catch {
    return false;
  }
}

export function sanitizeVerifyEnv(command, cwd, env = process.env, { cleanPythonEnv = false } = /** @type {Record<string, any>} */ ({})) {
  const baseEnv = { ...(env || {}) };
  const cmdText = String(command || '');
  const explicitPythonPath = /(?:^|[\s;|&])PYTHONPATH=/.test(cmdText);
  const explicitPythonHome = /(?:^|[\s;|&])PYTHONHOME=/.test(cmdText);
  const venvRoot = detectVenvRootForVerifyCommand(cmdText, cwd, baseEnv);
  const shouldCleanVenv = Boolean(venvRoot && venvIsolatesSystemSitePackages(venvRoot));
  if (!cleanPythonEnv && !shouldCleanVenv) {
    return { env: baseEnv, diagnostics: null };
  }
  const effectiveCwd = cwd ? resolvePath(cwd) : null;
  const strippedPythonPath = [];
  if (typeof baseEnv.PYTHONPATH === 'string' && baseEnv.PYTHONPATH && !explicitPythonPath) {
    if (cleanPythonEnv) {
      strippedPythonPath.push(...baseEnv.PYTHONPATH.split(delimiter).filter(Boolean));
      delete baseEnv.PYTHONPATH;
    } else {
      const kept = [];
      for (const entry of baseEnv.PYTHONPATH.split(delimiter)) {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        const resolved = isAbsolute(trimmed) ? resolvePath(trimmed) : (effectiveCwd ? resolvePath(join(effectiveCwd, trimmed)) : trimmed);
        const insideCwd = Boolean(effectiveCwd && isAbsolute(resolved) && withinPath(resolved, effectiveCwd));
        const insideVenv = Boolean(venvRoot && isAbsolute(resolved) && withinPath(resolved, venvRoot));
        if (insideCwd || insideVenv) kept.push(trimmed);
        else strippedPythonPath.push(trimmed);
      }
      if (kept.length) baseEnv.PYTHONPATH = kept.join(delimiter);
      else delete baseEnv.PYTHONPATH;
    }
  }
  let strippedPythonHome = false;
  if (typeof baseEnv.PYTHONHOME === 'string' && baseEnv.PYTHONHOME && !explicitPythonHome) {
    strippedPythonHome = true;
    delete baseEnv.PYTHONHOME;
  }
  if (cleanPythonEnv && !baseEnv.PYTHONNOUSERSITE) {
    baseEnv.PYTHONNOUSERSITE = '1';
  }
  const diagnostics = (strippedPythonPath.length || strippedPythonHome || cleanPythonEnv)
    ? {
      ...(venvRoot ? { venv_root: venvRoot } : {}),
      ...(cleanPythonEnv ? { clean_python_env: true } : {}),
      ...(strippedPythonPath.length ? { stripped_pythonpath: strippedPythonPath } : {}),
      ...(strippedPythonHome ? { stripped_pythonhome: true } : {}),
    }
    : null;
  return { env: baseEnv, diagnostics };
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

export function verificationSpec(record) {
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

function collectTouchedFiles(record) {
  const cwd = record?.worktree_path || record?.cwd || null;
  const sources = [
    ...(Array.isArray(record?.touched_files) ? record.touched_files : []),
    ...(Array.isArray(record?.progress?.touched_files) ? record.progress.touched_files : []),
    ...(Array.isArray(record?.result?.touched_files) ? record.result.touched_files : []),
  ];
  const hasAnyArray = Array.isArray(record?.touched_files)
    || Array.isArray(record?.progress?.touched_files)
    || Array.isArray(record?.result?.touched_files);
  return hasAnyArray ? dedupeTouchedPaths(sources, { cwd }) : undefined;
}

function mergeAttemptTouchedFiles(prev, next) {
  const cwd = next?.worktree_path || next?.cwd || prev?.worktree_path || prev?.cwd || null;
  const merged = dedupeTouchedPaths([
    ...(Array.isArray(prev?.touched_files) ? prev.touched_files : []),
    ...(Array.isArray(prev?.progress?.touched_files) ? prev.progress.touched_files : []),
    ...(Array.isArray(prev?.result?.touched_files) ? prev.result.touched_files : []),
    ...(Array.isArray(next?.touched_files) ? next.touched_files : []),
    ...(Array.isArray(next?.progress?.touched_files) ? next.progress.touched_files : []),
    ...(Array.isArray(next?.result?.touched_files) ? next.result.touched_files : []),
  ], { cwd });
  if (merged.length) {
    next.touched_files = merged;
    if (next.progress && typeof next.progress === 'object') {
      next.progress = { ...next.progress, touched_files: merged.slice(-200) };
    }
  }
  return next;
}

function markQualityFailure(record, reason, message, {
  state = 'failed',
  verifyStatus = undefined,
  failureStage = undefined,
  repairError = undefined,
} = /** @type {Record<string, any>} */ ({})) {
  record.state = state;
  record.error = message;
  record.error_reason = reason;
  record.quality_gates_complete = true;
  if (verifyStatus) record.verify_status = verifyStatus;
  if (failureStage) record.failure_stage = failureStage;
  if (repairError) record.repair_error = repairError;
  record.finished_at = new Date().toISOString();
  record.progress = { ...record.progress, phase: state, updated_at: record.finished_at };
  return normalizeTerminalRecord(record, { finishedAt: record.finished_at });
}

export function buildRepairFeedback(failure) {
  return [
    'Verification failed. Fix the issue and rerun the check before completing.',
    `Command: ${failure.command}`,
    `Exit: ${failure.exit_code ?? (failure.signal ? `signal:${failure.signal}` : 'error')}`,
    failure.output,
  ].filter(Boolean).join('\n');
}

export function runVerificationCommand(record, { env = process.env, command = verificationSpec(record).command } = /** @type {Record<string, any>} */ ({})) {
  if (!command) return null;
  const cwd = record.worktree_path || record.cwd;
  const { env: effectiveEnv, diagnostics } = sanitizeVerifyEnv(command, cwd, env, {
    cleanPythonEnv: record.clean_python_env === true,
  });
  const result = spawnSync(command, { cwd, env: effectiveEnv, shell: true, encoding: 'utf8',
    timeout: 120_000, maxBuffer: 1024 * 1024, windowsHide: true });
  const output = tailOutput(`${result.stdout || ''}${result.stderr || ''}${result.error?.message || ''}`);
  return {
    command,
    exit_code: result.status,
    signal: result.signal || null,
    output,
    ok: !result.error && result.status === 0,
    ...(diagnostics ? { env_diagnostics: diagnostics } : {}),
  };
}

function buildVerificationSnapshot(current, check) {
  /** @type {Record<string, any>} */
  const next = {
    ...(current.verification || {}),
    status: check.ok ? 'passed' : 'failed',
    command: check.command,
    exit_code: check.exit_code,
    ...(check.signal ? { signal: check.signal } : { signal: null }),
    output: check.output,
    ...(check.env_diagnostics ? { env_diagnostics: check.env_diagnostics } : {}),
  };
  if (check.ok) {
    delete next.failure_fingerprint;
    delete next.early_stop;
    delete next.early_stop_reason;
  }
  return next;
}

function retryVerificationWorker(record, file, failure, env) {
  const packetPath = join(dirname(file), 'worker-packet.json');
  const packet = readJsonSafe(packetPath);
  if (packet?.record?.run_id !== record.run_id || !packet?.args) {
    throw new Error('Verification retry requires the original worker dispatch packet.');
  }
  const feedback = buildRepairFeedback(failure);
  const attempt = record.verify_attempts || 1;
  const attemptQueuedAt = new Date().toISOString();
  const attemptTimeout = record.execution_timeout_sec;
  const queued = {
    ...record,
    state: 'queued',
    queued_at: attemptQueuedAt,
    started_at: null,
    finished_at: null,
    pid: null,
    pid_identity: null,
    runner_pid: null,
    turn_id: null,
    pending_tool_call: null,
    pending_approval: null,
    waiting_since: null,
    progress: { ...record.progress, turn_id: null, phase: 'queued', updated_at: attemptQueuedAt },
    deadline: deadlineForTimeout(attemptTimeout),
    internal_repair_attempt: true,
    quality_gates_complete: false,
  };
  delete queued.error;
  delete queued.error_reason;
  delete queued.failure_stage;
  delete queued.repair_error;
  delete queued.pending_tool_calls;
  delete queued.remote_turn_unconfirmed;
  delete queued.unconfirmed_at;
  delete queued.worker_pid_exited;
  saveRun(file, queued);
  const attemptPacketPath = join(dirname(file), `worker-packet-retry-${attempt}.json`);
  const attemptPacket = {
    ...packet,
    record: queued,
    args: {
      ...packet.args,
      ...(record.session_id ? { session_id: record.session_id } : {}),
      goal: `${packet.args.goal}\n\n${feedback}`,
    },
  };
  atomicJson(attemptPacketPath, attemptPacket);
  const spawnOptions = {
    cwd: process.cwd(),
    env,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    ...(Number.isFinite(attemptTimeout) && attemptTimeout > 0
      ? { timeout: Math.max(1, Math.min(3600, attemptTimeout)) * 1000 }
      : {}),
  };
  let result;
  try {
    result = spawnSync(resolveNodeExecutable({ env }), [workerPath, '--packet', attemptPacketPath], { ...spawnOptions, encoding: 'utf8' });
  } finally {
    rmSync(attemptPacketPath, { force: true });
  }
  const repaired = readJsonSafe(file);
  const childMatches = repaired && repaired.run_id === record.run_id && repaired.queued_at === attemptQueuedAt;
  if (childMatches && repaired.state === 'running' && repaired.progress?.phase === 'verifying'
      && repaired.pid === process.pid && !result.error && result.status === 0) {
    delete repaired.internal_repair_attempt;
    return repaired;
  }
  const stderrTail = tailOutput(result.stderr || result.stdout).trim();
  const childError = childMatches && typeof repaired.error === 'string' && repaired.error.trim()
    ? repaired.error.trim()
    : '';
  const rootCause = childError
    || result.error?.message
    || stderrTail
    || (childMatches ? `Repair turn ended in state '${repaired.state}'.` : 'Verification repair worker exited without saving state.');
  const err = Object.assign(new Error(rootCause, { cause: result.error }), {
    childError: rootCause,
    childState: childMatches ? repaired.state : 'failed',
    childErrorReason: childMatches ? repaired.error_reason : undefined,
    childRecord: childMatches ? repaired : null,
  });
  throw err;
}

function handleRepairError(current, error) {
  const interrupted = error?.childState === 'interrupted' || isInterruptedError(error);
  const causeMsg = String(error?.childError || error?.message || (interrupted ? 'Repair interrupted.' : error || 'unknown repair error')).trim();
  const childRecord = error?.childRecord;
  if (childRecord) mergeAttemptTouchedFiles(current, childRecord);
  const next = {
    ...current,
    ...(childRecord || {}),
    verification: current.verification,
    verify_attempts: current.verify_attempts,
    ...(error?.remoteTurnUnconfirmed ? { remote_turn_unconfirmed: true, unconfirmed_at: new Date().toISOString() } : {}),
  };
  delete next.internal_repair_attempt;
  return markQualityFailure(
    next,
    error?.childErrorReason || (interrupted ? 'verify_interrupted' : 'verify_failed'),
    `Verification repair turn failed: ${causeMsg}`,
    {
      state: interrupted ? 'interrupted' : 'failed',
      verifyStatus: interrupted ? 'cancelled' : 'failed',
      failureStage: 'verification_repair',
      repairError: causeMsg,
    },
  );
}

function finalizeOwnedPathsGate(current, env) {
  if (Array.isArray(current.owned_paths) && current.owned_paths.length) {
    let owned;
    const touchedFiles = collectTouchedFiles(current);
    const workspaceMode = current.workspace_mode || current.workspace || (current.worktree_path ? 'share' : 'inherit');
    const ownedOpts = {
      baseline: current.owned_paths_baseline,
      ...(touchedFiles ? { touchedFiles } : {}),
      workspaceMode,
    };
    try {
      owned = checkOwnedPaths(current.worktree_path || current.cwd, current.owned_paths, current.owned_base_ref, env, ownedOpts);
    } catch (error) {
      return markQualityFailure(current, 'owned_paths_violation', `Owned-path check failed: ${error.message}`, {
        failureStage: 'owned_paths',
      });
    }
    if (!owned.ok) {
      current.owned_paths_result = owned;
      return markQualityFailure(current, 'owned_paths_violation', `Owned-path violation: ${owned.violations.join(', ')}`, {
        failureStage: 'owned_paths',
      });
    }
  }
  current.state = 'finished';
  current.quality_gates_complete = true;
  current.finished_at = new Date().toISOString();
  current.progress = { ...current.progress, phase: 'finished', updated_at: current.finished_at };
  delete current.internal_repair_attempt;
  return normalizeTerminalRecord(current, { finishedAt: current.finished_at });
}

function evaluateVerifyFailureFingerprint(current, check, prevFailureFp, env) {
  const fp = computeVerifyFailureFingerprint({
    command: check.command,
    cwd: current.worktree_path || current.cwd,
    exitCode: check.exit_code,
    signal: check.signal,
    output: check.output,
    env,
  });
  if (fp.fingerprint) {
    current.verify_failure_fingerprint = fp.fingerprint;
    current.verification = { ...current.verification, failure_fingerprint: fp.fingerprint };
  }
  const repeated = Boolean(
    fp.workspace_fingerprint !== null
    && fp.fingerprint
    && prevFailureFp
    && fp.fingerprint === prevFailureFp,
  );
  return { fp, repeated };
}

function stopOnRepeatedVerifyFailure(current, check, attempts, fingerprint) {
  current.early_stop = true;
  current.early_stop_reason = 'repeated_verify_failure';
  current.verify_failure_fingerprint = fingerprint;
  current.verification = {
    ...current.verification,
    early_stop: true,
    early_stop_reason: 'repeated_verify_failure',
    failure_fingerprint: fingerprint,
  };
  return markQualityFailure(current, 'verify_failed',
    `Verification stopped early after ${attempts} attempt(s) (repeated identical failure): ${check.command}\n${check.output}`.trim(), {
      verifyStatus: 'failed',
      failureStage: 'verification',
    });
}

export function finalizeQualityGates(record, { env = process.env, file, retryTurn = retryVerificationWorker } = /** @type {Record<string, any>} */ ({})) {
  const spec = verificationSpec(record);
  let current = record;
  if (spec.auto && !spec.command) {
    current.verify_status = 'skipped_no_runner';
  } else if (spec.command) {
    /** @type {string | null} */
    let prevFailureFp = null;
    for (;;) {
      const check = runVerificationCommand(current, { env, command: spec.command });
      const attempts = (current.verify_attempts || 0) + 1;
      current.verify_attempts = attempts;
      current.verification = buildVerificationSnapshot(current, check);
      if (check.ok) {
        current.verify_status = 'passed';
        delete current.verify_failure_fingerprint;
        delete current.early_stop;
        delete current.early_stop_reason;
        break;
      }
      const { fp, repeated } = evaluateVerifyFailureFingerprint(current, check, prevFailureFp, env);
      if (repeated && attempts <= spec.retries) {
        return stopOnRepeatedVerifyFailure(current, check, attempts, fp.fingerprint);
      }
      prevFailureFp = fp.fingerprint;
      current.verify_status = attempts > spec.retries ? 'failed' : 'retrying';
      if (attempts > spec.retries) {
        return markQualityFailure(current, 'verify_failed',
          `Verification failed after ${attempts} attempt(s): ${check.command}\n${check.output}`.trim(), {
            verifyStatus: 'failed',
            failureStage: 'verification',
          });
      }
      try {
        const repaired = retryTurn(current, file, check, env);
        current = mergeAttemptTouchedFiles(current, {
          ...repaired,
          verify_attempts: current.verify_attempts,
          verification: current.verification,
          verify_status: current.verify_status,
        });
      } catch (error) {
        return handleRepairError(current, error);
      }
    }
  }
  return finalizeOwnedPathsGate(current, env);
}

export async function finalizeQualityGatesAsync(record, {
  env = process.env,
  file,
  retryTurn,
  onProgress,
} = /** @type {Record<string, any>} */ ({})) {
  const spec = verificationSpec(record);
  let current = record;
  if (spec.auto && !spec.command) {
    current.verify_status = 'skipped_no_runner';
  } else if (spec.command) {
    /** @type {string | null} */
    let prevFailureFp = null;
    for (;;) {
      current.verify_status = 'running';
      onProgress?.(current, 'verifying');
      const check = runVerificationCommand(current, { env, command: spec.command });
      const attempts = (current.verify_attempts || 0) + 1;
      current.verify_attempts = attempts;
      current.verification = buildVerificationSnapshot(current, check);
      if (check.ok) {
        current.verify_status = 'passed';
        delete current.verify_failure_fingerprint;
        delete current.early_stop;
        delete current.early_stop_reason;
        break;
      }
      const { fp, repeated } = evaluateVerifyFailureFingerprint(current, check, prevFailureFp, env);
      if (repeated && attempts <= spec.retries) {
        return stopOnRepeatedVerifyFailure(current, check, attempts, fp.fingerprint);
      }
      prevFailureFp = fp.fingerprint;
      current.verify_status = attempts > spec.retries ? 'failed' : 'retrying';
      if (attempts > spec.retries) {
        return markQualityFailure(current, 'verify_failed',
          `Verification failed after ${attempts} attempt(s): ${check.command}\n${check.output}`.trim(), {
            verifyStatus: 'failed',
            failureStage: 'verification',
          });
      }
      onProgress?.(current, 'retrying');
      try {
        const repaired = await (retryTurn
          ? retryTurn(current, file, check, env)
          : retryVerificationWorker(current, file, check, env));
        current = mergeAttemptTouchedFiles(current, {
          ...repaired,
          verify_attempts: current.verify_attempts,
          verification: current.verification,
          verify_status: current.verify_status,
        });
      } catch (error) {
        return handleRepairError(current, error);
      }
    }
  }
  return finalizeOwnedPathsGate(current, env);
}

export function removeVerificationPacket(file) {
  rmSync(join(dirname(file), 'worker-packet.json'), { force: true });
}
