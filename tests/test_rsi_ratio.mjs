import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { hookStatePath } from '../core/config.mjs';
import { readHostFreshRatio } from '../core/host-fresh.mjs';
import { dispatchRun } from '../core/runs.mjs';

const host = 'ratio-test';

async function fixture(t, profile) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-ratio-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const configPath = join(root, 'settings', 'config.json');
  mkdirSync(dirname(configPath));
  const sessionsDir = join(root, 'sessions');
  const transcriptPath = join(cwd, 'transcript.jsonl');
  const health = join(cwd, 'health.json');
  writeFileSync(health, JSON.stringify({ status: 'running', pid: process.pid, ws_url: 'ws://127.0.0.1' }));
  const env = { GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_WORKSPACE_ROOT: cwd, GEMPT_APP_SERVER_STATE: health };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    process.env[key] = value;
  }
  const { handle } = await import(`../plugin/work_split_hook.mjs?fixture=${encodeURIComponent(cwd)}`);
  const mode = work_split => writeFileSync(configPath, JSON.stringify({ routing_policy: { work_split } }));
  mode(profile);
  const tokens = (gpt, gemini) => writeFileSync(transcriptPath, [['gpt', gpt], ['gemini', gemini]]
    .map(([model, input_tokens]) => JSON.stringify({ type: 'PLANNER_RESPONSE', model, input_tokens })).join('\n'));
  const event = (turnId, fields) => handle({ conversationId: host, role: 'host', cwd, workspacePaths: [cwd], transcriptPath, turnId, ...fields });
  const tool = async (turn, name, args = {}, fields = {}) => (await event(turn, { toolCall: { name, args }, ...fields })).decision;
  const ratio = profile => readHostFreshRatio(host, { sessionsDir, configPath, profile });
  return { cwd, sessionsDir, configPath, mode, tokens, event, tool, ratio };
}

test('first bind retains receipts, and only effective mode transitions start new epochs', async t => {
  const fix = await fixture(t, 'assist');
  fix.tokens(2000, 18000);
  const invoke = () => fix.event(1, { hookEventName: 'PreInvocation' });
  assert.match(JSON.stringify(await invoke()), /10% \(on_target/);
  assert.equal(fix.ratio('assist').combined_fresh, 20000);
  fix.mode('gemini_first');
  await invoke();
  assert.equal(fix.ratio('assist').actual_gpt_share, 10);
  fix.mode('balanced');
  await invoke();
  assert.equal(fix.ratio('balanced').combined_fresh, 0);
  fix.tokens(12000, 28000);
  assert.match(JSON.stringify(await invoke()), /50% \(on_target/);
  assert.equal(fix.ratio('balanced').actual_gpt_share, 50);
  fix.mode('gemini');
  await invoke();
  fix.tokens(12000, 40000);
  fix.mode('assist');
  await invoke();
  assert.equal(fix.ratio('assist').combined_fresh, 0);
});

test('a stored legacy work split starts an epoch on transition at session start', async t => {
  const fix = await fixture(t, 'assist');
  const path = hookStatePath(fix.configPath, host);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ routing_key: 'balanced:auto:scoped' }));
  fix.tokens(10000, 10000);
  await fix.event(1, { hookEventName: 'SessionStart' });
  assert.equal(fix.ratio('assist').combined_fresh, 0);
  fix.tokens(13000, 27000);
  assert.equal(fix.ratio('assist').actual_gpt_share, 15);
  assert.equal(fix.ratio('gemini_first').actual_gpt_share, 15);
});

test('balanced reads and commands follow exact thresholds, with warmup and bypass', async t => {
  const fix = await fixture(t, 'balanced');
  for (const [gpt, total, reads, commands] of [[0, 19999, 2, 1], [6999, 20000, 0, 0], [7000, 20000, 1, 0],
    [8999, 20000, 1, 0], [9000, 20000, 2, 1], [11000, 20000, 2, 1], [11001, 20000, 4, 2]]) {
    fix.tokens(gpt, total - gpt);
    for (let index = 0; index <= reads; index++) {
      assert.equal(await fix.tool(gpt, 'read_file', { path: 'source.js' }), index < reads ? 'allow' : 'deny');
    }
    for (let index = 0; index <= commands; index++) {
      assert.equal(await fix.tool(gpt, 'run_command', { CommandLine: 'npm test' }), index < commands ? 'allow' : 'deny');
    }
    assert.equal(await fix.tool(gpt, 'gpt_run', { access: 'change' }), 'allow');
    assert.equal(await fix.tool(gpt, 'read_file', { path: 'source.js' }, { lastUserInput: 'skip GemPT' }), 'allow');
  }
});

test('assist preserves first and chore consults while throttling repeated non-chore calls', async t => {
  const fix = await fixture(t, 'assist');
  const inspect = { access: 'inspect', workspace: 'inherit' };
  for (const gpt of [4000, 4001, 5000, 5001]) {
    fix.tokens(gpt, 20000 - gpt);
    assert.equal(await fix.tool(gpt, 'gpt_run', inspect), gpt > 4000 ? 'deny' : 'allow');
    assert.equal(await fix.tool(gpt, 'gpt_ask'), 'allow');
    assert.equal(await fix.tool(gpt, 'run_command', { CommandLine: 'gempt ask --goal review' }), gpt > 5000 ? 'deny' : 'allow');
    assert.equal(await fix.tool(gpt, 'run_command', { CommandLine: 'gempt ask --tier=chore --goal summarize' }), 'allow');
    assert.equal(await fix.tool(gpt, 'gpt_ctl', { action: 'status' }), 'allow');
  }
  await assert.rejects(dispatchRun({ ...inspect, cwd: fix.cwd, host_conversation_id: host,
    goal: 'inspect parser', background: true }, { ...fix, legacyNative: true }), /exceeds 20%/);
  assert.equal(await fix.tool(5001, 'gpt_run', inspect, { lastUserInput: 'skip GemPT' }), 'allow');
  assert.equal(await fix.tool(5001, 'gpt_ask'), 'allow');
  const decisions = await Promise.all([fix.tool(5002, 'gpt_ask'), fix.tool(5002, 'gpt_ask')]);
  assert.deepEqual(decisions.sort(), ['allow', 'deny']);
});
