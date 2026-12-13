import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recordRunOutcome } from '../core/run-pipeline.mjs';
import { getSharedBreaker } from '../core/runners/circuit-breaker.mjs';
import { getRunner } from '../core/runners/registry.mjs';
import { isTransientTransportError, withTransportRetry } from '../core/runners/retry.mjs';
import { finalizeQualityGates } from '../core/runs-gates.mjs';
import { checkOwnedPaths, ownedPathSettings } from '../core/worktrees.mjs';
import { buildEscalationSuggestion } from '../magpie_plugin/lib/routing.mjs';
import { createExecutionTools } from '../magpie_plugin/lib/tools.mjs';

function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-pain-points-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('missing native session retries once with fresh IDs and bounded recent history', async (t) => {
  const root = temporaryDirectory(t);
  const cwd = temporaryDirectory(t);
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config.json');
  const cli = join(root, 'codex.mjs');
  copyFileSync(new URL('./codex-cli-fixture.mjs', import.meta.url), cli);
  chmodSync(cli, 0o755);
  writeFileSync(configPath, JSON.stringify({ codex: { cli_path: cli }, magpie: { base_url: 'http://127.0.0.1:3425' } }));
  const run_id = 'a'.repeat(32), session_id = 'b'.repeat(32);
  const runDir = join(sessionsDir, 'runs', run_id);
  mkdirSync(runDir, { recursive: true });
  const execRunFile = join(runDir, 'state.json');
  writeFileSync(execRunFile, JSON.stringify({ run_id }));
  const model = 'codex/gpt-6.2-sol';
  const turns = ['old', 'discard', 'first', 'second', 'third', 'latest'].map((content, index) =>
    ({ role: index % 2 ? 'assistant' : 'user', content }));
  const sessionFile = join(sessionsDir, `${session_id}.json`);
  const seed = () => writeFileSync(sessionFile, JSON.stringify({ session_id, cwd, model, cli: 'codex', mode: 'exec',
    sandbox: 'read-only', codex_thread_id: 'stale', turns }));
  const calls = [];
  t.mock.method(getRunner('codex'), 'runTurn', async (ctx) => {
    calls.push(ctx);
    if (ctx.threadId || calls.length > 2) throw new Error('No session found');
    ctx.onIdentity('fresh', 'turn', ctx.sandbox);
    return { threadId: 'fresh', turnId: 'turn', sandbox: ctx.sandbox, text: 'ok', elapsedSec: 1, commands: [] };
  });
  const tools = createExecutionTools({ configPath, sessionsDir, execRunFile, options: { exec: true },
    env: { ...process.env, GEMPT_WORKSPACE_ROOT: cwd } });
  const execute = () => tools.exec.execute({ goal: 'inspect', cwd, model, cli: 'codex', run_id, session_id });
  seed();
  const result = await execute();
  assert.deepEqual(calls.map(({ threadId, runnerSessionId }) => [threadId, runnerSessionId]),
    [['stale', 'stale'], [undefined, undefined]]);
  assert.doesNotMatch(calls[1].prompt, /discard/);
  assert.match(calls[1].prompt, /user: first\nassistant: second\nuser: third\nassistant: latest/);
  assert.match(result.summary, /resume_fallback=fresh/);
  assert.equal(JSON.parse(readFileSync(execRunFile)).resume_fallback_fresh, true);
  assert.doesNotMatch(JSON.parse(readFileSync(sessionFile)).turns.at(-2).content, /Carryover/);
  turns.at(-1).content = 'z'.repeat(50_000);
  seed();
  await assert.rejects(execute(), /No session found/);
  assert.equal(calls.length, 4);
  assert.match(calls[3].prompt, /[^z]z{12000}[^z]/);
});

test('owned paths ignore unchanged baseline files and flag new or modified files', (t) => {
  const cwd = temporaryDirectory(t);
  execFileSync('git', ['init', '-q'], { cwd });
  const existing = join(cwd, 'existing file');
  writeFileSync(existing, 'before');
  const record = { cwd, ...ownedPathSettings({ owned_paths: ['src'] }, null, cwd) };
  assert.deepEqual(checkOwnedPaths(cwd, ['src']).violations, ['existing file']);
  assert.equal(finalizeQualityGates({ ...record }).state, 'finished');
  writeFileSync(join(cwd, 'outside'), 'new');
  const failure = finalizeQualityGates({ ...record });
  assert.equal(failure.error_reason, 'owned_paths_violation');
  assert.deepEqual(failure.owned_paths_result.violations, ['outside']);
  writeFileSync(existing, 'modified');
  assert.deepEqual(finalizeQualityGates({ ...record }).owned_paths_result.violations, ['existing file', 'outside']);
});

test('upstream errors use bounded transport retries', async () => {
  for (const message of ['502 Bad Gateway', 'HTTP 503', 'EOF', 'concurrency reached', 'concurrency limit reached', 'overloaded']) {
    assert.equal(isTransientTransportError(new Error(message)), true, message);
  }
  let attempts = 0;
  await assert.rejects(withTransportRetry(() => {
    attempts++;
    throw new Error('502 Bad Gateway');
  }, { baseDelayMs: 0 }), /502/);
  assert.equal(attempts, 3);
});

test('auth and model access failures give fixes and leave runner health intact', (t) => {
  const sessionsDir = temporaryDirectory(t);
  for (const [errorMessage, action] of [['401 Unauthorized', /sign in/i], ['403 Forbidden', /enable.*model.*Magpie/i]]) {
    const hint = buildEscalationSuggestion({ errorMessage });
    assert.match(hint, action);
    const structured = Object.assign(new Error('Request failed'), { status: Number(errorMessage.slice(0, 3)) });
    assert.match(buildEscalationSuggestion({ errorMessage: structured }), action);
    assert.doesNotMatch(hint, /fresh thread/i);
    assert.equal(isTransientTransportError(new Error(`${errorMessage}: EOF`)), false);
    for (let attempt = 0; attempt < 4; attempt++) {
      const error = attempt % 2 ? structured : new Error(errorMessage);
      assert.equal(recordRunOutcome('codex', { error, sessionsDir }).state, 'closed');
    }
    assert.equal(getSharedBreaker(sessionsDir).isOpen('codex'), false);
  }
});
