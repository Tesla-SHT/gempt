import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { piRunner } from '../core/runners/pi.mjs';
import { stepcodeRunner } from '../core/runners/stepcode.mjs';
import { TurnInterrupted } from '../core/runners/journal.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-rpc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockCli(dir, name, source) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${source}\n`);
  chmodSync(path, 0o755);
  return path;
}

function state(runFile) {
  return JSON.parse(readFileSync(runFile, 'utf8'));
}

async function waitForControl(runFile) {
  for (let i = 0; i < 100; i++) {
    const current = state(runFile);
    if (current.runner_meta?.control_url) return current;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('RPC control endpoint was not published');
}

function rpcPrelude(capture) {
  return `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('--mode rpc --thinking --session --resume'); process.exit(0); }
appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, env: {
  home: process.env.HOME, stepBase: process.env.STEP_BASE_URL, stepKey: process.env.STEP_API_KEY,
  piDir: process.env.PI_CODING_AGENT_DIR, openaiBase: process.env.OPENAI_BASE_URL,
}}) + '\\n');
const input = createInterface({ input: process.stdin });
const send = (value) => console.log(JSON.stringify(value));
const response = (id, command, data = {}) => send({ id, type: 'response', command, success: true, data });
input.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') response(command.id, 'get_state', { sessionId: 'rpc-session' });
});
`;
}

test('Step RPC streams events, isolates MCP config, and accepts authenticated steering', async (t) => {
  const dir = fixture(t);
  const runFile = join(dir, 'state.json');
  const capture = join(dir, 'capture.jsonl');
  const originalHome = join(dir, 'original-home');
  mkdirSync(join(originalHome, '.stepcode'), { recursive: true });
  writeFileSync(join(originalHome, '.stepcode', 'config.toml'), 'original = true\n');
  writeFileSync(runFile, '{}');
  const cliPath = mockCli(dir, 'step', `${rpcPrelude(capture)}
let steered = false;
input.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') return response(command.id, 'get_state', { sessionId: 'step-session' });
  if (command.type === 'prompt') {
    response(command.id, 'prompt');
    send({ type: 'entry_appended', entry: { data: { sessionId: 'step-session' } } });
    send({ type: 'agent_start' });
    send({ type: 'message_end', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Step RPC ok' }],
      usage: { input: 10, output: 4, cacheRead: 3, cacheWrite: 2, reasoning: 1, totalTokens: 15 } } });
    send({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'echo ok' } });
    send({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: { output: 'ok', exitCode: 0 } });
    send({ type: 'turn_end', messageRole: 'assistant', toolResultCount: 1 });
  }
  if (command.type === 'steer') {
    steered = true;
    response(command.id, 'steer');
    send({ type: 'message_end', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'steered' }] } });
    send({ type: 'turn_end', messageRole: 'assistant', toolResultCount: 0 });
  }
});
`);
  const running = stepcodeRunner.runTurn({
    cliPath, cwd: dir, runFile, runDir: dir, env: { ...process.env, HOME: originalHome },
    gatewayUrl: 'http://gateway.test///', apiKey: 'secret', model: 'step-3', sandbox: 'read-only', effort: 'high',
    swarmId: 'swarm', swarmAgent: 'worker', sessionsDir: join(dir, 'sessions'), configPath: join(dir, 'config.json'),
    prompt: 'inspect', timeoutSec: 5,
  });
  const record = await waitForControl(runFile);
  const unauthorized = await fetch(`${record.runner_meta.control_url}/steer`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'bad' }),
  });
  assert.equal(unauthorized.status, 401);
  const receipt = await stepcodeRunner.steer(record, 'focus');
  assert.equal(receipt.ok, true);
  const result = await running;
  assert.match(result.text, /Step RPC ok/);
  assert.match(result.text, /steered/);
  assert.deepEqual([result.runtimeCapabilities.persistent, result.runtimeCapabilities.steer, result.runtimeCapabilities.boardMcp], [true, true, true]);
  assert.equal(result.runnerSessionId, 'step-session');
  assert.equal(result.usage.input_tokens, 15);
  assert.equal(result.usage.output_tokens, 4);
  assert.deepEqual(result.commands, [{ command: 'echo ok', exit_code: 0, output: 'ok' }]);
  const invocation = JSON.parse(readFileSync(capture, 'utf8').trim());
  assert.deepEqual(invocation.args.slice(0, 2), ['--mode', 'rpc']);
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf('--model'), invocation.args.indexOf('--model') + 2), ['--model', 'step/step-3']);
  assert.ok(invocation.args.includes('--no-approve'));
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf('--non-interactive-approval'), invocation.args.indexOf('--non-interactive-approval') + 2), ['--non-interactive-approval', 'deny']);
  assert.equal(invocation.env.home, join(dir, 'step-home'));
  assert.equal(invocation.env.stepBase, 'http://gateway.test/v1');
  assert.equal(invocation.env.stepKey, 'secret');
  const config = readFileSync(join(dir, 'step-home', '.stepcode', 'config.toml'), 'utf8');
  assert.match(config, /\[mcp_servers\.gempt_board\]/);
  assert.match(config, /GEMPT_SWARM_ID = "swarm"/);
  assert.equal(readFileSync(join(originalHome, '.stepcode', 'config.toml'), 'utf8'), 'original = true\n');
  assert.equal(state(runFile).runner_meta.control_url, null);
});

test('Pi RPC preserves gateway models and forks through the wire protocol', async (t) => {
  const dir = fixture(t);
  const runFile = join(dir, 'state.json');
  const capture = join(dir, 'capture.jsonl');
  writeFileSync(runFile, '{}');
  const cliPath = mockCli(dir, 'pi', `${rpcPrelude(capture)}
input.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') return response(command.id, 'get_state', { sessionId: 'parent' });
  if (command.type === 'fork') return response(command.id, 'fork', { sessionId: 'child' });
  if (command.type === 'prompt') {
    response(command.id, 'prompt');
    send({ type: 'entry_appended', entry: { data: { sessionId: 'child' } } });
    send({ type: 'message_end', message: { id: 'm1', role: 'assistant', content: [{ type: 'thinking', thinking: 'thought' }, { type: 'text', text: 'forked answer' }], usage: { input: 8, output: 2 } } });
    send({ type: 'agent_end', messages: [] });
  }
});
`);
  const result = await piRunner.runTurn({
    cliPath, cwd: dir, runFile, runDir: dir, env: process.env, model: 'openai/gpt-5',
    gatewayUrl: 'http://gateway.test/', apiKey: 'pi-key', prompt: 'child task', timeoutSec: 5,
    nativeFork: { id: 'parent', prompt: 'child task' },
  });
  assert.equal(result.text, 'forked answer');
  assert.equal(result.forkMode, 'native');
  assert.equal(result.runnerSessionId, 'child');
  assert.equal(piRunner.capabilities.boardMcp, false);
  const invocation = JSON.parse(readFileSync(capture, 'utf8').trim());
  assert.deepEqual(invocation.args.slice(0, 2), ['--mode', 'rpc']);
  assert.ok(invocation.args.includes('--provider') && invocation.args.includes('gempt'));
  const models = JSON.parse(readFileSync(join(invocation.env.piDir, 'models.json'), 'utf8'));
  assert.deepEqual(models.providers.gempt.models, [{ id: 'openai/gpt-5', name: 'openai/gpt-5' }]);
  assert.match(readFileSync(join(dir, 'events.jsonl'), 'utf8'), /"type":"reasoning","summary":\["thought"\]/);
});

test('Pi falls back to one-shot JSON when RPC mode is unsupported', async (t) => {
  const dir = fixture(t);
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');
  const cliPath = mockCli(dir, 'pi-old', `
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
if (process.argv.includes('--help')) { console.log('--mode json --thinking'); process.exit(0); }
console.log(JSON.stringify({ type: 'message_end', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'fallback:' + prompt }], usage: { input: 3, output: 1 } } }));
console.log(JSON.stringify({ type: 'agent_end', messages: [] }));
`);
  const result = await piRunner.runTurn({ cliPath, cwd: dir, runFile, env: process.env, prompt: 'hello', timeoutSec: 5 });
  assert.equal(result.text, 'fallback:hello');
  assert.equal(result.transport, 'cli');
  assert.deepEqual([result.runtimeCapabilities.persistent, result.runtimeCapabilities.steer], [false, false]);
  assert.equal(state(runFile).transport, 'cli');
});

test('Step interrupt publishes a marker, aborts RPC, and stops the child', async (t) => {
  const dir = fixture(t);
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');
  const cliPath = mockCli(dir, 'step', `${rpcPrelude(join(dir, 'capture.jsonl'))}
input.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') return response(command.id, 'get_state', { sessionId: 'step-session' });
  if (command.type === 'prompt') { response(command.id, 'prompt'); send({ type: 'agent_start' }); }
});
`);
  const running = stepcodeRunner.runTurn({ cliPath, cwd: dir, runFile, env: process.env, prompt: 'wait', timeoutSec: 5 });
  const record = await waitForControl(runFile);
  const receipt = await stepcodeRunner.interrupt(record, { runDir: dir });
  assert.equal(receipt.ok, true);
  await assert.rejects(running, TurnInterrupted);
  assert.match(readFileSync(join(dir, 'interrupt.flag'), 'utf8'), /T/);
});

test('Pi legacy fallback retains gateway args, session files, snapshots, and usage accounting', async (t) => {
  const dir = fixture(t);
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');
  const cliPath = mockCli(dir, 'pi-legacy', `
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('--mode json --thinking'); process.exit(0); }
const agentDir = process.env.PI_CODING_AGENT_DIR;
const providers = JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf8')).providers;
const first = { role: 'assistant', content: [{ type: 'text', text: 'first' }], usage: { input: 4, output: 2 } };
const second = { role: 'assistant', content: [{ type: 'text', text: 'second' }], usage: { input: 6, output: 3 } };
const summary = { role: 'assistant', content: [{ type: 'text', text: JSON.stringify({ args, prompt, providers }) }], usage: { input: 2, output: 1 } };
console.log(JSON.stringify({ type: 'message_end', message: first }));
console.log(JSON.stringify({ type: 'turn_end', message: first }));
console.log(JSON.stringify({ type: 'message_end', message: second }));
console.log(JSON.stringify({ type: 'turn_end', message: second }));
console.log(JSON.stringify({ type: 'message_end', message: summary }));
console.log(JSON.stringify({ type: 'turn_end', message: summary }));
console.log(JSON.stringify({ type: 'agent_end', messages: [] }));
`);
  const result = await piRunner.runTurn({
    cliPath, cwd: dir, runFile, runDir: dir, env: process.env, model: 'codex/gpt-6.2-sol',
    gatewayUrl: 'http://localhost:3456///', apiKey: 'pi-test-token', sandbox: 'read-only', effort: 'high', prompt: 'Inspect\nREADME', timeoutSec: 5,
  });
  assert.deepEqual([result.usage.input_tokens, result.usage.output_tokens], [12, 6]);
  const summary = JSON.parse(result.text.split('\n\n').at(-1));
  assert.deepEqual(summary.args, ['-p', '--mode', 'json', '--provider', 'gempt', '--model', 'codex/gpt-6.2-sol', '--no-session', '--tools', 'read,grep,find,ls', '--thinking', 'high']);
  assert.equal(summary.prompt, 'Inspect\nREADME');
  assert.equal(summary.providers.gempt.baseUrl, 'http://localhost:3456/v1');
});

test('Step detection honors config, environment, PATH, and private fallback', (t) => {
  const dir = fixture(t);
  const configured = mockCli(dir, 'configured-step', '');
  const fromEnv = mockCli(dir, 'env-step', '');
  const fromPath = mockCli(dir, 'step', '');
  const fallbackHome = join(dir, 'home');
  mkdirSync(join(fallbackHome, '.stepcode', 'bin'), { recursive: true });
  const fallback = mockCli(join(fallbackHome, '.stepcode', 'bin'), 'step', '');
  assert.equal(stepcodeRunner.detect({ execution: { cli_paths: { step: configured } } }, { PATH: dir }).path, configured);
  assert.equal(stepcodeRunner.detect({}, { PATH: dir, STEPCODE_BIN: fromEnv }).path, fromEnv);
  assert.equal(stepcodeRunner.detect({}, { PATH: dir }, { includeFallbackDirs: false }).path, fromPath);
  assert.equal(stepcodeRunner.detect({}, { PATH: '' }, { includeFallbackDirs: false, home: fallbackHome }).path, '');
  assert.equal(stepcodeRunner.detect({}, { PATH: '' }, { home: fallbackHome }).path, fallback);
});
