import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { addReceipt, classifyRatioModel, summarizeRunReceipt } from '../core/run-journal.mjs';
import { readHostFreshRatio } from '../core/host-fresh.mjs';
import { opencodeRunner, requestOpenCode } from '../core/runners/opencode.mjs';
import { readOverview } from '../magpie_plugin/lib/backend.mjs';

const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 25 };
const host = '11111111-1111-4111-8111-111111111111';

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'gempt-remediation-accounting-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('subordinate receipts count non-Gemini models as fresh GPT tokens without changing classification', () => {
  assert.equal(classifyRatioModel('stepthesis/step-5'), 'other');
  assert.equal(classifyRatioModel('claude/claude-sonnet-4'), 'other');
  assert.equal(classifyRatioModel('gemini/gemini-2.5-pro'), 'gemini');
  assert.equal(classifyRatioModel('', 'antigravity'), 'gemini');
  for (const model of ['stepthesis/step-5', 'westlake-a/deepseek-flash', 'claude/claude-sonnet-4', 'bigmodel/glm-5']) {
    const tokens = { gpt: 0, gemini: 0 };
    addReceipt(tokens, model, '', usage, { defaultFamily: 'gpt' });
    assert.deepEqual(tokens, { gpt: 85, gemini: 0 }, model);
  }
  const tokens = { gpt: 0, gemini: 0 };
  addReceipt(tokens, 'gemini/gemini-2.5-pro', '', usage, { defaultFamily: 'gpt' });
  addReceipt(tokens, 'unknown/model', '', usage);
  assert.deepEqual(tokens, { gpt: 0, gemini: 85 });
});

test('run receipt summaries retain uncached subordinate usage', () => {
  const stat = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 };
  for (const model of ['stepthesis/step-5', 'claude/claude-sonnet-4', 'bigmodel/glm-5']) {
    const receipt = summarizeRunReceipt({ cli: 'opencode', model, state: 'finished', result: { usage } }, stat);
    assert.equal(receipt.gpt, 85, model);
    assert.equal(receipt.gemini, 0, model);
  }
  const receipt = summarizeRunReceipt({ cli: 'opencode', model: 'gemini/gemini-2.5-pro', state: 'finished', result: { usage } }, stat);
  assert.deepEqual([receipt.gpt, receipt.gemini], [0, 85]);
});

test('host consult accounting retains non-Gemini subordinate receipts and Gemini separation', (t) => {
  const sessionsDir = temporaryDirectory(t);
  const configPath = join(sessionsDir, 'config.json');
  writeFileSync(join(sessionsDir, 'consult-test.json'), JSON.stringify({
    mode: 'consult', host_conversation_id: host,
    turns: [
      { model: 'stepthesis/step-5', usage },
      { model: 'westlake-a/deepseek-flash', usage: { input_tokens: 50, output_tokens: 10 } },
      { model: 'gemini/gemini-2.5-pro', usage: { input_tokens: 80, cached_input_tokens: 20, output_tokens: 20 } },
    ],
  }));
  const ratio = readHostFreshRatio(host, { sessionsDir, configPath, profile: 'balanced' });
  assert.deepEqual([ratio.gpt_fresh_tokens, ratio.gemini_fresh_tokens, ratio.combined_fresh], [145, 80, 225]);
  assert.equal(ratio.actual_gpt_share, 64.4);
});

test('OpenCode HTTP requests wait past undici headersTimeout and honor abort signals', { timeout: 5000 }, async (t) => {
  const server = createServer((request, response) => {
    if (request.url === '/slow') {
      setTimeout(() => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true })), 120);
      return;
    }
    if (request.url === '/sse') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end('data: ready\n\n');
      return;
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const started = Date.now();
  const response = await requestOpenCode(base + '/slow');
  assert.equal(response.ok, true);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(await response.json(), { ok: true });
  assert.ok(Date.now() - started >= 100);
  const stream = await requestOpenCode(base + '/sse');
  let body = '';
  for await (const chunk of stream.body) body += chunk;
  assert.equal(body, 'data: ready\n\n');
  const controller = new AbortController();
  const pending = requestOpenCode(base + '/pending', { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('stop')), 20);
  await assert.rejects(pending, { code: 'ABORT_ERR' });
});

test('OpenCode HTTP helper preserves mocked fetch transports used by runner tests', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => 'mocked';
  try {
    assert.equal(await requestOpenCode('http://example.test/session'), 'mocked');
  } finally {
    globalThis.fetch = original;
  }
});

test('OpenCode interrupt clears an unconfirmed turn when the local server process is gone', async () => {
  const record = {
    run_id: 'run-local-dead',
    session_id: 'session-local-dead',
    transport: 'serve',
    server_url: 'http://127.0.0.1:1',
    runner_session_id: 'opencode-local-dead',
    runner_pid: 99999999,
    turn_id: 'turn-local-dead',
    remote_turn_unconfirmed: true,
  };
  const settlements = [];
  const receipt = await opencodeRunner.interrupt(record, {
    settleTurn: async (evidence) => {
      settlements.push(evidence);
      return { ...record, remote_turn_unconfirmed: undefined };
    },
  });
  assert.deepEqual(receipt, {
    ok: true,
    run_id: record.run_id,
    session_id: record.session_id,
    cli: 'opencode',
    cleared_unconfirmed: true,
    local_process_exited: true,
  });
  assert.deepEqual(settlements, [{
    status: 'interrupted',
    turnId: 'turn-local-dead',
    error: 'Local OpenCode server exited before confirming turn completion.',
  }]);
});

test('OpenCode interrupt keeps an unreachable external server unconfirmed', async () => {
  const record = {
    run_id: 'run-external-unreachable',
    session_id: 'session-external-unreachable',
    transport: 'serve',
    server_url: 'http://127.0.0.1:1',
    runner_session_id: 'opencode-external-unreachable',
    runner_pid: null,
    turn_id: 'turn-external-unreachable',
    remote_turn_unconfirmed: true,
  };
  let settlements = 0;
  await assert.rejects(opencodeRunner.interrupt(record, {
    settleTurn: async () => {
      settlements++;
      return record;
    },
  }), { status: 409, message: 'Cannot confirm the remote OpenCode turn is running.' });
  assert.equal(settlements, 0);
});

test('readState exposes effective work split and policy provenance', async (t) => {
  const directory = temporaryDirectory(t);
  const configPath = join(directory, 'config.json');
  const sessionsDir = join(directory, 'sessions');
  mkdirSync(sessionsDir);
  writeFileSync(configPath, JSON.stringify({
    routing_policy: { work_split: 'assist' },
    profiles: { fast: { label: 'Fast', routing_policy: { work_split: 'delegate' } } },
    conversation_bindings: {
      [host]: { profile: 'fast', overrides: { routing_policy: { work_split: 'balanced' } } },
      '22222222-2222-4222-8222-222222222222': { profile: 'fast' },
    },
  }));
  const options = { configPath, sessionsDir };
  const conversation = await readOverview({ ...options, conversationId: host, scope: 'conversation' });
  assert.equal(conversation.work_split, 'balanced');
  assert.equal(conversation.work_split_source, 'conversation');
  assert.equal(conversation.scope_meta.sources['routing_policy.work_split'], 'conversation');
  const profile = await readOverview({ ...options, conversationId: '22222222-2222-4222-8222-222222222222' });
  assert.equal(profile.work_split, 'delegate');
  assert.equal(profile.work_split_source, 'profile');
  const global = await readOverview({ ...options, conversationId: host, scope: 'global' });
  assert.equal(global.work_split, 'assist');
  assert.equal(global.work_split_source, 'global');
  assert.equal(global.scope_meta.sources['routing_policy.work_split'], 'global');
});
