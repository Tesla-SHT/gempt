import { existsSync, readdirSync, statSync, watch } from 'node:fs';
import { join } from 'node:path';
import { resolveSessionsDir } from './config.mjs';
import { resolveRunDbPath } from './run-store.mjs';
import { resolveSwarmDbPath } from './swarm-bus.mjs';

const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_POLL_MS = 200;
const DEFAULT_DEBOUNCE_MS = 50;
const RUN_ID_RE = /^[a-f0-9]{32}$/;
const MAX_FALLBACK_RUN_SCAN = 24;

function fileSig(filePath) {
  const st = statSync(filePath, { throwIfNoEntry: false });
  if (!st) return '-';
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

function dirSig(dirPath) {
  const st = statSync(dirPath, { throwIfNoEntry: false });
  if (!st) return '-';
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.nlink}`;
}

/**
 * Lightweight zero-dependency SSE hub watching runs.sqlite / sessions/runs/
 * and swarm.sqlite for push-based UI updates with debounced broadcasts,
 * 15s keepalive pings, and deterministic socket teardown on close().
 */
export function createSseHub({
  sessionsDir,
  keepaliveMs = DEFAULT_KEEPALIVE_MS,
  pollMs = DEFAULT_POLL_MS,
  debounceMs = DEFAULT_DEBOUNCE_MS,
} = /** @type {Record<string, any>} */ ({})) {
  const resolvedSessionsDir = resolveSessionsDir(sessionsDir);
  const runDbPath = resolveRunDbPath(resolvedSessionsDir);
  const swarmDbPath = resolveSwarmDbPath(resolvedSessionsDir);
  const runsDir = join(resolvedSessionsDir, 'runs');

  /** @type {Set<{ res: any, req: any, runId: string | null, swarmId: string | null, channel: 'live' | 'swarm' }>} */
  const clients = new Set();
  /** @type {Map<string, import('node:fs').FSWatcher>} */
  const watchers = new Map();

  let seq = 0;
  let closed = false;
  let keepaliveTimer = null;
  let pollTimer = null;
  let liveDebounceTimer = null;
  let swarmDebounceTimer = null;
  let pendingLiveKind = 'runs';
  /** @type {string | null} */
  let pendingLiveRunId = null;
  /** @type {string | null} */
  let pendingSwarmId = null;

  let lastRunsSig = null;
  let lastStreamSigs = new Map();
  let lastSwarmSig = null;

  function computeRunsSig() {
    const dbSig = `${fileSig(runDbPath)}|${fileSig(runDbPath + '-wal')}|${fileSig(runDbPath + '-shm')}`;
    const dSig = dirSig(runsDir);
    if (existsSync(runDbPath)) return `${dbSig}|${dSig}`;
    // When runs.sqlite has not been created yet, lightly stat recent state.json files.
    let extra = '';
    try {
      if (existsSync(runsDir)) {
        const entries = readdirSync(runsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && RUN_ID_RE.test(entry.name))
          .slice(0, MAX_FALLBACK_RUN_SCAN);
        extra = entries.map((entry) => `${entry.name}:${fileSig(join(runsDir, entry.name, 'state.json'))}`).join(',');
      }
    } catch { /* Best effort fallback scan. */ }
    return `${dbSig}|${dSig}|${extra}`;
  }

  function computeSwarmSig() {
    return `${fileSig(swarmDbPath)}|${fileSig(swarmDbPath + '-wal')}|${fileSig(swarmDbPath + '-shm')}`;
  }

  function watchedRunIds() {
    const ids = new Set();
    for (const client of clients) {
      if (client.channel === 'live' && client.runId) ids.add(client.runId);
    }
    return ids;
  }

  function hasChannelClients(channel) {
    for (const client of clients) {
      if (client.channel === channel) return true;
    }
    return false;
  }

  function safeWrite(client, chunk) {
    if (closed || client.res.destroyed || client.res.writableEnded) {
      removeClient(client);
      return;
    }
    try {
      client.res.write(chunk);
    } catch {
      removeClient(client);
    }
  }

  function broadcastLive(kind = 'runs', runId = null) {
    if (closed || !hasChannelClients('live')) return;
    const payload = JSON.stringify({
      seq: ++seq,
      ts: Date.now(),
      kind,
      ...(runId ? { run_id: runId } : {}),
    });
    const frame = `event: live\ndata: ${payload}\n\n`;
    for (const client of [...clients]) {
      if (client.channel !== 'live') continue;
      if (kind === 'stream' && runId && client.runId && client.runId !== runId) continue;
      safeWrite(client, frame);
    }
  }

  function broadcastSwarm(swarmId = null) {
    if (closed || !hasChannelClients('swarm')) return;
    const nextSeq = ++seq;
    const ts = Date.now();
    for (const client of [...clients]) {
      if (client.channel !== 'swarm') continue;
      if (swarmId && client.swarmId && client.swarmId !== swarmId) continue;
      const effectiveSwarmId = swarmId ?? client.swarmId ?? null;
      const frame = `event: swarm\ndata: ${JSON.stringify({ seq: nextSeq, ts, swarm_id: effectiveSwarmId })}\n\n`;
      safeWrite(client, frame);
    }
  }

  function scheduleLiveBroadcast(kind = 'runs', runId = null) {
    if (closed || !hasChannelClients('live')) return;
    // Preserve 'runs' if a runs-level change coincides with a stream delta, or keep stream if only stream changed.
    if (liveDebounceTimer) {
      if (kind === 'runs') pendingLiveKind = 'runs';
      if (runId) pendingLiveRunId = runId;
      return;
    }
    pendingLiveKind = kind;
    pendingLiveRunId = runId;
    const flush = () => {
      liveDebounceTimer = null;
      const emitKind = pendingLiveKind;
      const emitRunId = pendingLiveRunId;
      pendingLiveKind = 'runs';
      pendingLiveRunId = null;
      broadcastLive(emitKind, emitRunId);
    };
    if (debounceMs <= 0) {
      flush();
    } else {
      liveDebounceTimer = setTimeout(flush, debounceMs);
      liveDebounceTimer.unref?.();
    }
  }

  function scheduleSwarmBroadcast(swarmId = null) {
    if (closed || !hasChannelClients('swarm')) return;
    if (swarmId) pendingSwarmId = swarmId;
    if (swarmDebounceTimer) return;
    const flush = () => {
      swarmDebounceTimer = null;
      const emitSwarmId = pendingSwarmId;
      pendingSwarmId = null;
      broadcastSwarm(emitSwarmId);
    };
    if (debounceMs <= 0) {
      flush();
    } else {
      swarmDebounceTimer = setTimeout(flush, debounceMs);
      swarmDebounceTimer.unref?.();
    }
  }

  function checkRevisions() {
    if (closed || clients.size === 0) return;

    if (hasChannelClients('live')) {
      const nextRunsSig = computeRunsSig();
      if (lastRunsSig !== null && nextRunsSig !== lastRunsSig) {
        lastRunsSig = nextRunsSig;
        scheduleLiveBroadcast('runs', null);
      } else if (lastRunsSig === null) {
        lastRunsSig = nextRunsSig;
      }

      const activeWatched = watchedRunIds();
      for (const id of [...lastStreamSigs.keys()]) {
        if (!activeWatched.has(id)) lastStreamSigs.delete(id);
      }
      for (const runId of activeWatched) {
        const eventsPath = join(runsDir, runId, 'events.jsonl');
        const statePath = join(runsDir, runId, 'state.json');
        const sig = `${fileSig(eventsPath)}|${fileSig(statePath)}`;
        const prev = lastStreamSigs.get(runId);
        lastStreamSigs.set(runId, sig);
        if (prev !== undefined && prev !== sig) {
          const prevEvents = prev.split('|')[0];
          const nextEvents = sig.split('|')[0];
          scheduleLiveBroadcast(nextEvents !== prevEvents ? 'stream' : 'runs', runId);
        }
      }
    }

    if (hasChannelClients('swarm')) {
      const nextSwarmSig = computeSwarmSig();
      if (lastSwarmSig !== null && nextSwarmSig !== lastSwarmSig) {
        lastSwarmSig = nextSwarmSig;
        scheduleSwarmBroadcast(null);
      } else if (lastSwarmSig === null) {
        lastSwarmSig = nextSwarmSig;
      }
    }
  }

  function ensureWatcher(dirPath) {
    if (closed || watchers.has(dirPath) || !existsSync(dirPath)) return;
    try {
      const watcher = watch(dirPath, { persistent: false }, (_eventType, filename) => {
        if (closed) return;
        const name = typeof filename === 'string' ? filename : '';
        if (!name || name.startsWith('runs.sqlite') || name === 'runs') {
          checkRevisions();
        } else if (name.startsWith('swarm.sqlite')) {
          checkRevisions();
        } else if (dirPath === runsDir) {
          checkRevisions();
        }
      });
      watcher.on('error', () => {
        try { watcher.close(); } catch { /* ignore */ }
        watchers.delete(dirPath);
      });
      watchers.set(dirPath, watcher);
    } catch {
      // Fall back silently to lightweight stat polling.
    }
  }

  function startMonitoring() {
    if (closed) return;
    if (lastRunsSig === null && hasChannelClients('live')) lastRunsSig = computeRunsSig();
    if (lastSwarmSig === null && hasChannelClients('swarm')) lastSwarmSig = computeSwarmSig();
    ensureWatcher(resolvedSessionsDir);
    ensureWatcher(runsDir);

    if (!pollTimer && pollMs > 0) {
      pollTimer = setInterval(() => {
        ensureWatcher(resolvedSessionsDir);
        ensureWatcher(runsDir);
        checkRevisions();
      }, pollMs);
      pollTimer.unref?.();
    }
    if (!keepaliveTimer && keepaliveMs > 0) {
      keepaliveTimer = setInterval(() => {
        for (const client of [...clients]) {
          safeWrite(client, ': ping\n\n');
        }
      }, keepaliveMs);
      keepaliveTimer.unref?.();
    }
  }

  function stopMonitoring() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (liveDebounceTimer) {
      clearTimeout(liveDebounceTimer);
      liveDebounceTimer = null;
    }
    if (swarmDebounceTimer) {
      clearTimeout(swarmDebounceTimer);
      swarmDebounceTimer = null;
    }
    for (const watcher of watchers.values()) {
      try { watcher.close(); } catch { /* ignore */ }
    }
    watchers.clear();
    lastRunsSig = null;
    lastSwarmSig = null;
    lastStreamSigs.clear();
  }

  function removeClient(client) {
    if (!clients.delete(client)) return;
    if (clients.size === 0) stopMonitoring();
  }

  function handleRequest(req, res, { channel, url, extraHeaders = {} } = /** @type {Record<string, any>} */ ({})) {
    if (closed) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'server closing' }));
      return;
    }
    const rawRunId = url?.searchParams?.get('run_id') || '';
    const runId = RUN_ID_RE.test(rawRunId) ? rawRunId : null;
    const rawSwarmId = url?.searchParams?.get('swarm_id') || '';
    const swarmId = rawSwarmId && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(rawSwarmId) ? rawSwarmId : null;

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
      'x-accel-buffering': 'no',
      ...extraHeaders,
    });
    res.flushHeaders?.();
    res.write(': connected\n\n');

    const client = { res, req, runId, swarmId, channel: channel === 'swarm' ? 'swarm' : 'live' };
    clients.add(client);

    if (client.channel === 'live' && runId) {
      const eventsPath = join(runsDir, runId, 'events.jsonl');
      const statePath = join(runsDir, runId, 'state.json');
      lastStreamSigs.set(runId, `${fileSig(eventsPath)}|${fileSig(statePath)}`);
    }

    const cleanup = () => removeClient(client);
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    startMonitoring();
  }

  function notifyLive(kind = 'runs', runId = null) {
    if (closed) return;
    lastRunsSig = computeRunsSig();
    if (runId && RUN_ID_RE.test(runId)) {
      const eventsPath = join(runsDir, runId, 'events.jsonl');
      const statePath = join(runsDir, runId, 'state.json');
      lastStreamSigs.set(runId, `${fileSig(eventsPath)}|${fileSig(statePath)}`);
    }
    scheduleLiveBroadcast(kind === 'stream' ? 'stream' : 'runs', runId);
  }

  function notifySwarm(swarmId = null) {
    if (closed) return;
    lastSwarmSig = computeSwarmSig();
    scheduleSwarmBroadcast(swarmId || null);
  }

  function close() {
    if (closed) return;
    closed = true;
    stopMonitoring();
    for (const client of [...clients]) {
      clients.delete(client);
      try {
        if (!client.res.writableEnded) client.res.end();
      } catch { /* ignore */ }
      try {
        if (!client.res.destroyed) client.res.destroy();
      } catch { /* ignore */ }
    }
  }

  return {
    handleRequest,
    notifyLive,
    notifySwarm,
    checkRevisions,
    close,
    get clientCount() { return clients.size; },
    get closed() { return closed; },
  };
}
