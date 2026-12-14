import { isInterruptedError } from '../../core/run-pipeline.mjs';
import { createWorkspaceCheckpoint } from '../../core/checkpoints.mjs';
import { captureProcessIdentity } from '../../core/process-identity.mjs';
import { createExecutionTools } from './tools.mjs';
import { ACTIVE_STATES, cascadeChildRuns, interruptRun, readRun, runDirectory, runCancelRequested, runnerCanReconcile, saveCompletedRun, saveRun } from '../../core/runs.mjs';
import { TurnInterrupted } from './app-server-run.mjs';
import { closeSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockStaleMsForBudget, withLock } from '../../core/state.mjs';

export function captureTurnCheckpoint(cwd, env = process.env) {
  if (typeof cwd !== 'string' || !cwd.trim()) return { ok: false, skipped: true };
  try {
    const checkpoint = createWorkspaceCheckpoint(cwd, { env });
    if (checkpoint?.ok && checkpoint.oid) {
      return {
        ok: true,
        oid: checkpoint.oid,
        tree_oid: checkpoint.tree_oid,
        created_at: checkpoint.created_at,
      };
    }
    return { ok: false, skipped: true };
  } catch (error) {
    // Fail-open when cwd is not a Git repository or checkpointing is unavailable.
    return { ok: false, skipped: true, reason: String(error?.message || error) };
  }
}

let diagnosticFd;
let packet;
let outcome;
let saved = false;

function terminalRecord(latest, outcome) {
  const board = outcome?.result ? {
    ...(outcome.result.board_tool_mode ? { board_tool_mode: outcome.result.board_tool_mode } : {}),
    ...(typeof outcome.result.board_capable === 'boolean' ? { board_capable: outcome.result.board_capable } : {}),
    ...(Number.isInteger(outcome.result.board_tool_errors) && outcome.result.board_tool_errors > 0
      ? { board_tool_errors: outcome.result.board_tool_errors } : {}),
  } : {};
  const finished = { ...latest, ...outcome, ...board, pending_tool_call: null, pending_approval: null, waiting_since: null, finished_at: new Date().toISOString() };
  if (outcome.state === 'finished') delete finished.error;
  if (!outcome.remote_turn_unconfirmed) {
    delete finished.remote_turn_unconfirmed;
    delete finished.unconfirmed_at;
  }
  if (finished.progress) finished.progress = { ...finished.progress, phase: outcome.state, updated_at: finished.finished_at };
  return finished;
}

function diagnose(message) {
  try { writeSync(diagnosticFd ?? 2, message + '\n'); } catch { /* Still attempt to persist the state if stderr fails. */ }
}

function fatal(error, origin) {
  diagnose(`exec-worker ${origin}: ${error?.stack || error}`);
  if (packet?.file && !saved) {
    try {
      let latest = packet.record;
      try { latest = readRun(latest.run_id, packet.host.sessionsDir); }
      catch (readError) { diagnose(`Failed to read latest run: ${readError.message}`); }
      const failed = { state: 'failed', error: String(error?.message || error) };
      const unknown = outcome ? outcome.remote_turn_unconfirmed
        : (latest.turn_id || latest.progress?.turn_id) && !['interrupted', 'failed', 'completed'].includes(latest.progress?.phase);
      if (unknown && runnerCanReconcile(latest)) {
        failed.remote_turn_unconfirmed = true;
        failed.unconfirmed_at = outcome?.unconfirmed_at || latest.unconfirmed_at || new Date().toISOString();
      }
      saveCompletedRun(packet.file, terminalRecord({ ...latest, progress: latest.progress || {} }, failed), packet.host.sessionsDir);
    } catch (saveError) {
      diagnose(`Failed to persist worker failure: ${saveError.stack || saveError}`);
    }
  }
  process.exit(1);
}

function syncProcessEnv(nextEnv) {
  if (!nextEnv || typeof nextEnv !== 'object') return;
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(nextEnv, key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(nextEnv)) {
    if (value === undefined || value === null) delete process.env[key];
    else process.env[key] = String(value);
  }
}

function registerExitCleanup(file) {
  process.once('exit', (code) => {
    if (diagnosticFd !== undefined) {
      try { closeSync(diagnosticFd); } catch { /* ignore */ }
    }
    if (code !== 0 || !file) return;
    const log = join(dirname(file), 'worker.stderr.log');
    try {
      if (statSync(log, { throwIfNoEntry: false })?.size === 0) unlinkSync(log);
    } catch { /* Best-effort cleanup on exit. */ }
  });
}

async function runWorkerPacket(activePacket) {
  const { file, record, args, host, agent } = activePacket;
  diagnosticFd ??= openSync(join(dirname(file), 'worker.stderr.log'), 'a', 0o600);
  registerExitCleanup(file);
  const running = { ...record, state: 'running', pid: process.pid, pid_identity: captureProcessIdentity(process.pid), started_at: new Date().toISOString() };
  let watchParent;
  if (record.parent_run_id) {
    const parentFile = join(runDirectory(record.parent_run_id, host.sessionsDir), 'state.json');
    let reclaiming = false;
    watchParent = setInterval(async () => {
      if (reclaiming) return;
      let parent;
      try { parent = readRun(record.parent_run_id, host.sessionsDir); }
      catch (error) { if (error.status !== 404) return; }
      if (parent && ACTIVE_STATES.has(parent.state) && !runCancelRequested(parentFile)) return;
      reclaiming = true;
      try { await interruptRun(record.run_id, host); }
      catch (error) { diagnose(`Parent watchdog failed to interrupt helper: ${error.message}`); }
      finally { reclaiming = false; }
    }, 1000);
    watchParent.unref();
  }
  const isSwarm = Boolean(record.swarm_id || host.swarmId);
  try {
    const started = await withLock(join(host.sessionsDir, `${record.session_id}.dispatch.lock`), () => {
      if (readRun(record.run_id, host.sessionsDir).state !== 'queued') return false;
      saveRun(file, running);
      return true;
    }, { attempts: 80, delayMs: 25 });
    if (started) {
      if (runCancelRequested(file)) throw new TurnInterrupted();
      const effectiveAccess = args?.access || record.access;
      const effectiveSandbox = args?.sandbox || record.sandbox;
      if (effectiveAccess === 'change' && effectiveSandbox !== 'read-only') {
        const checkpointCwd = args?.cwd || record.worktree_path || record.cwd;
        const cp = captureTurnCheckpoint(checkpointCwd, process.env);
        if (cp.ok && cp.oid) {
          running.turn_checkpoint_oid = cp.oid;
          running.turn_checkpoint_at = cp.created_at;
          saveRun(file, { ...readRun(record.run_id, host.sessionsDir), turn_checkpoint_oid: cp.oid, turn_checkpoint_at: cp.created_at });
        }
      }
      const tools = createExecutionTools({
        ...host,
        env: process.env,
        projection: isSwarm && record.implicit_swarm_worker ? record : null,
        execRunFile: file,
        newExecSession: record.session_id,
      });
      const result = await withLock(join(host.sessionsDir, `${record.session_id}.node.lock`),
        () => tools.exec.execute({ ...args, run_id: record.run_id }, { agent }),
        { attempts: 240, delayMs: 25, staleMs: lockStaleMsForBudget(record.execution_timeout_sec) });
      outcome = { state: 'finished', result };
    }
  } catch (err) {
    const interrupted = isInterruptedError(err);
    if (!interrupted || err?.stderr || err?.detail) diagnose(`exec-worker: ${err?.stack || err}`);
    outcome = { state: interrupted ? 'interrupted' : 'failed', error: String(err?.message || err),
      ...(err?.code === 'RUN_STALLED' ? { code: err.code } : {}),
      ...(err?.budget_guard ? { budget_guard: err.budget_guard } : {}),
      ...(err?.remoteTurnUnconfirmed ? { remote_turn_unconfirmed: true, unconfirmed_at: new Date().toISOString() } : {}) };
  } finally { clearInterval(watchParent); }

  if (outcome) {
    const latest = readRun(record.run_id, host.sessionsDir);
    const finished = terminalRecord(latest, outcome);
    saveCompletedRun(file, finished, host.sessionsDir);
    saved = true;
    try { await cascadeChildRuns(finished, host); }
    catch (error) { diagnose(`Failed to reclaim helpers: ${error.message}`); }
    if (isSwarm) {
      try {
        const { onWorkerTurnFinished } = await import('../../core/swarm-engine.mjs');
        await onWorkerTurnFinished({
          swarmId: record.swarm_id || host.swarmId,
          swarmAgent: record.swarm_agent || host.swarmAgent,
          runId: record.run_id,
          sessionId: finished.result?.session_id || record.session_id,
          startedAt: running.started_at,
          outcome: finished,
          result: finished.result,
          error: finished.error,
          sessionsDir: host.sessionsDir,
          configPath: host.configPath,
          env: process.env,
          beforeDelivery(boardStats) {
            Object.assign(finished, boardStats);
            if (finished.result) Object.assign(finished.result, boardStats);
            saveRun(file, finished);
          },
        });
      } catch (error) { diagnose(`Failed to sync completed run: ${error.message}`); }
    }
  }
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
  }
}

if (isDirectEntry()) {
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', (reason) => fatal(reason, 'unhandledRejection'));
  if (process.argv.includes('--pool-worker')) {
    let jobStarted = false;
    const idleTtlMs = Math.max(1000, Number(process.env.GEMPT_EXEC_POOL_IDLE_TTL_MS) || 120_000);
    const idleTimer = setTimeout(() => {
      if (!jobStarted) process.exit(0);
    }, idleTtlMs);
    process.on('disconnect', () => {
      if (!jobStarted) process.exit(0);
    });
    const runMsg = await new Promise((resolveRun) => {
      const onMessage = (msg) => {
        if (msg?.type === 'run' && msg.packet && !jobStarted) {
          jobStarted = true;
          clearTimeout(idleTimer);
          process.off('message', onMessage);
          resolveRun(msg);
        }
      };
      process.on('message', onMessage);
      process.send?.({ type: 'ready', pid: process.pid });
    });
    syncProcessEnv(runMsg.env || {});
    packet = runMsg.packet;
    process.send?.({ type: 'accepted', pid: process.pid });
    await runWorkerPacket(packet);
    process.exit(process.exitCode ?? 0);
  } else {
    const packetPath = process.argv[2] === '--packet' && process.argv[3];
    if (packetPath) {
      diagnosticFd = openSync(join(dirname(packetPath), 'worker.stderr.log'), 'a', 0o600);
      packet = JSON.parse(readFileSync(packetPath, 'utf8'));
      unlinkSync(packetPath);
    } else {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      packet = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    await runWorkerPacket(packet);
  }
}
