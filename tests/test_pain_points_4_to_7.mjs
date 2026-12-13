import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reapDeadLocalRuns } from '../core/reaper.mjs';
import { waitMonitor } from '../core/wait.mjs';
import { pruneWorktrees } from '../core/worktrees.mjs';
import { configuredStallLimits } from '../core/config.mjs';
import { readIndexedRunEntry } from '../core/run-store.mjs';
import { compactRunReceipt, saveRun } from '../core/runs-io.mjs';
import { recordRunOutcome } from '../core/run-pipeline.mjs';
import { runAppServer } from '../magpie_plugin/lib/app-server-run.mjs';
import { commandAclMonitor } from '../magpie_plugin/lib/codex-diagnostics.mjs';
import { serveAppServerSocket, threadFixture } from './app-server-fixture.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-wave2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

test('stall limits default to 300s, 5 warnings and 12 failures, with optional auto-interrupt', () => {
  assert.deepEqual(configuredStallLimits(), { stallWarningSec: 300, stallFails: 5, autoInterruptFails: 12 });
  for (const value of [0, null]) assert.equal(configuredStallLimits({ auto_interrupt_consecutive_fails: value }).autoInterruptFails, 0);
  const monitor = commandAclMonitor({}, 'linux');
  for (let index = 1; index <= 5; index++) assert.equal(monitor(String(index), ['helper', 'sandbox', 'lock', 'failed'].join('_'), true), null);
});

test('wait heartbeat highlights the current stall warning', async (t) => {
  const monitor = waitMonitor(0.001, 0, fixture(t));
  const log = t.mock.method(console, 'error', () => {});
  await new Promise(resolve => setTimeout(resolve, 10));
  monitor.inspect([{ label: 'test', record: { run_id: 'c'.repeat(32), state: 'running', progress: { stall_warning: 'No progress' } } }]);
  assert.match(log.mock.calls[0].arguments[0], /\[STALL WARNING: No progress\]/);
});

test('silent turn warns, recovery resets failures, repeated failures interrupt once and preserve health', async (t) => {
  const cwd = fixture(t);
  const runFile = join(cwd, 'run.json');
  writeFileSync(runFile, '{}');
  const thread = threadFixture();
  const server = createServer();
  const scope = { threadId: 'thread-1', turnId: 'turn-1' };
  let interrupts = 0;
  let emit;
  server.on('upgrade', (request, socket) => {
    t.after(() => socket.destroy());
    serveAppServerSocket(request, socket, ({ id, method, params }, send) => {
      if (method === 'initialize') return send({ id, result: {} });
      if (method === 'thread/start') return send({ id, result: thread(method, params) });
      emit = (method, payload) => send({ method, params: { ...scope, ...payload } });
      if (method === 'turn/start') {
        send({ id, result: { turn: { id: scope.turnId } } });
        emit('turn/started', { turn: { id: scope.turnId } });
      } else if (method === 'turn/interrupt') {
        assert.deepEqual(params, scope);
        interrupts++;
        send({ id, result: {} });
        emit('turn/completed', { turn: { id: scope.turnId, status: 'interrupted' } });
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const gatewayUrl = 'http://127.0.0.1:3425';
  const env = { ...process.env, GEMPT_APP_SERVER_STATE: join(cwd, 'app-server.json') };
  writeFileSync(env.GEMPT_APP_SERVER_STATE, JSON.stringify({ status: 'running', auth_token: 'fixture',
    auth_header: 'Authorization', ws_url: `ws://127.0.0.1:${server.address().port}`, gateway_url: gatewayUrl }));
  const outcome = assert.rejects(runAppServer({ configPath: join(cwd, 'config.json'), env, gatewayUrl, runFile,
    sessionId: 'fixture', onIdentity() {}, prompt: 'inspect', cwd, model: 'm', effort: 'low', sandbox: 'read-only',
    approvalPolicy: 'never', timeoutSec: 8, limits: { stall_warning_sec: 1, stall_consecutive_fails: 2, auto_interrupt_consecutive_fails: 3 },
  }), error => {
    assert.equal(error.code, 'RUN_STALLED');
    assert.ok(!error.remoteTurnUnconfirmed);
    assert.equal(recordRunOutcome('codex', { error }).interrupted, true);
    return true;
  });
  const waitFor = async predicate => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const progress = readJson(runFile).progress;
      if (progress && predicate(progress)) return progress;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('expected progress was not persisted');
  };
  const silent = await waitFor(progress => /No progress/.test(progress.stall_warning));
  const command = (id, exitCode) => emit('item/completed', { item: { id, type: 'commandExecution', command: 'check', exitCode } });
  command('a', 1);
  command('b', 1);
  await waitFor(progress => /2 consecutive/.test(progress.stall_warning));
  command('c', 0);
  const recovered = await waitFor(progress => progress.command_count === 3);
  assert.equal(recovered.consecutive_failed_commands, 0);
  assert.equal(recovered.stall_warning, null);
  assert.ok(recovered.last_progress_at > silent.last_progress_at);
  command('d', 1);
  emit('item/completed', { item: { type: 'fileChange', changes: [{ path: 'changed' }] } });
  for (const id of ['e', 'f', 'g']) command(id, 1);
  await outcome;
  assert.equal(interrupts, 1);
  assert.equal(readJson(runFile).progress.consecutive_failed_commands, 3);
});

test('hook allows local diagnostics, preserves quotas and cleans old inactive state hourly', (t) => {
  const root = fixture(t);
  const cwd = join(root, 'workspace');
  const scratch = join(root, '.gemini', 'antigravity', 'brain', 'active', 'scratch');
  const states = join(root, 'hook-state');
  for (const dir of [cwd, scratch, states]) mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GEMPT_CONFIG: join(root, 'config.json'), GEMPT_SESSIONS_DIR: join(root, 'sessions'),
    GEMPT_WORKSPACE_ROOT: cwd, GEMPT_APP_SERVER_STATE: join(root, 'missing.json'), GEMPT_WORKER_CONTEXT: '',
    GEMPT_SWARM_ID: '', GEMPT_RUN_ID: '', GEMPT_AGENT_NAME: '' };
  const profile = work_split => writeFileSync(env.GEMPT_CONFIG, JSON.stringify({ routing_policy: { work_split } }));
  const invoke = (CommandLine, conversationId = 'active') => JSON.parse(execFileSync(process.execPath,
    ['plugin/work_split_hook.mjs'], { env, input: JSON.stringify({ hookEventName: 'PreToolUse', conversationId,
      cwd, workspacePaths: [cwd], lastUserInput: 'Investigate', toolCall: { name: 'run_command', args: { CommandLine } } }) }));
  const stale = name => {
    const path = join(states, `${name}.json`);
    writeFileSync(path, '{"sentinel":true}');
    utimesSync(path, 1, 1);
    return path;
  };
  const active = stale('active'), old = stale('old');
  const script = join(scratch, 'inspect.py');
  writeFileSync(script, 'print("diagnostic")');
  profile('delegate');
  assert.equal(invoke(`python3 "${script}"`).decision, 'allow');
  assert.equal(readJson(active).sentinel, true);
  assert.equal(existsSync(old), false);
  const later = stale('later');
  assert.equal(invoke('node --check app.js && git status && git diff && git log --oneline && git worktree list && git branch').decision, 'allow');
  assert.equal(existsSync(later), true);
  writeFileSync(script, 'open("out", "w").write("edit")');
  for (const command of [`python3 "${script}"`, 'git branch create-me', 'git diff --output=out', 'node build.js']) {
    const denied = invoke(command);
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /limit 0/);
    assert.doesNotMatch(denied.reason, /unhealthy|unreachable/i);
  }
  profile('balanced');
  assert.equal(invoke('node --check app.js', 'balanced').decision, 'allow');
  assert.equal(invoke('node build.js', 'balanced').decision, 'allow');
  assert.match(invoke('node build.js', 'balanced').reason, /limit 1/);
});

test('command archive retains full UTF-8 output and exact totals across state and index saves', (t) => {
  const sessionsDir = fixture(t);
  const run_id = 'a'.repeat(32);
  const directory = join(sessionsDir, 'runs', run_id);
  const file = join(directory, 'state.json');
  const output = 'head' + '测试🙂'.repeat(10_000) + 'tail';
  const commands = [{ command: 'inspect', exit_code: 0, output }];
  const record = { run_id, state: 'finished', result: { commands }, progress: { recent_commands: commands } };
  saveRun(file, record, { sessionsDir });
  const saved = readJson(file);
  assert.equal(saved.result.command_count, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(saved.result)) <= 2200);
  const text = saved.result.commands[0].output;
  assert.ok(Buffer.byteLength(text) <= 2048);
  assert.match(text, /^head.*\n\.\.\.\[truncated \d+ bytes; see commands.jsonl\]\.\.\.\n.*tail$/);
  assert.ok(!text.includes('\uFFFD'));
  assert.ok(Buffer.byteLength(saved.progress.recent_commands[0].output) <= 1024);
  const archive = join(directory, 'commands.jsonl');
  assert.deepEqual(readJson(archive), commands[0]);
  assert.deepEqual(readIndexedRunEntry(run_id, { sessionsDir }).record.result, saved.result);
  const many = Array.from({ length: 60 }, (_, index) => ({ command: `check ${index}`, exit_code: index < 7 ? 1 : 0, output: 'ok' }));
  saveRun(file, { run_id, state: 'finished', result: { commands: many } }, { sessionsDir });
  const updated = readJson(file);
  saveRun(file, updated, { sessionsDir });
  assert.equal(updated.result.commands.length, 50);
  assert.equal(updated.result.command_count, 60);
  assert.equal(updated.result.failed_command_count, 7);
  assert.equal(updated.result.failed_commands.length, 7);
  assert.deepEqual(readFileSync(archive, 'utf8').trim().split('\n').map(line => JSON.parse(line)), many);
  const receipt = compactRunReceipt(updated);
  assert.equal(receipt.command_count, 60);
  assert.equal(receipt.failed_command_count, 7);
  assert.equal(receipt.failed_commands[0].command, 'check 0');
  assert.equal(receipt.failed_commands[0].output_tail, 'ok');
});

test('prune cleans only missing worktrees and the reaper throttles per repository', async (t) => {
  const root = fixture(t);
  const cwd = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const env = { ...process.env, GEMPT_WORKTREES_DIR: join(root, 'missing-cache'), GEMPT_SESSIONS_DIR: sessionsDir };
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'initial');
  const missing = join(root, 'missing');
  const removeCheckout = () => {
    git('worktree', 'add', '--detach', missing, 'HEAD');
    rmSync(missing, { recursive: true });
    assert.match(git('worktree', 'list', '--porcelain'), /prunable/);
  };
  const live = join(root, 'live');
  git('worktree', 'add', '--detach', live, 'HEAD');
  removeCheckout();
  assert.deepEqual(pruneWorktrees(cwd, { env }), { removed: [], kept: [], metadata_pruned: true });
  assert.doesNotMatch(git('worktree', 'list', '--porcelain'), /prunable/);
  const directory = join(sessionsDir, 'runs', 'a'.repeat(32));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'state.json'), JSON.stringify({ source_cwd: cwd, state: 'finished' }));
  const nowMs = Date.now();
  removeCheckout();
  await reapDeadLocalRuns({ sessionsDir, nowMs, env });
  assert.doesNotMatch(git('worktree', 'list', '--porcelain'), /prunable/);
  removeCheckout();
  await reapDeadLocalRuns({ sessionsDir, nowMs: nowMs + 1000, env });
  assert.match(git('worktree', 'list', '--porcelain'), /prunable/);
  await reapDeadLocalRuns({ sessionsDir, nowMs: nowMs + 3_600_000, env });
  assert.doesNotMatch(git('worktree', 'list', '--porcelain'), /prunable/);
  assert.ok(existsSync(join(live, '.git')));
});
