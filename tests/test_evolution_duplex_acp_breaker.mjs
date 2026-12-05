import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { acpRunner, createAcpRunner } from '../core/runners/acp.mjs';
import { CircuitBreaker, getDefaultBreaker, getState, isOpen, recordFailure, recordSuccess, reset } from '../core/runners/circuit-breaker.mjs';
import { claudeRunner } from '../core/runners/claude.mjs';
import { TurnInterrupted } from '../core/runners/journal.mjs';
import { interruptRpcRun, runRpcTurn, steerRpcRun, supportsRpcMode } from '../core/runners/pi-rpc.mjs';
import { StdioDuplex, createStdioDuplex } from '../core/runners/stdio-duplex.mjs';

const testsDir = dirname(fileURLToPath(import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(testsDir, '.evolution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, message = 'condition', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${message}.`);
}

function mockCli(dir, name, source) {
  const path = join(dir, name);
  writeFileSync(path, source);
  return path;
}

function runRecord(dir, runId = 'test-run') {
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, JSON.stringify({ run_id: runId, state: 'running' }));
  return runFile;
}

test('StdioDuplex buffers NDJSON, correlates out-of-order responses, and reports malformed lines', async (t) => {
  const messages = [];
  const malformed = [];
  let resolveChunked;
  let resolveMalformed;
  const chunked = new Promise((resolve) => { resolveChunked = resolve; });
  const badLine = new Promise((resolve) => { resolveMalformed = resolve; });
  const source = `
    import { createInterface } from 'node:readline';
    const send = (value) => console.log(JSON.stringify(value));
    process.stdout.write('{"type":"chunked"');
    setTimeout(() => {
      process.stdout.write(',"value":7}\\n');
      process.stdout.write('not-json\\n');
    }, 5);
    process.stderr.write('mock warning\\n');
    const rl = createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const request = JSON.parse(line);
      if (request.id === 1) setTimeout(() => send({ jsonrpc: '2.0', id: 1, result: 'slow' }), 30);
      if (request.id === 2) send({ jsonrpc: '2.0', id: 2, result: 'fast' });
    });
  `;
  const duplex = createStdioDuplex({
    cliPath: process.execPath,
    args: ['-e', source],
    onMessage: (message) => {
      messages.push(message);
      if (message.type === 'chunked') resolveChunked();
    },
    onMalformedLine: (line) => {
      malformed.push(line);
      resolveMalformed();
    },
  });
  t.after(() => duplex.close({ graceMs: 0 }));
  assert.ok(duplex instanceof StdioDuplex);

  await chunked;
  await badLine;
  assert.deepEqual(messages.find((message) => message.type === 'chunked'), { type: 'chunked', value: 7 });
  assert.deepEqual(malformed, ['not-json']);

  const order = [];
  const slow = duplex.jsonRpcRequest('slow', {}, { id: 1 }).then((value) => { order.push('slow'); return value; });
  const fast = duplex.jsonRpcRequest('fast', {}, { id: 2 }).then((value) => { order.push('fast'); return value; });
  assert.deepEqual(await Promise.all([slow, fast]), ['slow', 'fast']);
  assert.deepEqual(order, ['fast', 'slow']);
  await waitFor(() => duplex.stderr.includes('mock warning'), 'stderr capture');
  await duplex.close({ graceMs: 100 });
  assert.equal(duplex.exited, true);
});

test('StdioDuplex enforces request and idle timeouts and cleans up the child', async (t) => {
  const source = `
    import { createInterface } from 'node:readline';
    setInterval(() => {}, 1000);
    createInterface({ input: process.stdin }).on('line', () => {});
  `;
  const duplex = new StdioDuplex({ cliPath: process.execPath, args: ['-e', source] });
  t.after(() => duplex.close({ graceMs: 0 }));
  await assert.rejects(
    duplex.jsonRpcRequest('hang', {}, { timeoutSec: 0.03, timeoutMessage: 'request deadline' }),
    /request deadline/,
  );
  let idleFired = false;
  let resolveIdle;
  const idle = new Promise((resolve) => { resolveIdle = resolve; });
  duplex.setIdleTimeout(() => { idleFired = true; resolveIdle(); }, 0.02);
  await idle;
  assert.equal(idleFired, true);
  await duplex.close({ graceMs: 0 });
  assert.equal(duplex.exited, true);
});

test('Pi RPC and Claude runner exports remain compatible with the shared transport', () => {
  assert.equal(typeof supportsRpcMode, 'function');
  assert.equal(typeof runRpcTurn, 'function');
  assert.equal(typeof steerRpcRun, 'function');
  assert.equal(typeof interruptRpcRun, 'function');
  assert.equal(claudeRunner.id, 'claude');
  assert.equal(typeof claudeRunner.runTurn, 'function');
  assert.equal(typeof claudeRunner.steer, 'function');
  assert.equal(typeof claudeRunner.interrupt, 'function');
  assert.equal(acpRunner.id, 'acp');
  assert.equal(createAcpRunner().id, 'acp');
});

test('ACP runner completes the JSON-RPC lifecycle, streams updates, and shuts down gracefully', async (t) => {
  const dir = fixture(t);
  const capture = join(dir, 'requests.jsonl');
  const shutdown = join(dir, 'shutdown.txt');
  const cliPath = mockCli(dir, 'mock-acp.mjs', `
    import { appendFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const send = (value) => console.log(JSON.stringify(value));
    const keepAlive = setInterval(() => {}, 1000);
    const rl = createInterface({ input: process.stdin });
    rl.on('close', () => {
      clearInterval(keepAlive);
      appendFileSync(${JSON.stringify(shutdown)}, 'graceful\\n');
    });
    rl.on('line', (line) => {
      const message = JSON.parse(line);
      appendFileSync(${JSON.stringify(capture)}, line + '\\n');
      if (message.method === 'initialize') {
        send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'mock', version: '1' } } });
      } else if (message.method === 'session/new') {
        send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'acp-session' } });
      } else if (message.method === 'session/prompt') {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session', update: { sessionUpdate: 'tool_call', toolCallId: 'tool-1', kind: 'execute', title: 'Run', rawInput: { command: 'echo acp' } } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP' } } } });
        send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } } });
      }
    });
  `);
  const runFile = runRecord(dir, 'acp-run');
  const runner = createAcpRunner({ label: 'Mock ACP', shutdownGraceMs: 100 });
  const result = await runner.runTurn({
    cliPath,
    cwd: dir,
    runFile,
    prompt: 'hello',
    timeoutSec: 5,
    env: process.env,
  });
  assert.equal(result.text, 'hello ACP');
  assert.equal(result.transport, 'acp');
  assert.equal(result.runnerSessionId, 'acp-session');
  assert.deepEqual([result.usage.input_tokens, result.usage.output_tokens, result.usage.total_tokens], [4, 2, 6]);
  assert.deepEqual(result.commands, [{ command: 'echo acp', exit_code: null, output: '' }]);
  const requests = readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(requests.map((message) => message.method), ['initialize', 'session/new', 'session/prompt']);
  assert.deepEqual(requests.map((message) => message.id), [1, 2, 3]);
  assert.ok(requests.every((message) => message.jsonrpc === '2.0'));
  assert.equal(requests[0].params.protocolVersion, 1);
  assert.equal(requests[1].params.cwd, dir);
  assert.deepEqual(requests[2].params.prompt, [{ type: 'text', text: 'hello' }]);
  assert.equal(readFileSync(shutdown, 'utf8'), 'graceful\n');
  assert.match(readFileSync(join(dir, 'events.jsonl'), 'utf8'), /"type":"reasoning","summary":\["thinking"\]/);
});

test('ACP interrupt sends session/cancel and interrupts a held prompt', async (t) => {
  const dir = fixture(t);
  const capture = join(dir, 'requests.jsonl');
  const cancelCapture = join(dir, 'cancel.jsonl');
  const promptReady = join(dir, 'prompt-ready');
  const cliPath = mockCli(dir, 'mock-acp-cancel.mjs', `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const send = (value) => console.log(JSON.stringify(value));
    let promptId = null;
    const keepAlive = setInterval(() => {}, 1000);
    const rl = createInterface({ input: process.stdin });
    rl.on('close', () => clearInterval(keepAlive));
    rl.on('line', (line) => {
      const message = JSON.parse(line);
      appendFileSync(${JSON.stringify(capture)}, line + '\\n');
      if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } });
      if (message.method === 'session/new') send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'acp-cancel-session' } });
      if (message.method === 'session/prompt') {
        promptId = message.id;
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-cancel-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'waiting' } } } });
        writeFileSync(${JSON.stringify(promptReady)}, 'ready');
      }
      if (message.method === 'session/cancel') {
        appendFileSync(${JSON.stringify(cancelCapture)}, line + '\\n');
        if (promptId != null) send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
      }
    });
  `);
  const runFile = runRecord(dir, 'acp-cancel-run');
  const runner = createAcpRunner({ shutdownGraceMs: 100 });
  const running = runner.runTurn({ cliPath, cwd: dir, runFile, prompt: 'wait', timeoutSec: 5, env: process.env });
  const interrupted = assert.rejects(running, TurnInterrupted);
  await waitFor(() => existsSync(promptReady), 'ACP prompt start');
  const record = JSON.parse(readFileSync(runFile, 'utf8'));
  const receipt = await runner.interrupt(record, { runDir: dir });
  await interrupted;
  assert.equal(receipt.ok, true);
  const cancel = JSON.parse(readFileSync(cancelCapture, 'utf8').trim());
  assert.equal(cancel.method, 'session/cancel');
  assert.deepEqual(cancel.params, { sessionId: 'acp-cancel-session' });
  assert.equal(JSON.parse(readFileSync(runFile, 'utf8')).progress.phase, 'interrupted');
});

test('CircuitBreaker transitions from closed to open to half-open to closed', () => {
  let now = 1_000;
  const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1_000, now: () => now });
  assert.equal(breaker.getState('pi'), 'closed');
  assert.equal(breaker.isOpen('pi'), false);
  assert.equal(breaker.recordFailure('pi', new Error('first')), 'closed');
  assert.equal(breaker.recordFailure('pi', new Error('second')), 'closed');
  assert.equal(breaker.recordFailure('pi', new Error('third')), 'open');
  assert.equal(breaker.isOpen('pi'), true);
  assert.equal(breaker.snapshot('pi').consecutiveFailures, 3);
  assert.equal(breaker.snapshot('pi').lastError, 'third');
  now += 999;
  assert.equal(breaker.getState('pi'), 'open');
  now += 1;
  assert.equal(breaker.getState('pi'), 'half-open');
  assert.equal(breaker.isOpen('pi'), false);
  assert.equal(breaker.recordSuccess('pi'), 'closed');
  assert.equal(breaker.snapshot('pi').consecutiveFailures, 0);
});

test('CircuitBreaker reopens after a failed half-open probe and isolates keys', () => {
  let now = 0;
  const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 100, now: () => now });
  breaker.recordFailure('a', 'one');
  breaker.recordFailure('a', 'two');
  assert.equal(breaker.isOpen('a'), true);
  assert.equal(breaker.getState('b'), 'closed');
  now = 100;
  assert.equal(breaker.getState('a'), 'half-open');
  assert.equal(breaker.recordFailure('a', 'probe failed'), 'open');
  assert.equal(breaker.snapshot('a').openedAt, 100);
  assert.equal(breaker.recordSuccess('b'), 'closed');
  assert.equal(breaker.reset('a'), true);
  assert.equal(breaker.getState('a'), 'closed');
});

test('CircuitBreaker default helpers share state and reset cleanly', (t) => {
  const key = `default-${process.pid}-${Date.now()}`;
  reset(key);
  t.after(() => reset(key));
  assert.equal(getDefaultBreaker(), getDefaultBreaker());
  assert.equal(getState(key), 'closed');
  recordFailure(key, 'one');
  recordFailure(key, 'two');
  assert.equal(isOpen(key), false);
  recordFailure(key, 'three');
  assert.equal(isOpen(key), true);
  assert.equal(recordSuccess(key), 'closed');
  assert.equal(isOpen(key), false);
});

test('CircuitBreaker persists explicitly configured state files', () => {
  const dir = mkdtempSync(join(testsDir, '.evolution-state-'));
  try {
    const stateFile = join(dir, 'breaker.json');
    let now = 0;
    const first = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 100, now: () => now, stateFile });
    first.recordFailure('cli', 'one');
    first.recordFailure('cli', 'two');
    assert.equal(first.isOpen('cli'), true);
    assert.equal(readFileSync(stateFile, 'utf8').includes('"state":"open"'), true);
    now = 100;
    const second = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 100, now: () => now, stateFile });
    assert.equal(second.getState('cli'), 'half-open');
    second.recordSuccess('cli');
    const third = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 100, now: () => now, stateFile });
    assert.equal(third.getState('cli'), 'closed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
