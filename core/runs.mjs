import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { launchDetached, pidAlive } from '../magpie_plugin/lib/app-server-process.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { normalizeTitle, readJsonSafe, resolveConfigPath, resolveSessionsDir } from '../magpie_plugin/lib/backend.mjs';
import { checkWorkSplitDispatch, getWorkSplit, getExecutionConfig, getExecSandboxConfig, getMcpEffort, hasRuntimeConfig, hookStatePath, policySnapshot, resolveEffectiveConfig, sessionPolicyHost, VALID_SANDBOXES, workSplitBypass } from './config.mjs';
import { turnFreshControl, turnQuotas } from './host-fresh.mjs';
import { deadlineForTimeout } from './timeout.mjs';
import { resolveExecTimeoutSec, validateExecTimeoutSec } from '../magpie_plugin/lib/routing.mjs';
import { resolveNodeExecutable } from './node-executable.mjs';
import { readHostContext } from './host-context.mjs';
import { atomicJson, isValidSessionId, resolvePath, validateSessionId, withLock, withLockSync, withinPath } from './state.mjs';
import { checkOwnedPaths, ensureShareWorktree, recordInWorkspace, recordSourceCwd, resolveExternalWorktreeSourceCwd, samePath } from './worktrees.mjs';

import { saveRun, turnEvidence, visitJournal } from './run-journal.mjs';
import { cacheHitRatio, normalizeUsage } from './token-usage.mjs';
import { getRunner, nativeSessionId, runtimeCapabilities } from './runners/registry.mjs';
import { recordRunOutcome } from './run-pipeline.mjs';
import { terminateProcessTree } from './runners/detect.mjs';
import { getWorker, retireChildWorkers, resolveImplicitSwarmId, setSwarmTitle, soloWorkerName, upsertWorker, upsertRunLineage } from './swarm-bus.mjs';

const threadOf = (r) => r.codex_thread_id || r.thread_id || r.progress?.thread_id;
const turnOf = (r) => r.turn_id || r.progress?.turn_id;
const cliOf = (r) => String(r.cli || 'codex').trim().toLowerCase() || 'codex';
const serverOf = (r) => r.server_url || r.runner_meta?.server_url;
const terminalTurn = (turn) => ['completed', 'failed', 'interrupted'].includes(turn?.status);

export const ACTIVE_STATES = new Set(['queued', 'running', 'waiting_gemini']);
export { EXEC_TIMEOUT_MIN_SEC, EXEC_TIMEOUT_MAX_SEC, validateExecTimeoutSec } from '../magpie_plugin/lib/routing.mjs';
export const UNCONFIRMED_HOLD_MS = 30 * 60 * 1000;
const STARTUP_GRACE_MS = 60_000;
const WARM_SESSION_TTL_MS = 5 * 60_000;
const WARM_SESSION_CONTEXT_LIMIT = 120_000;
const RECEIPT_BYTES = 6144;
const pending = (state) => state === 'queued' || state === 'running';
const workerPath = fileURLToPath(new URL('../magpie_plugin/lib/exec-worker.mjs', import.meta.url));
const waitPath = fileURLToPath(new URL('./wait.mjs', import.meta.url));
const now = () => Date.now() / 1000;
const readRetry = new Int32Array(new SharedArrayBuffer(4));
const runError = (message, status, cause) => Object.assign(new Error(message, { cause }), { status });
const VERIFY_OUTPUT_BYTES = 4096;

function tailOutput(value) {
  const text = Buffer.from(value || '').subarray(-VERIFY_OUTPUT_BYTES).toString('utf8');
  return text.replace(/[\uD800-\uDBFF]$/u, '');
}

function verificationSpec(record) {
  const command = typeof record.verify_cmd === 'string' ? record.verify_cmd.trim() : '';
  const requested = Number(record.max_verify_retries ?? 1);
  return { command, retries: Number.isInteger(requested) ? Math.max(0, Math.min(10, requested)) : 1 };
}

function hasQualityGates(record) {
  return Boolean(verificationSpec(record).command || (Array.isArray(record.owned_paths) && record.owned_paths.length));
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

export function runVerificationCommand(record, { env = process.env } = {}) {
  const { command } = verificationSpec(record);
  if (!command) return null;
  const result = spawnSync(command, { cwd: record.cwd, env, shell: true, encoding: 'utf8',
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
  packet.record = { ...record, quality_gates_complete: true };
  packet.args = { ...packet.args, goal: `${packet.args.goal}\n\n${feedback}` };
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

export function finalizeQualityGates(record, { env = process.env, file, retryTurn = retryVerificationWorker } = {}) {
  const spec = verificationSpec(record);
  let current = record;
  if (spec.command) {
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
    try {
      owned = checkOwnedPaths(current.worktree_path || current.cwd, current.owned_paths, current.owned_base_ref, env);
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

async function releaseInspectReservation(path, id) {
  await withLock(`${path}.node.lock`, () => {
    const state = readJsonSafe(path);
    if (state?.assist_dispatch?.run_ids?.includes(id)) {
      state.assist_dispatch.run_ids = state.assist_dispatch.run_ids.filter(runId => runId !== id);
      atomicJson(path, state);
    }
  });
}

export function runnerCanReconcile(record) {
  const runner = getRunner(cliOf(record));
  if (!runner?.capabilities.reconcile || record.runtime_capabilities?.reconcile === false) return false;
  return runner.canReconcile?.(record)
    ?? Boolean(record.runner_session_id && (runner.id !== 'opencode' || serverOf(record)));
}

function journalEvidence(record, directory) {
  const turnId = turnOf(record);
  return turnId ? turnEvidence(join(directory, 'events.jsonl'), threadOf(record), turnId) : {};
}

function recoverPartialEvidence(record, sessionsDir) {
  const existing = record.progress?.partial_evidence;
  if (existing && Buffer.byteLength(JSON.stringify(existing)) <= 2048) return existing;
  const commands = [], messages = [];
  let fd;
  try {
    fd = openSync(join(runDirectory(record.run_id, sessionsDir), 'events.jsonl'), 'r');
    visitJournal(fd, fstatSync(fd).size, 0, ({ method, params }) => {
      if (method === 'item/completed' && params?.item?.type === 'commandExecution'
          && ['completed', 'failed'].includes(params.item.status)) {
        commands.push({ command: fitString(params.item.command, 160),
          ...(Number.isInteger(params.item.exitCode) ? { exit_code: params.item.exitCode } : {}),
          output_excerpt: fitString(params.item.aggregatedOutput || params.item.output, 300, true) });
      }
      if (method === 'item/completed' && params?.item?.type === 'agentMessage' && params.item.text?.trim()) {
        messages.push(params.item.text);
      }
    });
  } catch (error) {
    if (!['ENOENT', 'EACCES'].includes(error.code)) throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const evidence = {};
  const lastMessage = messages.at(-1) || (typeof record.progress?.last_message === 'string' ? record.progress.last_message : '');
  if (lastMessage) evidence.last_message = fitString(lastMessage, 300);
  const touched = [...new Set((record.progress?.touched_files || record.result?.touched_files || [])
    .filter(file => typeof file === 'string' && file))].slice(0, 8);
  if (touched.length) evidence.touched_files = touched.map(file => fitString(file, 120));
  if (commands.length) evidence.recent_commands = commands.slice(-5);
  while (Object.keys(evidence).length && Buffer.byteLength(JSON.stringify(evidence)) > 2048) {
    const withOutput = evidence.recent_commands?.filter(command => command.output_excerpt);
    const longest = withOutput?.sort((left, right) => right.output_excerpt.length - left.output_excerpt.length)[0];
    if (longest) {
      longest.output_excerpt = fitString(longest.output_excerpt, Math.max(0, Math.floor(longest.output_excerpt.length / 2)), true);
      if (!longest.output_excerpt) delete longest.output_excerpt;
    } else if (evidence.last_message) {
      evidence.last_message = fitString(evidence.last_message, Math.max(0, Math.floor(evidence.last_message.length / 2)));
      if (!evidence.last_message) delete evidence.last_message;
    } else if (evidence.recent_commands?.length > 1) {
      evidence.recent_commands.shift();
    } else if (evidence.touched_files?.length > 1) {
      evidence.touched_files.pop();
    } else {
      delete evidence.recent_commands;
      delete evidence.touched_files;
      delete evidence.last_message;
    }
  }
  return Object.keys(evidence).length ? evidence : undefined;
}

function attachPartialEvidence(record, sessionsDir) {
  if (!['failed', 'outcome_unknown'].includes(record.state)) return;
  const evidence = recoverPartialEvidence(record, sessionsDir);
  if (!evidence) return;
  record.progress = { ...record.progress, partial_evidence: evidence };
}

export function isRecentUnconfirmedRun(record, nowMs = Date.now(), modifiedAtMs = null) {
  if (!record?.remote_turn_unconfirmed || ACTIVE_STATES.has(record.state)) return false;
  const deadlineMs = Number.isFinite(record.deadline) ? record.deadline * 1000 : NaN;
  if (Number.isFinite(deadlineMs) && nowMs <= deadlineMs) return true;
  const ts = [record.unconfirmed_at, record.finished_at, record.progress?.updated_at, record.started_at, record.created_at]
    .map((v) => (typeof v === 'string' ? Date.parse(v) : (typeof v === 'number' ? v * (v < 1e12 ? 1000 : 1) : NaN)))
    .find(Number.isFinite) ?? (Number.isFinite(modifiedAtMs) ? modifiedAtMs : deadlineMs);
  if (!Number.isFinite(ts)) return true;
  return nowMs - ts <= UNCONFIRMED_HOLD_MS;
}

export function isRunOccupying(record, nowMs = Date.now(), modifiedAtMs = null) {
  return Boolean(record) && (ACTIVE_STATES.has(record.state) || isRecentUnconfirmedRun(record, nowMs, modifiedAtMs));
}

// Both Console activity and Live must describe the same controls as the control endpoint.
export function runRuntimeSummary(record) {
  const result = record.result || {};
  const cli = record.cli || result.cli || 'codex';
  const runtime = {
    ...result, ...record, cli,
    runtime_capabilities: record.runtime_capabilities ?? result.runtime_capabilities,
  };
  const runner = getRunner(cli);
  const steerReason = controlReason(runtime, runner, 'steer');
  const interruptReason = controlReason(runtime, runner, 'interrupt');
  const stringField = (value, max) => typeof value === 'string' ? value.slice(0, max) || null : null;
  return {
    cli: stringField(cli, 32), can_control: !steerReason, can_steer: !steerReason,
    can_interrupt: !interruptReason || Boolean(record.actor && ACTIVE_STATES.has(record.state)),
    ...(record.root_run_id ? { root_run_id: record.root_run_id, parent_run_id: record.parent_run_id, actor: record.actor, depth: record.depth } : {}),
    control_reason: record.state === 'queued' ? 'waiting_for_turn' : (steerReason && interruptReason),
    native_session_id: stringField(nativeSessionId(runtime), 512),
    codex_thread_id: stringField(runtime.codex_thread_id, 512),
    transport: stringField(runtime.transport, 64),
    requested_effort: stringField(runtime.requested_effort, 32),
    requested_sandbox: stringField(runtime.requested_sandbox, 32),
    applied_effort: stringField(runtime.applied_effort, 32),
    applied_read_only: stringField(runtime.applied_read_only, 32),
    runtime_capabilities: runtimeCapabilities(runtime),
  };
}

export function runBoardTelemetry(record) {
  const implicit = record?.implicit_swarm_worker === true;
  const explicit = Boolean(!implicit && record?.swarm_id && record?.swarm_agent);
  const rawMode = record?.board_tool_mode ?? record?.result?.board_tool_mode;
  const board_tool_mode = !explicit ? 'none'
    : (['dynamic', 'mcp', 'cli', 'none'].includes(rawMode) ? rawMode : 'none');
  const board_capable = explicit && board_tool_mode !== 'none';
  const workerPosts = record?.board_posts_worker ?? record?.result?.board_posts_worker;
  const autoPosts = record?.board_posts_auto ?? record?.result?.board_posts_auto;
  const toolErrors = record?.board_tool_errors ?? record?.result?.board_tool_errors;
  return {
    board_tool_mode,
    board_capable,
    ...(Number.isInteger(workerPosts) ? { board_posts_worker: workerPosts } : {}),
    ...(Number.isInteger(autoPosts) ? { board_posts_auto: autoPosts } : {}),
    ...(Number.isInteger(toolErrors) && toolErrors > 0 ? { board_tool_errors: toolErrors } : {}),
  };
}

export function runDirectory(runId, sessionsDir) {
  if (typeof runId !== 'string' || !/^[a-f0-9]{32}$/.test(runId)) {
    throw runError('Invalid run_id: expected 32 lowercase hexadecimal characters.', 400);
  }
  return join(resolveSessionsDir(sessionsDir), 'runs', runId);
}

export { saveRun };

// Commit final identity before exposing a terminal receipt to waiters or recovery readers.
export function saveCompletedRun(file, record, sessionsDir) {
  delete record.pending_tool_calls;
  if (record.state === 'finished' && hasQualityGates(record) && record.quality_gates_complete !== true) {
    try { Object.assign(record, finalizeQualityGates(record, { file })); }
    finally { rmSync(join(dirname(file), 'worker-packet.json'), { force: true }); }
  }
  const result = record.result;
  const cli = result?.cli || record.cli || (threadOf(record) ? 'codex' : undefined);
  if (['finished', 'failed', 'interrupted'].includes(record.state)) {
    const qualityFailure = ['verify_failed', 'owned_paths_violation'].includes(record.error_reason);
    recordRunOutcome(cli, {
      runId: record.run_id,
      turnId: turnOf(record),
      error: record.state === 'failed' && !qualityFailure ? record.error || new Error('Runner turn failed.') : null,
      interrupted: record.state === 'interrupted',
    });
  }
  upsertRunLineage({ run_id: record.run_id, session_id: record.session_id, swarm_id: record.swarm_id,
    worker_name: record.swarm_agent, cli, model: result?.model || record.model,
    native_session_id: nativeSessionId({ ...record, ...result }),
    fork_mode: result?.fork_mode || record.fork_mode, source_cwd: record.source_cwd || record.cwd,
    worktree_path: record.worktree_path }, { sessionsDir });
  saveRun(file, record);
}

const stateCache = new Map();
const runDirectories = new Map();

function fileVersion(stat) {
  return stat && `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function loadState(path, runId, allowLegacyId) {
  let data;
  for (let attempt = 0; ; attempt++) {
    try {
      data = JSON.parse(readFileSync(path, 'utf8'));
      break;
    } catch (error) {
      if (error.code === 'ENOENT') throw runError(`Run '${runId}' not found.`, 404, error);
      if (attempt === 4 || !(error instanceof SyntaxError || ['EPERM', 'EACCES', 'EBUSY'].includes(error.code))) throw error;
      Atomics.wait(readRetry, 0, 0, 20);
    }
  }
  const storedId = data?.run_id || (allowLegacyId ? runId : undefined);
  if (storedId !== runId || typeof data?.state !== 'string') throw new Error('Run state does not match the requested ID.');
  if (allowLegacyId && !data.run_id) data.run_id = runId;
  return data;
}

function applyTerminal(record, turn, evidence = {}) {
  record.state = turn.status === 'completed' ? 'finished' : turn.status;
  record.finished_at = Number.isFinite(turn.completedAt) ? new Date(turn.completedAt * 1000).toISOString()
    : record.finished_at || new Date().toISOString();
  record.waiting_since = record.pending_tool_call = null;
  delete record.pending_tool_calls;
  record.progress = { ...record.progress, phase: record.state, updated_at: record.finished_at };
  if (record.transport === 'app-server' && evidence.contextTokens !== undefined) {
    record.progress.context_tokens = evidence.contextTokens;
  }
  if (record.state === 'finished') {
    const text = turn.items?.filter((item) => item.type === 'agentMessage').map((item) => item.text).filter(Boolean).join('\n\n')
      || turn.text || evidence.text || record.result?.text || record.progress.last_message || '';
    record.result = { cli: record.cli || 'codex', model: record.model, ...record.result,
      transport: record.transport ?? record.result?.transport,
      applied_effort: record.applied_effort ?? record.result?.applied_effort ?? null,
      applied_read_only: record.applied_read_only ?? record.result?.applied_read_only ?? null,
      runtime_capabilities: runtimeCapabilities(record), native_session_id: nativeSessionId(record),
      runner_session_id: record.runner_session_id, session_id: record.session_id, codex_thread_id: threadOf(record), turn_id: turn.id,
      text, usage: evidence.usage ?? turn.usage ?? record.result?.usage ?? record.progress.token_usage ?? {} };
    delete record.error;
  } else {
    record.error = (typeof turn.error === 'string' ? turn.error : turn.error?.message)
      || (record.cli || 'Codex') + ' turn ' + turn.status + '.';
  }
  delete record.remote_turn_unconfirmed;
  delete record.unconfirmed_at;
  delete record.worker_pid_exited;
  return record;
}

export function readRun(runId, sessionsDir, { stat, readonly = false, allowLegacyId = false } = {}) {
  const path = join(runDirectory(runId, sessionsDir), 'state.json');
  stat ??= statSync(path, { throwIfNoEntry: false });
  const version = fileVersion(stat);
  const cached = stateCache.get(path);
  let data = version && cached?.version === version ? cached.data : undefined;
  data ??= loadState(path, runId, allowLegacyId);
  if (version && cached?.version !== version) {
    stateCache.delete(path);
    if (stateCache.size >= 1024) stateCache.delete(stateCache.keys().next().value);
    stateCache.set(path, { version, data });
  }
  // Reconcile time and worker liveness even when the file has not changed.
  let record = readonly ? { ...data } : structuredClone(data);
  reconcileRunState(record, () => stat?.mtimeMs, true);
  const changed = record.state !== data.state || record.remote_turn_unconfirmed !== data.remote_turn_unconfirmed;
  if (changed && !(ACTIVE_STATES.has(data.state) && pidAlive(data.pid))) {
    // Once the process is dead its final atomic rename is visible, even if the
    // caller supplied an earlier stat. Serialize competing recovery readers.
    record = withLockSync(join(dirname(path), 'reconcile.lock'), () => {
      const fresh = loadState(path, runId, allowLegacyId);
      const before = fresh.state;
      const wasUnconfirmed = fresh.remote_turn_unconfirmed;
      reconcileRunState(fresh, () => statSync(path).mtimeMs, true);
      if (fresh.state !== before || fresh.remote_turn_unconfirmed !== wasUnconfirmed) {
        const evidence = journalEvidence(fresh, dirname(path));
        if (terminalTurn(evidence.terminal)) applyTerminal(fresh, evidence.terminal, evidence);
        if (fresh.state !== 'outcome_unknown') fresh.finished_at ||= new Date().toISOString();
        attachPartialEvidence(fresh, sessionsDir);
        fresh.waiting_since = null;
        saveCompletedRun(path, fresh, sessionsDir);
      }
      return fresh;
    });
  }
  const source = recordSourceCwd(record);
  if (source) record.source_cwd = source;
  attachPartialEvidence(record, sessionsDir);
  record.title = normalizeTitle(record.title, record.goal, source || record.cwd);
  return record;
}

export function reconcileRunState(record, modifiedAt, deferToWorker = false) {
  if ((record.remote_turn_unconfirmed || record.state === 'outcome_unknown') && !runnerCanReconcile(record)) {
    record.state = 'failed';
    record.error = (record.cli || 'Codex') + ' worker exited without saving its result.';
    record.pending_tool_call = null;
    delete record.pending_tool_calls;
    delete record.remote_turn_unconfirmed;
    delete record.unconfirmed_at;
  }
  if (!ACTIVE_STATES.has(record.state)) return record;
  const hasPid = Number.isInteger(record.pid) && record.pid > 0;
  const created = record.state === 'queued' && (!hasPid || record.source === 'magpie_exec') ? Date.parse(record.created_at) : null;
  if (created !== null && Date.now() - (Number.isFinite(created) ? created : modifiedAt?.() ?? Infinity) >= STARTUP_GRACE_MS) {
    return Object.assign(record, { state: 'failed', error: 'Execution worker startup timed out after 60s.',
      pending_tool_call: null });
  }
  const expired = record.state !== 'waiting_gemini' && now() > (record.deadline ?? Infinity);
  const managed = record.source === 'magpie_exec' && hasPid;
  const deadPid = managed && !pidAlive(record.pid);
  // Give a live worker time to interrupt and save at its deadline. A hung
  // process can still time out to readers, but retains ownership of its file.
  if (managed && !deadPid && expired && deferToWorker && now() <= record.deadline + 10) return record;
  if (!expired && !deadPid) return record;
  const phase = record.progress?.phase;
  const turnId = turnOf(record);
  record.pending_tool_call = null;
  delete record.pending_tool_calls;
  if (['completed', 'interrupted', 'failed'].includes(phase)) {
    return applyTerminal(record, { id: turnId, status: phase, error: { message: record.error } });
  }
  if (deadPid && record.state === 'running') record.worker_pid_exited = true;
  const cli = cliOf(record);
  const label = cli === 'codex' ? 'Codex' : cli;
  if (runnerCanReconcile(record)) {
    record.state = 'outcome_unknown';
    // A bound Codex thread alone cannot distinguish this turn from one on resume.
    if (turnId || cli !== 'codex') {
      record.remote_turn_unconfirmed = true;
      // A read cannot extend the hold. Cap a copied file's mtime at the expired deadline.
      const deadlineMs = expired ? record.deadline * 1000 : Infinity;
      const fileTime = Math.min(modifiedAt?.() ?? Infinity, deadlineMs);
      record.unconfirmed_at ??= record.progress?.updated_at ?? (Number.isFinite(fileTime)
        ? new Date(fileTime).toISOString() : record.started_at ?? record.created_at);
      record.error ||= `Remote ${label} turn may still be running (worker stopped reporting).`;
    }
    return record;
  }
  record.state = 'failed';
  if (cli === 'codex' && phase === 'connecting' && !threadOf(record) && !turnId) {
    record.error = deadPid ? 'Worker process exited before connecting to Codex app-server (phase: connecting).'
      : 'Worker timed out connecting to Codex app-server.';
  } else if (cli === 'codex' && deadPid && !threadOf(record) && !turnId && !phase) {
    record.error = 'Worker process exited before starting a turn.';
  } else {
    record.error = label + (deadPid ? ' worker exited without saving its result.' : ' worker timed out.');
  }
  delete record.remote_turn_unconfirmed;
  delete record.unconfirmed_at;
  return record;
}

async function notifyRecovered(record, options) {
  if (!record.swarm_id || !record.swarm_agent) return;
  const { onWorkerTurnFinished } = await import('./swarm-engine.mjs');
  const file = join(runDirectory(record.run_id, options.sessionsDir), 'state.json');
  await onWorkerTurnFinished({ ...options, swarmId: record.swarm_id, swarmAgent: record.swarm_agent,
    runId: record.run_id, sessionId: record.session_id, startedAt: record.started_at,
    outcome: record, result: record.result, error: record.error, recovered: true,
    beforeDelivery(boardStats) {
      if (!existsSync(file)) return;
      const latest = readJsonSafe(file) || record;
      const next = {
        ...latest,
        ...boardStats,
        ...(latest.result ? { result: { ...latest.result, ...boardStats } } : {}),
      };
      saveRun(file, next);
    } });
}

async function settleTurn(record, turn, options, evidence) {
  const directory = runDirectory(record.run_id, options.sessionsDir);
  const path = join(directory, 'state.json');
  const expectedTurnId = turnOf(record);
  const updated = withLockSync(join(directory, 'reconcile.lock'), () => {
    const fresh = loadState(path, record.run_id, true);
    if ((!fresh.remote_turn_unconfirmed && !ACTIVE_STATES.has(fresh.state)) ||
        (expectedTurnId && turn.turnId && expectedTurnId !== turn.turnId) ||
        turnOf(fresh) !== expectedTurnId || cliOf(fresh) !== cliOf(record) ||
        threadOf(fresh) !== threadOf(record) || nativeSessionId(fresh) !== nativeSessionId(record) ||
        fresh.runner_session_id !== record.runner_session_id || serverOf(fresh) !== serverOf(record) ||
        fresh.runner_meta?.session_id !== record.runner_meta?.session_id ||
        (!options.interruptConfirmed && !runnerCanReconcile(fresh))) return null;
    evidence ??= journalEvidence(fresh, directory);
    const outcome = { ...turn, id: turn.turnId ?? expectedTurnId };
    applyTerminal(fresh, terminalTurn(evidence.terminal) ? { ...outcome, ...evidence.terminal } : outcome, evidence);
    if (options.interruptConfirmed) fresh.interrupt_confirmed_at = new Date().toISOString();
    saveCompletedRun(path, fresh, options.sessionsDir);
    return fresh;
  });
  if (updated) await notifyRecovered(updated, options);
  return readRun(record.run_id, options.sessionsDir, { allowLegacyId: true });
}

const pendingProbes = new Map();
const retryAfter = new Map();

export async function refreshRun(record, options = {}) {
  if (!ACTIVE_STATES.has(record.state) && record.swarm_id && !record.parent_run_id && !record.implicit_swarm_worker) {
    await cascadeChildRuns(record, options);
  }
  if (!record.remote_turn_unconfirmed || !runnerCanReconcile(record)) return record;
  const runner = getRunner(cliOf(record));
  const directory = runDirectory(record.run_id, options.sessionsDir);
  if (pendingProbes.has(directory)) return pendingProbes.get(directory);
  if (Date.now() < (retryAfter.get(directory) || 0)) return record;
  const probe = async () => {
    const evidence = journalEvidence(record, directory);
    if (terminalTurn(evidence.terminal)) return settleTurn(record, evidence.terminal, options, evidence);
    let turn;
    try {
      turn = await runner.probeTurn?.(record, { ...options, runDir: directory });
    } catch { /* An unavailable runner cannot confirm this turn. */ }
    if (terminalTurn(turn)) return settleTurn(record, turn, options);
    if (retryAfter.size >= 512) retryAfter.delete(retryAfter.keys().next().value);
    retryAfter.set(directory, Date.now() + 2000);
    return readRun(record.run_id, options.sessionsDir, { allowLegacyId: true });
  };
  pendingProbes.set(directory, probe());
  try { return await pendingProbes.get(directory); }
  finally { pendingProbes.delete(directory); }
}

function normalizeRunIds(runIds) {
  const ids = [...new Set((typeof runIds === 'string' ? runIds.split(',') : runIds)
    .filter((id) => typeof id === 'string').map((id) => id.trim()).filter(Boolean))];
  if (!ids.length) throw new Error('At least one run_id is required.');
  for (const id of ids) runDirectory(id);
  return ids;
}

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function formatWaitInvocation(args, env = process.env) {
  const shims = process.platform === 'win32' ? ['gempt-wait.cmd', 'gempt-wait.exe', 'gempt-wait'] : ['gempt-wait'];
  const onPath = (env.PATH || env.Path || '').split(delimiter).filter(Boolean).some((dir) =>
    shims.some((shim) => executable(join(dir, shim))));
  if (onPath && !['1', 'true', 'yes'].includes(env.GEMPT_DISABLE_WAIT_SHIM?.trim())) return `gempt-wait ${args}`;
  const nodeBin = resolveNodeExecutable({ env });
  if (process.platform === 'win32') {
    const shell = String(env.GEMPT_SHELL || '').trim().toLowerCase();
    if (shell === 'cmd') {
      const q = (text) => `"${text.replaceAll('"', '""')}"`;
      return `${q(nodeBin)} ${q(waitPath)} ${args}`;
    }
    const q = (text) => `'${text.replaceAll("'", "''")}'`;
    return `& ${q(nodeBin)} ${q(waitPath)} ${args}`;
  }
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  return `${quote(nodeBin)} ${quote(waitPath)} ${args}`;
}

export function buildWaitCommand(runIds, { waitAll = false, env = process.env } = {}) {
  const ids = normalizeRunIds(Array.isArray(runIds) ? runIds : String(runIds));
  const args = `--compact ${waitAll ? '--all ' : ''}${ids.join(',')}`;
  return formatWaitInvocation(args, env);
}

export function buildBoardWaitCommand(swarmId, { since = 0, mentionsOnly = true, env = process.env } = {}) {
  const cleanId = String(swarmId || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(cleanId)) {
    throw new Error(`Invalid swarm_id '${swarmId}'.`);
  }
  const parts = ['--compact', '--board', cleanId];
  const after = Math.max(0, Math.trunc(Number(since) || 0));
  if (after > 0) parts.push('--since', String(after));
  if (mentionsOnly === false) parts.push('--all-messages');
  return formatWaitInvocation(parts.join(' '), env);
}

export function nextPollDelay(previousMs, changed) {
  return changed || !previousMs ? 150 : Math.min(previousMs * 2, 600);
}

export async function waitForRuns(runIds, {
  waitAll = false, timeoutSec, sessionsDir, env, configPath, pollInterval, pollIntervalMs, shouldReturn,
  heartbeatSec, staleSec,
} = {}) {
  const ids = normalizeRunIds(runIds);
  if (timeoutSec != null && !Number.isFinite(timeoutSec) && timeoutSec !== Infinity) throw new Error('Invalid wait timeout.');
  const deadline = timeoutSec == null ? Infinity : performance.now() + timeoutSec * 1000;
  const fixedMs = pollIntervalMs ?? (pollInterval === undefined ? undefined : pollInterval * 1000);
  const monitorMs = Math.min(heartbeatSec || Infinity, staleSec || Infinity) * 1000;
  let delayMs = fixedMs;
  let previousActivity;
  while (true) {
    const runs = Object.fromEntries(await Promise.all(ids.map(async (id) =>
      [id, await refreshRun(readRun(id, sessionsDir), { sessionsDir, env, configPath })])));
    const active = ids.filter((id) => pending(runs[id].state));
    const ready = ids.filter((id) => !pending(runs[id].state));
    const remaining = deadline - performance.now();
    const snapshot = { ready, active, runs };
    if (shouldReturn?.(snapshot) || (waitAll ? !active.length : ready.length) || remaining <= 0) return snapshot;
    if (fixedMs === undefined) {
      const activity = JSON.stringify(ids.map(id => {
        const journal = statSync(join(runDirectory(id, sessionsDir), 'events.jsonl'), { throwIfNoEntry: false });
        return [runs[id].state, runs[id].progress?.phase, journal?.ino, journal?.size];
      }));
      delayMs = nextPollDelay(delayMs, activity !== previousActivity);
      previousActivity = activity;
    }
    await sleep(Math.min(delayMs, monitorMs, deadline - performance.now()));
  }
}

export async function waitForRun(runId, opts) {
  runDirectory(runId, opts?.sessionsDir);
  return (await waitForRuns([runId], opts)).runs[runId];
}

export function controlReason(record, runner, action) {
  const canReachTurn = ['running', 'waiting_gemini'].includes(record.state)
    || (action === 'interrupt' && record.remote_turn_unconfirmed);
  if (!canReachTurn) return 'inactive';
  if (typeof runner?.[action] !== 'function' || runner.capabilities?.[action] === false || record.runtime_capabilities?.[action] === false) {
    return 'unsupported';
  }
  if (runner.canControl?.(record, action) === false) return 'missing_identity';
  if (action === 'steer' && runner.id === 'opencode' && (!serverOf(record) || !nativeSessionId(record))) {
    return 'missing_identity';
  }
  return null;
}

export function runnerCanControl(record, action) {
  return controlReason(record, getRunner(cliOf(record)), action) === null;
}

async function controlRun(runId, action, message, options = {}) {
  const record = readRun(runId, options.sessionsDir);
  const cli = cliOf(record);
  const runner = getRunner(cli);
  const reason = controlReason(record, runner, action);
  const isInterrupt = action === 'interrupt';
  if (reason === 'unsupported') {
    throw runError(isInterrupt ? `Runner '${cli}' does not support interrupt.`
      : `CLI '${cli}' does not support mid-turn steer; message will be delivered on the next turn.`, 409);
  }
  if (reason === 'missing_identity' && runner.id === 'opencode') {
    throw runError(`OpenCode run ${runId} has no live HTTP session to steer.`, 409);
  }
  if (reason) throw runError(`Run ${runId} has no active ${cli === 'codex' ? 'Codex' : cli} turn.`, 409);

  const controlOptions = {
    ...options,
    env: options.env ?? process.env,
    runDir: runDirectory(runId, options.sessionsDir),
    settleTurn(turn, receipt = {}) {
      return settleTurn(record, turn, { ...options, ...receipt });
    },
  };
  return isInterrupt ? runner.interrupt(record, controlOptions) : runner.steer(record, message, controlOptions);
}

export async function steerRun(runId, message, opts) {
  if (typeof message !== 'string' || !message.trim()) throw new Error('Steering message must be non-empty.');
  return controlRun(runId, 'steer', message, opts);
}

export function runCancelRequested(runFile) {
  return existsSync(join(dirname(runFile), 'cancel.json'));
}

async function cancelBoundRun(record, options) {
  const sessionsDir = resolveSessionsDir(options.sessionsDir);
  const file = join(runDirectory(record.run_id, sessionsDir), 'state.json');
  let cancelledBeforeLaunch = false;
  const latest = await withLock(join(sessionsDir, `${record.session_id}.dispatch.lock`), () => {
    const run = readRun(record.run_id, sessionsDir);
    if (!isRunOccupying(run)) return run;
    atomicJson(join(dirname(file), 'cancel.json'), {});
    if (run.state === 'queued') {
      run.state = 'interrupted';
      run.error = 'Run cancelled before launch.';
      run.finished_at = new Date().toISOString();
      saveCompletedRun(file, run, sessionsDir);
      cancelledBeforeLaunch = true;
    }
    return run;
  });
  if (cancelledBeforeLaunch) await notifyRecovered(latest, { ...options, sessionsDir });
  if (!isRunOccupying(latest)) return { ok: true, run_id: latest.run_id, state: latest.state };
  const runtime = getRunner(cliOf(latest));
  if (runtime && !controlReason(latest, runtime, 'interrupt')) {
    try { return await controlRun(latest.run_id, 'interrupt', undefined, options); }
    catch (error) {
      if (cliOf(latest) === 'codex') return { ok: true, run_id: latest.run_id, state: 'cancelling', warning: error.message };
    }
  }
  if (['codex', 'auto'].includes(cliOf(latest))) return { ok: true, run_id: latest.run_id, state: 'cancelling' };
  for (const pid of new Set([latest.runner_pid, latest.pid])) {
    if (pidAlive(pid)) terminateProcessTree(pid);
  }
  return { ok: true, run_id: latest.run_id, state: 'cancelling' };
}

export async function cascadeChildRuns(parent, options = {}) {
  if (!parent.swarm_id || parent.parent_run_id || parent.implicit_swarm_worker) return [];
  const sessionsDir = resolveSessionsDir(options.sessionsDir);
  const children = await withLock(parentClaimPath(false, { runId: parent.run_id }, sessionsDir), async () => {
    await retireChildWorkers(parent.swarm_id, parent.run_id, { sessionsDir });
    return childRuns(parent.run_id, sessionsDir).filter((run) => isRunOccupying(run));
  }, { attempts: 120, delayMs: 25 });
  return Promise.all(children.map((run) => cancelBoundRun(run, { ...options, sessionsDir }).catch((error) => ({
    ok: false, run_id: run.run_id, error: error.message,
  }))));
}

export async function reapOrphanedChildren(options = {}) {
  const { sessionsDir } = options;
  const parents = new Set(scanRuns(sessionsDir, (run) => run.parent_run_id && isRunOccupying(run)).map((run) => run.parent_run_id));
  for (const id of parents) {
    let parent;
    try { parent = readRun(id, sessionsDir); }
    catch (error) { if (error.status === 404) continue; throw error; }
    if (!ACTIVE_STATES.has(parent.state) || runCancelRequested(join(runDirectory(id, sessionsDir), 'state.json'))) {
      await cascadeChildRuns(parent, options);
    }
  }
}

export async function interruptRun(runId, options = {}) {
  const record = readRun(runId, options.sessionsDir);
  if ((!record.swarm_id || record.implicit_swarm_worker) && !record.parent_run_id) {
    return controlRun(runId, 'interrupt', undefined, options);
  }
  const primary = await cancelBoundRun(record, options);
  const children = await cascadeChildRuns(record, options);
  return { ...primary, ...(children.length ? { children } : {}) };
}


export function toolReplyPath(directory, callId) {
  if (typeof callId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(callId)) throw new Error('Invalid tool call_id.');
  return join(directory, 'tool_replies', `${callId}.json`);
}

export function pendingToolCalls(record) {
  if (record?.state !== 'waiting_gemini') return [];
  const calls = Array.isArray(record.pending_tool_calls) ? record.pending_tool_calls : [record.pending_tool_call];
  return calls
    .filter((call) => typeof call?.call_id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(call.call_id));
}

export function buildReplyCommand(runId, callId) {
  runDirectory(runId);
  toolReplyPath('', callId);
  return `gempt reply-tool ${runId} ${callId} "<answer>"`;
}

export function replyFields(record) {
  const replies = pendingToolCalls(record).map(({ call_id }) => ({
    call_id, reply_command: buildReplyCommand(record.run_id, call_id),
  }));
  return replies.length ? { reply_command: replies[0].reply_command,
    ...(replies.length > 1 ? { reply_commands: replies } : {}) } : {};
}

export function changedFiles(record) {
  const status = record.after?.status?.trim();
  return status && status !== record.before?.status?.trim()
    ? status.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : record.changed_files;
}

function fitString(text, bytes, tail = false) {
  if (typeof text !== 'string') return undefined;
  if (bytes <= 0) return '';
  if (text.length <= bytes && Buffer.byteLength(JSON.stringify(text)) - 2 <= bytes) return text;
  const chars = Array.from(tail ? text.slice(-bytes) : text.slice(0, bytes));
  if (tail) chars.reverse();
  let count = 0;
  for (const char of chars) {
    bytes -= Buffer.byteLength(JSON.stringify(char)) - 2;
    if (bytes < 0 || /^[\uD800-\uDFFF]$/u.test(char)) break;
    count++;
  }
  const kept = chars.slice(0, count);
  return (tail ? kept.reverse() : kept).join('');
}

function failedCommands(commands) {
  return commands.filter(entry => Number.isInteger(entry?.exit_code) && entry.exit_code !== 0)
    .slice(0, 3).map(entry => ({ command: fitString(entry.command, 160), exit_code: entry.exit_code,
      output_tail: fitString(entry.output_tail || entry.output, 240, true) }));
}

function sessionHoldRemainingSec(record, nowMs = Date.now()) {
  if (record.deadline != null && Number.isFinite(record.deadline)) {
    return Math.max(0, Math.ceil(record.deadline - nowMs / 1000));
  }
  const ts = [record.unconfirmed_at, record.finished_at, record.progress?.updated_at, record.started_at, record.created_at]
    .map(value => typeof value === 'string' ? Date.parse(value) : (typeof value === 'number' ? value * (value < 1e12 ? 1000 : 1) : NaN))
    .find(Number.isFinite);
  return Number.isFinite(ts) ? Math.max(0, Math.ceil(UNCONFIRMED_HOLD_MS - (nowMs - ts))) : Math.ceil(UNCONFIRMED_HOLD_MS / 1000);
}

export function compactRunReceipt(record, stall) {
  const result = record.result || {}, progress = record.progress || {};
  const receipt = { ...stall };
  if (['failed', 'outcome_unknown'].includes(record.state)) {
    const evidence = progress.partial_evidence || recoverPartialEvidence(record, resolveSessionsDir());
    if (evidence && Object.keys(evidence).length) receipt.partial_evidence = evidence;
  }
  if (record.state === 'outcome_unknown' && record.remote_turn_unconfirmed) {
    receipt.session_hold_remaining_sec = sessionHoldRemainingSec(record);
    receipt.unlock_hint = `gpt_ctl(action="interrupt", run_id="${record.run_id}")`;
  }
  for (const key of ['run_id', 'session_id', 'state', 'cli', 'model', 'tier', 'sandbox', 'cwd', 'worktree_path',
    'elapsed_sec', 'created_at', 'finished_at', 'waiting_since']) {
    const value = record[key] ?? result[key];
    if (value != null && value !== '' && !(key === 'waiting_since' && receipt.finished_at)) {
      receipt[key] = typeof value === 'string' ? fitString(value, 384) : value;
    }
  }
  receipt.full_command = `gempt-wait --full ${record.run_id}`;
  const paths = new Set();
  for (const [key, files] of [['changed_files', changedFiles(record) ?? result.changed_files],
    ['touched_files', progress.touched_files ?? result.touched_files]]) {
    for (const file of files || []) {
      if (typeof file !== 'string' || !file) continue;
      const path = key === 'changed_files' ? file.replace(/^[MADRCUT?!]{1,2} +/, '') : file;
      if (paths.has(path)) continue;
      paths.add(path);
      if (paths.size <= 12) (receipt[key] ??= []).push(fitString(file, 120));
    }
  }
  if (paths.size) receipt.files_total = paths.size;
  const commands = Array.isArray(result.commands) ? result.commands : progress.recent_commands || [];
  receipt.command_count = commands.length;
  const failures = failedCommands(commands);
  if (failures.length) receipt.failed_commands = failures;
  const verification = result.verification;
  if (verification) {
    const checks = failedCommands(verification.checks || []).map(check => {
      const duplicate = failures.some(entry => entry.command === check.command && entry.exit_code === check.exit_code
        && entry.output_tail === check.output_tail);
      return duplicate ? { command: check.command, exit_code: check.exit_code } : check;
    });
    receipt.verification = { status: fitString(verification.status, 64),
      summary: fitString(verification.summary ?? (typeof verification === 'string' ? verification : undefined), 300),
      ...(checks.length ? { checks } : {}) };
  }
  const rawUsage = result.usage ?? progress.token_usage;
  if (rawUsage) {
    const usage = normalizeUsage(rawUsage);
    if (Object.keys(usage).length) receipt.usage = { ...usage,
      cache_hit_ratio: cacheHitRatio(usage) ?? (Number.isFinite(rawUsage.cache_hit_ratio) ? rawUsage.cache_hit_ratio : undefined) };
  }
  const warnings = result.warnings ?? record.warnings;
  if (warnings?.length) receipt.warnings = (Array.isArray(warnings) ? warnings : [warnings]).slice(0, 3).map(w => fitString(String(w), 120));
  if (record.error) receipt.error = fitString(String(record.error), 400);
  if (record.state === 'waiting_gemini') Object.assign(receipt, {
    pending_tool_call: record.pending_tool_call ?? pendingToolCalls(record)[0], ...replyFields(record),
  });
  const text = result.text || progress.last_message || '';
  receipt.text = '';
  const size = () => Buffer.byteLength(JSON.stringify(receipt));
  if (text.length <= RECEIPT_BYTES && size() + Buffer.byteLength(JSON.stringify(text)) - 2 <= RECEIPT_BYTES) {
    receipt.text = text;
    return receipt;
  }
  receipt.truncated = true;
  for (const key of ['touched_files', 'changed_files', 'warnings']) {
    if (size() <= RECEIPT_BYTES) break;
    delete receipt[key];
  }
  if (size() > RECEIPT_BYTES && receipt.verification) delete receipt.verification.checks;
  if (size() > RECEIPT_BYTES) delete receipt.failed_commands;
  receipt.text = fitString(text, RECEIPT_BYTES - size());
  return receipt;
}

export function replyToolCall(runId, callId, answer, { success = true, sessionsDir } = {}) {
  const path = toolReplyPath(runDirectory(runId, sessionsDir), callId);
  if (typeof answer !== 'string' || typeof success !== 'boolean') {
    throw new Error('Tool reply requires a text answer and boolean success.');
  }
  return withLockSync(join(runDirectory(runId, sessionsDir), 'reply.lock'), () => {
    const record = readRun(runId, sessionsDir);
    const pendingCall = record.pending_tool_call ?? pendingToolCalls(record)[0];
    const waitingCall = Array.isArray(record.pending_tool_calls)
      ? pendingToolCalls(record).find((call) => call.call_id === callId) : pendingCall;
    if (record.state !== 'waiting_gemini' || waitingCall?.call_id !== callId
        || !pendingToolCalls(record).some((call) => call.call_id === callId)) {
      throw Object.assign(new Error(`Run ${runId} is not waiting for tool call ${callId}.`), { status: 409, conflict: true });
    }
    try {
      atomicJson(path, { answer, success }, { exclusive: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const prior = JSON.parse(readFileSync(path, 'utf8'));
      if (prior.answer !== answer || prior.success !== success || Object.keys(prior).length !== 2) {
        throw Object.assign(new Error('A different reply was already submitted for this tool call.'), { status: 409, conflict: true });
      }
    }
    return { ok: true, run_id: runId, session_id: record.session_id, call_id: callId };
  });
}

export function stateEntries(sessionsDir, { fresh = false } = {}) {
  const parent = join(resolveSessionsDir(sessionsDir), 'runs');
  const parentStat = statSync(parent, { throwIfNoEntry: false });
  if (!parentStat?.isDirectory()) {
    runDirectories.delete(parent);
    return [];
  }
  const version = `${fileVersion(parentStat)}:${parentStat.nlink}`;
  const checkedAt = performance.now();
  let index = runDirectories.get(parent);
  // Some filesystems coalesce rapid directory updates. The link count tracks
  // subdirectory additions on Unix, and the timed rescan covers other cases.
  if (fresh || index?.version !== version || checkedAt - index.checkedAt >= 1000) {
    const ids = readdirSync(parent, { withFileTypes: true })
      .filter((dir) => dir.isDirectory() && /^[a-f0-9]{32}$/.test(dir.name))
      .map((dir) => dir.name);
    index = { version, checkedAt, ids, signature: null, entries: [] };
    if (!runDirectories.has(parent) && runDirectories.size >= 32) {
      runDirectories.delete(runDirectories.keys().next().value);
    }
    runDirectories.set(parent, index);
  }
  // Workers publish state atomically inside each run directory. The parent
  // signature only tracks additions/removals, so stat the known state files.
  const files = index.ids.map((id) => statSync(join(parent, id, 'state.json'), { throwIfNoEntry: false }));
  const signature = files.map(fileVersion).join('|');
  if (signature !== index.signature) {
    index.signature = signature;
    index.entries = index.ids.flatMap((id, i) => files[i]?.isFile()
      ? [{ id, mtime: files[i].mtimeMs, stat: files[i] }] : [])
      .sort((left, right) => right.mtime - left.mtime);
  }
  return index.entries;
}

function scanRuns(sessionsDir, predicate, fresh = false) {
  return stateEntries(sessionsDir, { fresh }).flatMap(({ id, stat }) => {
    try {
      const run = readRun(id, sessionsDir, { stat, readonly: true });
      return predicate(run, stat) ? [run] : [];
    } catch { return []; }
  });
}

export function activeLeadRoots(host, sessionsDir) {
  return scanRuns(sessionsDir, (run, stat) => !run.parent_run_id
    && (run.host_conversation_id || null) === (host || null) && isRunOccupying(run, Date.now(), stat.mtimeMs), true);
}

export function childRuns(parentRunId, sessionsDir) {
  return scanRuns(sessionsDir, (run) => run.parent_run_id === parentRunId, true);
}

const workerKey = (file) => createHash('sha256').update(basename(file)).digest('hex');

export function readWorkerContext(path, { configPath } = {}) {
  const file = resolvePath(path);
  const directory = dirname(file);
  const runId = basename(directory);
  const sessionsDir = dirname(dirname(directory));
  if (!samePath(directory, runDirectory(runId, sessionsDir)) || !/^worker-[a-f0-9-]{36}\.json$/.test(basename(file))
      || !existsSync(file) || readJsonSafe(join(directory, 'worker-key.json'))?.key !== workerKey(file)) {
    throw new Error('Invalid worker context. Use the context file issued for this run.');
  }
  const run = readRun(runId, sessionsDir);
  if (!ACTIVE_STATES.has(run.state) || runCancelRequested(join(directory, 'state.json')) || !run.swarm_id || !run.swarm_agent || run.implicit_swarm_worker) {
    throw new Error('Worker context is no longer active.');
  }
  if (configPath && !samePath(configPath, run.config_path)) throw new Error('Worker context is bound to a different config.');
  return { swarmId: run.swarm_id, agentName: run.swarm_agent, runId, configPath: run.config_path, sessionsDir,
    hostConversationId: run.host_conversation_id };
}

function parentClaimPath(lead, parent, sessionsDir) {
  if (parent) return join(runDirectory(parent.runId, sessionsDir), 'children.lock');
  return lead ? join(sessionsDir, 'autopilot.dispatch.lock') : null;
}

function createWorkerContext(directory) {
  const file = join(directory, `worker-${randomUUID()}.json`);
  atomicJson(file, {});
  atomicJson(join(directory, 'worker-key.json'), { key: workerKey(file) });
  return file;
}

export function rootRunTotals(records) {
  const totalByRoot = new Map();
  const roots = new Set(records.filter((run) => run.gpt_lead || run.parent_run_id).map((run) => run.root_run_id));
  for (const run of records) {
    if (!run.root_run_id || !roots.has(run.root_run_id)) continue;
    const group = totalByRoot.get(run.root_run_id) || { fresh_tokens: 0, turns: 0, helpers: new Map() };
    const usage = normalizeUsage([run.result?.usage, run.progress?.token_usage, run.usage]
      .find((value) => value && Object.keys(value).length));
    group.fresh_tokens += Math.max(0, (usage.input_tokens || 0) - (usage.cached_input_tokens || 0)) + (usage.output_tokens || 0);
    group.turns++;
    if (run.parent_run_id) {
      const key = run.swarm_agent || run.run_id;
      const prior = group.helpers.get(key);
      if (!prior || String(prior.created_at) < String(run.created_at)) group.helpers.set(key, run);
    }
    totalByRoot.set(run.root_run_id, group);
  }
  return new Map([...totalByRoot].map(([id, { fresh_tokens, turns, helpers }]) => {
    const latest = [...helpers.values()];
    return [id, { fresh_tokens, turns, helpers: helpers.size,
      active: latest.filter((run) => ACTIVE_STATES.has(run.state)).length,
      failed: latest.filter((run) => ['failed', 'interrupted', 'outcome_unknown'].includes(run.state)).length }];
  }));
}

export function rootRunTotalsFor(sessionsDir, predicate = () => true) {
  return rootRunTotals(scanRuns(sessionsDir, (run) => run.root_run_id && predicate(run)));
}

export function runWithinRoot(record, root) {
  return !root || recordInWorkspace(record, [resolvePath(root)]);
}

export function listActiveRoster({ limit = 20, root, hostConversationId, sessionId, sessionsDir, includeUnconfirmed = true } = {}) {
  const roster = [];
  const workspace = root && resolvePath(root);
  const foldSession = (id) => process.platform === 'win32' ? id?.toLowerCase() : id;
  const sessionKey = foldSession(sessionId);
  const nowMs = Date.now();
  for (const { id, mtime, stat } of stateEntries(sessionsDir)) {
    if (roster.length >= limit) break;
    let record;
    try { record = readRun(id, sessionsDir, { stat, readonly: true }); } catch { continue; }
    const active = includeUnconfirmed ? isRunOccupying(record, nowMs, mtime) : ACTIVE_STATES.has(record.state);
    if (!active || !runWithinRoot(record, workspace)
        || (hostConversationId && record.host_conversation_id !== hostConversationId)
        || (sessionKey && (typeof record.session_id !== 'string' || foldSession(record.session_id) !== sessionKey))) continue;
    const { run_id, session_id, title, state, model, cwd, worktree_path, source_cwd, host_conversation_id, progress, pending_tool_call,
      remote_turn_unconfirmed } = record;
    roster.push({ run_id, session_id, title, state, model: model ?? null, cwd, worktree_path: worktree_path ?? null,
      source_cwd: source_cwd ?? null, host_conversation_id: host_conversation_id ?? null, phase: progress?.phase ?? null,
      last_message: (progress?.last_message || '').slice(-240), pending_tool_call: pending_tool_call ?? null,
      remote_turn_unconfirmed: Boolean(remote_turn_unconfirmed) });
  }
  return roster;
}

function dispatchHostContext(config, sourceCwd, requestedCwd) {
  const source = readHostContext(config, sourceCwd, { preferToolCwd: true });
  if (samePath(sourceCwd, requestedCwd)) return source;
  const requested = readHostContext(config, requestedCwd, { preferToolCwd: true });
  return requested.recorded_at_ms || !source.conversation_id ? requested : source;
}

function dispatchPolicyHost(args, prior, context, raw) {
  const explicit = sessionPolicyHost(args, prior);
  if (explicit) return explicit;
  if (!prior && context.recorded_at_ms) return context.conversation_id;
  const inferred = prior?.host_conversation_id || context.conversation_id;
  return inferred && getWorkSplit(resolveEffectiveConfig(raw, inferred)) === 'autopilot' ? inferred : null;
}

export function checkRunPolicy(args, { configPath, sessionsDir }) {
  const prior = args.session_id ? readJsonSafe(join(sessionsDir, `${validateSessionId(args.session_id)}.json`)) : null;
  const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : null;
  const source = cwd && (recordSourceCwd({ cwd, source_cwd: prior?.source_cwd }) || cwd);
  const context = source ? dispatchHostContext(configPath, source, cwd) : {};
  const raw = readJsonSafe(configPath);
  const host = dispatchPolicyHost(args, prior, context, raw);
  const cfg = resolveEffectiveConfig(raw, host);
  return checkWorkSplitDispatch(getWorkSplit(cfg), 'gpt_run', args, {
    bypass: workSplitBypass(configPath, args.host_conversation_id?.trim() || prior?.host_conversation_id || context.conversation_id),
  });
}

function recentExecRuns(sessions, hostId, cwd) {
  const latest = new Map();
  const cutoff = Date.now() - WARM_SESSION_TTL_MS;
  for (const { id, stat, mtime } of stateEntries(sessions)) {
    if (mtime < cutoff) break;
    let run;
    try { run = readRun(id, sessions, { stat, readonly: true }); } catch { continue; }
    if (!isValidSessionId(run.session_id) || run.host_conversation_id !== hostId || !run.cwd || !samePath(run.cwd, cwd)) continue;
    const prior = latest.get(run.session_id);
    if (!prior || Date.parse(run.created_at) > Date.parse(prior.created_at)) latest.set(run.session_id, run);
  }
  return [...latest.values()].filter(run => run.source === 'magpie_exec' && run.state === 'finished'
    && !run.remote_turn_unconfirmed && !run.worktree_path && (!(run.swarm_id || run.swarm_agent) || run.implicit_swarm_worker)
    && Date.parse(run.finished_at) >= cutoff && Date.parse(run.finished_at) <= Date.now())
    .sort((left, right) => Date.parse(right.finished_at) - Date.parse(left.finished_at));
}

function canReuseSession(session, run, target, workSplit, allowUpgrade, sessionsDir) {
  if (!session || session.mode !== 'exec' || session.session_id !== run.session_id || session.worktree_path
      || session.workspace === 'share' || session.host_conversation_id !== run.host_conversation_id
      || !session.cwd || !samePath(session.cwd, run.cwd) || !nativeSessionId(session) || !runtimeCapabilities(session).resume
      || session.cli !== target.cli || session.model !== target.model || session.gateway !== target.gateway
      || Date.now() - Date.parse(run.finished_at) > WARM_SESSION_TTL_MS) return false;
  if (workSplit === 'assist' && (session.access === 'change' || (!target.unrestrictedInspect
      && (session.sandbox !== 'read-only' || target.sandbox !== 'read-only')))) return false;
  if (!target.unrestrictedInspect && session.sandbox === 'workspace-write' && target.sandbox === 'danger-full-access') return false;
  if (!target.unrestrictedInspect && session.sandbox === 'read-only' && target.sandbox !== 'read-only' && !allowUpgrade) return false;
  const turns = Object.values(session.turn_details || {});
  const latest = turns.at(-1);
  if (latest?.run_id !== run.run_id || turns.some(turn => turn?.host_conversation_id !== run.host_conversation_id)) return false;
  const contextTokens = latest.context_tokens ?? run.progress?.context_tokens;
  if (Number.isSafeInteger(contextTokens) && contextTokens > 0) return contextTokens < WARM_SESSION_CONTEXT_LIMIT;
  let tokens = 0;
  for (const turn of turns) {
    tokens += normalizeUsage(turn.usage || {}).total_tokens ?? Infinity;
    if (tokens >= WARM_SESSION_CONTEXT_LIMIT) break;
  }
  if (tokens < WARM_SESSION_CONTEXT_LIMIT) return true;
  if (run.transport !== 'app-server') return false;
  try {
    return journalEvidence(run, runDirectory(run.run_id, sessionsDir)).contextTokens < WARM_SESSION_CONTEXT_LIMIT;
  } catch {
    return false;
  }
}

export async function dispatchRun(args, {
  env = process.env, configPath = args.config_path, sessionsDir, magpieConfigDir, agent,
  probeTimeoutMs, waitSec = args.wait_sec, legacyNative = false, returnRecord = false, swarmFork, swarmWake, swarmParent, policyConversationId,
  launchDetachedImpl = launchDetached,
} = {}) {
  if (typeof args.goal !== 'string' || !args.goal.trim()) throw new Error('goal is required and must be a non-empty string.');
  if (!args.swarm_id && env.GEMPT_RUN_ID && env.GEMPT_SWARM_ID) throw new Error('Use gempt board swarm add to dispatch a helper from a worker.');
  const workspace = args.workspace || 'inherit';
  if (!['inherit', 'share'].includes(workspace)) throw new Error(`Invalid workspace: ${workspace}`);
  let isReadOnly = args.access === 'inspect' || args.sandbox === 'read-only';
  if (workspace === 'share' && isReadOnly) {
    throw runError("workspace='share' is not allowed with read-only access ('inspect'); use workspace='inherit' for read-only inspection.", 400);
  }
  const timeoutSec = validateExecTimeoutSec(args.timeout_sec);
  if (args.verify_cmd !== undefined && (typeof args.verify_cmd !== 'string' || !args.verify_cmd.trim())) {
    throw runError('verify_cmd must be a non-empty string.', 400);
  }
  if (args.max_verify_retries !== undefined && (!Number.isInteger(args.max_verify_retries) || args.max_verify_retries < 0 || args.max_verify_retries > 10)) {
    throw runError('max_verify_retries must be an integer between 0 and 10.', 400);
  }
  if (args.owned_paths !== undefined && (!Array.isArray(args.owned_paths) || args.owned_paths.some((path) => typeof path !== 'string' || !path.trim()))) {
    throw runError('owned_paths must be an array of non-empty path patterns.', 400);
  }
  const config = resolveConfigPath(configPath || env.GEMPT_CONFIG);
  const sessions = resolveSessionsDir(sessionsDir || env.GEMPT_SESSIONS_DIR);
  const { normalizeWorkspaceCwd, warmExecTarget } = await import('../magpie_plugin/lib/tools.mjs');
  const requestedCwd = normalizeWorkspaceCwd(args.cwd, { configPath: config, magpieConfigDir, env });
  const id = args.run_id || randomUUID().replaceAll('-', '');
  const directory = runDirectory(id, sessions);
  const file = join(directory, 'state.json');
  const initialSessionId = args.session_id ? validateSessionId(args.session_id) : `exec-${randomUUID()}`;
  let sessionId = initialSessionId;
  let resume = Boolean(args.session_id);
  let hostContext;
  let hostId;
  let policyHost;
  let dispatchPolicy;
  let inspectReservation;
  let workerContext;
  let sandboxCeiling;
  const deadline = waitSec == null ? Infinity : performance.now() + waitSec * 1000;
  mkdirSync(join(sessions, 'runs'), { recursive: true });
  try {
    mkdirSync(directory);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!legacyNative) throw new Error(`Run ${id} already exists; query its status.`);
    for (let attempt = 0; ; attempt++) {
      try {
        const record = readRun(id, sessions);
        const originalCwd = record.worktree_path ? record.source_cwd || record.cwd : record.cwd;
        if (record.source !== 'magpie_exec' || originalCwd !== requestedCwd) {
          throw new Error('run_id belongs to a different workspace.');
        }
        return record;
      } catch (err) {
        if (err.cause?.code !== 'ENOENT' || attempt === 10) throw err;
        await sleep(50);
      }
    }
  }
  let cwd = requestedCwd;
  let sourceCwd = requestedCwd;
  let worktreePath = null;
  let record;
  try {
    if (args.session_id) {
      const [prior] = listActiveRoster({ limit: 1, sessionId, sessionsDir: sessions });
      if (prior?.remote_turn_unconfirmed) await refreshRun(readRun(prior.run_id, sessions), { sessionsDir: sessions, configPath: config, env });
    }
    let target;
    let candidates = [];
    if (!resume && workspace === 'inherit' && !args.fresh && !args.swarm_id && !args.swarm_agent && !swarmWake && !swarmFork
        && !(env.GEMPT_SWARM_ID && env.GEMPT_AGENT_NAME)) {
      sourceCwd = resolveExternalWorktreeSourceCwd(cwd) || cwd;
      hostContext = dispatchHostContext(config, sourceCwd, requestedCwd);
      hostId = args.host_conversation_id?.trim() || hostContext.conversation_id;
      if (hostId) candidates = recentExecRuns(sessions, hostId, cwd);
      if (candidates.length) {
        const policy = policyConversationId === undefined
          ? dispatchPolicyHost(args, null, hostContext, readJsonSafe(config)) : policyConversationId;
        const family = args.gemini_family || (!policy || hostContext.conversation_id === policy ? hostContext.gemini_family : undefined);
        target = await warmExecTarget({ ...args, gemini_family: family }, {
          configPath: config, hostConversationId: policy, probeTimeoutMs, env,
        }).catch(() => null);
      }
    }
    const claim = (candidate) => withLock(join(sessions, `${sessionId}.dispatch.lock`), async () => {
      const prior = resume && readJsonSafe(join(sessions, `${sessionId}.json`));
      const raw = readJsonSafe(config);
      if (!hostContext) {
        sourceCwd = recordSourceCwd({ cwd: requestedCwd, source_cwd: prior?.source_cwd }) || requestedCwd;
        hostContext = dispatchHostContext(config, sourceCwd, requestedCwd);
      }
      policyHost = policyConversationId === undefined
        ? dispatchPolicyHost(args, args.session_id ? prior : null, hostContext, raw) : policyConversationId;
      const cfg = resolveEffectiveConfig(raw, policyHost);
      const workSplit = getWorkSplit(cfg);
      const hostRoot = !args.swarm_id && !swarmWake && !swarmFork;
      const lead = hostRoot && workSplit === 'autopilot';
      hostId = args.host_conversation_id?.trim() || prior?.host_conversation_id || hostContext.conversation_id || null;
      const bypass = workSplitBypass(config, hostId);
      const persist = async () => {
        if (lead && !bypass && activeLeadRoots(hostId, sessions).length) {
          throw runError('[GemPT Autopilot] One active GPT lead per conversation. Use the current lead or wait for its receipt.', 409);
        }
        let parent;
        if (swarmParent) {
          parent = readRun(swarmParent.runId, sessions);
          const member = await getWorker(args.swarm_id, args.swarm_agent, { sessionsDir: sessions });
          if (!ACTIVE_STATES.has(parent.state) || runCancelRequested(join(runDirectory(parent.run_id, sessions), 'state.json')) || parent.swarm_id !== args.swarm_id || parent.swarm_agent !== swarmParent.name
              || member?.run_id !== id || member.state !== 'working' || member.added_by !== parent.swarm_agent
              || parent.depth > 0) throw runError('Helper reservation has no current parent turn.', 409);
          if (parent.access === 'inspect' && !isReadOnly) throw runError('An inspect-only worker can add only inspect helpers.', 403);
          const ownWorktree = member.worktree_path && args.session_id && member.session_id === args.session_id
            && withinPath(requestedCwd, member.worktree_path);
          if (!ownWorktree && !withinPath(requestedCwd, parent.worktree_path || parent.cwd)) {
            throw runError('Helper workspace must stay within the parent workspace.', 403);
          }
          hostId = parent.host_conversation_id;
          const sandbox = VALID_SANDBOXES.includes(parent.sandbox) ? parent.sandbox : 'read-only';
          sandboxCeiling = { sandbox, networkAccess: parent.network_access === true };
          isReadOnly ||= sandbox === 'read-only';
        }
        if (candidate && !canReuseSession(prior, candidate, target, workSplit, !legacyNative, sessions)) return false;
        if (resume) {
          const [busy] = listActiveRoster({ limit: 1, sessionId, sessionsDir: sessions, includeUnconfirmed: true });
          if (busy) {
            if (candidate) return false;
            const detail = busy.remote_turn_unconfirmed
              ? `Session '${sessionId}' has an unconfirmed remote turn (${busy.run_id}); run gpt_ctl(action='interrupt', run_id='${busy.run_id}') to confirm/clear it, or omit session_id to start a new thread.`
              : `Session '${sessionId}' already has an active run (${busy.run_id}); wait for it to finish, steer it, or omit session_id to start a new thread.`;
            throw runError(detail, 409);
          }
        }
        if (hasRuntimeConfig(raw)) dispatchPolicy = policySnapshot(cfg);
        const gate = hostRoot ? checkWorkSplitDispatch(workSplit, 'gpt_run', args, { bypass })
          : checkWorkSplitDispatch(workSplit, 'gpt_swarm', { action: 'add' }, { worker: Boolean(parent), bypass });
        if (!gate.allowed) throw new Error(gate.reason);
        const { unrestrictedInspect } = getExecSandboxConfig(cfg, args);
        if (workSplit === 'assist' && prior && (prior.worktree_path || prior.workspace === 'share'
            || prior.access === 'change' || (!unrestrictedInspect && prior.sandbox !== 'read-only'))) {
          throw runError('[GemPT Assist] Resume requires a read-only session in the inherited workspace. Omit session_id to start a new inspection.', 400);
        }
        if (prior?.worktree_path && statSync(prior.worktree_path, { throwIfNoEntry: false })?.isDirectory()) {
          sourceCwd = resolvePath(prior.source_cwd || requestedCwd);
          cwd = resolvePath(prior.cwd || prior.worktree_path);
          worktreePath = resolvePath(prior.worktree_path);
          if ((!samePath(requestedCwd, sourceCwd) && !samePath(requestedCwd, cwd)) || !withinPath(cwd, worktreePath)) {
            throw new Error(`Exec resume must stay in the original workspace '${sourceCwd}'.`);
          }
        } else if (workspace === 'share') {
          ({ cwd, worktree_root: worktreePath } = ensureShareWorktree(cwd, sessionId, env));
        }
        if (workSplit === 'assist') {
          if (!hostId) throw runError('[GemPT Assist] Supply host_conversation_id to count this inspection against the user turn.', 400);
          const statePath = hookStatePath(config, hostId);
          await withLock(`${statePath}.node.lock`, () => {
            const state = readJsonSafe(statePath) || {};
            const turn = state.turn_key || 'initial';
            const runIds = state.assist_dispatch?.turn === turn ? state.assist_dispatch.run_ids || [] : [];
            const control = turnFreshControl(hostId, state, { sessionsDir: sessions, profile: workSplit });
            const limit = turnQuotas(control, state.fresh_bypass_turn === turn).inspect_runs;
            if (limit === 0) {
              atomicJson(statePath, state);
              throw runError('[GemPT Assist] GPT fresh share exceeds 20%. Use a focused gpt_ask or inspect locally this turn.', 409);
            }
            if (runIds.length >= limit) {
              throw runError('[GemPT Assist] Only one inspect run is available per user turn.', 409);
            }
            atomicJson(statePath, { ...state, assist_dispatch: { turn, run_ids: [...runIds, id] } });
            inspectReservation = statePath;
          });
        }
        const executionTimeout = resolveExecTimeoutSec({ codex: cfg?.codex, timeoutSec, effort: getMcpEffort(cfg?.routing_policy) });
        record = {
          source: 'magpie_exec', run_id: id, cwd, state: 'queued', created_at: new Date().toISOString(),
          work_split: workSplit, access: isReadOnly ? 'inspect' : 'change',
          worktree_path: worktreePath, source_cwd: worktreePath || sourceCwd !== cwd ? sourceCwd : null, goal: args.goal,
          title: normalizeTitle(args.title, args.goal, sourceCwd), tier: args.tier, agent,
          host_conversation_id: hostId, policy_conversation_id: policyHost, session_id: sessionId, config_path: config, progress: null,
          ...(hostContext.recorded_at_ms && hostId === hostContext.conversation_id ? { host_cwd_bound: true } : {}),
          verification: args.verification, execution_timeout_sec: executionTimeout, deadline: deadlineForTimeout(executionTimeout),
          ...(args.verify_cmd ?? prior?.verify_cmd ? { verify_cmd: args.verify_cmd ?? prior?.verify_cmd } : {}),
          ...(args.owned_paths ?? prior?.owned_paths ? { owned_paths: args.owned_paths ?? prior?.owned_paths } : {}),
          ...(args.owned_base_ref ?? prior?.owned_base_ref ? { owned_base_ref: args.owned_base_ref ?? prior?.owned_base_ref } : {}),
          max_verify_retries: args.max_verify_retries ?? prior?.max_verify_retries ?? 1,
          verify_attempts: 0,
          ...(args.swarm_id ? { swarm_id: String(args.swarm_id) } : {}),
          ...(args.swarm_agent ? { swarm_agent: String(args.swarm_agent) } : {}),
          ...(swarmFork ? { fork_mode: 'summary_fallback' } : {}),
          ...(args.cli ? { cli: String(args.cli) } : {}),
          ...(args.model ? { model: String(args.model) } : {}),
        };
        if (lead) {
          record.swarm_id = `lead-${id}`;
          record.swarm_agent = 'lead';
          record.gpt_lead = true;
        }
        if (record.swarm_id) {
          record.parent_run_id = parent?.run_id ?? null;
          record.root_run_id = parent?.root_run_id || parent?.run_id || id;
          record.actor = record.swarm_agent;
          record.depth = parent ? 1 : 0;
          workerContext = createWorkerContext(directory);
        }
        if (!legacyNative && hostId && !record.swarm_id && !args.swarm_agent) {
          record.swarm_id = resolveImplicitSwarmId(hostId);
          record.swarm_agent = soloWorkerName(sessionId);
          record.implicit_swarm_worker = true;
        }
        upsertRunLineage({ run_id: id, session_id: prior?.session_id || sessionId, swarm_id: record.swarm_id,
          worker_name: record.swarm_agent, root_run_id: record.root_run_id, parent_run_id: record.parent_run_id || swarmFork?.parentRunId,
          parent_worker: parent?.swarm_agent || swarmFork?.parentWorker, parent_native_session_id: swarmFork?.source?.native_session_id || swarmFork?.source?.id,
          parent_cli: swarmFork?.source?.cli,
          cli: args.cli || prior?.cli || getExecutionConfig(cfg).default_cli,
          model: args.model || prior?.model, worktree_path: worktreePath, source_cwd: sourceCwd,
          created_at: record.created_at, fork_mode: record.fork_mode }, { sessionsDir: sessions, rootTurn: lead });
        if (lead) await setSwarmTitle(record.swarm_id, record.title, { sessionsDir: sessions, hostConversationId: hostId, cwd: sourceCwd });
        if (record.implicit_swarm_worker || lead) {
          await upsertWorker(record.swarm_id, {
            timeout_sec: timeoutSec,
            name: record.swarm_agent, run_id: id, session_id: sessionId, state: 'working',
            ...(lead ? { role: 'lead', added_by: 'coordinator' } : {}),
            cli: args.cli || prior?.cli || getExecutionConfig(cfg).default_cli,
            model: args.model || prior?.model || null, tier: args.tier || prior?.tier || null,
            access: isReadOnly ? 'inspect' : 'change', workspace: worktreePath ? 'share' : workspace,
            worktree_path: worktreePath, source_cwd: sourceCwd, brief: args.goal, task_summary: args.goal.slice(0, 120),
            error: null, parked_on: null,
          }, { sessionsDir: sessions, hostConversationId: hostId, cwd: sourceCwd });
        }
        saveRun(file, record);
        return true;
      };
      const reservation = parentClaimPath(lead, swarmParent, sessions);
      return reservation ? withLock(reservation, persist, { attempts: 120, delayMs: 25 }) : persist();
    }, { attempts: 80, delayMs: 25 });
    const matching = target ? candidates.filter(run => cliOf(run) === target.cli && run.model === target.model) : [];
    for (const candidate of [...matching, null]) {
      resume = Boolean(candidate || args.session_id);
      sessionId = candidate?.session_id ?? initialSessionId;
      if (await claim(candidate)) break;
    }
  } catch (error) {
    if (inspectReservation) await releaseInspectReservation(inspectReservation, id);
    if (record?.implicit_swarm_worker && existsSync(file)) {
      saveRun(file, { ...record, state: 'failed', error: error.message, finished_at: new Date().toISOString() });
    }
    try { rmdirSync(directory); } catch { /* The claim may already contain state. */ }
    throw error;
  }
  const host = { configPath: config, sessionsDir: sessions, magpieConfigDir, options: { exec: true },
    probeTimeoutMs, swarmFork, swarmWake, dispatchPolicy, policyConversationId: policyHost, allowSandboxUpgrade: !legacyNative, worktreePath, sourceCwd, sandboxCeiling, workerContext,
    gptLead: record.gpt_lead,
    ...(!record.implicit_swarm_worker && record.swarm_id ? { swarmId: record.swarm_id, swarmAgent: record.swarm_agent } : {}) };
  const request = { ...args, cwd, access: record.access, session_id: resume ? sessionId : undefined,
    ...(timeoutSec !== undefined ? { timeout_sec: timeoutSec } : {}),
    host_conversation_id: hostId, gemini_family: args.gemini_family || (!policyHost || hostContext.conversation_id === policyHost ? hostContext.gemini_family : undefined) };
  const launchEnv = { ...env };
  if (host.swarmId) {
    launchEnv.GEMPT_SWARM_ID = host.swarmId;
    launchEnv.GEMPT_AGENT_NAME = host.swarmAgent;
    launchEnv.GEMPT_WORKER_CONTEXT = workerContext;
    launchEnv.GEMPT_RUN_ID = id;
    launchEnv.GEMPT_CONFIG = config;
    launchEnv.GEMPT_SESSIONS_DIR = sessions;
  } else if (record.implicit_swarm_worker) {
    delete launchEnv.GEMPT_SWARM_ID;
    delete launchEnv.GEMPT_AGENT_NAME;
    delete launchEnv.GEMPT_RUN_ID;
    delete launchEnv.GEMPT_WORKER_CONTEXT;
  }
  const packetPath = join(directory, 'dispatch.json');
  try {
    atomicJson(packetPath, { file, record, args: request, host, agent });
    atomicJson(join(directory, 'worker-packet.json'), { file, record, args: request, host, agent });
    const child = await launchDetachedImpl(resolveNodeExecutable({ env }), [workerPath, '--packet', packetPath], {
      cwd: process.cwd(), env: launchEnv, windowsHide: true, detached: true, stdio: 'ignore',
    });
    if (!child.pid) await once(child, 'spawn');
    child.unref?.();
    record.pid = child.pid;
    // The worker may already have published a newer state while CIM returned its PID.
    await withLock(join(sessions, sessionId + '.dispatch.lock'), () => {
      const latest = readJsonSafe(file);
      if (latest?.state === 'queued') saveRun(file, { ...latest, pid: child.pid });
      else if (latest) record = latest;
    }, { attempts: 80, delayMs: 25 });
  } catch (error) {
    if (record.pid) throw error;
    if (inspectReservation) await releaseInspectReservation(inspectReservation, id);
    rmSync(packetPath, { force: true });
    const failed = { ...record, state: 'failed', error: error.message, finished_at: new Date().toISOString() };
    saveRun(file, failed);
    if (record.swarm_id) await notifyRecovered(failed, { sessionsDir: sessions });
    throw error;
  }
  if (args.background === true) return record;
  const result = await waitForRun(id, { sessionsDir: sessions, timeoutSec: Math.max(0, deadline - performance.now()) / 1000 });
  if (returnRecord || legacyNative || ACTIVE_STATES.has(result.state) || result.state === 'interrupted') return result;
  if (!result.result) throw new Error(`${id}: ${result.error || result.state}`);
  return { ...result.result, run_id: id, state: 'finished', access: result.access, work_split: result.work_split,
    execution_timeout_sec: result.execution_timeout_sec, deadline: result.deadline };
}

export async function tryDelegateDispatch(args, {
  env = process.env, configPath = args?.config_path, sessionsDir, magpieConfigDir, agent, waitSec = args?.wait_sec,
} = {}) {
  if (String(env?.GEMPT_DISABLE_IPC_DISPATCH || '').trim() === '1') return null;
  const resolvedConfig = resolveConfigPath(configPath || env?.GEMPT_CONFIG);
  const configDir = dirname(resolvedConfig);
  if (!existsSync(configDir)) return null;
  let candidates = [];
  try {
    candidates = readdirSync(configDir)
      .filter((name) => /^page-server-\d+\.ipc$/.test(name))
      .map((name) => {
        const full = join(configDir, name);
        const st = statSync(full, { throwIfNoEntry: false });
        return { full, mtimeMs: st?.mtimeMs || 0 };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return null;
  }
  const timeoutMs = Math.max(5000, ((Number(waitSec) || 0) + 15) * 1000);
  const resolvedSessions = sessionsDir || env?.GEMPT_SESSIONS_DIR
    ? resolveSessionsDir(sessionsDir || env?.GEMPT_SESSIONS_DIR) : undefined;
  for (const { full } of candidates) {
    const rec = readJsonSafe(full);
    if (!rec || rec.service !== 'gempt-magpie-plugin'
        || !Number.isInteger(rec.port) || rec.port < 1 || rec.port > 65535
        || typeof rec.token !== 'string' || !rec.token
        || !pidAlive(rec.pid)) {
      continue;
    }
    try {
      const response = await fetch(`http://127.0.0.1:${rec.port}/api/internal/dispatch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gempt-ipc-token': rec.token,
        },
        body: JSON.stringify({
          args,
          options: {
            configPath: resolvedConfig,
            ...(resolvedSessions ? { sessionsDir: resolvedSessions } : {}),
            ...(magpieConfigDir ? { magpieConfigDir } : {}),
            ...(agent ? { agent } : {}),
            ...(waitSec !== undefined ? { waitSec } : {}),
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        const payload = await response.json();
        if (payload?.ok && payload.run) return payload.run;
        continue;
      }
      if ([400, 409, 422].includes(response.status)) {
        let message = `Resident dispatch failed with HTTP ${response.status}`;
        try {
          const errBody = await response.json();
          if (errBody?.error) message = String(errBody.error);
        } catch { /* ignore */ }
        throw runError(message, response.status);
      }
    } catch (error) {
      if (error?.status && [400, 409, 422].includes(error.status)) throw error;
    }
  }
  return null;
}
