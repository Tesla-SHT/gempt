import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { isTransientTransportError, withTransportRetry } from '../core/runners/retry.mjs';
import { stepcodeRunner, buildStepChildEnv } from '../core/runners/stepcode.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(process.cwd(), 'tests', '.transport-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockCli(dir, name, source) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${source}\n`);
  chmodSync(path, 0o755);
  return path;
}

const prelude = (capture) => `
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--help')) { console.log('--mode rpc'); process.exit(0); }
appendFileSync(${JSON.stringify(capture)}, 'start\\n');
const input = createInterface({ input: process.stdin });
const send = (value) => console.log(JSON.stringify(value));
const response = (id, command, data = {}) => send({ id, type: 'response', command, success: true, data });
input.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') response(command.id, 'get_state', { sessionId: 'retry-session' });
});
`;

test('transport classification distinguishes transient streams from permanent failures', () => {
  for (const message of ['unexpected EOF', 'connection lost mid-reply', 'socket hang up']) {
    assert.equal(isTransientTransportError(new Error(message)), true, message);
  }
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EPIPE']) {
    assert.equal(isTransientTransportError(Object.assign(new Error('stream failed'), { code })), true, code);
  }
  for (const status of [502, 503, 504]) {
    assert.equal(isTransientTransportError(Object.assign(new Error('gateway'), { status })), true, String(status));
    assert.equal(isTransientTransportError({ response: { status } }), true, String(status));
  }
  for (const status of [400, 401, 403]) {
    assert.equal(isTransientTransportError(Object.assign(new Error('unexpected EOF'), { status })), false, String(status));
  }
  for (const message of ['invalid_request_error', 'user-cancelled', 'timeout-exceeded']) {
    assert.equal(isTransientTransportError(new Error(message)), false, message);
  }
  assert.equal(isTransientTransportError(new Error('ordinary failure')), false);
});

test('withTransportRetry recovers on retry 2', async () => {
  let calls = 0;
  const value = await withTransportRetry(async (attempt) => {
    calls += 1;
    if (attempt < 2) throw new Error('unexpected EOF');
    return 'recovered';
  }, { baseDelayMs: 10, jitter: () => 0 });
  assert.equal(value, 'recovered');
  assert.equal(calls, 3);
});

test('permanent HTTP 400 and 401 errors fail immediately without retry', async () => {
  for (const status of [400, 401]) {
    let calls = 0;
    const error = Object.assign(new Error('unexpected EOF'), { status });
    await assert.rejects(withTransportRetry(async () => {
      calls += 1;
      throw error;
    }, { baseDelayMs: 0 }), (actual) => actual === error);
    assert.equal(calls, 1);
  }
});

test('abort signal cancels retry backoff without another attempt', async () => {
  const controller = new AbortController();
  let calls = 0;
  const running = withTransportRetry(async () => {
    calls += 1;
    throw new Error('socket hang up');
  }, { baseDelayMs: 10_000, jitter: () => 1, signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(running, { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('Step child env preserves real CLI auth while isolating HOME', (t) => {
  const dir = fixture(t);
  const realHome = join(dir, 'real-home');
  const stepHome = join(dir, 'step-home');
  mkdirSync(join(realHome, '.config', 'gh'), { recursive: true });
  mkdirSync(join(realHome, '.ssh'), { recursive: true });
  writeFileSync(join(realHome, '.gitconfig'), '[user]\n\tname = Fixture\n');
  mkdirSync(stepHome, { recursive: true });
  const childEnv = buildStepChildEnv({
    env: { HOME: '/isolated/original', GH_CONFIG_DIR: '', GIT_CONFIG_GLOBAL: '', XDG_CONFIG_HOME: '' },
    stepHome,
    gatewayUrl: 'http://127.0.0.1:1',
    token: 'fixture-token',
    realHome,
  });
  assert.equal(childEnv.HOME, stepHome);
  assert.equal(childEnv.GH_CONFIG_DIR, join(realHome, '.config', 'gh'));
  assert.equal(childEnv.GIT_CONFIG_GLOBAL, join(realHome, '.gitconfig'));
  assert.equal(childEnv.XDG_CONFIG_HOME, join(realHome, '.config'));
  assert.equal(readlinkSync(join(stepHome, '.ssh')), join(realHome, '.ssh'));
  assert.ok(lstatSync(join(stepHome, '.ssh')).isSymbolicLink());
});

test('Pi/Step RPC transparently recovers from a mid-reply EOF on retry 2', async (t) => {
  const dir = fixture(t);
  const runFile = join(dir, 'state.json');
  const capture = join(dir, 'capture.txt');
  writeFileSync(runFile, '{}');
  const cliPath = mockCli(dir, 'step', `${prelude(capture)}
const attempt = readFileSync(${JSON.stringify(capture)}, 'utf8').trim().split('\\n').length;
input.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type !== 'prompt') return;
  response(command.id, 'prompt');
  send({ type: 'message_update', messageId: 'm1', delta: 'partial' });
  if (attempt < 3) process.exit(1);
  send({ type: 'message_end', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'recovered answer' }] } });
  send({ type: 'agent_end', messages: [] });
});
`);
  const result = await stepcodeRunner.runTurn({
    cliPath, cwd: dir, runFile, env: process.env, prompt: 'hello', timeoutSec: 5,
  });
  assert.equal(result.text, 'recovered answer');
  assert.equal(readFileSync(capture, 'utf8').trim().split('\n').length, 3);
  assert.equal(JSON.parse(readFileSync(runFile, 'utf8')).progress.phase, 'completed');
});

test('Step JSON fallback recovers from a partial stream EOF', async (t) => {
  const dir = fixture(t);
  const runFile = join(dir, 'state.json');
  const capture = join(dir, 'capture.txt');
  writeFileSync(runFile, '{}');
  const cliPath = mockCli(dir, 'step', `
import { appendFileSync, readFileSync } from 'node:fs';
if (process.argv.includes('--help')) { console.log('--mode json'); process.exit(0); }
appendFileSync(${JSON.stringify(capture)}, 'start\\n');
console.log(JSON.stringify({ type: 'message_end', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'partial' }] } }));
const attempt = readFileSync(${JSON.stringify(capture)}, 'utf8').trim().split('\\n').length;
if (attempt < 2) process.exit(1);
console.log(JSON.stringify({ type: 'message_end', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'json recovered' }] } }));
console.log(JSON.stringify({ type: 'agent_end', messages: [] }));
`);
  const result = await stepcodeRunner.runTurn({
    cliPath, cwd: dir, runFile, env: { ...process.env, GEMPT_STEP_FORCE_JSON: '1' }, prompt: 'hello', timeoutSec: 5,
  });
  assert.equal(result.text, 'json recovered');
  assert.equal(result.transport, 'cli');
});
