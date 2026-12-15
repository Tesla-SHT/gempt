import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pidAlive } from '../magpie_plugin/lib/app-server-process.mjs';
import { resolveNodeExecutable } from './node-executable.mjs';

const workerPath = fileURLToPath(new URL('../magpie_plugin/lib/exec-worker.mjs', import.meta.url));
const MAX_POOL_SIZE = 2;

const idlePool = [];
const pendingSpawns = new Set();
const stats = {
  hits: 0,
  misses: 0,
  fallbacks: 0,
  spawned: 0,
};
let exitHookRegistered = false;

function isTestProcess(env = process.env) {
  return process.execArgv.includes('--test')
    || Boolean(env?.NODE_TEST_CONTEXT)
    || process.argv.some((arg) => /(?:^|[\\/])test_[^\\/]+\.m?js$/i.test(arg));
}

export function isExecPoolEnabled(env = process.env) {
  const disable = String(env?.GEMPT_DISABLE_EXEC_POOL ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(disable)) return false;
  const enable = String(env?.GEMPT_ENABLE_EXEC_POOL ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(enable)) return true;
  return !isTestProcess(env);
}

function resolveTargetPoolSize(env = process.env, overrideSize) {
  const raw = overrideSize ?? env?.GEMPT_EXEC_POOL_SIZE;
  if (raw === undefined || raw === null || raw === '') return 1;
  const num = Number(raw);
  if (!Number.isFinite(num)) return 1;
  return Math.max(0, Math.min(MAX_POOL_SIZE, Math.trunc(num)));
}

function registerExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', shutdownExecPool);
}

function removeFromIdle(entry) {
  const idx = idlePool.indexOf(entry);
  if (idx >= 0) idlePool.splice(idx, 1);
}

function disposeWorker(entry) {
  if (!entry) return;
  removeFromIdle(entry);
  pendingSpawns.delete(entry);
  try { entry.child.disconnect?.(); } catch { /* ignore */ }
  try {
    if (entry.child.exitCode == null && entry.child.signalCode == null) {
      entry.child.kill?.('SIGTERM');
    }
  } catch { /* ignore */ }
}

function spawnStandbyWorker(env = process.env) {
  registerExitHook();
  const childEnv = { ...env };
  for (const key of ['GEMPT_SWARM_ID', 'GEMPT_AGENT_NAME', 'GEMPT_RUN_ID', 'GEMPT_WORKER_CONTEXT']) {
    delete childEnv[key];
  }
  let child;
  try {
    child = spawn(resolveNodeExecutable({ env: childEnv }), [workerPath, '--pool-worker'], {
      cwd: process.cwd(),
      env: childEnv,
      windowsHide: true,
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
  } catch {
    return null;
  }
  child.unref?.();
  stats.spawned++;

  let resolveReady;
  const readyPromise = new Promise((res) => { resolveReady = res; });
  const entry = { child, ready: false, readyPromise };
  pendingSpawns.add(entry);

  const cleanup = () => {
    pendingSpawns.delete(entry);
    removeFromIdle(entry);
    resolveReady(false);
  };

  child.on('message', (msg) => {
    if (msg?.type === 'ready' && !entry.ready && pendingSpawns.has(entry)) {
      entry.ready = true;
      pendingSpawns.delete(entry);
      if (child.connected && child.exitCode == null && child.signalCode == null) {
        idlePool.push(entry);
        resolveReady(true);
      } else {
        cleanup();
      }
    }
  });
  child.once('exit', cleanup);
  child.once('error', cleanup);
  child.once('disconnect', () => {
    if (!entry.claimed) cleanup();
  });
  return entry;
}

export async function warmExecPool({
  env = process.env,
  poolSize,
  awaitReady = false,
  timeoutMs = 5000,
} = /** @type {Record<string, any>} */ ({})) {
  if (!isExecPoolEnabled(env)) {
    return { enabled: false, ready: 0, warming: 0 };
  }
  const target = resolveTargetPoolSize(env, poolSize);
  while (idlePool.length + pendingSpawns.size < target) {
    const entry = spawnStandbyWorker(env);
    if (!entry) break;
  }
  if (awaitReady && pendingSpawns.size > 0 && idlePool.length < target) {
    const pending = [...pendingSpawns];
    const waiters = pending.map((entry) => entry.readyPromise);
    let timedOut = false;
    let timer;
    await Promise.race([
      Promise.all(waiters),
      new Promise((res) => {
        timer = setTimeout(() => { timedOut = true; res(false); }, Math.max(10, timeoutMs));
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut) {
      for (const entry of pending) {
        if (pendingSpawns.has(entry)) disposeWorker(entry);
      }
    }
  }
  return {
    enabled: true,
    ready: idlePool.length,
    warming: pendingSpawns.size,
  };
}

function takeReadyWorker() {
  while (idlePool.length > 0) {
    const entry = idlePool.shift();
    if (!entry || !entry.ready) continue;
    const { child } = entry;
    if (!child.connected || child.exitCode != null || child.signalCode != null || !pidAlive(child.pid)) {
      disposeWorker(entry);
      continue;
    }
    entry.claimed = true;
    return entry;
  }
  return null;
}

export async function acquirePooledWorker(packet, launchEnv = process.env, { timeoutMs = 500, poolSize } = /** @type {Record<string, any>} */ ({})) {
  if (!isExecPoolEnabled(launchEnv)) {
    return null;
  }
  const target = resolveTargetPoolSize(launchEnv, poolSize);
  if (target <= 0) return null;

  const entry = takeReadyWorker();
  if (!entry) {
    stats.misses++;
    void warmExecPool({ env: launchEnv, poolSize: target });
    return null;
  }

  const { child } = entry;
  const accepted = await new Promise((resolveAccepted) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onMsg);
      child.off('exit', onFail);
      child.off('error', onFail);
      child.off('disconnect', onFail);
      resolveAccepted(ok);
    };
    const onMsg = (msg) => {
      if (msg?.type === 'accepted' && Number.isInteger(msg.pid)) finish(true);
    };
    const onFail = () => finish(false);
    const timer = setTimeout(() => finish(false), Math.max(50, timeoutMs));
    timer.unref?.();
    child.on('message', onMsg);
    child.once('exit', onFail);
    child.once('error', onFail);
    child.once('disconnect', onFail);
    try {
      child.send({ type: 'run', packet, env: launchEnv });
    } catch {
      finish(false);
    }
  });

  if (!accepted) {
    stats.fallbacks++;
    disposeWorker(entry);
    void warmExecPool({ env: launchEnv, poolSize: target });
    return null;
  }

  stats.hits++;
  try { child.disconnect?.(); } catch { /* ignore */ }
  child.unref?.();
  void warmExecPool({ env: launchEnv, poolSize: target });
  return { pid: child.pid, pooled: true, child };
}

export function shutdownExecPool() {
  for (const entry of [...idlePool, ...pendingSpawns]) {
    disposeWorker(entry);
  }
  idlePool.length = 0;
  pendingSpawns.clear();
}

export function getExecPoolStats(env = process.env) {
  return {
    enabled: isExecPoolEnabled(env),
    targetSize: resolveTargetPoolSize(env),
    ready: idlePool.length,
    warming: pendingSpawns.size,
    hits: stats.hits,
    misses: stats.misses,
    fallbacks: stats.fallbacks,
    spawned: stats.spawned,
  };
}
