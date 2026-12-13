import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hookStatePath, readJsonSafe, resolveSessionsDir } from './config.mjs';
import { listActiveRunRecords, listRecentSourceCwds, runStoreEnabled, syncRunIndexWithDisk } from './run-store.mjs';
import { saveRun } from './runs-io.mjs';
import { atomicJson, withLockSync } from './state.mjs';

const ACTIVE_STATES = new Set(['queued', 'running', 'waiting_gemini']);
const REAP_ERROR = 'reaped_dead_local_process';

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'EPERM') return true;
    if (error.code === 'ESRCH') return false;
    return true;
  }
}

function timestampMs(value) {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string') return Date.parse(value);
  return NaN;
}

function heartbeatMs(record, stat) {
  return [record.progress?.updated_at, record.updated_at, record.heartbeat_at,
    record.last_heartbeat_at, record.started_at, record.created_at, stat?.mtimeMs]
    .map(timestampMs).find(Number.isFinite);
}

function isRemoteRun(record) {
  const source = String(record.source || '').toLowerCase();
  const transport = String(record.transport || '').toLowerCase();
  const turnId = record.turn_id || record.progress?.turn_id;
  const threadId = record.codex_thread_id || record.thread_id || record.progress?.thread_id;
  return Boolean(record.remote_turn_unconfirmed || record.remote === true || record.ssh === true
    || record.remote_host || record.ssh_host || record.runner_meta?.remote === true || record.runner_meta?.ssh === true
    || ['remote', 'ssh'].includes(source) || ['remote', 'ssh'].includes(transport) || turnId || threadId);
}

function deadReason(record, stat, options) {
  if (record.pid !== undefined && record.pid !== null) {
    return options.isAlive(record.pid) ? null : 'pid_exited';
  }
  if (!Number.isFinite(options.maxHeartbeatAgeMs)) return null;
  const heartbeat = heartbeatMs(record, stat);
  return Number.isFinite(heartbeat) && options.nowMs - heartbeat >= options.maxHeartbeatAgeMs ? 'heartbeat_timeout' : null;
}

function releaseInspectReservation(record, sessionsDir) {
  if (record.work_split !== 'assist' || !record.host_conversation_id || !record.config_path) return;
  const path = hookStatePath(record.config_path, record.host_conversation_id);
  withLockSync(path + '.node.lock', () => {
    const state = readJsonSafe(path);
    const runIds = state?.assist_dispatch?.run_ids;
    if (!Array.isArray(runIds) || !runIds.includes(record.run_id)) return;
    state.assist_dispatch.run_ids = runIds.filter((id) => id !== record.run_id);
    atomicJson(path, state);
  });
}

async function releaseWorkerStatus(record, options) {
  releaseInspectReservation(record, options.sessionsDir);
  if (!record.swarm_id || !record.swarm_agent || record.implicit_swarm_worker) return;
  const { onWorkerTurnFinished } = await import('./swarm-engine.mjs');
  const file = join(options.sessionsDir, 'runs', record.run_id, 'state.json');
  await onWorkerTurnFinished({
    swarmId: record.swarm_id, swarmAgent: record.swarm_agent, runId: record.run_id,
    sessionId: record.session_id, startedAt: record.started_at, outcome: record,
    result: record.result, error: REAP_ERROR, recovered: true,
    sessionsDir: options.sessionsDir, configPath: record.config_path || options.configPath, env: options.env,
    beforeDelivery(boardStats) {
      if (!record.run_id) return;
      const latest = readJsonSafe(file);
      if (latest) saveRun(file, { ...latest, ...boardStats }, { sessionsDir: options.sessionsDir });
    },
  });
}

const lastSweep = new Map();
const lastRosterSweep = new Map();
const sweepInterval = 3_600_000;

async function sweepStaleWaitingRoster({ sessionsDir, nowMs }) {
  const prev = lastRosterSweep.get(sessionsDir);
  if (prev != null && nowMs - prev < sweepInterval) return 0;
  lastRosterSweep.set(sessionsDir, nowMs);
  try {
    const { reapStaleWaitingRoster } = await import('./swarm-bus.mjs');
    const res = await reapStaleWaitingRoster({ sessionsDir, nowMs });
    return res?.count || 0;
  } catch {
    return 0;
  }
}

async function sweepWorktreeMetadata(sources, { sessionsDir, nowMs, env }) {
  if (!sources.size) return;
  const { pruneWorktreeMetadata, worktreeCommonDir } = await import('./worktrees.mjs');
  for (const [path, at] of lastSweep) if (nowMs - at >= sweepInterval) lastSweep.delete(path);
  const seen = new Set();
  for (const cwd of sources) {
    try {
      if (lastSweep.has(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) continue;
      lastSweep.set(cwd, nowMs);
      const repo = worktreeCommonDir(cwd, env);
      if (!repo || seen.has(repo)) continue;
      seen.add(repo);
      const key = createHash('sha256').update(repo).digest('hex');
      const stamp = join(sessionsDir, '.worktree-prune', `${key}.json`);
      const previous = readJsonSafe(stamp)?.at;
      if (nowMs - previous < sweepInterval) {
        lastSweep.set(cwd, previous);
        continue;
      }
      atomicJson(stamp, { at: nowMs });
      pruneWorktreeMetadata(cwd, env);
    } catch {}
  }
}

export async function reapDeadLocalRuns(options = /** @type {Record<string, any>} */ ({})) {
  const sessionsDir = resolveSessionsDir(options.sessionsDir);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const maxHeartbeatAgeMs = options.maxHeartbeatAgeMs;
  if (maxHeartbeatAgeMs !== undefined && (!Number.isFinite(maxHeartbeatAgeMs) || maxHeartbeatAgeMs < 0)) {
    throw new TypeError('maxHeartbeatAgeMs must be a non-negative finite number.');
  }
  const settings = { sessionsDir, nowMs, maxHeartbeatAgeMs, isAlive: options.isAlive || isPidAlive,
    configPath: options.configPath, env: options.env || process.env };
  const result = { scanned: 0, reaped: [], dead_local_runs: [], skipped_remote: 0, errors: [] };
  const runsDir = join(sessionsDir, 'runs');
  if (!statSync(runsDir, { throwIfNoEntry: false })) return result;
  const sources = new Set();
  const processCandidate = async (runId) => {
    const directory = join(runsDir, runId);
    const file = join(directory, 'state.json');
    try {
      const stat = statSync(file);
      const record = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof record.source_cwd === 'string' && record.source_cwd) sources.add(record.source_cwd);
      if (!ACTIVE_STATES.has(record.state)) return;
      result.scanned++;
      if (!settings.includeRemote && isRemoteRun(record)) {
        result.skipped_remote++;
        return;
      }
      if (!deadReason(record, stat, settings)) return;
      const reaped = withLockSync(join(directory, 'reconcile.lock'), () => {
        const latest = JSON.parse(readFileSync(file, 'utf8'));
        if (!ACTIVE_STATES.has(latest.state)) return null;
        if (!settings.includeRemote && isRemoteRun(latest)) return null;
        const latestStat = statSync(file);
        if (!deadReason(latest, latestStat, settings)) return null;
        const finishedAt = new Date(nowMs).toISOString();
        const failed = {
          ...latest, state: 'failed', error: REAP_ERROR, finished_at: finishedAt, reaped_at: finishedAt,
          waiting_since: null, pending_tool_call: null,
          progress: { ...latest.progress, phase: 'failed', updated_at: finishedAt },
        };
        delete failed.pending_tool_calls;
        delete failed.remote_turn_unconfirmed;
        delete failed.unconfirmed_at;
        delete failed.worker_pid_exited;
        saveRun(file, failed, { sessionsDir });
        return failed;
      });
      if (!reaped) return;
      result.reaped.push(reaped);
      await releaseWorkerStatus(reaped, settings);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      result.errors.push({ run_id: runId, error: error.message });
    }
  };

  if (runStoreEnabled() && syncRunIndexWithDisk(sessionsDir)) {
    for (const cwd of listRecentSourceCwds({ sessionsDir, limit: 64 }) || []) sources.add(cwd);
    for (const record of listActiveRunRecords({ sessionsDir }) || []) {
      if (!/^[a-f0-9]{32}$/.test(record?.run_id || '')) continue;
      await processCandidate(record.run_id);
    }
  } else {
    let entries;
    try { entries = readdirSync(runsDir, { withFileTypes: true }); }
    catch (error) {
      if (error.code === 'ENOENT') return result;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name)) continue;
      await processCandidate(entry.name);
    }
  }
  await sweepWorktreeMetadata(sources, settings);
  const staleWaitingReaped = await sweepStaleWaitingRoster(settings);
  if (staleWaitingReaped > 0) result.stale_waiting_reaped = staleWaitingReaped;
  result.dead_local_runs = result.reaped.map(({ run_id, state, error, finished_at }) =>
    ({ run_id, state, error, finished_at }));
  return result;
}
