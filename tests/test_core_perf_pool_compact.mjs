import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { restoreCommandOutput } from '../core/command-output.mjs';
import { compactRunsDatabase } from '../core/db-compact.mjs';
import { acquirePooledWorker, getExecPoolStats, shutdownExecPool, warmExecPool } from '../core/exec-pool.mjs';
import { reapDeadLocalRuns } from '../core/reaper.mjs';
import {
  closeRunStoreCache,
  listActiveRunRecords,
  listRecentConversationIds,
  listRecentHostRuns,
  listRecentSourceCwds,
  openRunStoreSync,
  readIndexedRun,
  syncRunIndexWithDisk,
} from '../core/run-store.mjs';
import { canAutoForkSession, canReuseSession, changedFiles, compactRunReceipt, recentExecRuns } from '../core/runs-io.mjs';
import { queryEconomistAnalytics } from '../core/economist-telemetry.mjs';
import { dispatchRun, listActiveRoster, readRun, waitForRun } from '../core/runs.mjs';
import { openDatabaseSync } from '../core/sqlite.mjs';
import { readTokenRatio } from '../magpie_plugin/lib/token-ratio.mjs';

const testDir = dirname(fileURLToPath(import.meta.url));

function makeTmp(t, prefix = 'gempt-m2-fixture-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    shutdownExecPool();
    closeRunStoreCache(join(dir, 'sessions'));
    closeRunStoreCache(dir);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  });
  return dir;
}

function writeDiskRun(sessionsDir, id, record) {
  const dir = join(sessionsDir, 'runs', id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'state.json');
  const full = {
    run_id: id,
    session_id: `exec-${id.slice(0, 8)}`,
    source: 'magpie_exec',
    state: 'finished',
    host_conversation_id: 'host-m2',
    cwd: sessionsDir,
    created_at: '2026-01-01T00:00:00.000Z',
    finished_at: '2026-01-01T00:00:05.000Z',
    ...record,
  };
  writeFileSync(file, JSON.stringify(full) + '\n');
  return { file, record: full };
}

function makeMockClaude(dir, captureFile) {
  const scriptPath = join(dir, 'mock-claude.mjs');
  writeFileSync(scriptPath, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--resume ID --effort LEVEL --fork-session');
  process.exit(0);
}
if (args.includes('--version')) {
  console.log('claude 2.0.0');
  process.exit(0);
}
let stdinText = '';
for await (const chunk of process.stdin) stdinText += chunk;
const resumeIdx = args.indexOf('--resume');
const sessionId = resumeIdx >= 0 ? args[resumeIdx + 1] : 'claude-m2-' + Date.now();
appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  pid: process.pid,
  args,
  stdinLen: stdinText.length,
  swarmId: process.env.GEMPT_SWARM_ID || null,
  staleKey: process.env.GEMPT_STALE_POOL_KEY || null,
  marker: process.env.GEMPT_POOL_TEST_MARKER || null,
}) + '\\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }));
console.log(JSON.stringify({
  type: 'assistant',
  message: {
    id: 'msg_1',
    content: [{ type: 'text', text: 'Mock claude done.' }],
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40 },
  },
}));
console.log(JSON.stringify({
  type: 'result',
  session_id: sessionId,
  result: 'Mock claude done.',
  usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40 },
  is_error: false,
}));
`);
  if (process.platform !== 'win32') chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('run-store v4 migrates v2 DB, backfills columns before creating indexes, and serves indexed queries', (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const dbPath = join(sessionsDir, 'runs.sqlite');

  // Create a legacy v2 runs table without finished_at / source_cwd / remote_turn_unconfirmed.
  const v2 = openDatabaseSync(dbPath);
  v2.exec(`
    CREATE TABLE runs (
      run_id TEXT PRIMARY KEY,
      host_conversation_id TEXT,
      state TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      root_run_id TEXT,
      parent_run_id TEXT,
      session_id TEXT,
      mtime_ms REAL,
      size INTEGER,
      dev INTEGER,
      ino INTEGER,
      ctime_ms REAL,
      state_json TEXT NOT NULL
    );
    PRAGMA user_version = 2;
  `);
  const nowIso = new Date().toISOString();
  const finId = '1'.repeat(32);
  const failId = '2'.repeat(32);
  const unconfId = '3'.repeat(32);
  const activeId = '4'.repeat(32);
  const rows = [
    {
      run_id: finId, host_conversation_id: 'host-a', state: 'finished', updated_at: nowIso, created_at: nowIso,
      session_id: 'exec-11111111', finished_at: nowIso, source_cwd: '/tmp/proj-a', cwd: '/tmp/proj-a',
      source: 'magpie_exec',
    },
    {
      run_id: failId, host_conversation_id: 'host-a', state: 'failed', updated_at: nowIso, created_at: nowIso,
      session_id: 'exec-22222222', finished_at: nowIso, cwd: '/tmp/proj-a',
      source: 'magpie_exec', error: 'budget_guard',
    },
    {
      run_id: unconfId, host_conversation_id: 'host-b', state: 'outcome_unknown', updated_at: nowIso, created_at: nowIso,
      session_id: 'exec-33333333', remote_turn_unconfirmed: true, cwd: '/tmp/proj-b',
      source: 'magpie_exec',
    },
    {
      run_id: activeId, host_conversation_id: 'host-a', state: 'running', updated_at: nowIso, created_at: nowIso,
      session_id: 'exec-44444444', pid: 999_999_999, cwd: '/tmp/proj-a',
      source: 'magpie_exec',
    },
  ];
  for (const r of rows) {
    v2.run(
      'INSERT INTO runs (run_id, host_conversation_id, state, updated_at, created_at, session_id, state_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      r.run_id, r.host_conversation_id, r.state, r.updated_at, r.created_at, r.session_id, JSON.stringify(r),
    );
  }
  v2.close();

  const db = openRunStoreSync(sessionsDir, { backfill: false });
  t.after(() => db.close());
  assert.equal(Number(db.get('PRAGMA user_version').user_version), 4);
  assert.match(db.get("SELECT sql FROM sqlite_master WHERE name='idx_runs_state_active'").sql, /waiting_approval/);
  const cols = new Set(db.all("PRAGMA table_info('runs')").map((c) => c.name));
  assert.ok(cols.has('finished_at'));
  assert.ok(cols.has('source_cwd'));
  assert.ok(cols.has('remote_turn_unconfirmed'));

  const indexes = new Set(db.all("PRAGMA index_list('runs')").map((i) => i.name));
  for (const name of ['idx_runs_host_finished', 'idx_runs_state_active', 'idx_runs_meta_updated', 'idx_runs_meta_host_updated']) {
    assert.ok(indexes.has(name), `missing index ${name}`);
  }

  const migratedFail = db.get('SELECT finished_at, source_cwd, remote_turn_unconfirmed FROM runs WHERE run_id=?', failId);
  assert.equal(migratedFail.finished_at, nowIso);
  assert.equal(migratedFail.source_cwd, '/tmp/proj-a');
  assert.equal(migratedFail.remote_turn_unconfirmed, 0);
  const migratedUnconf = db.get('SELECT remote_turn_unconfirmed FROM runs WHERE run_id=?', unconfId);
  assert.equal(migratedUnconf.remote_turn_unconfirmed, 1);

  const hostRuns = listRecentHostRuns({
    sessionsDir, db, hostConversationId: 'host-a', states: ['finished', 'failed'], limit: 10,
  });
  assert.deepEqual(hostRuns.map((r) => r.run_id).sort(), [finId, failId]);

  const active = listActiveRunRecords({ sessionsDir, db });
  assert.deepEqual(active.map((r) => r.run_id).sort(), [unconfId, activeId]);
  db.run("UPDATE runs SET state = 'waiting_approval' WHERE run_id = ?", activeId);
  assert.deepEqual(listActiveRunRecords({ sessionsDir, db, includeUnconfirmed: false }).map((row) => row.run_id), [activeId]);

  const convIds = listRecentConversationIds({ sessionsDir, db, sinceIso: '2020-01-01T00:00:00.000Z' });
  assert.deepEqual(convIds.sort(), ['host-a', 'host-b']);

  const cwds = listRecentSourceCwds({ sessionsDir, db, limit: 10 });
  assert.deepEqual(cwds.sort(), ['/tmp/proj-a', '/tmp/proj-b']);
});

test('reapDeadLocalRuns, recentExecRuns, and listActiveRoster use SQLite indexes and update runs.sqlite', async (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const nowMs = Date.now();
  const recentIso = new Date(nowMs - 30_000).toISOString();

  const deadId = 'a'.repeat(32);
  const unconfId = 'b'.repeat(32);
  const finId = 'c'.repeat(32);
  const failId = 'd'.repeat(32);

  writeDiskRun(sessionsDir, deadId, {
    state: 'running', pid: process.pid, host_conversation_id: 'host-reap', source_cwd: root, created_at: recentIso,
  });
  writeDiskRun(sessionsDir, unconfId, {
    state: 'outcome_unknown', cli: 'codex', codex_thread_id: 'thr-1', turn_id: 'turn-1',
    remote_turn_unconfirmed: true, host_conversation_id: 'host-reap',
    source_cwd: root, created_at: recentIso, unconfirmed_at: recentIso,
  });
  writeDiskRun(sessionsDir, finId, {
    state: 'finished', host_conversation_id: 'host-reap', cwd: root, source_cwd: root,
    created_at: recentIso, finished_at: recentIso,
  });
  writeDiskRun(sessionsDir, failId, {
    state: 'failed', host_conversation_id: 'host-reap', cwd: root, source_cwd: root,
    created_at: recentIso, finished_at: recentIso, error: 'budget_guard',
  });

  // Sync SQLite index before reaping/lookup.
  assert.equal(syncRunIndexWithDisk(sessionsDir), true);

  const activeRoster = listActiveRoster({ sessionsDir, hostConversationId: 'host-reap' });
  assert.deepEqual(activeRoster.map((r) => r.run_id).sort(), [deadId, unconfId]);

  const candidates = recentExecRuns(sessionsDir, 'host-reap', root, readRun, {
    states: ['finished', 'failed', 'interrupted'],
  });
  assert.deepEqual(candidates.map((r) => r.run_id).sort(), [finId, failId]);

  const reaped = await reapDeadLocalRuns({ sessionsDir, isAlive: () => false });
  // outcome_unknown must be skipped before result.scanned++
  assert.equal(reaped.scanned, 1);
  assert.deepEqual(reaped.reaped.map((r) => r.run_id), [deadId]);
  // saveRun from runs-io.mjs keeps runs.sqlite synchronized with the reaped terminal state.
  const indexedAfter = readIndexedRun(deadId, { sessionsDir });
  assert.equal(indexedAfter.state, 'failed');
  assert.equal(indexedAfter.error, 'reaped_dead_local_process');
});

test('solo dispatchRun produces zero swarm.sqlite or implicit_swarm_worker projections', async (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const gemptDir = join(root, 'gempt');
  const cwd = join(root, 'repo');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(gemptDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const captureFile = join(root, 'claude-calls.jsonl');
  const mockClaude = makeMockClaude(root, captureFile);
  const configPath = join(gemptDir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:1', api_key: 'sk-test' },
    codex: { default_sandbox: 'workspace-write', timeout_sec: 60 },
    execution: { default_cli: 'claude', cli_paths: { claude: mockClaude } },
    routing_policy: { default_tier: 'sonnet', failover_mode: 'paired', pairings: { neon: 'claude/claude-sonnet-4' } },
    economist: { enabled: true, mode: 'active' },
  }));

  const env = {
    ...process.env,
    GEMPT_CONFIG: configPath,
    GEMPT_SESSIONS_DIR: sessionsDir,
    GEMPT_DISABLE_IPC_DISPATCH: '1',
    GEMPT_DISABLE_EXEC_POOL: '1',
  };

  const soloRes = await dispatchRun({
    goal: 'Inspect solo non-swarm run',
    cwd,
    access: 'inspect',
    sandbox: 'read-only',
    cli: 'claude',
    model: 'claude/claude-sonnet-4',
    host_conversation_id: 'conv-solo-noswarm',
    background: true,
  }, { configPath, sessionsDir, env });

  const soloDone = await waitForRun(soloRes.run_id, { sessionsDir, timeoutSec: 15 });
  assert.equal(soloDone.state, 'finished', soloDone.error);
  assert.equal(soloDone.swarm_id, undefined);
  assert.equal(soloDone.swarm_agent, undefined);
  assert.equal(soloDone.implicit_swarm_worker, undefined);
  assert.equal(existsSync(join(sessionsDir, 'swarm.sqlite')), false, 'solo run must not create swarm.sqlite');

  // Verify Economist telemetry recorded on dispatch AND actual usage backfilled by saveCompletedRun
  const analytics = queryEconomistAnalytics(sessionsDir, { range: '7d' });
  assert.equal(analytics.summary.total_decisions, 1);
  assert.equal(analytics.recent[0].run_id, soloRes.run_id);
  assert.equal(analytics.recent[0].actual_input_tokens, 140);
  assert.equal(analytics.recent[0].actual_cached_tokens, 40);
  assert.equal(analytics.recent[0].actual_output_tokens, 20);
  assert.ok(analytics.recent[0].actual_cache_hit_ratio > 0);
});

test('reapDeadLocalRuns and readTokenRatio handle GEMPT_DISABLE_RUN_INDEX=1 fallback cleanly', async (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const brainDir = join(root, 'brain');
  const convId = 'conv-fallback-test';
  const nowIso = new Date().toISOString();
  const deadId = '9'.repeat(32);
  writeDiskRun(sessionsDir, deadId, {
    state: 'running', pid: 999_999_997, host_conversation_id: convId, created_at: nowIso, finished_at: nowIso, updated_at: nowIso,
  });

  // Warm SQLite path first for readTokenRatio
  const transcriptDir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(join(transcriptDir, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE',
    created_at: nowIso,
    model: 'gemini-3-pro',
    input_tokens: 500,
    output_tokens: 50,
    cache_read_tokens: 100,
    tool_calls: [{ name: 'read_file', args: { Path: 'a.js' } }],
  }) + '\n');

  syncRunIndexWithDisk(sessionsDir);
  const ratioIndexed = readTokenRatio({ sessionsDir, brainDir, magpieConfigDir: '', range: '24h', cacheTtlMs: 0 });
  assert.equal(ratioIndexed.scope, 'gempt_active_sessions');
  assert.equal(ratioIndexed.gemini.in, 500);

  const prev = process.env.GEMPT_DISABLE_RUN_INDEX;
  process.env.GEMPT_DISABLE_RUN_INDEX = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.GEMPT_DISABLE_RUN_INDEX;
    else process.env.GEMPT_DISABLE_RUN_INDEX = prev;
  });

  const ratioFallback = readTokenRatio({ sessionsDir, brainDir, magpieConfigDir: '', range: '24h', cacheTtlMs: 0 });
  assert.equal(ratioFallback.scope, 'gempt_active_sessions');
  assert.equal(ratioFallback.gemini.in, 500);

  const reaped = await reapDeadLocalRuns({ sessionsDir, isAlive: () => false });
  assert.equal(reaped.scanned, 1);
  assert.deepEqual(reaped.reaped.map((r) => r.run_id), [deadId]);
});

test('syncRunIndexWithDisk and readTokenRatio handle minimal and in-place overwritten state.json files', (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const brainDir = join(root, 'brain');
  const nowMs = Date.now();
  const oldIso = new Date(nowMs - 48 * 3600_000).toISOString();
  const recentIso = new Date(nowMs - 30_000).toISOString();

  const transcriptDir = join(brainDir, 'conv-inplace', '.system_generated', 'logs');
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(join(transcriptDir, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE',
    created_at: recentIso,
    model: 'gemini-3-pro',
    input_tokens: 400,
    output_tokens: 40,
    tool_calls: [{ name: 'read_file', args: { Path: 'x.js' } }],
  }) + '\n');

  const otherTranscriptDir = join(brainDir, 'conv-other', '.system_generated', 'logs');
  mkdirSync(otherTranscriptDir, { recursive: true });
  writeFileSync(join(otherTranscriptDir, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE',
    created_at: recentIso,
    model: 'gemini-3-pro',
    input_tokens: 100,
    output_tokens: 10,
    tool_calls: [{ name: 'read_file', args: { Path: 'y.js' } }],
  }) + '\n');

  // 1) Minimal state.json without `state` field, overwritten in place from old -> recent
  const minDir = join(sessionsDir, 'runs', '1'.repeat(32));
  mkdirSync(minDir, { recursive: true });
  writeFileSync(join(minDir, 'state.json'), JSON.stringify({ host_conversation_id: 'conv-inplace', created_at: oldIso }));
  assert.equal(readTokenRatio({ sessionsDir, brainDir, magpieConfigDir: '', nowMs }).scope, 'all_sessions');

  writeFileSync(join(minDir, 'state.json'), JSON.stringify({ host_conversation_id: 'conv-inplace', created_at: recentIso }));
  const scopedMin = readTokenRatio({ sessionsDir, brainDir, magpieConfigDir: '', nowMs });
  assert.equal(scopedMin.scope, 'gempt_active_sessions');
  assert.equal(scopedMin.sources.skipped_non_gempt_sessions, 1);

  // 2) Valid state.json overwritten in place from old -> recent without changing runs/ dir mtime
  const validId = '2'.repeat(32);
  const validDir = join(sessionsDir, 'runs', validId);
  mkdirSync(validDir, { recursive: true });
  writeFileSync(join(validDir, 'state.json'), JSON.stringify({
    run_id: validId, state: 'finished', host_conversation_id: 'conv-other', created_at: oldIso, finished_at: oldIso,
  }));
  assert.equal(syncRunIndexWithDisk(sessionsDir, { checkExisting: true }), true);
  assert.equal(readIndexedRun(validId, { sessionsDir }).created_at, oldIso);

  writeFileSync(join(validDir, 'state.json'), JSON.stringify({
    run_id: validId, state: 'finished', host_conversation_id: 'conv-other', created_at: recentIso, finished_at: recentIso,
  }));
  assert.equal(syncRunIndexWithDisk(sessionsDir, { checkExisting: true }), true);
  assert.equal(readIndexedRun(validId, { sessionsDir }).created_at, recentIso);
});

test('canReuseSession and canAutoForkSession guard null target and honor economist TTL/limit options', () => {
  const now = Date.now();
  const cwd = testDir;
  const session = {
    mode: 'exec', session_id: 'exec-1', host_conversation_id: 'h1', cwd,
    cli: 'codex', model: 'codex/gpt-6.2-sol', gateway: 'http://127.0.0.1:3425',
    access: 'change', sandbox: 'workspace-write', native_session_id: 'thr-1',
    runtime_capabilities: { resume: true, fork: true },
    turn_details: { 1: { run_id: 'r1', host_conversation_id: 'h1', context_tokens: 90_000 } },
  };
  const run = {
    run_id: 'r1', session_id: 'exec-1', host_conversation_id: 'h1', cwd,
    finished_at: new Date(now - 450_000).toISOString(),
  };
  const target = {
    cli: 'codex', model: 'codex/gpt-6.2-sol', gateway: 'http://127.0.0.1:3425',
    sandbox: 'workspace-write', access: 'change', unrestrictedInspect: false,
  };
  assert.equal(canReuseSession(session, run, null, 'balanced', true, ''), false);
  assert.equal(canReuseSession(session, run, target, 'balanced', true, ''), false);
  assert.equal(canReuseSession(session, run, target, 'balanced', true, '', { ttlMs: 600_000, contextLimit: 100_000 }), true);
  assert.equal(canReuseSession(session, run, target, 'balanced', true, '', { ttlMs: 600_000, contextLimit: 80_000 }), false);
  assert.equal(canAutoForkSession(session, run, target, '', now), false);
  assert.equal(canAutoForkSession(session, run, target, '', now, { ttlMs: 600_000, contextLimit: 100_000 }), true);
});

test('exec-pool reuses standby worker, isolates process.env, and falls back when empty or disabled', async (t) => {
  // Disabled by default under --test unless GEMPT_ENABLE_EXEC_POOL=1
  assert.equal(getExecPoolStats(process.env).enabled, false);
  assert.equal(await acquirePooledWorker({ fake: true }, process.env), null);

  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const gemptDir = join(root, 'gempt');
  const cwd = join(root, 'repo');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(gemptDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const captureFile = join(root, 'pool-calls.jsonl');
  const mockClaude = makeMockClaude(root, captureFile);
  const configPath = join(gemptDir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:1', api_key: 'sk-test' },
    codex: { default_sandbox: 'workspace-write', timeout_sec: 60 },
    execution: { default_cli: 'claude', cli_paths: { claude: mockClaude } },
    routing_policy: { default_tier: 'sonnet', failover_mode: 'paired', pairings: { neon: 'claude/claude-sonnet-4' } },
    economist: { enabled: false, mode: 'off' },
  }));

  // Pollute spawner environment with a stale key that must be stripped inside the pooled worker.
  const warmEnv = {
    ...process.env,
    GEMPT_ENABLE_EXEC_POOL: '1',
    GEMPT_EXEC_POOL_SIZE: '1',
    GEMPT_STALE_POOL_KEY: 'must-not-leak',
  };
  const warmed = await warmExecPool({ env: warmEnv, poolSize: 1, awaitReady: true, timeoutMs: 5000 });
  assert.equal(warmed.enabled, true);
  assert.equal(warmed.ready, 1);

  const cleanEnv = { ...process.env, GEMPT_ENABLE_EXEC_POOL: '1', GEMPT_DISABLE_IPC_DISPATCH: '1', GEMPT_POOL_TEST_MARKER: 'clean-run-1' };
  delete cleanEnv.GEMPT_STALE_POOL_KEY;

  const r1 = await dispatchRun({
    goal: 'Run via warm exec pool',
    cwd,
    access: 'inspect',
    sandbox: 'read-only',
    cli: 'claude',
    model: 'claude/claude-sonnet-4',
    background: true,
  }, { configPath, sessionsDir, env: cleanEnv });

  const done1 = await waitForRun(r1.run_id, { sessionsDir, timeoutSec: 15 });
  assert.equal(done1.state, 'finished', done1.error);
  const statsAfterHit = getExecPoolStats(cleanEnv);
  assert.equal(statsAfterHit.hits, 1);

  const calls = readFileSync(captureFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].staleKey, null, 'pooled worker must delete stale env keys absent from launchEnv');
  assert.equal(calls[0].marker, 'clean-run-1');

  // Verify fallback when disabled explicitly
  const disabledEnv = { ...cleanEnv, GEMPT_DISABLE_EXEC_POOL: '1' };
  assert.equal(await acquirePooledWorker({ fake: true }, disabledEnv), null);

  shutdownExecPool();
  assert.equal(getExecPoolStats(warmEnv).ready, 0);
});

test('compactRunsDatabase compacts bloated rows in-memory and with archive, preserving receipt integrity', (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const db = openRunStoreSync(sessionsDir, { backfill: false });

  const memOnlyId = 'e'.repeat(32);
  const archiveId = 'f'.repeat(32);
  const commands = Array.from({ length: 80 }, (_, idx) => ({
    command: `cmd-${idx}`,
    exit_code: idx === 10 ? 1 : 0,
    output: `line-${idx}-` + 'x'.repeat(3000),
  }));
  const recentCommands = Array.from({ length: 25 }, (_, idx) => ({
    command: `recent-${idx}`,
    exit_code: 0,
    output: `tail-${idx}-` + 'y'.repeat(1500),
  }));

  const makeBloated = (runId) => ({
    run_id: runId,
    session_id: `exec-${runId.slice(0, 8)}`,
    state: 'finished',
    host_conversation_id: 'host-compact',
    cwd: root,
    created_at: '2026-01-01T00:00:00.000Z',
    finished_at: '2026-01-01T00:01:00.000Z',
    before: { status: 'M old.txt' },
    after: { status: 'M old.txt\nA new.txt' },
    progress: {
      phase: 'finished',
      updated_at: '2026-01-01T00:01:00.000Z',
      last_message: 'Final summary line.',
      recent_commands: structuredClone(recentCommands),
    },
    result: {
      text: 'All done.\nFinal summary line.',
      commands: structuredClone(commands),
      usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 },
    },
  });

  // Insert directly into DB without creating runs/<memOnlyId> dir on disk.
  for (const id of [memOnlyId, archiveId]) {
    const rec = makeBloated(id);
    db.run(
      'INSERT INTO runs (run_id, host_conversation_id, state, updated_at, created_at, session_id, finished_at, source_cwd, state_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, rec.host_conversation_id, rec.state, rec.finished_at, rec.created_at, rec.session_id, rec.finished_at, root, JSON.stringify(rec),
    );
  }
  db.close();
  closeRunStoreCache(sessionsDir);

  // Create run directory only for archiveId
  const archiveDir = join(sessionsDir, 'runs', archiveId);
  mkdirSync(archiveDir, { recursive: true });

  const dry = compactRunsDatabase(sessionsDir, { dryRun: true });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.rows_total, 2);
  assert.equal(dry.rows_compacted, 2);
  assert.ok(dry.saved_bytes > 0);
  assert.equal(existsSync(join(sessionsDir, 'runs', memOnlyId)), false, 'dryRun must not create run dir');
  assert.equal(existsSync(join(archiveDir, 'commands.jsonl')), false, 'dryRun must not archive commands');

  const res = compactRunsDatabase(sessionsDir, { archiveCommands: true });
  assert.equal(res.ok, true);
  assert.equal(res.dry_run, false);
  assert.equal(res.rows_total, 2);
  assert.equal(res.rows_compacted, 2);
  assert.ok(res.saved_bytes > 100_000, `expected >100KB saved, got ${res.saved_bytes}`);
  assert.ok(res.reduction_pct > 50, `expected >50% reduction, got ${res.reduction_pct}%`);
  assert.equal(existsSync(join(sessionsDir, 'runs', memOnlyId)), false, 'pure in-memory path must not create run dir');
  assert.equal(existsSync(join(archiveDir, 'commands.jsonl')), true, 'archive mode must write commands.jsonl when runDir exists');

  const compactedMem = readIndexedRun(memOnlyId, { sessionsDir });
  assert.equal(compactedMem.result.command_count, 80);
  assert.equal(compactedMem.result.commands.length, 50);
  assert.equal(compactedMem.progress.command_count, 25);
  assert.equal(compactedMem.progress.recent_commands.length, 5);
  assert.equal(compactedMem.progress.recent_commands[4].command, 'recent-24');
  assert.ok(Buffer.byteLength(compactedMem.progress.recent_commands[4].output) <= 512);
  assert.equal(compactedMem.progress.last_message, undefined);
  assert.equal(compactedMem.before, undefined);
  assert.equal(compactedMem.after, undefined);
  assert.deepEqual(changedFiles(compactedMem), ['M old.txt', 'A new.txt']);

  const receipt = compactRunReceipt(compactedMem);
  assert.equal(receipt.command_count, 80);
  assert.deepEqual(receipt.changed_files, ['M old.txt', 'A new.txt']);
  assert.equal(receipt.failed_commands?.[0]?.command, 'cmd-10');

  const compactedArch = readIndexedRun(archiveId, { sessionsDir });
  const restored = restoreCommandOutput(compactedArch, archiveDir, true);
  assert.equal(restored.result.commands.length, 80);
  assert.equal(restored.result.commands[0].command, 'cmd-0');
});
