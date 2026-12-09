import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import * as runs from '../core/runs.mjs';
import { saveRun, updateRunState } from '../core/runs-io.mjs';
import { scopedRunRecords } from '../core/live-service.mjs';
import {
  closeRunStoreCache,
  listIndexedRunEntries,
  listIndexedRuns,
  openRunStoreSync,
  readIndexedRun,
  readIndexedRunEntry,
  syncRunIndexWithDisk,
  withRunStoreSync,
} from '../core/run-store.mjs';
import { readRunReceiptSnapshot, readRunReceiptSnapshotAsync } from '../core/host-fresh.mjs';

const originalDisableIndex = process.env.GEMPT_DISABLE_RUN_INDEX;
delete process.env.GEMPT_DISABLE_RUN_INDEX;

function tempSessions(t) {
  const root = join(homedir(), '.cache');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'gempt-sqlite-runs-'));
  t.after(() => {
    closeRunStoreCache(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeLegacyRun(sessionsDir, id, patch = {}) {
  const directory = join(sessionsDir, 'runs', id);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'state.json');
  const record = {
    run_id: id,
    state: 'finished',
    host_conversation_id: 'host-1',
    root_run_id: id,
    created_at: '2026-01-01T00:00:00.000Z',
    finished_at: '2026-01-01T00:00:01.000Z',
    progress: { updated_at: '2026-01-01T00:00:01.000Z' },
    ...patch,
  };
  writeFileSync(file, JSON.stringify(record));
  return { file, record };
}

function runWorker(file, sessionsDir, increments) {
  const moduleUrl = pathToFileURL(join(process.cwd(), 'core', 'runs-io.mjs')).href;
  const source = `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { updateRunState } = await import(workerData.moduleUrl);
      for (let i = 0; i < workerData.increments; i++) {
        updateRunState(workerData.file, (record) => {
          record.counter = (record.counter || 0) + 1;
          return record;
        }, { sessionsDir: workerData.sessionsDir });
      }
      parentPort.postMessage('done');
    })().catch((error) => { throw error; });
  `;
  const worker = new Worker(source, { eval: true, workerData: { file, sessionsDir, increments, moduleUrl } });
  return once(worker, 'exit').then(([code]) => assert.equal(code, 0));
}

test('concurrent read-modify-write updates are serialized and indexed', async (t) => {
  const sessionsDir = tempSessions(t);
  const id = '1'.repeat(32);
  const { file } = writeLegacyRun(sessionsDir, id, { state: 'running', counter: 0 });
  const workers = Array.from({ length: 8 }, () => runWorker(file, sessionsDir, 50));
  await Promise.all(workers);
  const record = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(record.counter, 400);
  assert.equal(readIndexedRun(id, { sessionsDir }).counter, 400);
});

test('SQLite uses WAL, required indexes, lazy backfill, and state parity', (t) => {
  const sessionsDir = tempSessions(t);
  const first = writeLegacyRun(sessionsDir, '2'.repeat(32), { host_conversation_id: 'host-a' });
  const second = writeLegacyRun(sessionsDir, '3'.repeat(32), { host_conversation_id: 'host-b' });
  const db = openRunStoreSync(sessionsDir);
  t.after(() => db.close());
  assert.equal(db.get('PRAGMA journal_mode').journal_mode, 'wal');
  assert.equal(db.get('PRAGMA busy_timeout').timeout, 5000);
  const indexedColumns = new Set(db.all("PRAGMA index_list('runs')").flatMap((index) =>
    db.all(`PRAGMA index_info('${index.name}')`).map((column) => column.name)));
  for (const column of ['host_conversation_id', 'state', 'updated_at', 'created_at', 'root_run_id']) {
    assert.ok(indexedColumns.has(column), `missing index on ${column}`);
  }
  assert.deepEqual(readIndexedRun(first.record.run_id, { sessionsDir, db }), first.record);
  assert.deepEqual(readIndexedRun(second.record.run_id, { sessionsDir, db }), second.record);
  assert.equal(listIndexedRuns({ sessionsDir, db, hostConversationId: 'host-a' }).length, 1);

  const updated = { ...first.record, state: 'running', progress: { updated_at: '2026-01-02T00:00:00.000Z' } };
  saveRun(first.file, updated, { sessionsDir });
  assert.deepEqual(JSON.parse(readFileSync(first.file, 'utf8')), updated);
  assert.deepEqual(readIndexedRun(first.record.run_id, { sessionsDir, db }), updated);
});

test('indexed host lookup is faster than scanning every state.json', (t) => {
  const sessionsDir = tempSessions(t);
  const count = 600;
  for (let i = 0; i < count; i++) {
    writeLegacyRun(sessionsDir, i.toString(16).padStart(32, '0'), {
      host_conversation_id: `host-${i % 12}`,
      goal: 'x'.repeat(512),
    });
  }
  const db = openRunStoreSync(sessionsDir);
  t.after(() => db.close());
  const scan = () => {
    const matches = [];
    const root = join(sessionsDir, 'runs');
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const record = JSON.parse(readFileSync(join(root, entry.name, 'state.json'), 'utf8'));
      if (record.host_conversation_id === 'host-7') matches.push(record);
    }
    return matches;
  };
  const indexed = () => listIndexedRuns({ sessionsDir, db, hostConversationId: 'host-7' });
  assert.equal(scan().length, indexed().length);
  let scanMs = 0, indexedMs = 0;
  for (let i = 0; i < 7; i++) {
    let started = performance.now();
    scan();
    scanMs += performance.now() - started;
    started = performance.now();
    indexed();
    indexedMs += performance.now() - started;
  }
  assert.ok(indexedMs < scanMs * 0.9, `indexed=${indexedMs.toFixed(1)}ms scan=${scanMs.toFixed(1)}ms`);
});

test('run receipts prefer the SQLite index and async fallback stays compatible', async (t) => {
  const sessionsDir = tempSessions(t);
  writeLegacyRun(sessionsDir, '4'.repeat(32), {
    result: { usage: { input_tokens: 100, output_tokens: 20 } },
  });
  const sync = readRunReceiptSnapshot(sessionsDir);
  const asyncSnapshot = await readRunReceiptSnapshotAsync(sessionsDir);
  assert.equal(sync.diagnostics.stateReads, 0);
  assert.equal(asyncSnapshot.diagnostics.stateReads, 0);
  assert.deepEqual(sync.receipts.map(({ id, gpt, gemini }) => ({ id, gpt, gemini })),
    asyncSnapshot.receipts.map(({ id, gpt, gemini }) => ({ id, gpt, gemini })));
});

test('disabled run index falls back to legacy state files', async (t) => {
  const sessionsDir = tempSessions(t);
  writeLegacyRun(sessionsDir, '5'.repeat(32));
  process.env.GEMPT_DISABLE_RUN_INDEX = '1';
  t.after(() => {
    if (originalDisableIndex === undefined) delete process.env.GEMPT_DISABLE_RUN_INDEX;
    else process.env.GEMPT_DISABLE_RUN_INDEX = originalDisableIndex;
  });
  assert.equal(listIndexedRuns({ sessionsDir }), null);
  const snapshot = await readRunReceiptSnapshotAsync(sessionsDir);
  assert.equal(snapshot.diagnostics.journalFallback, true);
  assert.equal(snapshot.receipts.length, 1);
});

test('runs.mjs stays below the decomposition target and preserves exports', () => {
  const source = readFileSync(join(process.cwd(), 'core', 'runs.mjs'), 'utf8');
  assert.ok(source.split('\n').length < 950);
  const expected = [
    'ACTIVE_STATES', 'EXEC_TIMEOUT_MAX_SEC', 'EXEC_TIMEOUT_MIN_SEC', 'UNCONFIRMED_HOLD_MS',
    'activeLeadRoots', 'buildBoardWaitCommand', 'buildReplyCommand', 'buildWaitCommand',
    'cascadeChildRuns', 'changedFiles', 'checkRunPolicy', 'childRuns', 'compactRunReceipt',
    'controlReason', 'dispatchRun', 'finalizeQualityGates', 'interruptRun', 'isRecentUnconfirmedRun',
    'isRunOccupying', 'listActiveRoster', 'nextPollDelay', 'pendingToolCalls', 'readRun',
    'readWorkerContext', 'reapOrphanedChildren', 'reconcileRunState', 'refreshRun', 'replyFields',
    'replyToolCall', 'rootRunTotals', 'rootRunTotalsFor', 'runBoardTelemetry', 'runCancelRequested',
    'runDirectory', 'runRuntimeSummary', 'runVerificationCommand', 'runWithinRoot', 'runnerCanControl',
    'runnerCanReconcile', 'saveCompletedRun', 'saveRun', 'stateEntries', 'steerRun', 'toolReplyPath',
    'tryDelegateDispatch', 'validateExecTimeoutSec', 'waitForRun', 'waitForRuns',
  ];
  for (const name of expected) assert.ok(name in runs, `missing export ${name}`);
});

test('lightweight run-store queries use covering indexes, SQL pushdown, and connection pooling', (t) => {
  const sessionsDir = tempSessions(t);
  t.after(() => closeRunStoreCache(sessionsDir));
  const idA = 'a'.repeat(32);
  const idB = 'b'.repeat(32);
  const idNull = 'c'.repeat(32);
  writeLegacyRun(sessionsDir, idA, {
    host_conversation_id: 'host-alpha',
    state: 'running',
    session_id: 'sess-1',
    progress: { updated_at: '2026-01-01T00:00:05.000Z' },
  });
  writeLegacyRun(sessionsDir, idB, {
    host_conversation_id: 'host-beta',
    state: 'finished',
    session_id: 'sess-2',
    progress: { updated_at: '2026-01-01T00:00:10.000Z' },
  });
  writeLegacyRun(sessionsDir, idNull, {
    host_conversation_id: null,
    state: 'finished',
    session_id: 'sess-3',
    progress: { updated_at: '2026-01-01T00:00:08.000Z' },
  });

  const db = openRunStoreSync(sessionsDir);
  t.after(() => db.close());
  const metaCols = 'run_id, host_conversation_id, state, updated_at, created_at, root_run_id, parent_run_id, session_id, mtime_ms, size, dev, CAST(ino AS REAL) AS ino, ctime_ms';
  const planAll = db.all(`EXPLAIN QUERY PLAN SELECT ${metaCols} FROM runs ORDER BY updated_at DESC, run_id DESC`).map((r) => r.detail).join(' | ');
  const planHost = db.all(`EXPLAIN QUERY PLAN SELECT ${metaCols} FROM runs WHERE host_conversation_id=? ORDER BY updated_at DESC, run_id DESC`, 'host-alpha').map((r) => r.detail).join(' | ');
  assert.match(planAll, /COVERING INDEX idx_runs_meta_updated/);
  assert.match(planHost, /COVERING INDEX idx_runs_meta_host_updated/);

  const hostEntries = listIndexedRunEntries({ sessionsDir, includeState: false, hostConversationId: 'host-alpha' });
  assert.equal(hostEntries.length, 1);
  assert.equal(hostEntries[0].id, idA);
  assert.equal(hostEntries[0].record, null);
  assert.equal(hostEntries[0].host_conversation_id, 'host-alpha');
  assert.equal(hostEntries[0].state, 'running');
  assert.equal(hostEntries[0].session_id, 'sess-1');

  const metaSingle = readIndexedRunEntry(idB, { sessionsDir, includeState: false });
  assert.equal(metaSingle.record, null);
  assert.equal(metaSingle.host_conversation_id, 'host-beta');
  assert.equal(metaSingle.state, 'finished');

  const withNullHost = listIndexedRunEntries({
    sessionsDir,
    includeState: false,
    hostConversationIds: ['host-alpha'],
    includeNullHost: true,
    orderActiveFirst: true,
  });
  assert.deepEqual(withNullHost.map((entry) => entry.id), [idA, idNull]);

  const limited = listIndexedRunEntries({ sessionsDir, includeState: false, limit: 2 });
  assert.equal(limited.length, 2);

  // Verify 64-bit NTFS-scale inode (> Number.MAX_SAFE_INTEGER) round-trips without ERR_OUT_OF_RANGE.
  const ntfsIno = 73183493945427680;
  db.run('UPDATE runs SET ino = ? WHERE run_id = ?', ntfsIno, idB);
  const ntfsMeta = readIndexedRunEntry(idB, { sessionsDir, db, includeState: false });
  const ntfsFull = readIndexedRunEntry(idB, { sessionsDir, db, includeState: true });
  assert.equal(ntfsMeta.stat.ino, ntfsIno);
  assert.equal(ntfsFull.stat.ino, ntfsIno);

  if (process.platform !== 'win32') {
    const conn1 = withRunStoreSync(sessionsDir, (conn) => conn);
    const conn2 = withRunStoreSync(sessionsDir, (conn) => conn);
    assert.equal(conn1, conn2, 'expected pooled SQLite connection reuse');
    closeRunStoreCache(sessionsDir);
    const conn3 = withRunStoreSync(sessionsDir, (conn) => conn);
    assert.notEqual(conn1, conn3, 'expected fresh connection after cache close');
  }
});

test('syncRunIndexWithDisk self-heals orphaned DB rows and unindexed disk runs', (t) => {
  const sessionsDir = tempSessions(t);
  t.after(() => closeRunStoreCache(sessionsDir));
  const idKeep = 'd'.repeat(32);
  const idOrphan = 'e'.repeat(32);
  const idNew = 'f'.repeat(32);
  writeLegacyRun(sessionsDir, idKeep, { host_conversation_id: 'host-sync' });
  writeLegacyRun(sessionsDir, idOrphan, { host_conversation_id: 'host-sync' });

  assert.equal(syncRunIndexWithDisk(sessionsDir), true);
  assert.equal(listIndexedRunEntries({ sessionsDir, includeState: false }).length, 2);

  // Remove one directory directly on disk and add another without calling saveRun.
  rmSync(join(sessionsDir, 'runs', idOrphan), { recursive: true, force: true });
  writeLegacyRun(sessionsDir, idNew, { host_conversation_id: 'host-sync' });

  assert.equal(syncRunIndexWithDisk(sessionsDir), true);
  const ids = listIndexedRunEntries({ sessionsDir, includeState: false }).map((entry) => entry.id).sort();
  assert.deepEqual(ids, [idKeep, idNew]);
});

test('scopedRunRecords pushes host filter to SQL and skips state_json parsing on warm polls', (t) => {
  const sessionsDir = tempSessions(t);
  t.after(() => closeRunStoreCache(sessionsDir));
  const configPath = join(sessionsDir, 'config.json');
  writeFileSync(configPath, JSON.stringify({}));
  const root = sessionsDir;
  const bigPayload = 'z'.repeat(256 * 1024);

  for (let i = 0; i < 30; i++) {
    const id = (i + 1).toString(16).padStart(32, '0');
    writeLegacyRun(sessionsDir, id, {
      host_conversation_id: i < 2 ? 'conv-hot' : `conv-other-${i}`,
      cwd: root,
      source_cwd: root,
      result: { text: bigPayload },
      progress: { updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() },
    });
  }

  const options = { root, conversationId: 'conv-hot', configPath, sessionsDir };
  const unbound = scopedRunRecords({ scope: 'session' }, { ...options, conversationId: null });
  assert.equal(unbound.items.length, 0);
  assert.equal(unbound.sessionCount, 0);

  const cold = scopedRunRecords({ scope: 'session' }, options);
  assert.equal(cold.items.length, 2);
  assert.equal(cold.sessionCount, 2);

  // Direct disk update to a scoped run must still be reflected on the next poll.
  const targetId = (1).toString(16).padStart(32, '0');
  const updatedFile = join(sessionsDir, 'runs', targetId, 'state.json');
  const mutated = JSON.parse(readFileSync(updatedFile, 'utf8'));
  mutated.title = 'updated-directly-on-disk';
  writeFileSync(updatedFile, JSON.stringify(mutated));

  const refreshed = scopedRunRecords({ scope: 'session' }, options);
  assert.equal(refreshed.items.find((item) => item.run_id === targetId)?.title, 'updated-directly-on-disk');

  const warmStart = performance.now();
  for (let i = 0; i < 5; i++) {
    const res = scopedRunRecords({ scope: 'session' }, options);
    assert.equal(res.items.length, 2);
    assert.equal(res.sessionCount, 2);
  }
  const warmAvgMs = (performance.now() - warmStart) / 5;
  assert.ok(warmAvgMs < 25, `expected warm scopedRunRecords <25ms, got ${warmAvgMs.toFixed(2)}ms`);
});
