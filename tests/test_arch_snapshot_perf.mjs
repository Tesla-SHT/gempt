import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { readRunCached } from '../core/live-service.mjs';
import { runDirectory } from '../core/runs.mjs';
import { deriveCanonicalWorkerStatus, runSwarmOperation } from '../core/swarm-service.mjs';
import { ensureSwarm, upsertWorker } from '../core/swarm-bus.mjs';

function fixture(t) {
  const root = mkdtempSync(join(process.cwd(), '.arch-snapshot-test-'));
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, sessionsDir };
}

function writeState(sessionsDir, runId, record) {
  const path = join(runDirectory(runId, sessionsDir), 'state.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(record));
  return path;
}

function canonical(status, isActive, isDone, isFailed, isHistorical) {
  return { status, is_active: isActive, is_done: isDone, is_failed: isFailed, is_historical: isHistorical };
}

test('deriveCanonicalWorkerStatus covers every canonical roster state without mutating inputs', () => {
  const cases = [
    ['unknown', {}, null, false, canonical('unknown', false, false, false, false)],
    ['working member', { state: 'working' }, null, false, canonical('working', true, false, false, false)],
    ['queued run', {}, { state: 'queued' }, false, canonical('working', true, false, false, false)],
    ['running run', {}, { state: 'running' }, false, canonical('working', true, false, false, false)],
    ['waiting for Gemini', {}, { state: 'waiting_gemini' }, false, canonical('waiting_reply', true, false, false, false)],
    ['waiting reply member', { state: 'waiting_reply' }, null, false, canonical('waiting_reply', true, false, false, false)],
    ['parked member', { state: 'waiting' }, null, false, canonical('waiting', false, false, false, false)],
    ['finished run', {}, { state: 'finished' }, false, canonical('finished', false, true, false, true)],
    ['done post', { state: 'working' }, { state: 'running' }, true, canonical('finished', false, true, false, true)],
    ['implicit finished worker', { state: 'waiting', implicit: true, finished_at: '2026-01-01T00:00:00.000Z' }, null, false,
      canonical('finished', false, true, false, true)],
    ['failed run', {}, { state: 'failed' }, false, canonical('failed', false, false, true, true)],
    ['timed out run', {}, { state: 'timed_out' }, false, canonical('failed', false, false, true, true)],
    ['unknown outcome', {}, { state: 'outcome_unknown' }, false, canonical('failed', false, false, true, true)],
    ['member error without run', { state: 'stopped', error: 'boom' }, null, false, canonical('failed', false, false, true, true)],
    ['cancelled run', {}, { state: 'cancelled' }, false, canonical('cancelled', false, false, false, true)],
    ['interrupted run', {}, { state: 'interrupted' }, false, canonical('stopped', false, false, false, true)],
    ['stopped run', {}, { state: 'stopped' }, false, canonical('stopped', false, false, false, true)],
    ['stopped member', { state: 'stopped' }, null, false, canonical('stopped', false, false, false, true)],
    ['killed member wins', { state: 'killed' }, { state: 'failed' }, true, canonical('killed', false, false, false, true)],
  ];

  for (const [label, member, runRecord, hasDonePost, expected] of cases) {
    const frozenMember = Object.freeze({ ...member });
    const frozenRun = runRecord && Object.freeze({ ...runRecord });
    assert.deepEqual(deriveCanonicalWorkerStatus(frozenMember, frozenRun, hasDonePost), expected, label);
  }
});

test('readRunCached invalidates on mtime and size changes', (t) => {
  const { root, sessionsDir } = fixture(t);
  const runId = 'a'.repeat(32);
  const path = writeState(sessionsDir, runId, {
    run_id: runId, state: 'finished', cwd: root, source_cwd: root, result: { text: 'first' },
  });

  const first = readRunCached(runId, sessionsDir, { readonly: true });
  assert.equal(first.result.text, 'first');
  first.result.text = 'mutated-by-caller';
  assert.equal(readRunCached(runId, sessionsDir, { readonly: true }).result.text, 'first');

  const beforeMtime = statSync(path);
  writeState(sessionsDir, runId, {
    run_id: runId, state: 'finished', cwd: root, source_cwd: root, result: { text: 'other' },
  });
  const afterWrite = statSync(path);
  assert.equal(afterWrite.size, beforeMtime.size);
  utimesSync(path, afterWrite.atime, new Date(afterWrite.mtimeMs + 2_000));
  assert.equal(readRunCached(runId, sessionsDir, { readonly: true }).result.text, 'other');

  const beforeSize = statSync(path);
  writeState(sessionsDir, runId, {
    run_id: runId, state: 'finished', cwd: root, source_cwd: root, result: { text: 'longer-value' },
  });
  const afterSizeWrite = statSync(path);
  assert.notEqual(afterSizeWrite.size, beforeSize.size);
  utimesSync(path, afterSizeWrite.atime, beforeSize.mtime);
  assert.equal(readRunCached(runId, sessionsDir, { readonly: true }).result.text, 'longer-value');
});

test('warm swarm snapshots reuse parsed run state and preserve member fields', async (t) => {
  const { root, sessionsDir } = fixture(t);
  const swarmId = 'snapshot-perf';
  const runId = 'b'.repeat(32);
  const timestamp = '2026-01-01T00:00:00.000Z';
  writeState(sessionsDir, runId, {
    run_id: runId,
    state: 'finished',
    cli: 'codex',
    cwd: root,
    source_cwd: root,
    worktree_path: root,
    swarm_id: swarmId,
    swarm_agent: 'worker',
    created_at: timestamp,
    started_at: timestamp,
    finished_at: timestamp,
    result: { text: 'x'.repeat(4 * 1024 * 1024) },
  });
  await ensureSwarm({ swarmId, cwd: root, sessionsDir });
  await upsertWorker(swarmId, {
    name: 'worker', role: 'worker', state: 'waiting', run_id: runId,
    source_cwd: root, worktree_path: root, task_summary: 'Keep this field',
  }, { sessionsDir });

  const options = { sessionsDir, root, conversationId: null, env: {} };
  const args = { swarm_id: swarmId, scope: 'all', omitRaw: true };
  const coldStart = performance.now();
  const cold = await runSwarmOperation('snapshot', args, options);
  const coldMs = performance.now() - coldStart;

  const warmStart = performance.now();
  const warm = await runSwarmOperation('snapshot', args, options);
  const warmMs = performance.now() - warmStart;

  for (const snapshot of [cold, warm]) {
    const member = snapshot.members.find((entry) => entry.name === 'worker');
    assert.ok(member);
    assert.equal(member.role, 'worker');
    assert.equal(member.task_summary, 'Keep this field');
    assert.equal(member.status, 'finished');
    assert.equal(member.is_done, true);
    assert.equal(member.is_historical, true);
  }
  assert.ok(warmMs < coldMs, `warm snapshot ${warmMs.toFixed(2)}ms was not faster than cold ${coldMs.toFixed(2)}ms`);
});
