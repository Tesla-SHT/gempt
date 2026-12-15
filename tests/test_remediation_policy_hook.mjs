import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePolicyConversation } from '../plugin/sidecars/gempt_live/policy-conversation.mjs';
import { hookStatePath } from '../core/config.mjs';

const hookPath = fileURLToPath(new URL('../plugin/work_split_hook.mjs', import.meta.url));

function fixture(t, config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-policy-hook-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify(config));
  const appServerState = join(root, 'app-server.json');
  writeFileSync(appServerState, JSON.stringify({ status: 'running', healthy: true, ws_url: 'ws://127.0.0.1:1', pid: process.pid }));
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: join(root, 'sessions'),
    MAGPIE_CONFIG_DIR: join(root, 'magpie'), GEMPT_WORKSPACE_ROOT: cwd, GEMPT_DISABLE_CIM: '1', GEMPT_APP_SERVER_STATE: appServerState,
    GEMPT_WORKER_CONTEXT: '', GEMPT_RUN_ID: '', GEMPT_AGENT_NAME: '', GEMPT_SWARM_ID: '' };
  return { root, cwd, configPath, env };
}

function hook(f, payload) {
  return JSON.parse(execFileSync(process.execPath, [hookPath], { env: f.env, encoding: 'utf8', timeout: 15_000,
    input: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'conversation-a', cwd: f.cwd,
      workspacePaths: [f.cwd], lastUserInput: 'Inspect the generated failure', ...payload }) }));
}

test('policy conversation failures have distinct codes and compatible status', () => {
  const app = { config: {}, getConversationMetadata(id) {
    if (id === 'unknown') throw new Error('missing');
    if (id === 'empty') return { response: { conversationMetadata: { metadata: {} } } };
    if (id === 'lookup') return { error: 'offline' };
    return { response: { conversationMetadata: { metadata: { projectId: 'project' } } } };
  } };
  const code = (id, expected) => assert.throws(() => resolvePolicyConversation(app, id),
    { status: 409, code: expected });
  code('bad/id', 'invalid_conversation_id');
  code('unknown', 'conversation_not_found');
  code('empty', 'conversation_metadata_empty');
  code('lookup', 'conversation_lookup_failed');
  assert.equal(resolvePolicyConversation(app, 'known'), 'known');
  app.config.conversationId = 'other';
  code('known', 'conversation_binding_mismatch');
});

test('scoped banners report effective work split provenance without changing quotas', t => {
  const f = fixture(t, { routing_policy: { work_split: 'assist' }, profiles: {
    focused: { routing_policy: { work_split: 'balanced' } } }, conversation_bindings: {
    'conversation-a': { profile: 'focused', overrides: { routing_policy: { work_split: 'delegate' } } },
  } });
  const banner = hook(f, { hookEventName: 'SessionStart', toolCall: undefined }).injectSteps[0].systemMessage.systemMessage;
  assert.match(banner, /active: delegate/);
  assert.match(banner, /scope=conversation; work_split_source=conversation/);
  assert.match(banner, /0 workspace reads, writes/);
});

test('ByteOffset accepts explicit bounded byte reads and bounded tails', t => {
  const f = fixture(t, { routing_policy: { work_split: 'delegate' } });
  const path = join(f.cwd, '.gemini', 'antigravity', 'brain', 'fixture', '.system_generated', 'steps', '1', 'output.txt');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'x'.repeat(20_000));
  assert.equal(hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 100, ByteLength: 8192 } } }).decision, 'allow');
  assert.equal(hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 100, ByteLength: 8193 } } }).decision, 'deny');
  assert.equal(hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 19_000 } } }).decision, 'allow');
  const denied = hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 0 } } });
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /ByteOffset.*ByteLength/);
  assert.doesNotMatch(denied.reason, /StartByte|EndByte/);
});

test('balanced byte ranges retain the 32 KiB direct-read limit', t => {
  const f = fixture(t, { routing_policy: { work_split: 'balanced' } });
  const path = join(f.cwd, 'large.txt');
  writeFileSync(path, 'x'.repeat(40_000));
  assert.equal(hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 0, ByteLength: 8192 } } }).decision, 'allow');
  assert.equal(hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 0, ByteLength: 32769 } } }).decision, 'deny');
});

test('tool steps and background invocations never refill balanced budgets or repeat fresh advice', t => {
  const f = fixture(t, { routing_policy: { work_split: 'balanced' } });
  const path = hookStatePath(f.configPath, 'conversation-a');
  const state = () => JSON.parse(readFileSync(path));
  const transcriptPath = join(f.root, 'transcript.jsonl');
  writeFileSync(transcriptPath, ['gpt', 'gemini'].map(model => JSON.stringify({
    type: 'PLANNER_RESPONSE', model, input_tokens: 10000,
  })).join('\n'));
  const source = join(f.cwd, 'app.mjs');
  writeFileSync(source, 'x'.repeat(8192));
  const invoke = (invocationNum, initialNumSteps, invocationId, turnId = undefined) => hook(f, {
    hookEventName: 'PreInvocation', invocationNum, initialNumSteps, invocationId, turnId, transcriptPath,
  });
  const command = initialNumSteps => hook(f, { initialNumSteps, toolCall: {
    name: 'run_command', args: { CommandLine: 'node test.mjs' },
  } }).decision;
  assert.doesNotMatch(JSON.stringify(invoke(0, 4, 'first')), /fresh share|on_target|%/);
  assert.equal(state().fresh_control.status, 'on_target');
  assert.equal(hook(f, { initialNumSteps: 4, toolCall: { name: 'read_file', args: { Path: source } } }).decision, 'allow');
  assert.deepEqual([4, 4, 5].map(command), ['allow', 'deny', 'deny']);
  const originalKey = state().turn_key;
  assert.deepEqual(invoke(0, 4, 'first', 'late'), {});
  assert.equal(state().turn_marker, 'turn:late');
  assert.equal(state().turn_key, originalKey);
  for (const [num, steps, id] of [[0, 5, 'first'], [1, 6, 'second'], [1, 7, 'wake-7'], [2, 8, 'wake-8'], [3, 9, 'wake-9']]) {
    assert.deepEqual(invoke(num, steps, id), {});
    assert.equal(command(steps), 'deny');
    const saved = state();
    assert.deepEqual([saved.turn_serial, saved.cmd_count, saved.explore_count, saved.read_bytes, saved.fresh_control.hinted],
      [1, 1, 1, 8192, false]);
  }
  assert.deepEqual(invoke(0, 9, 'first'), {});
  assert.equal(command(9), 'allow');
  assert.equal(state().turn_serial, 2);
});

test('three identical 继续 entries receive separate budgets, while tool and mid-turn steps do not', t => {
  const f = fixture(t, { routing_policy: { work_split: 'balanced' } });
  writeFileSync(join(f.cwd, 'app.mjs'), '');
  const event = fields => hook(f, { lastUserInput: '继续', ...fields });
  const command = initialNumSteps => event({ initialNumSteps,
    toolCall: { name: 'run_command', args: { CommandLine: 'node test.mjs' } } }).decision;
  const firstAttempts = [];
  for (const invocationId of ['first', 'second', 'third']) {
    const entry = { hookEventName: 'PreInvocation', invocationNum: 0, invocationId, initialNumSteps: 4 };
    event(entry);
    firstAttempts.push(command(4));
    event({ ...entry, initialNumSteps: 5 });
    assert.equal(command(4), 'deny');
    assert.equal(command(5), 'deny');
  }
  assert.deepEqual(firstAttempts, ['allow', 'allow', 'allow']);
  assert.equal(JSON.parse(readFileSync(hookStatePath(f.configPath, 'conversation-a'))).turn_serial, 3);
  event({ hookEventName: 'PreInvocation', invocationNum: 1, invocationId: 'continuation', initialNumSteps: 6 });
  assert.equal(command(6), 'deny');
  event({ hookEventName: 'PreInvocation', invocationNum: 1, invocationId: 'another-wakeup', initialNumSteps: 7 });
  assert.equal(command(7), 'deny');
  event({ hookEventName: 'PreInvocation', invocationNum: 2, invocationId: 'wake', initialNumSteps: 7 });
  assert.equal(command(7), 'deny');
});

test('a new 继续 entry with its first turnId gets a new key and command budget', t => {
  const f = fixture(t, { routing_policy: { work_split: 'balanced' } });
  writeFileSync(join(f.cwd, 'app.mjs'), '');
  const event = fields => hook(f, { lastUserInput: '继续', ...fields });
  const entry = { hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 4 };
  const command = () => event({ toolCall: { name: 'run_command', args: { CommandLine: 'node test.mjs' } } }).decision;
  const key = () => JSON.parse(readFileSync(hookStatePath(f.configPath, 'conversation-a'))).turn_key;
  event({ ...entry, invocationId: 'first' });
  assert.equal(command(), 'allow');
  const firstKey = key();
  event({ ...entry, invocationId: 'second', turnId: 'two' });
  assert.equal(command(), 'allow');
  assert.notEqual(key(), firstKey);
  assert.equal(command(), 'deny');
});

test('a late turnId cannot revive a bypass revoked by switching to delegate', t => {
  const f = fixture(t, { routing_policy: { work_split: 'copilot' } });
  const state = () => JSON.parse(readFileSync(hookStatePath(f.configPath, 'conversation-a')));
  const event = fields => hook(f, { lastUserInput: '直接查', ...fields });
  const edit = fields => event({ toolCall: { name: 'edit_file', args: { Path: join(f.cwd, 'app.mjs') } }, ...fields });
  event({ hookEventName: 'PreInvocation', invocationNum: 0, invocationId: 'initial' });
  assert.equal(state().fresh_bypass_turn, state().turn_key);
  writeFileSync(f.configPath, JSON.stringify({ routing_policy: { work_split: 'delegate' } }));
  assert.equal(edit({}).decision, 'deny');
  assert.equal(edit({ turnId: 'late' }).decision, 'deny');
  assert.equal(state().turn_serial, 1);
  event({ hookEventName: 'PreInvocation', invocationNum: 1, invocationId: 'wakeup' });
  assert.equal(edit({ turnId: 'late' }).decision, 'deny');
  assert.equal(state().fresh_bypass_turn, undefined);
  assert.equal(state().revoked_bypass_prompt, state().prompt_hash);
  event({ hookEventName: 'PreInvocation', invocationNum: 0, turnId: 'repeated' });
  assert.equal(state().turn_serial, 2);
  assert.equal(state().revoked_bypass_prompt, undefined);
  assert.equal(edit({ turnId: 'repeated' }).decision, 'allow');
  assert.equal(edit({ turnId: 'next', lastUserInput: '请你直接改这个文件' }).decision, 'allow');
});

test('switches clear prior bypass and usage before enforcement, then announce each mode once', t => {
  const f = fixture(t);
  const counters = ['explore_count', 'read_bytes', 'cmd_count', 'inspect_run_count', 'non_chore_ask_count', 'native_subagent_count'];
  const mode = work_split => writeFileSync(f.configPath, JSON.stringify({ routing_policy: { work_split } }));
  for (const target of ['balanced', 'delegate']) {
    const path = hookStatePath(f.configPath, target);
    const state = () => JSON.parse(readFileSync(path));
    const event = fields => hook(f, { conversationId: target, turnId: 'one', lastUserInput: 'do it yourself', ...fields });
    const invoke = invocationNum => event({ hookEventName: 'PreInvocation', invocationNum });
    const write = () => event({ toolCall: { name: 'edit_file', args: { Path: join(f.cwd, 'app.mjs') } } });
    mode('copilot');
    assert.match(JSON.stringify(invoke(0)), /\[GemPT Copilot\]/);
    assert.equal(write().decision, 'allow');
    const saved = state();
    assert.equal(saved.fresh_bypass_turn, saved.turn_key);
    for (const key of counters) saved[key] = 9;
    writeFileSync(path, JSON.stringify({ ...saved, fresh_note_shown: true }));
    mode(target);
    assert.equal(write().decision, 'deny');
    const switched = state();
    assert.equal(switched.active_work_split, target);
    assert.equal(switched.routing_key, 'copilot:auto');
    assert.equal(switched.turn_key, saved.turn_key);
    assert.equal(switched.fresh_bypass_turn, undefined);
    assert.equal(switched.fresh_note_shown, undefined);
    for (const key of counters) assert.equal(switched[key], 0, key);
    const banner = invoke(1).injectSteps[0].systemMessage.systemMessage;
    assert.match(banner, new RegExp(`^\\[GemPT ${target}\\]`, 'i'));
    assert.doesNotMatch(banner, /%|\d{4}-\d{2}-|\d{10}|host_conversation_id=/);
    assert.equal(state().routing_key, `${target}:auto`);
    assert.deepEqual(invoke(2), {});
    assert.equal(write().decision, 'deny');
    mode('copilot');
    assert.match(JSON.stringify(event({ hookEventName: 'SessionStart' })), /active: copilot/);
    assert.equal(state().active_work_split, 'copilot');
    mode(target);
    assert.equal(invoke(3).injectSteps[0].systemMessage.systemMessage, banner);
    assert.deepEqual(invoke(4), {});
  }
});
