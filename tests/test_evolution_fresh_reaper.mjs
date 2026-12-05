import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPidAlive, reapDeadLocalRuns } from '../core/reaper.mjs';
import { readState } from '../magpie_plugin/lib/backend.mjs';

const testDirectory = dirname(fileURLToPath(import.meta.url));
const deadPid = 999_999_999;

function fixture(t) {
  const root = mkdtempSync(join(testDirectory, '.evolution-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, 'sessions');
  mkdirSync(join(sessionsDir, 'runs'), { recursive: true });
  return { root, sessionsDir };
}

function writeRun(sessionsDir, id, record) {
  const directory = join(sessionsDir, 'runs', id);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'state.json');
  writeFileSync(file, JSON.stringify({ run_id: id, session_id: 'exec-test', ...record }) + '\n');
  return file;
}

function readRun(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

test('fresh-cache readers and writers use v2 filenames', () => {
  const journal = readFileSync(new URL('../core/run-journal.mjs', import.meta.url), 'utf8');
  const hostFresh = readFileSync(new URL('../core/host-fresh.mjs', import.meta.url), 'utf8');
  assert.match(journal, /run-receipts-v2\.jsonl/);
  assert.doesNotMatch(journal, /run-receipts-v1\.jsonl/);
  assert.match(hostFresh, /runs-v2\.json/);
  assert.match(hostFresh, /run-root-v2\.json/);
  assert.match(hostFresh, /\.receipts-v2\.json/);
  assert.doesNotMatch(hostFresh, /run-root-v1\.json|\.receipts\.json|\.fresh-cursors', 'runs\.json'/);
});

test('isPidAlive treats EPERM as alive and ESRCH as dead', (t) => {
  let code = 'EPERM';
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error(code), { code }); });
  assert.equal(isPidAlive(123), true);
  code = 'ESRCH';
  assert.equal(isPidAlive(123), false);
  assert.equal(isPidAlive(null), false);
  assert.equal(isPidAlive(process.pid), false, 'the mock still controls process.kill');
});

test('reapDeadLocalRuns returns a stable empty result before the runs directory exists', async (t) => {
  const root = mkdtempSync(join(testDirectory, '.evolution-empty-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await reapDeadLocalRuns({ sessionsDir: join(root, 'missing') });
  assert.deepEqual(result, { scanned: 0, reaped: [], dead_local_runs: [], skipped_remote: 0, errors: [] });
});

test('reapDeadLocalRuns reaps a dead PID and leaves alive and remote runs untouched', async (t) => {
  const { sessionsDir } = fixture(t);
  const deadId = 'a'.repeat(32);
  const aliveId = 'b'.repeat(32);
  const remoteId = 'c'.repeat(32);
  const deadFile = writeRun(sessionsDir, deadId, {
    source: 'magpie_exec', state: 'running', pid: deadPid,
    pending_tool_call: { call_id: 'stuck' }, pending_tool_calls: [{ call_id: 'stuck' }],
    waiting_since: new Date().toISOString(), progress: { phase: 'running' },
  });
  const aliveFile = writeRun(sessionsDir, aliveId, { source: 'magpie_exec', state: 'running', pid: process.pid });
  const remoteFile = writeRun(sessionsDir, remoteId, { source: 'ssh', state: 'running', pid: deadPid });
  const aliveBefore = readFileSync(aliveFile, 'utf8');
  const remoteBefore = readFileSync(remoteFile, 'utf8');

  const result = await reapDeadLocalRuns({ sessionsDir, isAlive: (pid) => pid === process.pid });

  assert.equal(result.scanned, 3);
  assert.equal(result.skipped_remote, 1);
  assert.equal(result.reaped.length, 1);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.dead_local_runs.map((run) => run.run_id), [deadId]);
  const dead = readRun(deadFile);
  assert.equal(dead.state, 'failed');
  assert.equal(dead.error, 'reaped_dead_local_process');
  assert.equal(dead.pending_tool_call, null);
  assert.equal('pending_tool_calls' in dead, false);
  assert.equal(dead.waiting_since, null);
  assert.equal(dead.progress.phase, 'failed');
  assert.ok(Number.isFinite(Date.parse(dead.finished_at)));
  assert.equal(readFileSync(aliveFile, 'utf8'), aliveBefore);
  assert.equal(readFileSync(remoteFile, 'utf8'), remoteBefore);
  assert.equal((await reapDeadLocalRuns({ sessionsDir, isAlive: (pid) => pid === process.pid })).reaped.length, 0);
});

test('reapDeadLocalRuns uses heartbeat age only when no live PID exists', async (t) => {
  const { sessionsDir } = fixture(t);
  const nowMs = Date.parse('2026-01-02T00:00:00.000Z');
  const queuedId = 'd'.repeat(32);
  const aliveId = 'e'.repeat(32);
  const queuedFile = writeRun(sessionsDir, queuedId, {
    source: 'magpie_exec', state: 'queued', pid: null, created_at: '2026-01-01T00:00:00.000Z',
  });
  const aliveFile = writeRun(sessionsDir, aliveId, {
    source: 'magpie_exec', state: 'running', pid: process.pid, created_at: '2026-01-01T00:00:00.000Z',
  });
  const aliveBefore = readFileSync(aliveFile, 'utf8');
  const result = await reapDeadLocalRuns({ sessionsDir, nowMs, maxHeartbeatAgeMs: 60_000,
    isAlive: (pid) => pid === process.pid });
  assert.deepEqual(result.reaped.map((run) => run.run_id), [queuedId]);
  assert.equal(readRun(queuedFile).error, 'reaped_dead_local_process');
  assert.equal(readFileSync(aliveFile, 'utf8'), aliveBefore);
});

test('readState exposes runtime_stale for dead local runs and a stale plugin build', async (t) => {
  const { root, sessionsDir } = fixture(t);
  const configPath = join(root, 'config.json');
  const magpieConfigDir = join(root, 'magpie');
  const agyDir = join(root, 'agy');
  mkdirSync(magpieConfigDir);
  mkdirSync(agyDir);
  writeFileSync(configPath, '{}\n');
  writeFileSync(join(agyDir, 'plugin.json'), JSON.stringify({ name: 'gempt', version: '0.0.0' }) + '\n');
  const runId = 'f'.repeat(32);
  writeRun(sessionsDir, runId, { source: 'magpie_exec', state: 'running', pid: deadPid });
  const appServer = { getStatus: () => ({ running: false, healthy: false, degraded: false,
    ws_url: null, pid: null, gateway_url: null, error: null }) };

  const state = await readState({ overview: true, configPath, sessionsDir, magpieConfigDir,
    antigravityPluginDir: agyDir, appServer });

  assert.equal(typeof state.runtime_stale, 'object');
  assert.equal(state.runtime_stale.stale, true);
  assert.equal(state.runtime_stale.plugin_stale, true);
  assert.equal(state.runtime_stale.sidecar_stale, false);
  assert.deepEqual(state.runtime_stale.dead_local_runs.map((run) => run.run_id), [runId]);
  assert.deepEqual(state.runtime_stale.reasons.sort(), ['dead_local_runs', 'plugin_build']);
  assert.equal(state.active_runs.some((run) => run.run_id === runId), false);
  assert.equal(existsSync(join(sessionsDir, 'runs', runId, 'state.json')), true);

  const next = await readState({ overview: true, configPath, sessionsDir, magpieConfigDir,
    antigravityPluginDir: agyDir, appServer });
  assert.equal(next.runtime_stale.stale, true);
  assert.deepEqual(next.runtime_stale.dead_local_runs, []);
});
