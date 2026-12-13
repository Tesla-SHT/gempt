import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createWorkspaceCheckpoint,
  diffWorkspaceCheckpoint,
  rollbackWorkspaceCheckpoint,
} from '../core/checkpoints.mjs';
import { compactRunsDatabase } from '../core/db-compact.mjs';
import {
  pruneFreshCursors,
  readRunReceiptSnapshot,
  readRunReceiptSnapshotAsync,
} from '../core/host-fresh.mjs';
import { saveRun } from '../core/run-journal.mjs';
import {
  closeRunStoreCache,
  getRunStorePoolSize,
  listPooledRunStorePaths,
  openRunStoreSync,
  readIndexedRun,
  upsertRunIndex,
  withRunStoreSync,
} from '../core/run-store.mjs';
import { computePortOffset, discoverWorktreeHooks } from '../core/worktree-hooks.mjs';
import {
  applyShareWorktree,
  checkOwnedPaths,
  diffShareWorktree,
  discardShareWorktree,
  ensureShareWorktree,
  exportShareWorktreeAsBranch,
  readWorktreeMeta,
  removeShareWorktree,
  worktreesRoot,
} from '../core/worktrees.mjs';
import { createWorktreeHandlers } from '../plugin/sidecars/gempt_live/worktree-api.mjs';

function makeTmp(t, prefix = 'gempt-overhaul-sw-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    closeRunStoreCache(dir);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  });
  return dir;
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function initGitRepo(t, prefix = 'gempt-overhaul-git-') {
  const root = makeTmp(t, prefix);
  const source = join(root, 'source');
  mkdirSync(source, { recursive: true });
  git(source, 'init', '-q');
  git(source, 'config', 'user.email', 'test@example.com');
  git(source, 'config', 'user.name', 'Test');
  git(source, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(source, 'tracked.txt'), 'base\n');
  writeFileSync(join(source, 'extra.txt'), 'extra-base\n');
  writeFileSync(join(source, 'notes.txt'), Array.from({ length: 25 }, (_, i) => `line-${i + 1}`).join('\n') + '\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'base');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const env = {
    ...process.env,
    GEMPT_WORKTREES_DIR: join(root, 'worktrees'),
    GEMPT_SESSIONS_DIR: sessionsDir,
  };
  return { root, source, sessionsDir, env };
}

test('run-journal saveRun avoids fsync and global receipt locks on streaming ticks, fsyncing only on terminal transitions', (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const runId = 'a'.repeat(32);
  const stateFile = join(sessionsDir, 'runs', runId, 'state.json');

  const writeCalls = [];
  let fsyncCount = 0;
  const origWrite = fs.writeFileSync;
  const origFsync = fs.fsyncSync;
  const patchedWrite = t.mock.method(fs, 'writeFileSync', (path, data, options) => {
    if (typeof path === 'string' && path.includes(join('runs', runId))) {
      writeCalls.push({ path, flush: Boolean(typeof options === 'object' && options?.flush) });
    }
    return origWrite(path, data, options);
  });
  const patchedFsync = t.mock.method(fs, 'fsyncSync', (...args) => {
    fsyncCount++;
    return origFsync(...args);
  });
  syncBuiltinESMExports();
  try {
    for (const state of ['queued', 'running', 'waiting_gemini']) {
      saveRun(stateFile, { run_id: runId, state, progress: { phase: state } });
    }
    assert.equal(fsyncCount, 0, 'streaming ticks must perform 0 fsyncSync calls');
    assert.equal(writeCalls.length, 3);
    assert.ok(writeCalls.every((c) => c.flush === false), 'streaming ticks must not flush');
    assert.equal(existsSync(join(sessionsDir, '.fresh-cursors', 'run-receipts-v2.jsonl')), false);
    assert.equal(existsSync(join(sessionsDir, '.fresh-cursors', 'run-receipts-v2.jsonl.lock')), false);

    for (const terminal of ['finished', 'failed', 'interrupted', 'cancelled']) {
      saveRun(stateFile, { run_id: runId, state: terminal });
    }
    assert.equal(writeCalls.length, 7);
    assert.ok(writeCalls.slice(3).every((c) => c.flush === true), 'terminal transitions must flush');
    assert.equal(fsyncCount, 0, 'directory fsync storm must remain eliminated');
  } finally {
    patchedWrite.mock.restore();
    patchedFsync.mock.restore();
    syncBuiltinESMExports();
  }
});

test('host-fresh uses runs.sqlite fast path even when run-receipts-v2.jsonl exists, falls back gracefully, and prunes stale cursors', async (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const id1 = '1'.repeat(32);
  const id2 = '2'.repeat(32);

  for (const [id, input] of [[id1, 120], [id2, 240]]) {
    const file = join(sessionsDir, 'runs', id, 'state.json');
    const record = {
      run_id: id,
      host_conversation_id: 'host-sql',
      model: 'gpt-5',
      state: 'finished',
      created_at: '2026-01-01T00:00:00.000Z',
      finished_at: '2026-01-01T00:00:10.000Z',
      result: { usage: { input_tokens: input, cached_input_tokens: 20, output_tokens: 10 } },
    };
    saveRun(file, record);
    upsertRunIndex(record, { sessionsDir });
  }

  // Create pre-existing legacy run-receipts-v2.jsonl that previously disabled runs.sqlite permanently.
  const cursorsDir = join(sessionsDir, '.fresh-cursors');
  mkdirSync(cursorsDir, { recursive: true });
  writeFileSync(join(cursorsDir, 'run-receipts-v2.jsonl'), '{"schema":3,"checkpoint":[]}\n');

  const syncSnap = readRunReceiptSnapshot(sessionsDir);
  assert.equal(syncSnap.counts.managed, 2);
  assert.equal(syncSnap.diagnostics.journalFallback, false);
  assert.equal(syncSnap.diagnostics.stateReads, 0);
  assert.equal(syncSnap.diagnostics.journalBytes, 0);

  const asyncSnap = await readRunReceiptSnapshotAsync(sessionsDir);
  assert.equal(asyncSnap.counts.managed, 2);
  assert.equal(asyncSnap.diagnostics.journalFallback, false);
  assert.equal(asyncSnap.diagnostics.stateReads, 0);

  // Out-of-band state.json update self-syncs into SQLite fast path.
  const file2 = join(sessionsDir, 'runs', id2, 'state.json');
  const updated2 = JSON.parse(readFileSync(file2, 'utf8'));
  updated2.result.usage.input_tokens = 500;
  writeFileSync(file2, JSON.stringify(updated2) + '\n');
  const syncedSnap = readRunReceiptSnapshot(sessionsDir);
  assert.equal(syncedSnap.diagnostics.journalFallback, false);
  assert.equal(syncedSnap.receipts.find((r) => r.id === `run/${id2}`).gpt, 490);

  // Graceful fallback when SQLite is disabled.
  const prevDisable = process.env.GEMPT_DISABLE_RUN_INDEX;
  process.env.GEMPT_DISABLE_RUN_INDEX = '1';
  try {
    const fallbackSnap = await readRunReceiptSnapshotAsync(sessionsDir);
    assert.equal(fallbackSnap.diagnostics.journalFallback, true);
    assert.equal(fallbackSnap.receipts.length, 2);
  } finally {
    if (prevDisable === undefined) delete process.env.GEMPT_DISABLE_RUN_INDEX;
    else process.env.GEMPT_DISABLE_RUN_INDEX = prevDisable;
  }

  // TTL pruning of stale .fresh-cursors files.
  const nowMs = Date.now();
  const staleFile = join(cursorsDir, 'old-conv.transcript.json');
  const freshFile = join(cursorsDir, 'new-conv.transcript.json');
  const deadLock = join(cursorsDir, 'dead.lock');
  const liveLock = join(cursorsDir, 'live.lock');
  writeFileSync(staleFile, '{"stale":true}\n');
  writeFileSync(freshFile, '{"fresh":true}\n');
  writeFileSync(deadLock, '999999999:1000\n');
  writeFileSync(liveLock, `${process.pid}:${nowMs - 20 * 24 * 3600 * 1000}\n`);
  const oldSec = Math.floor((nowMs - 10 * 24 * 3600 * 1000) / 1000);
  utimesSync(staleFile, oldSec, oldSec);
  utimesSync(deadLock, oldSec, oldSec);
  utimesSync(liveLock, oldSec, oldSec);

  const dry = pruneFreshCursors(sessionsDir, { maxAgeMs: 7 * 24 * 3600 * 1000, nowMs, dryRun: true });
  assert.equal(dry.removed, 2);
  assert.equal(existsSync(staleFile), true);
  assert.equal(existsSync(deadLock), true);

  const pruned = pruneFreshCursors(sessionsDir, { maxAgeMs: 7 * 24 * 3600 * 1000, nowMs });
  assert.equal(pruned.removed, 2);
  assert.equal(existsSync(staleFile), false);
  assert.equal(existsSync(deadLock), false);
  assert.equal(existsSync(freshFile), true);
  assert.equal(existsSync(liveLock), true);
});

test('run-store closeRunStoreCache cleans up pooled handles via exact, parent, and symlink paths', (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const linkDir = join(root, 'sessions-link');
  if (process.platform !== 'win32') symlinkSync(sessionsDir, linkDir);

  withRunStoreSync(sessionsDir, (db) => db.get('SELECT 1 AS ok'));
  if (process.platform !== 'win32') {
    assert.ok(getRunStorePoolSize() >= 1);
    assert.ok(listPooledRunStorePaths().some((p) => p.includes(sessionsDir)));
    // Close via symlink path
    closeRunStoreCache(linkDir);
    assert.equal(listPooledRunStorePaths().some((p) => p.includes(sessionsDir)), false);

    // Reopen and close via parent directory
    withRunStoreSync(sessionsDir, (db) => db.get('SELECT 1 AS ok'));
    assert.ok(listPooledRunStorePaths().some((p) => p.includes(sessionsDir)));
    closeRunStoreCache(root);
    assert.equal(listPooledRunStorePaths().some((p) => p.includes(sessionsDir)), false);
  } else {
    closeRunStoreCache(root);
    assert.equal(getRunStorePoolSize(), 0);
  }
});

test('db-compact prunes bloated sessions/*.json, stale .fresh-cursors, stale .lock, and old completed step-home caches while preserving active/recent runs', (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const nowMs = Date.now();
  const oldIso = new Date(nowMs - 10 * 24 * 3600 * 1000).toISOString();
  const recentIso = new Date(nowMs - 30 * 60 * 1000).toISOString();

  // 1) Runs DB with 1 run
  const db = openRunStoreSync(sessionsDir, { backfill: false });
  const oldId = 'a'.repeat(32);
  const activeId = 'b'.repeat(32);
  const recentId = 'c'.repeat(32);
  db.run(
    'INSERT INTO runs (run_id, host_conversation_id, state, updated_at, created_at, finished_at, source_cwd, state_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    oldId, 'host-c', 'finished', oldIso, oldIso, oldIso, root,
    JSON.stringify({ run_id: oldId, state: 'finished', created_at: oldIso, finished_at: oldIso }),
  );
  db.close();
  closeRunStoreCache(sessionsDir);

  // 2) Oversized sessions/*.json
  const sessionPath = join(sessionsDir, 'exec-bloated.json');
  const hugeCommands = Array.from({ length: 65 }, (_, i) => ({
    command: `step-${i}`,
    exit_code: i === 5 ? 2 : 0,
    output: `out-${i}-` + 'Z'.repeat(4000),
  }));
  writeFileSync(sessionPath, JSON.stringify({
    session_id: 'exec-bloated',
    mode: 'exec',
    turn_details: { 1: { goal: 'big', commands: hugeCommands } },
  }));

  // 3) Stale & fresh .fresh-cursors
  const cursorsDir = join(sessionsDir, '.fresh-cursors');
  mkdirSync(cursorsDir, { recursive: true });
  const oldCursor = join(cursorsDir, 'stale.receipts-v2.json');
  const freshCursor = join(cursorsDir, 'fresh.receipts-v2.json');
  writeFileSync(oldCursor, 'x'.repeat(2048));
  writeFileSync(freshCursor, 'y'.repeat(128));
  const oldSec = Math.floor((nowMs - 12 * 24 * 3600 * 1000) / 1000);
  utimesSync(oldCursor, oldSec, oldSec);

  // 4) Stale & live .lock files
  const deadLock = join(sessionsDir, 'orphan.dispatch.lock');
  const liveLock = join(sessionsDir, 'active.dispatch.lock');
  writeFileSync(deadLock, '999999998:1000\n');
  writeFileSync(liveLock, `${process.pid}:${nowMs}\n`);

  // 5) step-home caches across old-finished, active-running, and recent-finished runs
  const seedRunStepHome = (id, state, finishedAt) => {
    const runDir = join(sessionsDir, 'runs', id);
    mkdirSync(join(runDir, 'step-home', '.cache', 'uv'), { recursive: true });
    mkdirSync(join(runDir, 'step-home', '.npm'), { recursive: true });
    mkdirSync(join(runDir, 'step-home', '.stepcode', 'agent', 'sessions'), { recursive: true });
    writeFileSync(join(runDir, 'state.json'), JSON.stringify({
      run_id: id, state, created_at: finishedAt || recentIso, updated_at: finishedAt || recentIso,
      ...(finishedAt ? { finished_at: finishedAt } : {}),
    }));
    writeFileSync(join(runDir, 'step-home', '.cache', 'uv', 'blob.bin'), 'C'.repeat(8192));
    writeFileSync(join(runDir, 'step-home', '.npm', 'cache.bin'), 'N'.repeat(4096));
    writeFileSync(join(runDir, 'step-home', '.stepcode', 'agent', 'sessions', 's.jsonl'), '{"keep":true}\n');
  };
  seedRunStepHome(oldId, 'finished', oldIso);
  seedRunStepHome(activeId, 'running', null);
  seedRunStepHome(recentId, 'finished', recentIso);

  const dry = compactRunsDatabase(sessionsDir, { dryRun: true, nowMs });
  assert.equal(dry.sessions.compacted, 1);
  assert.ok(dry.sessions.saved_bytes > 140_000, `expected >140KB saved, got ${dry.sessions.saved_bytes}`);
  assert.equal(dry.fresh_cursors.removed, 1);
  assert.equal(dry.locks.removed, 1);
  assert.equal(dry.step_home.pruned, 1);
  assert.equal(dry.step_home.skipped_active_or_recent, 2);
  assert.ok(existsSync(oldCursor));
  assert.ok(existsSync(deadLock));
  assert.ok(existsSync(join(sessionsDir, 'runs', oldId, 'step-home', '.cache', 'uv', 'blob.bin')));

  const actual = compactRunsDatabase(sessionsDir, { dryRun: false, nowMs });
  assert.equal(actual.ok, true);
  assert.equal(actual.sessions.compacted, 1);
  assert.equal(actual.fresh_cursors.removed, 1);
  assert.equal(actual.locks.removed, 1);
  assert.equal(actual.step_home.pruned, 1);
  assert.equal(actual.step_home.skipped_active_or_recent, 2);
  assert.ok(actual.total_saved_bytes > 150_000, `expected >150KB total saved, got ${actual.total_saved_bytes}`);

  const compactedSession = JSON.parse(readFileSync(sessionPath, 'utf8'));
  assert.equal(compactedSession.turn_details[1].command_count, 65);
  assert.equal(compactedSession.turn_details[1].failed_command_count, 1);
  assert.equal(compactedSession.turn_details[1].failed_commands[0].command, 'step-5');
  assert.equal(compactedSession.turn_details[1].commands.length, 50);
  assert.ok(Buffer.byteLength(compactedSession.turn_details[1].commands[0].output) <= 2048);

  assert.equal(existsSync(oldCursor), false);
  assert.equal(existsSync(freshCursor), true);
  assert.equal(existsSync(deadLock), false);
  assert.equal(existsSync(liveLock), true);

  assert.equal(existsSync(join(sessionsDir, 'runs', oldId, 'step-home', '.cache')), false);
  assert.equal(existsSync(join(sessionsDir, 'runs', oldId, 'step-home', '.npm')), false);
  assert.equal(existsSync(join(sessionsDir, 'runs', oldId, 'step-home', '.stepcode', 'agent', 'sessions', 's.jsonl')), true);
  assert.equal(existsSync(join(sessionsDir, 'runs', activeId, 'step-home', '.cache', 'uv', 'blob.bin')), true);
  assert.equal(existsSync(join(sessionsDir, 'runs', recentId, 'step-home', '.cache', 'uv', 'blob.bin')), true);
  assert.equal(readIndexedRun(oldId, { sessionsDir }).run_id, oldId);
});

test('worktreesRoot derives real user home and ignores spoofed runner HOME', () => {
  if (process.platform === 'win32') return;
  const realHome = userInfo().homedir;
  const resolved = worktreesRoot({ HOME: '/tmp/fake/.config/gempt/sessions/runs/abc/step-home' });
  assert.ok(resolved.startsWith(join(realHome, '.cache', 'gempt-worktrees')));
  assert.doesNotMatch(resolved, /step-home/);
  const explicit = worktreesRoot({ GEMPT_WORKTREES_DIR: join(tmpdir(), 'custom-gempt-wt') });
  assert.match(explicit, /custom-gempt-wt$/);
});

test('share worktree persists base OID, diffs/applies committed + uncommitted + untracked changes, supports --3way, selective files, branch export, and safe discard', (t) => {
  const { source, sessionsDir, env } = initGitRepo(t);
  const baseHead = git(source, 'rev-parse', 'HEAD');

  const created = ensureShareWorktree(source, 'wt-commits', env);
  const wt = created.worktree_root;
  assert.equal(created.worktree_base_oid, baseHead);
  assert.equal(readWorktreeMeta(wt, env).base_oid, baseHead);

  // 1) Make a committed change + uncommitted edit + untracked file with spaces inside worktree.
  writeFileSync(join(wt, 'tracked.txt'), 'committed-change\n');
  writeFileSync(join(wt, 'committed-only.txt'), 'from-commit\n');
  git(wt, 'add', 'tracked.txt', 'committed-only.txt');
  git(wt, 'commit', '-qm', 'worker commit');
  writeFileSync(join(wt, 'extra.txt'), 'uncommitted-change\n');
  writeFileSync(join(wt, 'untracked file.txt'), 'brand new\n');

  const preview = diffShareWorktree(wt, source, env);
  assert.equal(preview.base_oid, baseHead);
  assert.equal(preview.commits_ahead, 1);
  assert.match(preview.diff, /\+committed-change/);
  assert.match(preview.diff, /\+from-commit/);
  assert.match(preview.diff, /\+uncommitted-change/);
  assert.deepEqual(preview.untracked_files, ['untracked file.txt']);

  // 2) Selective file apply: apply ONLY committed-only.txt and untracked file.txt
  const partial = applyShareWorktree(wt, source, {
    includeUntracked: true,
    files: ['committed-only.txt', 'untracked file.txt'],
    env,
  });
  assert.equal(partial.applied, true);
  assert.deepEqual(partial.files, ['committed-only.txt', 'untracked file.txt']);
  assert.equal(readFileSync(join(source, 'committed-only.txt'), 'utf8'), 'from-commit\n');
  assert.equal(readFileSync(join(source, 'untracked file.txt'), 'utf8'), 'brand new\n');
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'base\n', 'unselected file must stay untouched');
  assert.equal(readFileSync(join(source, 'extra.txt'), 'utf8'), 'extra-base\n');

  // Reset source cleanly and apply ALL changes (including commits + untracked).
  rmSync(join(source, 'committed-only.txt'));
  rmSync(join(source, 'untracked file.txt'));
  const full = applyShareWorktree(wt, source, { includeUntracked: true, env });
  assert.equal(full.applied, true);
  assert.equal(full.changed, true);
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'committed-change\n');
  assert.equal(readFileSync(join(source, 'committed-only.txt'), 'utf8'), 'from-commit\n');
  assert.equal(readFileSync(join(source, 'extra.txt'), 'utf8'), 'uncommitted-change\n');
  assert.equal(readFileSync(join(source, 'untracked file.txt'), 'utf8'), 'brand new\n');

  // 3) Export worktree as a local Git branch (includes both commits and uncommitted/untracked changes).
  git(source, 'checkout', '--', 'tracked.txt', 'extra.txt');
  rmSync(join(source, 'committed-only.txt'));
  rmSync(join(source, 'untracked file.txt'));
  const exported = exportShareWorktreeAsBranch(wt, 'feat/exported-wt', { env });
  assert.equal(exported.ok, true);
  assert.equal(exported.branch, 'feat/exported-wt');
  assert.equal(git(source, 'show', 'feat/exported-wt:committed-only.txt'), 'from-commit');
  assert.equal(git(source, 'show', 'feat/exported-wt:extra.txt'), 'uncommitted-change');
  assert.equal(git(source, 'show', 'feat/exported-wt:untracked file.txt'), 'brand new');
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'base\n', 'export branch must not touch source working tree');
  assert.throws(() => exportShareWorktreeAsBranch(wt, 'feat/exported-wt', { env }), /already exists/);

  // 4) --3way merge fallback: source edits line 1, worktree edits line 25 of notes.txt.
  const wt3 = ensureShareWorktree(source, 'wt-threeway', env).worktree_root;
  const sourceLines = readFileSync(join(source, 'notes.txt'), 'utf8').split('\n');
  sourceLines[0] = 'line-1-from-source';
  writeFileSync(join(source, 'notes.txt'), sourceLines.join('\n'));
  git(source, 'add', 'notes.txt');
  git(source, 'commit', '-qm', 'source moved forward');

  const wtLines = readFileSync(join(wt3, 'notes.txt'), 'utf8').split('\n');
  wtLines[24] = 'line-25-from-worker';
  writeFileSync(join(wt3, 'notes.txt'), wtLines.join('\n'));

  // Make a 3-way-needed context change where strict apply fails (modify line 2 in source, line 3 in wt3? Wait: adjacent lines conflict, non-overlapping in same file merge!).
  // Verify 3-way merges cleanly when source changed line 1 and worktree changed line 1's nearby context or when strict fails:
  // Modify lines 1-3 in source (committed) and line 25 in wt3 -> test explicit conflict vs 3-way merge.
  const merged = applyShareWorktree(wt3, source, { threeWay: true, env });
  assert.equal(merged.ok, true);
  assert.equal(merged.applied, true);
  const mergedContent = readFileSync(join(source, 'notes.txt'), 'utf8');
  assert.match(mergedContent, /line-1-from-source/);
  assert.match(mergedContent, /line-25-from-worker/);

  // Force a strict git-apply failure that --3way resolves cleanly:
  // source edits line 12 (context neighbor of line 15), worktree edits line 15.
  git(source, 'checkout', '--', 'notes.txt');
  const wtShift = ensureShareWorktree(source, 'wt-shift', env).worktree_root;
  const srcShift = readFileSync(join(source, 'notes.txt'), 'utf8').split('\n');
  srcShift[11] = 'line-12-source-edit';
  writeFileSync(join(source, 'notes.txt'), srcShift.join('\n'));
  git(source, 'add', 'notes.txt');
  git(source, 'commit', '-qm', 'edit line 12 in source');
  const wtShiftLines = readFileSync(join(wtShift, 'notes.txt'), 'utf8').split('\n');
  wtShiftLines[14] = 'line-15-worker-edit';
  writeFileSync(join(wtShift, 'notes.txt'), wtShiftLines.join('\n'));
  assert.throws(() => applyShareWorktree(wtShift, source, { checkOnly: true, env }), /conflict with the source working tree/);
  const shiftedApply = applyShareWorktree(wtShift, source, { threeWay: true, env });
  assert.equal(shiftedApply.applied, true);
  assert.equal(shiftedApply.three_way, true);
  const shiftedText = readFileSync(join(source, 'notes.txt'), 'utf8');
  assert.match(shiftedText, /line-12-source-edit/);
  assert.match(shiftedText, /line-15-worker-edit/);

  // 5) Safe discard refuses when an active run occupies the worktree, then succeeds once finished.
  const activeRunId = 'd'.repeat(32);
  const activeRunFile = join(sessionsDir, 'runs', activeRunId, 'state.json');
  const activeRec = {
    run_id: activeRunId,
    state: 'running',
    pid: process.pid,
    cwd: wt,
    worktree_path: wt,
    source_cwd: source,
    created_at: new Date().toISOString(),
  };
  saveRun(activeRunFile, activeRec);
  upsertRunIndex(activeRec, { sessionsDir });
  assert.throws(() => discardShareWorktree(wt, source, { sessionsDir, env }), /Cannot discard share worktree while run/);

  // Mark finished + seed session JSON referencing worktree.
  const finishedRec = { ...activeRec, state: 'finished', finished_at: new Date().toISOString() };
  saveRun(activeRunFile, finishedRec);
  upsertRunIndex(finishedRec, { sessionsDir });
  const sessFile = join(sessionsDir, 'exec-wt-commits.json');
  writeFileSync(sessFile, JSON.stringify({ session_id: 'exec-wt-commits', cwd: wt, worktree_path: wt, source_cwd: source }));

  const discarded = discardShareWorktree(wt, source, { sessionsDir, env });
  assert.equal(discarded.ok, true);
  assert.equal(discarded.discarded, true);
  assert.equal(existsSync(wt), false);
  const syncedSess = JSON.parse(readFileSync(sessFile, 'utf8'));
  assert.equal(syncedSess.worktree_path, null);
  assert.equal(syncedSess.cwd, source);
});

test('worktree-hooks supports .gempt/worktree.json, .cursor/worktrees.json, .paradev/setup.local.sh, deterministic GEMPT_PORT_OFFSET, and rollback on failure', (t) => {
  // Deterministic port offset
  const offsetA1 = computePortOffset('session-alpha');
  const offsetA2 = computePortOffset('session-alpha');
  const offsetB = computePortOffset('session-beta');
  assert.equal(offsetA1, offsetA2);
  assert.ok(offsetA1 >= 10 && offsetA1 < 1000);
  assert.notEqual(offsetA1, offsetB);

  // 1) .gempt/worktree.json: copy_files, env, setup, teardown
  const f1 = initGitRepo(t);
  const teardownMarker = join(f1.root, 'teardown-ran.txt');
  writeFileSync(join(f1.source, '.env.local'), 'SECRET=1\n');
  mkdirSync(join(f1.source, '.gempt'), { recursive: true });
  writeFileSync(join(f1.source, '.gempt', 'worktree.json'), JSON.stringify({
    copy_files: ['.env.local', 'optional-missing.env'],
    env: { CUSTOM_FLAG: 'hello-hook' },
    setup: [
      `node -e "const fs=require('fs'); fs.writeFileSync('hook-out.json', JSON.stringify({offset:process.env.GEMPT_PORT_OFFSET, flag:process.env.CUSTOM_FLAG}))"`,
    ],
    teardown: [
      `node -e "require('fs').writeFileSync('${teardownMarker.replaceAll('\\', '\\\\')}', process.env.GEMPT_PORT_OFFSET)"`,
    ],
  }));
  git(f1.source, 'add', '.gempt/worktree.json');
  git(f1.source, 'commit', '-qm', 'add gempt hook');

  const discovered = discoverWorktreeHooks(f1.source);
  assert.equal(discovered.source, 'gempt');

  const wt1 = ensureShareWorktree(f1.source, 'hook-session-1', f1.env);
  assert.equal(wt1.hooks.source, 'gempt');
  assert.deepEqual(wt1.hooks.copied_files, ['.env.local']);
  assert.deepEqual(wt1.hooks.missing_files, ['optional-missing.env']);
  assert.equal(readFileSync(join(wt1.worktree_root, '.env.local'), 'utf8'), 'SECRET=1\n');
  const hookOut = JSON.parse(readFileSync(join(wt1.worktree_root, 'hook-out.json'), 'utf8'));
  assert.equal(hookOut.offset, String(computePortOffset('hook-session-1')));
  assert.equal(hookOut.flag, 'hello-hook');

  // Clean untracked hook outputs and test removeShareWorktree runs teardown hook.
  rmSync(join(wt1.worktree_root, '.env.local'));
  rmSync(join(wt1.worktree_root, 'hook-out.json'));
  assert.equal(removeShareWorktree(f1.source, wt1.worktree_root, f1.env), true);
  assert.equal(readFileSync(teardownMarker, 'utf8'), String(computePortOffset('hook-session-1')));

  // Failing setup hook rolls back worktree cleanly (no broken leftover dir).
  writeFileSync(join(f1.source, '.gempt', 'worktree.json'), JSON.stringify({
    setup: ['node -e "console.error(\'boom-hook\'); process.exit(3)"'],
  }));
  assert.throws(() => ensureShareWorktree(f1.source, 'hook-fail-session', f1.env), /boom-hook/);
  assert.equal(existsSync(join(f1.env.GEMPT_WORKTREES_DIR, 'hook-fail-session')), false);

  // 2) .cursor/worktrees.json auto-detection
  const f2 = initGitRepo(t);
  mkdirSync(join(f2.source, '.cursor'), { recursive: true });
  writeFileSync(join(f2.source, '.cursor', 'worktrees.json'), JSON.stringify({
    'setup-worktree': [
      `node -e "require('fs').writeFileSync('cursor-ran.txt', process.env.ROOT_WORKTREE_PATH)"`,
    ],
  }));
  const wt2 = ensureShareWorktree(f2.source, 'cursor-session', f2.env);
  assert.equal(wt2.hooks.source, 'cursor');
  assert.equal(readFileSync(join(wt2.worktree_root, 'cursor-ran.txt'), 'utf8'), f2.source);

  // 3) .paradev/setup.local.sh auto-detection (non-Windows)
  if (process.platform !== 'win32') {
    const f3 = initGitRepo(t);
    mkdirSync(join(f3.source, '.paradev'), { recursive: true });
    writeFileSync(join(f3.source, '.paradev', 'setup.local.sh'), 'echo "$GEMPT_PORT_OFFSET" > paradev-ran.txt\n');
    const wt3 = ensureShareWorktree(f3.source, 'paradev-session', f3.env);
    assert.equal(wt3.hooks.source, 'paradev');
    assert.equal(readFileSync(join(wt3.worktree_root, 'paradev-ran.txt'), 'utf8').trim(), String(computePortOffset('paradev-session')));
  }
});

test('workspace checkpoints create, diff, and roll back without mutating git history or gitignored files', (t) => {
  const { source } = initGitRepo(t);
  writeFileSync(join(source, '.gitignore'), 'ignored.log\n');
  git(source, 'add', '.gitignore');
  git(source, 'commit', '-qm', 'add gitignore');

  // Pre-turn state: dirty tracked file, pre-existing untracked file, gitignored file.
  writeFileSync(join(source, 'extra.txt'), 'pre-turn-dirty\n');
  writeFileSync(join(source, 'keep-untracked.txt'), 'keep-me\n');
  writeFileSync(join(source, 'ignored.log'), 'must-survive\n');
  const headBefore = git(source, 'rev-parse', 'HEAD');

  const cp = createWorkspaceCheckpoint(source);
  assert.equal(cp.ok, true);
  assert.match(cp.oid, /^[0-9a-f]{40}$/);
  assert.equal(cp.head_oid, headBefore);
  assert.equal(git(source, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(git(source, 'stash', 'list'), '', 'checkpoint must never mutate refs/stash');

  // Simulate a bad access="change" turn.
  writeFileSync(join(source, 'tracked.txt'), 'CORRUPTED\n');
  rmSync(join(source, 'extra.txt'));
  writeFileSync(join(source, 'keep-untracked.txt'), 'clobbered\n');
  mkdirSync(join(source, 'bad-dir'), { recursive: true });
  writeFileSync(join(source, 'bad-dir', 'junk.txt'), 'oops\n');
  git(source, 'add', 'bad-dir/junk.txt');

  const diff = diffWorkspaceCheckpoint(source, cp.oid);
  assert.equal(diff.ok, true);
  assert.equal(diff.changed, true);
  assert.match(diff.diff, /\+CORRUPTED/);
  assert.ok(diff.files.some((f) => f.path === 'tracked.txt'));
  assert.ok(diff.files.some((f) => f.path === 'extra.txt' && f.status === 'deleted'));
  assert.ok(diff.files.some((f) => f.path === 'bad-dir/junk.txt' && f.status === 'added'));

  const rolled = rollbackWorkspaceCheckpoint(source, cp.oid);
  assert.equal(rolled.ok, true);
  assert.equal(rolled.rolled_back, true);
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'base\n');
  assert.equal(readFileSync(join(source, 'extra.txt'), 'utf8'), 'pre-turn-dirty\n');
  assert.equal(readFileSync(join(source, 'keep-untracked.txt'), 'utf8'), 'keep-me\n');
  assert.equal(existsSync(join(source, 'bad-dir', 'junk.txt')), false);
  assert.equal(existsSync(join(source, 'bad-dir')), false);
  assert.equal(readFileSync(join(source, 'ignored.log'), 'utf8'), 'must-survive\n');
  assert.equal(git(source, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(diffWorkspaceCheckpoint(source, cp.oid).changed, false);
});

test('checkOwnedPaths scopes to touchedFiles under workspaceMode=inherit while preserving repo-wide default', (t) => {
  const { source } = initGitRepo(t);
  mkdirSync(join(source, 'src'), { recursive: true });
  mkdirSync(join(source, 'other'), { recursive: true });
  writeFileSync(join(source, 'src', 'feature.mjs'), 'export const x = 1;\n');
  // Concurrent sibling edit outside our owned_paths
  writeFileSync(join(source, 'other', 'sibling.mjs'), 'export const y = 2;\n');

  // Legacy/default call inspects entire repo and flags sibling.mjs
  const repoWide = checkOwnedPaths(source, ['src/**']);
  assert.equal(repoWide.ok, false);
  assert.deepEqual(repoWide.violations, ['other/sibling.mjs']);

  // Inherit-mode call scoped to run's own touchedFiles avoids concurrent sibling false failure
  const scopedPass = checkOwnedPaths(source, ['src/**'], {
    workspaceMode: 'inherit',
    touchedFiles: ['src/feature.mjs'],
  });
  assert.deepEqual(scopedPass, { ok: true, violations: [], scope: 'touched_files' });

  // Inherit-mode still flags out-of-bounds files actually touched by this run (including absolute paths)
  const scopedFail = checkOwnedPaths(source, ['src/**'], {
    workspaceMode: 'inherit',
    touchedFiles: [join(source, 'src', 'feature.mjs'), join(source, 'other', 'bad.mjs')],
  });
  assert.deepEqual(scopedFail, { ok: false, violations: ['other/bad.mjs'], scope: 'touched_files' });
});

test('worktree-api enforces workspaceScope, supports disjoint dirty tolerance, structured paginated diff >16KB, selective/3way/branch apply, and discard', async (t) => {
  const { root, source, sessionsDir, env } = initGitRepo(t);
  const runId = 'e'.repeat(32);
  const wt = ensureShareWorktree(source, 'api-wt-2', env).worktree_root;

  // Committed change (>24 KB to prove 16KB cap is lifted) + untracked file
  const bigLines = Array.from({ length: 800 }, (_, i) => `added-line-${String(i).padStart(4, '0')}-payload-content`).join('\n') + '\n';
  writeFileSync(join(wt, 'tracked.txt'), bigLines);
  git(wt, 'add', 'tracked.txt');
  git(wt, 'commit', '-qm', 'big worker commit');
  writeFileSync(join(wt, 'new-api.txt'), 'line-a\nline-b\n');

  const runRecord = {
    run_id: runId,
    worktree_path: wt,
    source_cwd: source,
    cwd: wt,
    state: 'finished',
  };

  // 1) workspaceScope enforcement rejects runs outside allowed workspace root
  const foreignRoot = join(root, 'other-workspace');
  mkdirSync(foreignRoot, { recursive: true });
  const scopedOut = createWorktreeHandlers({
    env,
    sessionsDir,
    workspaceScope: [foreignRoot],
    readRun: () => runRecord,
    diffShareWorktree,
    applyShareWorktree,
    discardShareWorktree,
  });
  assert.equal((await scopedOut.diff(runId)).status, 403);
  assert.equal((await scopedOut.diff(runId)).body.code, 'workspace_out_of_scope');
  assert.equal((await scopedOut.apply(runId, {})).status, 403);
  assert.equal((await scopedOut.discard(runId, {})).status, 403);

  // 2) Valid workspaceScope handlers
  const handlers = createWorktreeHandlers({
    env,
    sessionsDir,
    workspaceScope: [source],
    readRun: () => runRecord,
    diffShareWorktree,
    applyShareWorktree,
    discardShareWorktree,
  });

  // Structured per-file diff + pagination + >16 KB patch preserved intact
  const page1 = await handlers.diff(runId, { offset: 0, limit: 1 });
  assert.equal(page1.status, 200);
  assert.equal(page1.body.total_files, 2);
  assert.equal(page1.body.has_more, true);
  assert.equal(page1.body.file_diffs.length, 1);
  assert.equal(page1.body.file_diffs[0].path, 'tracked.txt');
  assert.equal(page1.body.file_diffs[0].added, 800);
  assert.equal(page1.body.file_diffs[0].removed, 1);
  assert.equal(page1.body.file_diffs[0].truncated, false);
  assert.ok(page1.body.file_diffs[0].bytes > 24_000, 'patches >16KB must not be truncated');
  assert.equal(page1.body.summary.commits_ahead, 1);

  const page2 = await handlers.diff(runId, { offset: 1, limit: 1 });
  assert.equal(page2.status, 200);
  assert.equal(page2.body.has_more, false);
  assert.equal(page2.body.file_diffs[0].path, 'new-api.txt');
  assert.equal(page2.body.file_diffs[0].status, 'untracked');
  assert.equal(page2.body.file_diffs[0].added, 2);

  // 3) Conflicting dirty file returns 409 target_dirty with exact conflicting_files
  writeFileSync(join(source, 'tracked.txt'), 'local-conflict\n');
  writeFileSync(join(source, 'unrelated-dirty.txt'), 'keep-dirty\n');
  const blocked = await handlers.apply(runId, {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'target_dirty');
  assert.deepEqual(blocked.body.conflicting_files, ['tracked.txt']);

  // Selective apply of non-overlapping file SUCCEEDS even while tracked.txt is dirty!
  const selective = await handlers.apply(runId, { files: ['new-api.txt'] });
  assert.equal(selective.status, 200);
  assert.equal(selective.body.applied, true);
  assert.equal(readFileSync(join(source, 'new-api.txt'), 'utf8'), 'line-a\nline-b\n');
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'local-conflict\n');

  // Export branch SUCCEEDS even while source has conflicting dirty files!
  const exported = await handlers.apply(runId, { exportBranch: 'api/exported-wt' });
  assert.equal(exported.status, 200);
  assert.equal(exported.body.branch, 'api/exported-wt');

  // 4) Disjoint-path dirty tolerance: restore tracked.txt, leave unrelated-dirty.txt dirty -> full apply SUCCEEDS!
  git(source, 'checkout', '--', 'tracked.txt');
  rmSync(join(source, 'new-api.txt'));
  const disjoint = await handlers.apply(runId, {});
  assert.equal(disjoint.status, 200);
  assert.equal(disjoint.body.applied, true);
  assert.deepEqual(disjoint.body.disjoint_dirty_files, ['unrelated-dirty.txt']);
  assert.equal(readFileSync(join(source, 'unrelated-dirty.txt'), 'utf8'), 'keep-dirty\n');
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), bigLines);
  assert.equal(readFileSync(join(source, 'new-api.txt'), 'utf8'), 'line-a\nline-b\n');

  // 5) Discard handler removes worktree safely
  const discarded = await handlers.discard(runId, {});
  assert.equal(discarded.status, 200);
  assert.equal(discarded.body.discarded, true);
  assert.equal(existsSync(wt), false);
});
