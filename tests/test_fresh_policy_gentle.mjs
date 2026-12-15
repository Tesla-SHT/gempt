import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hookStatePath } from '../core/config.mjs';
import { freshHint, observeFresh } from '../core/fresh-policy.mjs';
import {
  freshShares, freshTarget, hostFreshTokens, hostFreshTokensAsync, readHostFreshRatio,
  turnFreshControl, turnFreshControlAsync, turnQuotas,
} from '../core/host-fresh.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-gentle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir);
  return { root, sessionsDir, transcriptPath: join(root, 'transcript.jsonl'), brainDir: '' };
}

function row(model, input_tokens, created_at = Date.now()) {
  return JSON.stringify({ type: 'PLANNER_RESPONSE', model, input_tokens, created_at, text: '记录' }) + '\n';
}

for (const read of [hostFreshTokens, hostFreshTokensAsync]) {
  test(`${read.name} isolates windowed consults by host and preserves cumulative receipts`, async t => {
    const options = fixture(t);
    const other = read === hostFreshTokens ? hostFreshTokensAsync : hostFreshTokens;
    const nowMs = Date.now();
    const window = { ...options, nowMs, range: '1h' };
    const turn = (host_conversation_id, input_tokens, age) => ({ host_conversation_id,
      created_at: nowMs - age, usage: { input_tokens } });
    writeFileSync(join(options.sessionsDir, 'consult-shared.json'), JSON.stringify({ mode: 'consult', model: 'gpt',
      turn_details: { 1: turn('alice', 11, 1000), 2: turn('bob', 22, 1000), 3: turn('alice', 33, 7200000) } }));
    assert.equal((await read('alice', window)).gpt, 11);
    assert.equal((await read('bob', window)).gpt, 22);
    assert.equal((await other('carol', window)).gpt, 0);
    assert.equal((await other('alice', window)).gpt, 11);
    assert.equal((await read('alice', options)).gpt, 44);
    assert.equal((await other('bob', options)).gpt, 22);
    assert.equal((await read('carol', options)).gpt, 0);
  });

  test(`${read.name} windows leave partial JSONL and the cumulative epoch cursor intact`, async t => {
    const options = fixture(t);
    const { sessionsDir, transcriptPath } = options;
    const nowMs = Date.now();
    const prefix = row('gemini', 9000, nowMs - 7200000);
    writeFileSync(transcriptPath, prefix);
    const state = { routing_key: 'assist' };
    const control = read === hostFreshTokens ? turnFreshControl : turnFreshControlAsync;
    const window = { ...options, range: '1h', nowMs, profile: 'balanced' };
    await control('alice', state, window);
    assert.deepEqual(state.fresh_epoch, { profile: 'balanced', gpt: 0, gemini: 9000 });
    const dir = join(sessionsDir, '.fresh-cursors');
    const path = join(dir, readdirSync(dir).find(name => name.endsWith('.transcript.json')));
    const cursor = () => JSON.parse(readFileSync(path)).data;
    const before = cursor();
    assert.equal(before.offset, Buffer.byteLength(prefix));
    const tail = Buffer.from(row('gpt', 777, nowMs - 1000));
    const cut = tail.indexOf('记') + 1;
    appendFileSync(transcriptPath, tail.subarray(0, cut));
    assert.deepEqual(await read('alice', window), { gpt: 0, gemini: 0 });
    assert.deepEqual(cursor(), before);
    appendFileSync(transcriptPath, tail.subarray(cut, -1));
    assert.deepEqual(await read('alice', options), { gpt: 777, gemini: 9000 });
    assert.equal(cursor().offset, before.offset);
    assert.deepEqual(await read('alice', window), { gpt: 777, gemini: 0 });
    appendFileSync(transcriptPath, '\n' + row('gemini', 123, nowMs - 500));
    assert.deepEqual(await read('alice', options), { gpt: 777, gemini: 9123 });
    assert.equal(cursor().offset, readFileSync(transcriptPath).length);
    state.turn_key = 'after-append';
    assert.equal((await control('alice', state, window)).epoch_share, 86.3);
  });
}

function observe(previous, turn, gpt, gemini, profile = 'copilot') {
  const shares = freshShares(gpt, gemini);
  return observeFresh(previous, { ...shares, ...freshTarget(profile, shares) }, turn);
}

const task = { serial: 10, delegatable: true };

test('recent share weights the last five positive turn deltas and resets on counter rollback or profile change', () => {
  let control = observe(null, 0, 100000, 0);
  assert.equal(control.recent_share, null);
  control = observe(control, 1, 110000, 0);
  for (let turn = 2; turn <= 5; turn++) control = observe(control, turn, 110000, (turn - 1) * 1000);
  control = observe(control, 6, 110000, 4000);
  assert.equal(control.recent_share, 71.4);
  control = observe(control, 7, 111000, 4000);
  assert.equal(control.recent.length, 5);
  assert.equal(control.recent_share, 20);
  assert.equal(control.epoch_share, 96.5);
  assert.equal(freshHint(control, task), null);
  assert.deepEqual(observe(control, 8, 100, 5000).recent, []);
  assert.deepEqual(observe(control, 8, 111000, 4000, 'assist').recent, []);
});

test('41.3% and the two-point boundary stay neutral, confirmed over-target stays silent', () => {
  for (const gpt of [8260, 8400, 8401]) {
    let control = observe(null, 0, 0, 0);
    for (const turn of [1, 2, 3]) {
      control = observe(control, turn, gpt * turn, (20000 - gpt) * turn);
      assert.equal(control.status, 'over_target');
      assert.equal(control.mode, gpt > 8400 && turn > 1 ? 'over_target' : 'on_target');
      assert.equal(freshHint(control, task), null);
    }
  }
  assert.equal(turnQuotas({ profile: 'assist', status: 'over_target', deep: true }).inspect_runs, 1);
  assert.equal(turnQuotas({ profile: 'balanced', status: 'under_target', deep: true }).workspace_reads, 2);
});

test('a boundary sample breaks the confirmation streak and a recovering recent window vetoes stale epoch advice', () => {
  const baseline = observe(null, 0, 0, 0);
  const low = observe(baseline, 1, 4000, 16000);
  const edge = observe(low, 2, 9200, 30800);
  assert.equal(edge.epoch_share, 23);
  assert.equal(edge.candidate, 'on_target');
  const first = observe(edge, 3, 9200, 40800);
  assert.equal(first.mode, 'on_target');
  assert.equal(first.confirmations, 1);
  let control = observe(first, 4, 9200, 1000000);
  assert.ok(freshHint(control, task));
  for (let turn = 5; turn <= 9; turn++) control = observe(control, turn, 9200 + (turn - 4) * 1000, 1000000);
  assert.equal(control.recent_share, 100);
  assert.equal(control.status, 'under_target');
  assert.equal(freshHint(control, task), null);
});

test('warmup refreshes merge, two valid turns confirm a deviation, and recovery must also persist', () => {
  const initial = observe(null, 0, 0, 0);
  const warm = observe(initial, 1, 0, 19000);
  assert.equal(warm.confirmations, 0);
  const first = observe(warm, 1, 0, 20000);
  assert.deepEqual(first.recent, [{ gpt: 0, gemini: 20000 }]);
  assert.equal(first.confirmations, 1);
  assert.equal(observe(first, 1, 0, 21000), first);
  assert.equal(freshHint(first, task), null);
  const idle = observe(first, 2, 0, 20000);
  assert.equal(idle.confirmations, 1);
  const low = observe(idle, 3, 0, 40000);
  assert.equal(low.mode, 'under_target');
  for (const blocked of [{ delegatable: false }, { pending: true }, { verification: true }, { repair: true }]) {
    assert.equal(freshHint(low, { ...task, ...blocked }), null);
  }
  const hint = freshHint(low, task);
  assert.equal(low.hinted, false);
  assert.doesNotMatch(hint.message, /\d|%|fresh share|_target/);
  const held = observe(hint.control, 4, 12000, 40000);
  assert.equal(held.mode, 'under_target');
  assert.equal(held.hinted, true);
  assert.equal(freshHint(held, { ...task, serial: 99 }), null);
  const recovery = observe(held, 5, 15000, 40000);
  assert.equal(recovery.mode, 'under_target');
  const recovered = observe(recovery, 6, 16000, 40000);
  assert.equal(recovered.mode, 'on_target');
  assert.equal(recovered.hinted, false);
  const next = observe(observe(recovered, 7, 16000, 140000), 8, 16000, 160000);
  for (const serial of [11, 12, 13]) assert.equal(freshHint(next, { ...task, serial }), null);
  assert.ok(freshHint(next, { ...task, serial: 14 }));
});

test('PreInvocation offers at most one quiet task hint, excluding pending, verification, repair and bypass turns', async t => {
  const { root, sessionsDir, transcriptPath } = fixture(t);
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({ routing_policy: { work_split: 'copilot' } }));
  for (const [key, value] of Object.entries({ GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_WORKSPACE_ROOT: root })) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  const { handle } = await import(`../plugin/work_split_hook.mjs?fixture=${encodeURIComponent(root)}`);
  const base = { conversationId: 'alice', role: 'host', cwd: root, workspacePaths: [root], transcriptPath };
  await handle({ ...base, hookEventName: 'SessionStart' });
  const invoke = async (turnId, lastUserInput = 'Refactor the parser module', fields = {}) => {
    const result = await handle({ ...base, turnId, hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput, ...fields });
    assert.doesNotMatch(JSON.stringify(result), /fresh share|_target|%|user_markdown/);
    return result;
  };
  const advance = (turnId, prompt, fields) => {
    appendFileSync(transcriptPath, row('gemini', 20000));
    return invoke(turnId, prompt, fields);
  };
  assert.deepEqual(await advance(1), {});
  assert.deepEqual(await advance(2, 'Continue'), {});
  const run = join(sessionsDir, 'runs', 'in-flight');
  mkdirSync(run, { recursive: true });
  const pending = host_conversation_id => writeFileSync(join(run, 'state.json'), JSON.stringify({
    host_conversation_id, state: 'waiting_approval', parent_run_id: 'lead',
  }));
  pending('alice');
  assert.deepEqual(await advance(3), {});
  pending('bob');
  assert.deepEqual(await advance(4, undefined, { phase: 'verification' }), {});
  assert.deepEqual(await advance(5, '修复重构引入的问题'), {});
  assert.deepEqual(await advance(6, 'Refactor the parser, skip GemPT'), {});
  assert.deepEqual(await advance(7, '解释这个模块的实现'), {});
  assert.deepEqual(await advance(8, 'Refactor the parser but do not delegate'), {});
  const responses = await Promise.all([advance(9), invoke(9)]);
  const steps = responses.flatMap(result => result.injectSteps ?? []);
  assert.equal(steps.length, 1);
  assert.match(steps[0].systemMessage.systemMessage, /independent part of this task/);
  assert.doesNotMatch(JSON.stringify(steps), /\d/);
  for (let turn = 10; turn <= 15; turn++) assert.deepEqual(await advance(turn), {});
  const control = JSON.parse(readFileSync(hookStatePath(configPath, 'alice'))).fresh_control;
  assert.equal(control.hinted, true);
  assert.equal(control.recent.length, 5);
  assert.equal(readHostFreshRatio('alice', { configPath, sessionsDir, profile: 'copilot' }).actual_gpt_share, 0);
});
