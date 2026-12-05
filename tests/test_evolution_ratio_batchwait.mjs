import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { addReceipt, classifyRatioModel, saveRun, summarizeRunReceipt } from '../core/run-journal.mjs';
import { runDirectory } from '../core/runs.mjs';
import { readTokenRatio } from '../magpie_plugin/lib/token-ratio.mjs';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const waitScript = fileURLToPath(new URL('../core/wait.mjs', import.meta.url));
const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 25 };
const subordinateModels = [
  'stepthesis/step-5', 'claude/claude-sonnet-4', 'anthropic/claude-opus-4',
  'deepseek/deepseek-v3', 'qwen/qwen3', 'minimax/minimax-m2', 'moonshot/kimi-k2',
  'bigmodel/glm-5', 'opus', 'sonnet',
];

function fixture(t) {
  const root = mkdtempSync(join(workspace, '.ratio-batchwait-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config.json');
  mkdirSync(sessionsDir);
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_DISABLE_CIM: '1' };
  const state = (id, fields) => saveRun(join(runDirectory(id, sessionsDir), 'state.json'), {
    run_id: id, state: 'running', session_id: `exec-${id.slice(0, 1)}`, cwd: root,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...fields,
  });
  return { root, sessionsDir, configPath, env, state };
}

function startWait(f, args, t) {
  const child = spawn(process.execPath, [waitScript, ...args], {
    env: f.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

async function assertStillWaiting(waiter, message) {
  const early = await Promise.race([
    waiter.done.then(result => ({ result })),
    sleep(350).then(() => null),
  ]);
  assert.equal(early, null, message);
}

function parseSummary(result) {
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.stdout.trim().split('\n').length, 1, result.stdout);
  return JSON.parse(result.stdout);
}

test('non-Gemini subordinate models count as GPT in receipts and global 24h usage', t => {
  for (const model of subordinateModels) assert.equal(classifyRatioModel(model), 'gpt', model);
  assert.equal(classifyRatioModel('gemini/gemini-2.5-pro'), 'gemini');
  for (const provider of ['gemini', 'google', 'vertex', 'antigravity']) {
    assert.equal(classifyRatioModel('', provider), 'gemini', provider);
  }
  assert.equal(classifyRatioModel(''), 'other');

  const tokens = { gpt: 0, gemini: 0 };
  for (const model of subordinateModels) addReceipt(tokens, model, '', usage, { defaultFamily: 'gpt' });
  assert.deepEqual(tokens, { gpt: subordinateModels.length * 85, gemini: 0 });

  const stat = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 };
  for (const model of subordinateModels) {
    const receipt = summarizeRunReceipt({ cli: 'opencode', model, state: 'finished', result: { usage } }, stat);
    assert.deepEqual([receipt.gpt, receipt.gemini], [85, 0], model);
  }

  const f = fixture(t);
  const magpieConfigDir = join(f.root, 'magpie');
  mkdirSync(magpieConfigDir);
  const nowMs = Date.UTC(2026, 11, 5, 12);
  const rows = [
    ...subordinateModels.map(model => ({ t: nowMs - 1_000, model, in: 100, out: 10, cache_read: 20 })),
    { t: nowMs - 1_000, provider: 'google', in: 30, out: 5, cache_read: 0 },
    { t: nowMs - 1_000, in: 7, out: 1, cache_read: 0 },
  ];
  writeFileSync(join(magpieConfigDir, 'usage.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const snapshot = readTokenRatio({
    brainDir: '', magpieConfigDir, sessionsDir: f.sessionsDir, range: '24h', nowMs, cacheTtlMs: 0,
  });
  assert.deepEqual(snapshot.gpt, {
    in: subordinateModels.length * 100, out: subordinateModels.length * 10,
    cache_read: subordinateModels.length * 20, fresh: subordinateModels.length * 110,
    work: subordinateModels.length * 150, total: subordinateModels.length * 130,
  });
  assert.deepEqual(snapshot.gemini, { in: 30, out: 5, cache_read: 0, fresh: 35, work: 55, total: 35 });
  assert.deepEqual(snapshot.other, { in: 7, out: 1, cache_read: 0, fresh: 8, work: 12, total: 8 });
  assert.equal(snapshot.sources.magpie_records, rows.length);
});

test('gempt-wait --all waits for space-separated IDs and emits one compact summary', async t => {
  const f = fixture(t);
  const finished = '1'.repeat(32);
  const running = '2'.repeat(32);
  f.state(finished, { state: 'finished', result: { text: 'first done' } });
  f.state(running, { state: 'running' });
  const waiter = startWait(f, ['--all', finished, running], t);

  await sleep(250);
  f.state(running, { state: 'finished', result: { text: 'second done' } });
  const result = await waiter.done;
  assert.equal(result.code, 0, result.stderr);
  const summary = parseSummary(result);
  assert.deepEqual(summary.ready, [finished, running]);
  assert.deepEqual(summary.active, []);
  assert.equal(summary.runs[finished].state, 'finished');
  assert.equal(summary.runs[running].state, 'finished');
  for (const receipt of Object.values(summary.runs)) {
    assert.equal(receipt.result, undefined);
    assert.equal(receipt.progress, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(receipt)) <= 6144);
  }
});

test('gempt-wait --fail-fast ignores finished and waiting runs until a failure', async t => {
  const f = fixture(t);
  const finished = '3'.repeat(32);
  const waiting = '4'.repeat(32);
  const running = '6'.repeat(32);
  const call = { tool: 'ask_gemini', call_id: 'ask_1', arguments: { question: 'Proceed?' } };
  f.state(finished, { state: 'finished', result: { text: 'done' } });
  f.state(waiting, { state: 'waiting_gemini', pending_tool_call: call, pending_tool_calls: [call] });
  f.state(running, { state: 'running' });
  const waiter = startWait(f, ['--all', '--fail-fast', finished, waiting, running], t);

  await assertStillWaiting(waiter, '--fail-fast returned for a non-failed run');
  f.state(running, { state: 'failed', error: 'boom' });
  const result = await waiter.done;
  assert.equal(result.code, 1, result.stderr);
  const summary = parseSummary(result);
  assert.deepEqual(summary.ready, [finished, running]);
  assert.deepEqual(summary.active, [waiting]);
  assert.equal(summary.runs[waiting].state, 'waiting_gemini');
  assert.equal(summary.runs[running].state, 'failed');
  assert.equal(summary.runs[running].error, 'boom');
});

test('gempt-wait --fail-fast keeps waiting when only waiting_gemini remains', async t => {
  const f = fixture(t);
  const finished = '7'.repeat(32);
  const waiting = '8'.repeat(32);
  const call = { tool: 'ask_gemini', call_id: 'ask_2', arguments: { question: 'Proceed?' } };
  f.state(finished, { state: 'finished', result: { text: 'done' } });
  f.state(waiting, { state: 'waiting_gemini', pending_tool_call: call, pending_tool_calls: [call] });
  const waiter = startWait(f, ['--all', '--fail-fast', finished, waiting], t);

  await assertStillWaiting(waiter, '--fail-fast returned while a run was waiting_gemini');
  f.state(waiting, { state: 'interrupted', error: 'stopped' });
  const result = await waiter.done;
  assert.equal(result.code, 1, result.stderr);
  const summary = parseSummary(result);
  assert.deepEqual(summary.ready, [finished, waiting]);
  assert.deepEqual(summary.active, []);
  assert.equal(summary.runs[waiting].state, 'interrupted');
  assert.equal(summary.runs[waiting].error, 'stopped');
});

test('gempt-wait preserves the single-run compact receipt shape', async t => {
  const f = fixture(t);
  const id = '5'.repeat(32);
  const text = '检查 😀\n"\\'.repeat(460);
  f.state(id, { state: 'finished', result: { text } });
  const waiter = startWait(f, ['--compact', id], t);
  const result = await waiter.done;
  assert.equal(result.code, 0, result.stderr);
  const receipt = parseSummary(result);
  assert.equal(receipt.run_id, id);
  assert.equal(receipt.state, 'finished');
  assert.equal(receipt.text, text);
  assert.equal(receipt.runs, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) <= 16 * 1024);
});
