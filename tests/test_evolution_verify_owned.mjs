import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeQualityGates, runVerificationCommand, saveCompletedRun } from '../core/runs.mjs';
import { applyShareWorktree, checkOwnedPaths, ensureShareWorktree } from '../core/worktrees.mjs';
import { createWorktreeHandlers } from '../plugin/sidecars/gempt_live/worktree-api.mjs';
import { dispatchPageApi } from '../magpie_plugin/lib/page-api.mjs';

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const nodeCommand = (script) => `${quote(process.execPath)} -e ${quote(script)}`;

function git(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-evolution-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  mkdirSync(source);
  git(source, 'init', '-q');
  git(source, 'config', 'user.email', 'test@example.com');
  git(source, 'config', 'user.name', 'Test');
  writeFileSync(join(source, 'tracked.txt'), 'base\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'base');
  const env = { ...process.env, GEMPT_WORKTREES_DIR: join(root, 'worktrees') };
  return { root, source, env };
}

function runRecord(cwd, extra = {}) {
  return { run_id: 'a'.repeat(32), session_id: 'exec-test', cwd, state: 'finished', progress: {}, ...extra };
}

test('verify_cmd passes in the effective run cwd and records status', (t) => {
  const { source } = fixture(t);
  writeFileSync(join(source, 'marker.txt'), 'present');
  const record = runRecord(source, { verify_cmd: nodeCommand("require('fs').accessSync('marker.txt')") });
  const result = finalizeQualityGates(record);
  assert.equal(result.state, 'finished');
  assert.equal(result.verify_status, 'passed');
  assert.equal(result.verify_attempts, 1);
  assert.equal(result.verification.status, 'passed');
  assert.equal(result.verification.exit_code, 0);
});

test('verify_cmd retry receives bounded error output and can pass', (t) => {
  const { source } = fixture(t);
  const record = runRecord(source, {
    verify_cmd: nodeCommand("const fs=require('fs'); if(fs.existsSync('fixed')) process.exit(0); console.error('x'.repeat(10000)); process.exit(1)"),
    max_verify_retries: 1,
  });
  let feedback;
  const result = finalizeQualityGates(record, { retryTurn(current, file, failure) {
    feedback = failure.output;
    assert.ok(Buffer.byteLength(feedback) <= 4096);
    assert.match(feedback, /x{100}/);
    writeFileSync(join(source, 'fixed'), 'yes');
    return { ...current, state: 'finished' };
  } });
  assert.equal(result.state, 'finished');
  assert.equal(result.verify_status, 'passed');
  assert.equal(result.verify_attempts, 2);
  assert.match(feedback, /x/);
});

test('verify_cmd exhaustion marks verify_failed without another repair turn', (t) => {
  const { source } = fixture(t);
  const record = runRecord(source, { verify_cmd: nodeCommand('process.exit(7)'), max_verify_retries: 0 });
  const result = finalizeQualityGates(record, { retryTurn() { assert.fail('unexpected retry'); } });
  assert.equal(result.state, 'failed');
  assert.equal(result.error_reason, 'verify_failed');
  assert.equal(result.verify_status, 'failed');
  assert.equal(result.verify_attempts, 1);
  assert.equal(result.verification.exit_code, 7);
  assert.match(result.error, /Verification failed after 1 attempt/);
});

test('verification output is bounded to the last 4KB', (t) => {
  const { source } = fixture(t);
  const result = runVerificationCommand(runRecord(source, {
    verify_cmd: nodeCommand("process.stdout.write('a'.repeat(5000)+'TAIL')"),
  }));
  assert.equal(Buffer.byteLength(result.output), 4096);
  assert.match(result.output, /TAIL$/);
});

test('saveCompletedRun enforces verification before exposing a finished run', (t) => {
  const { root, source } = fixture(t);
  const directory = join(root, 'runs', 'a'.repeat(32));
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'state.json');
  const record = runRecord(source, { verify_cmd: nodeCommand('process.exit(1)'), max_verify_retries: 0, result: { text: 'done' } });
  saveCompletedRun(file, record, root);
  assert.equal(record.state, 'failed');
  assert.equal(record.error_reason, 'verify_failed');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).state, 'failed');
});

test('checkOwnedPaths accepts matching prefixes and globs', (t) => {
  const { source } = fixture(t);
  writeFileSync(join(source, 'tracked.txt'), 'owned\n');
  mkdirSync(join(source, 'docs'));
  writeFileSync(join(source, 'docs', 'new.md'), 'new\n');
  assert.deepEqual(checkOwnedPaths(source, ['tracked.txt', 'docs/**/*.md'], 'HEAD'), { ok: true, violations: [] });
  assert.deepEqual(checkOwnedPaths(source, ['docs/'], 'HEAD'), {
    ok: false, violations: ['tracked.txt'],
  });
});

test('checkOwnedPaths detects tracked and untracked violations', (t) => {
  const { source } = fixture(t);
  writeFileSync(join(source, 'tracked.txt'), 'owned\n');
  writeFileSync(join(source, 'outside.txt'), 'outside\n');
  assert.deepEqual(checkOwnedPaths(source, ['tracked.txt'], 'HEAD'), {
    ok: false, violations: ['outside.txt'],
  });
});

test('owned_paths violation fails the run and reports violating paths', (t) => {
  const { source } = fixture(t);
  writeFileSync(join(source, 'outside.txt'), 'outside\n');
  const result = finalizeQualityGates(runRecord(source, { owned_paths: ['tracked.txt'], owned_base_ref: 'HEAD' }));
  assert.equal(result.state, 'failed');
  assert.equal(result.error_reason, 'owned_paths_violation');
  assert.deepEqual(result.owned_paths_result.violations, ['outside.txt']);
});

test('runtime page API and worktree handlers stay within the installed runtime', async () => {
  for (const relativePath of ['magpie_plugin/lib/page-api.mjs', 'magpie_plugin/lib/worktree-api.mjs']) {
    const url = new URL(`../${relativePath}`, import.meta.url);
    assert.doesNotMatch(readFileSync(url, 'utf8'), /['"]\.\.\/plugin\//);
    await import(url.href);
  }
});

test('sidecar worktree-diff returns bounded content, stat, and files', async (t) => {
  const { source, env } = fixture(t);
  const worktree = ensureShareWorktree(source, 'test-session', env).worktree_root;
  writeFileSync(join(worktree, 'tracked.txt'), 'worker\n');
  writeFileSync(join(worktree, 'new.txt'), 'new\n');
  const { diffShareWorktree } = await import('../core/worktrees.mjs');
  const handlers = createWorktreeHandlers({ env, sessionsDir: source,
    readRun: () => ({ worktree_path: worktree, source_cwd: source }), diffShareWorktree, applyShareWorktree });
  const result = await handlers.diff('a'.repeat(32));
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.run_id, 'a'.repeat(32));
  assert.equal(result.body.worktree, worktree);
  assert.match(result.body.diff, /\+worker/);
  assert.equal(typeof result.body.stat, 'string');
  assert.deepEqual(result.body.files.sort(), ['new.txt', 'tracked.txt']);
});

test('sidecar worktree-apply applies tracked and untracked changes', async (t) => {
  const { source, env } = fixture(t);
  const worktree = ensureShareWorktree(source, 'test-session', env).worktree_root;
  writeFileSync(join(worktree, 'tracked.txt'), 'worker\n');
  writeFileSync(join(worktree, 'new.txt'), 'new\n');
  const { diffShareWorktree } = await import('../core/worktrees.mjs');
  const handlers = createWorktreeHandlers({ env, sessionsDir: source,
    readRun: () => ({ worktree_path: worktree, source_cwd: source }), diffShareWorktree, applyShareWorktree });
  const result = await handlers.apply('a'.repeat(32));
  assert.equal(result.status, 200);
  assert.equal(result.body.applied, true);
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'worker\n');
  assert.equal(readFileSync(join(source, 'new.txt'), 'utf8'), 'new\n');
});

test('sidecar worktree-apply rejects dirty targets and conflicts structurally', async (t) => {
  const { source, env } = fixture(t);
  const worktree = ensureShareWorktree(source, 'test-session', env).worktree_root;
  writeFileSync(join(worktree, 'tracked.txt'), 'worker\n');
  writeFileSync(join(source, 'tracked.txt'), 'dirty\n');
  const { diffShareWorktree } = await import('../core/worktrees.mjs');
  const handlers = createWorktreeHandlers({ env, sessionsDir: source,
    readRun: () => ({ worktree_path: worktree, source_cwd: source }), diffShareWorktree, applyShareWorktree });
  const dirty = await handlers.apply('a'.repeat(32));
  assert.equal(dirty.status, 409);
  assert.equal(dirty.body.code, 'target_dirty');
  git(source, 'restore', 'tracked.txt');
  git(source, 'update-index', '--assume-unchanged', 'tracked.txt');
  writeFileSync(join(source, 'tracked.txt'), 'conflict\n');
  const conflict = await handlers.apply('a'.repeat(32));
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'apply_conflict');
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'conflict\n');
});

test('page API serves worktree diff/apply through the shared handlers', async (t) => {
  const { root, source, env } = fixture(t);
  const sessionsDir = join(root, 'sessions');
  const runId = 'a'.repeat(32);
  const worktree = ensureShareWorktree(source, 'page-api-session', env).worktree_root;
  writeFileSync(join(worktree, 'tracked.txt'), 'page-api\n');
  writeFileSync(join(worktree, 'new.txt'), 'new\n');
  const runDir = join(sessionsDir, 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'state.json'), JSON.stringify({
    run_id: runId, cwd: worktree, source_cwd: source, worktree_path: worktree, state: 'finished',
  }));
  const call = (method, action, { id = runId, body, opaqueOrigin = false } = {}) => {
    const rawPath = `/api/runs/${id}/${action}`;
    return dispatchPageApi({
      method, url: new URL(rawPath, 'http://localhost'), rawPath,
      readBody: async () => body, opaqueOrigin,
    }, { sessionsDir, env });
  };

  const diff = await call('GET', 'worktree-diff');
  assert.equal(diff.status, 200);
  assert.equal(diff.body.ok, true);
  assert.match(diff.body.diff, /\+page-api/);
  assert.deepEqual(diff.body.files.sort(), ['new.txt', 'tracked.txt']);

  const applied = await call('POST', 'worktree-apply', { body: {} });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.applied, true);
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'page-api\n');
  assert.equal(readFileSync(join(source, 'new.txt'), 'utf8'), 'new\n');

  assert.equal((await call('GET', 'worktree-diff', { id: 'bad' })).status, 400);
  assert.equal((await call('GET', 'worktree-apply')).status, 405);
  assert.equal((await call('POST', 'worktree-apply', { body: {}, opaqueOrigin: true })).status, 403);
});
