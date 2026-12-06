import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeRunner } from '../core/runners/claude.mjs';
import { geminiRunner } from '../core/runners/gemini.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-duplex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockCli(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function turn(runner, { dir, cliPath, prompt = 'start', ...extra }) {
  const runDir = join(dir, crypto.randomUUID());
  mkdirSync(runDir);
  const runFile = join(runDir, 'state.json');
  writeFileSync(runFile, JSON.stringify({ run_id: runDir.split('/').at(-1), state: 'running' }));
  return { runDir, runFile, promise: runner.runTurn({ cliPath, cwd: dir, runFile, prompt, timeoutSec: 5, env: { ...process.env }, ...extra }) };
}

async function waitFor(runFile, predicate) {
  for (let i = 0; i < 100; i++) {
    const record = JSON.parse(readFileSync(runFile, 'utf8'));
    if (predicate(record)) return record;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for runner state');
}

test('Claude duplex sends and steers exact NDJSON, then closes its control server', async (t) => {
  const dir = fixture(t);
  const capture = join(dir, 'messages.jsonl');
  const cliPath = mockCli(dir, 'claude', `
    import { appendFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const rl = createInterface({ input: process.stdin });
    if (process.argv.includes('--help')) { console.log('--input-format --effort --resume --fork-session'); process.exit(0); }
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'duplex-session' }));
    console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'started' }] }, session_id: 'duplex-session' }));
    let count = 0;
    for await (const line of rl) {
      appendFileSync(${JSON.stringify(capture)}, line + '\\n');
      if (++count === 2) {
        console.log(JSON.stringify({ type: 'result', session_id: 'duplex-session', result: 'done', is_error: false }));
        break;
      }
    }
  `);
  const { runDir, runFile, promise } = turn(claudeRunner, { dir, cliPath, prompt: 'hello\nworld' });
  const record = await waitFor(runFile, (r) => r.runner_meta?.control_url);
  assert.equal(record.runtime_capabilities.persistent, true);
  assert.equal(record.runtime_capabilities.steer, true);
  assert.match(record.runner_meta.control_url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const token = record.runner_meta.control_token;
  const receipt = await claudeRunner.steer(record, 'focus');
  assert.equal(receipt.ok, true);
  const unauthorized = await fetch(`${record.runner_meta.control_url}/steer`, { method: 'POST', headers: { authorization: 'Bearer wrong' } });
  assert.equal(unauthorized.status, 401);
  const result = await promise;
  assert.equal(result.text, 'started');
  assert.deepEqual(readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse), [
    { type: 'user', message: { role: 'user', content: 'hello\nworld' } },
    { type: 'user', message: { role: 'user', content: 'focus' } },
  ]);
  await assert.rejects(fetch(`${record.runner_meta.control_url}/steer`, { method: 'POST' }));
  assert.equal(JSON.parse(readFileSync(runFile, 'utf8')).state, 'running');
  assert.ok(runDir);
});

test('Claude one-shot fallback reports duplex capabilities as unsupported', async (t) => {
  const dir = fixture(t);
  const cliPath = mockCli(dir, 'claude', `
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    if (process.argv.includes('--help')) { console.log('--effort --resume --fork-session'); process.exit(0); }
    console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: input }] } }));
    console.log(JSON.stringify({ type: 'result', session_id: 'oneshot', result: input, is_error: false }));
  `);
  const result = await turn(claudeRunner, { dir, cliPath, prompt: 'plain prompt' }).promise;
  assert.equal(result.text, 'plain prompt');
  assert.equal(result.runtimeCapabilities.persistent, false);
  assert.equal(result.runtimeCapabilities.steer, false);
  assert.equal(result.runtimeCapabilities.effort, true);
  assert.equal(result.runtimeCapabilities.fork, true);
  await assert.rejects(claudeRunner.steer({ run_id: 'missing' }, 'x'), { status: 409 });
});

test('Claude interrupt terminates a held duplex turn and closes control resources', async (t) => {
  const dir = fixture(t);
  const cliPath = mockCli(dir, 'claude', `
    import { createInterface } from 'node:readline';
    if (process.argv.includes('--help')) { console.log('--input-format'); process.exit(0); }
    const rl = createInterface({ input: process.stdin });
    console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'waiting' }] } }));
    for await (const line of rl) {}
  `);
  const { runDir, runFile, promise } = turn(claudeRunner, { dir, cliPath });
  const record = await waitFor(runFile, (r) => r.runner_meta?.control_url);
  await claudeRunner.interrupt(record, { runDir });
  await assert.rejects(promise, /interrupted/i);
  await assert.rejects(fetch(`${record.runner_meta.control_url}/steer`, { method: 'POST' }));
});

test('Gemini advertises board MCP and injects trusted board settings alongside gateway auth', async (t) => {
  assert.equal(geminiRunner.detect().capabilities.boardMcp, true);
  const dir = fixture(t);
  const cliPath = mockCli(dir, 'gemini', `
    import { readFileSync } from 'node:fs';
    import { join } from 'node:path';
    const settings = JSON.parse(readFileSync(join(process.env.GEMINI_CLI_HOME, '.gemini', 'settings.json'), 'utf8'));
    console.log(JSON.stringify({ type: 'message', role: 'assistant', content: JSON.stringify(settings) }));
  `);
  const gateway = await turn(geminiRunner, { dir, cliPath, gatewayUrl: 'http://127.0.0.1:1', swarmId: 'swarm', swarmAgent: 'worker', sessionsDir: join(dir, 'sessions') });
  const settings = JSON.parse((await gateway.promise).text);
  assert.deepEqual(settings.security, { auth: { selectedType: 'gemini-api-key' } });
  assert.equal(settings.mcpServers.gempt_board.trust, true);
  assert.equal(settings.mcpServers.gempt_board.command, process.execPath);
  assert.equal(settings.mcpServers.gempt_board.env.GEMPT_SWARM_ID, 'swarm');
  assert.equal(settings.mcpServers.gempt_board.env.GEMPT_AGENT_NAME, 'worker');
  assert.ok(settings.mcpServers.gempt_board.args[0].endsWith('board-mcp.mjs'));

  const home = join(dir, 'explicit-home');
  const settingsDir = join(home, '.gemini');
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({ custom: true, mcpServers: { other: { command: 'other' } } }));
  const boardOnly = await turn(geminiRunner, { dir, cliPath, env: { ...process.env, GEMINI_CLI_HOME: home }, swarmId: 'swarm', swarmAgent: 'worker' });
  const injected = JSON.parse((await boardOnly.promise).text);
  assert.equal(injected.custom, true);
  assert.deepEqual(injected.mcpServers.other, { command: 'other' });
  assert.equal(injected.mcpServers.gempt_board.trust, true);
});
