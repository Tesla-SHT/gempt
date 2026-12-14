import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicJson } from '../core/state.mjs';
import { compactRunReceipt, readRun, replyToolCall, toolReplyPath } from '../core/runs.mjs';
import { waitMonitor } from '../core/wait.mjs';
import { emptyReasoningBudgetWarning, selectExecSandbox } from '../magpie_plugin/lib/tools.mjs';

const runId = 'a'.repeat(32);
const callId = 'call_1';

function fixture(t, record) {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'gempt-remediation-'));
  t.after(() => rmSync(sessionsDir, { recursive: true, force: true }));
  const directory = join(sessionsDir, 'runs', runId);
  mkdirSync(directory, { recursive: true });
  atomicJson(join(directory, 'state.json'), { run_id: runId, session_id: 'exec-test', pid: process.pid, ...record });
  return { sessionsDir, directory };
}

test('inspect defaults to read-only unless unrestrictedInspect is explicitly true', () => {
  const sandboxConfig = { sandbox: 'danger-full-access', defaultSandbox: 'workspace-write' };
  assert.equal(selectExecSandbox({ access: 'inspect', sandboxConfig }).sandbox, 'read-only');
  assert.equal(selectExecSandbox({ access: 'inspect', sandboxConfig: { ...sandboxConfig, unrestrictedInspect: 'true' } }).sandbox, 'read-only');
  assert.deepEqual(selectExecSandbox({ access: 'inspect', sandboxConfig: { ...sandboxConfig, unrestrictedInspect: true } }), {
    sandbox: 'danger-full-access', unrestrictedInspect: true,
  });
  assert.equal(selectExecSandbox({ access: 'inspect', sandboxConfig: { ...sandboxConfig, unrestrictedInspect: true }, sandboxCeiling: { sandbox: 'read-only' } }).sandbox, 'read-only');
  assert.equal(selectExecSandbox({ access: 'change', sandboxConfig }).sandbox, 'danger-full-access');
});

test('empty reasoning-budget response produces actionable warning', () => {
  const warning = emptyReasoningBudgetWarning({ text: '', incomplete_details: { reason: 'max_output_tokens' },
    usage: { output_tokens: 256, reasoning_tokens: 256 } }, 'high', 256);
  assert.match(warning, /reasoning tokens exhausted max_output_tokens/);
  assert.match(warning, /Omit max_output_tokens/);
  assert.match(warning, /tier="chore"/);
  assert.equal(emptyReasoningBudgetWarning({ text: 'visible' }, 'high', 256), null);
  assert.equal(emptyReasoningBudgetWarning({ text: '', usage: { output_tokens: 10, reasoning_tokens: 10 } }, 'none', 256), null);
  assert.match(emptyReasoningBudgetWarning({ text: '', usage: { output_tokens: 256, reasoning_tokens: 256 } }, 'none', 256), /exhausted/);
});

test('failed runs recover bounded rolling command evidence', (t) => {
  const { sessionsDir, directory } = fixture(t, { state: 'failed', progress: { last_message: 'partial answer', touched_files: ['a.mjs'] } });
  const commands = Array.from({ length: 8 }, (_, index) => ({ method: 'item/completed', params: { item: {
    type: 'commandExecution', status: 'completed', command: `cmd-${index} ${'x'.repeat(500)}`,
    aggregatedOutput: `${index} ${'y'.repeat(1000)}`, exitCode: 0,
  } } }));
  writeFileSync(join(directory, 'events.jsonl'), commands.map(command => JSON.stringify(command)).join('\n') + '\n');
  const record = readRun(runId, sessionsDir);
  const receipt = compactRunReceipt(record);
  assert.equal(receipt.partial_evidence.last_message, 'partial answer');
  assert.deepEqual(receipt.partial_evidence.touched_files, ['a.mjs']);
  assert.deepEqual(receipt.partial_evidence.recent_commands.map(command => command.command.split(' ')[0]), ['cmd-3', 'cmd-4', 'cmd-5', 'cmd-6', 'cmd-7']);
  assert.ok(receipt.partial_evidence.recent_commands.every(command => command.output_excerpt.length <= 300));
  assert.ok(Buffer.byteLength(JSON.stringify(receipt.partial_evidence)) <= 2048);
});

test('outcome_unknown receipt explains remaining session hold', (t) => {
  const { sessionsDir } = fixture(t, { state: 'outcome_unknown', remote_turn_unconfirmed: true,
    deadline: Date.now() / 1000 + 120 });
  const receipt = compactRunReceipt({ run_id: runId, state: 'outcome_unknown', remote_turn_unconfirmed: true,
    deadline: Date.now() / 1000 + 120 });
  assert.equal(receipt.session_hold_remaining_sec, 120);
  assert.equal(receipt.unlock_hint, `gpt_ctl(action="interrupt", run_id="${runId}")`);
  assert.equal('partial_evidence' in receipt, false);
});

test('reply-tool revalidates pending transition and returns structured conflict', (t) => {
  const { sessionsDir, directory } = fixture(t, { state: 'waiting_gemini', pending_tool_call: { call_id: callId } });
  assert.equal(replyToolCall(runId, callId, 'yes', { sessionsDir }).ok, true);
  assert.deepEqual(JSON.parse(readFileSync(toolReplyPath(directory, callId), 'utf8')), { answer: 'yes', success: true });
  atomicJson(join(directory, 'state.json'), { run_id: runId, session_id: 'exec-test', pid: process.pid, state: 'running' });
  assert.throws(() => replyToolCall(runId, callId, 'no', { sessionsDir }), error => error.status === 409 && error.conflict === true);
  assert.equal(readFileSync(toolReplyPath(directory, callId), 'utf8').includes('no'), false);
});

test('stale watchdog warns once and resets after progress', (t) => {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'gempt-stale-'));
  const monitor = waitMonitor(0, 180, sessionsDir, true);
  const errors = [];
  const original = console.error;
  console.error = line => errors.push(line);
  t.after(() => { console.error = original; rmSync(sessionsDir, { recursive: true, force: true }); });
  const entries = [{ label: 'worker', record: { run_id: runId, state: 'running', pid: process.pid,
    created_at: new Date(Date.now() - 180_000).toISOString() } }];
  monitor.inspect(entries);
  monitor.inspect(entries);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /worker_pid=alive/);
  entries[0].record = { ...entries[0].record, created_at: new Date().toISOString(), progress: { updated_at: new Date().toISOString() } };
  monitor.inspect(entries);
  entries[0].record = { ...entries[0].record, created_at: new Date(Date.now() - 180_000).toISOString(), progress: {} };
  monitor.inspect(entries);
  assert.equal(errors.length, 2);
});
