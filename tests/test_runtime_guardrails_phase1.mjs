import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { addApprovalAllowlistEntry, createPendingApproval, evaluateApproval, readApprovalAllowlist,
  readApprovalDecision, resolvePendingApproval } from '../core/approval-gate.mjs';
import { effectiveIsolation, getExecSandboxConfig } from '../core/config.mjs';
import { runLiveOperation } from '../core/live-service.mjs';
import { readPublishReceipt } from '../core/publish-receipt.mjs';
import { withRunStoreSync } from '../core/run-store.mjs';
import { compactRunReceipt, runDirectory, saveRun } from '../core/runs-io.mjs';
import { ensureSwarm, resolveSwarmDbPath } from '../core/swarm-bus.mjs';
import { runSwarmMergeQueue } from '../core/swarm-merge-queue.mjs';
import { createSwarmTasks } from '../core/swarm-tasks.mjs';
import { executeWorkflowScript } from '../core/workflow-runtime.mjs';
import { applyRaceWinner, raceRecordPath, racesDirPath } from '../core/worktree-race.mjs';
import { applyShareWorktree, diffShareWorktree, ensureShareWorktree } from '../core/worktrees.mjs';
import { createWorktreeHandlers } from '../magpie_plugin/lib/worktree-api.mjs';

const runId = 'e'.repeat(32);
const read = (file) => readFileSync(file, 'utf8');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-guardrails-'));
  context.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const sessionsDir = join(root, 'sessions');
  const cwd = join(root, 'source');
  const env = { ...process.env, GEMPT_CONFIG: join(root, 'config.json'), GEMPT_SESSIONS_DIR: sessionsDir,
    GEMPT_WORKTREES_DIR: join(root, 'worktrees') };
  mkdirSync(cwd);
  git(cwd, 'init', '-q');
  git(cwd, 'config', 'user.email', 'guard@example.com');
  git(cwd, 'config', 'user.name', 'Test');
  writeFileSync(join(cwd, 'app.txt'), 'base\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'base');
  const worktree = ensureShareWorktree(cwd, 'guard-test', env).worktree_root;
  writeFileSync(join(worktree, 'app.txt'), 'worker\n');
  return { cwd, sessionsDir, env, worktree };
}

async function decide(options, decision, before = () => {}) {
  const { sessionsDir } = options;
  for (let attempt = 0; attempt < 100; attempt++) {
    const row = withRunStoreSync(sessionsDir, (db) => db.get("SELECT * FROM publish_receipts WHERE status='pending_approval' AND approval_id IS NOT NULL"));
    if (row) {
      const snapshot = await runLiveOperation('runs', { scope: 'all' }, { sessionsDir, root: options.cwd, configPath: options.env.GEMPT_CONFIG });
      const pending = snapshot.runs.find((run) => run.run_id === row.approval_run_id).pending_approval;
      assert.equal(pending.kind, 'publish');
      for (const key of ['target_cwd', 'receipt_id', 'patch_sha256', 'base_head_before', 'verify_cmd']) assert.equal(pending[key], row[key]);
      assert.deepEqual(pending.files, JSON.parse(row.files_json));
      before(pending);
      await runLiveOperation('approve', { run_id: row.approval_run_id, approval_id: row.approval_id, decision }, options);
      return;
    }
    await sleep(20);
  }
  assert.fail('Expected a pending publication');
}

function stored(result, options, kind, status) {
  const receipt = readPublishReceipt(result.receipt_id, options);
  assert.deepEqual(receipt, result.publish_receipt);
  assert.equal(receipt.source_kind, kind);
  assert.equal(receipt.status, status);
  return receipt;
}

test('approval decisions are single-use across processes and cannot settle a newer request', async (context) => {
  const options = fixture(context);
  const directory = runDirectory(runId, options.sessionsDir);
  mkdirSync(directory, { recursive: true });
  saveRun(join(directory, 'state.json'), { run_id: runId, state: 'running', cwd: options.cwd, session_id: 'alpha' }, options);
  const pending = createPendingApproval(runId, { command: 'npm test' }, options);
  const resolve = (decision) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { resolvePendingApproval } from '${new URL('../core/approval-gate.mjs', import.meta.url)}';
    try { resolvePendingApproval('${runId}', { approval_id: '${pending.id}', decision: '${decision}' }); console.log('won'); }
    catch (error) { console.log(error.status); }`], { env: options.env });
  const results = await Promise.all([resolve('deny'), resolve('approve_once')]);
  assert.deepEqual(results.map(({ stdout }) => stdout.trim()).sort(), ['409', 'won']);
  const winner = readApprovalDecision(directory, pending.id);
  assert.equal(JSON.parse(read(join(directory, 'state.json'))).approval_history.length, 1);
  const next = createPendingApproval(runId, { command: 'npm run lint' }, options);
  assert.throws(() => resolvePendingApproval(runId, { approval_id: pending.id, decision: 'deny' }, options), { status: 409 });
  assert.deepEqual(readApprovalDecision(directory, pending.id), winner);
  assert.equal(JSON.parse(read(join(directory, 'state.json'))).pending_approval.id, next.id);
});

test('scope and complete operation signatures constrain reuse even in a shared cwd', (context) => {
  const options = fixture(context);
  const scope = { ...options, sessionId: 'one' };
  const operation = { cwd: scope.cwd, sessionId: 'one', paths: ['a', 'b'] };
  addApprovalAllowlistEntry({ ...scope, pattern: 'a', operation });
  addApprovalAllowlistEntry({ ...scope, scope: 'once', pattern: '*' });
  assert.deepEqual(readApprovalAllowlist({ ...scope, sessionId: 'two' }), []);
  const allowlist = readApprovalAllowlist(scope);
  assert.equal(allowlist.length, 1);
  const action = (change) => evaluateApproval({ policy: 'strict', operation: { ...operation, ...change }, allowlist }).action;
  assert.equal(action({ paths: ['b', './a'] }), 'allow');
  for (const change of [{ paths: ['a', 'c'] }, { sessionId: 'two' }, { owned_paths: ['a'] }]) assert.equal(action(change), 'require_approval');
  for (const proposal of [{ command: 'git reset --hard HEAD' }, { kind: 'publish', verify_cmd: 'npm test' }]) {
    assert.equal(evaluateApproval({ policy: 'gate_destructive', operation: proposal,
      allowlist: ['*', 'rule:git_hard_reset', 'kind:publish'] }).action, 'require_approval');
  }
  const command = { cwd: scope.cwd, command: 'npm test' };
  addApprovalAllowlistEntry({ ...scope, scope: 'workspace', pattern: 'npm *', operation: command });
  const workspace = readApprovalAllowlist({ ...scope, sessionId: 'two' });
  assert.equal(evaluateApproval({ policy: 'strict', operation: command, allowlist: workspace }).action, 'allow');
  assert.equal(evaluateApproval({ policy: 'strict', operation: { ...command, command: 'npm test -- all' }, allowlist: workspace }).action, 'require_approval');
  assert.deepEqual(readApprovalAllowlist({ ...scope, sessionId: 'two', cwd: join(scope.cwd, 'other') }), []);
});

test('compact receipts disclose elevated inspect and soft runner policies', () => {
  const { sandbox } = getExecSandboxConfig({ codex: { unrestricted_inspect: true } }, { access: 'inspect' });
  const receipt = compactRunReceipt({ ...effectiveIsolation('inspect', sandbox, 'os_sandbox'), run_id: runId, state: 'finished' });
  assert.equal(receipt.effective_isolation, 'unrestricted_inspect');
  assert.match(receipt.isolation_warning, /can write/);
  assert.equal(effectiveIsolation('inspect', 'read-only', 'plan_mode').effective_isolation, 'tool_policy_ro');
  assert.equal(effectiveIsolation('inspect', 'read-only', 'os_sandbox').effective_isolation, 'os_sandbox_ro');
});

for (const scenario of ['approved', 'denied', 'patch', 'head']) {
  test(`L3 publication ${scenario} checks the approved patch and target HEAD`, async (context) => {
    const options = fixture(context);
    const { worktree, cwd, env } = options;
    const hash = createHash('sha256').update(diffShareWorktree(worktree, cwd, env).diff).digest('hex');
    const policy = scenario === 'denied' ? { require_approval: true } : scenario === 'patch'
      ? { approval_policy: 'gate_destructive', owned_paths: ['docs/'] } : { approval_policy: 'strict' };
    const publication = applyShareWorktree(worktree, cwd, { ...options, ...policy, approval_timeout_ms: 3000 });
    await decide(options, scenario === 'denied' ? 'deny' : 'approve_once', (pending) => {
      assert.equal(pending.patch_sha256, hash);
      if (scenario === 'patch') writeFileSync(join(worktree, 'app.txt'), 'tampered\n');
      if (scenario === 'head') git(cwd, 'commit', '--allow-empty', '-qm', 'advance');
    });
    if (scenario === 'approved') {
      assert.equal(stored(await publication, options, 'cli_apply', 'applied').authorization, 'approved');
      assert.equal(read(join(cwd, 'app.txt')), 'worker\n');
    } else {
      await assert.rejects(publication, (error) => {
        stored(error, options, 'cli_apply', scenario === 'denied' ? 'denied' : 'stale_patch');
        return true;
      });
      assert.equal(read(join(cwd, 'app.txt')), 'base\n');
    }
  });
}

test('three-way conflicts preserve the target index, contents and untracked files', (context) => {
  const options = fixture(context);
  const { cwd, worktree } = options;
  writeFileSync(join(cwd, 'app.txt'), 'main\n');
  git(cwd, 'commit', '-qam', 'main');
  writeFileSync(join(cwd, 'staged'), 'existing');
  git(cwd, 'add', 'staged');
  writeFileSync(join(worktree, 'new file'), 'worker');
  const before = git(cwd, 'status', '--porcelain');
  assert.throws(() => applyShareWorktree(worktree, cwd, { ...options, threeWay: true, includeUntracked: true }), (error) => {
    const receipt = stored(error, options, 'cli_apply', 'conflict_failed');
    assert.deepEqual(receipt.files, ['app.txt', 'new file']);
    assert.equal(receipt.conflict_cleaned, true);
    return true;
  });
  assert.equal(git(cwd, 'status', '--porcelain'), before);
  assert.equal(git(cwd, 'ls-files', '-u'), '');
  assert.equal(read(join(cwd, 'app.txt')), 'main\n');
});

test('three-way apply merges unstaged disjoint edits cleanly without mutating target index', (context) => {
  const options = fixture(context);
  const { cwd, env } = options;
  writeFileSync(join(cwd, 'app.txt'), 'line1\nline2\nline3\nline4\n');
  git(cwd, 'commit', '-qam', 'four lines');
  const wt = ensureShareWorktree(cwd, 'threeway-unstaged', env).worktree_root;
  writeFileSync(join(wt, 'app.txt'), 'line1\nline2\nline3\nline4-worker\n');
  writeFileSync(join(cwd, 'app.txt'), 'line1-local\nline2\nline3\nline4\n');
  writeFileSync(join(cwd, 'staged.txt'), 'staged-only\n');
  git(cwd, 'add', 'staged.txt');

  const check = applyShareWorktree(wt, cwd, { ...options, threeWay: true, checkOnly: true });
  assert.equal(check.ok, true);
  assert.equal(check.three_way, true);

  const applied = applyShareWorktree(wt, cwd, { ...options, threeWay: true });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.three_way, true);
  assert.equal(read(join(cwd, 'app.txt')), 'line1-local\nline2\nline3\nline4-worker\n');
  assert.equal(git(cwd, 'diff', '--cached', '--name-only'), 'staged.txt');
  assert.equal(git(cwd, 'show', ':staged.txt'), 'staged-only');
  assert.equal(git(cwd, 'show', ':app.txt'), 'line1\nline2\nline3\nline4');
});

test('swarm merge queue aborts immediately on rollback_failed without merging subsequent tasks', async (context) => {
  const options = fixture(context);
  const { cwd, sessionsDir, env } = options;
  const wt1 = ensureShareWorktree(cwd, 'rb-fail-1', env).worktree_root;
  const wt2 = ensureShareWorktree(cwd, 'rb-fail-2', env).worktree_root;
  writeFileSync(join(wt1, 'app.txt'), 'task1\n');
  writeFileSync(join(wt2, 'second.txt'), 'task2\n');
  const swarmId = 'sw-rollback-abort';
  await ensureSwarm({ swarmId, cwd, sessionsDir });
  createSwarmTasks(resolveSwarmDbPath(sessionsDir), swarmId, [
    { id: 't1', title: 'Task 1', status: 'review', worktree_path: wt1 },
    { id: 't2', title: 'Task 2', status: 'review', worktree_path: wt2 },
  ]);
  const lockPath = join(cwd, '.git', 'index.lock');
  const lockScript = `require('fs').writeFileSync(${JSON.stringify(lockPath)}, 'lock'); process.exit(3);`;
  const failVerifyCmd = process.platform === 'win32'
    ? `"${process.execPath}" -e "${lockScript.replaceAll('"', '\\"')}"`
    : `'${process.execPath.replaceAll("'", "'\\''")}' -e '${lockScript.replaceAll("'", "'\\''")}'`;
  const result = await runSwarmMergeQueue({
    ...options,
    swarmId,
    verifyCmd: failVerifyCmd,
    postToBoard: false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
  assert.equal(result.abort_reason, 'rollback_failed');
  assert.equal(result.summary.merged, 0);
  assert.equal(result.summary.blocked, 1);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].task_id, 't1');
  assert.equal(result.results[0].rollback_confirmed, false);
  assert.ok(result.results[0].rollback_error);
  assert.equal(stored(result.results[0], options, 'swarm_queue', 'rollback_failed').rollback_confirmed, false);
  assert.throws(() => readFileSync(join(cwd, 'second.txt'), 'utf8'), { code: 'ENOENT' });
});

test('CLI emits the same receipt as SQLite for a real worktree apply', (context) => {
  const options = fixture(context);
  const result = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../bin/gempt.mjs', import.meta.url)),
    'worktree', 'apply', options.worktree, '--json'], { cwd: options.cwd, env: { ...options.env, GEMPT_DISABLE_RUN_INDEX: '1' }, encoding: 'utf8' }));
  assert.equal(stored(result, options, 'cli_apply', 'applied').authorization, 'auto');
});

test('configured destructive policy cannot be lowered by an HTTP caller deleting a file', async (context) => {
  const options = fixture(context);
  const { worktree, cwd, env } = options;
  writeFileSync(env.GEMPT_CONFIG, JSON.stringify({ routing_policy: { approval_policy: 'gate_destructive' } }));
  rmSync(join(worktree, 'app.txt'));
  const handlers = createWorktreeHandlers({ ...options, applyShareWorktree, diffShareWorktree,
    readRun: () => ({ worktree_path: worktree, source_cwd: cwd }) });
  const publication = handlers.apply(runId, { approval_policy: 'auto' });
  await decide(options, 'deny');
  const response = await publication;
  assert.equal(response.status, 403);
  assert.equal(stored(response.body, options, 'http_apply', 'denied').authorization, 'denied');
  assert.equal(read(join(cwd, 'app.txt')), 'base\n');
});

test('failed queue verification restores staged and unstaged contents and records confirmation', async (context) => {
  const options = fixture(context);
  const { cwd, sessionsDir, worktree } = options;
  writeFileSync(join(cwd, 'other.txt'), 'staged');
  git(cwd, 'add', 'other.txt');
  writeFileSync(join(cwd, 'other.txt'), 'unstaged');
  const swarmId = 'sw-rollback';
  await ensureSwarm({ swarmId, cwd, sessionsDir });
  createSwarmTasks(resolveSwarmDbPath(sessionsDir), swarmId, [{ id: 'worker', title: 'Update', status: 'review', worktree_path: worktree }]);
  const result = await runSwarmMergeQueue({ ...options, swarmId, verifyCmd: 'exit 3', postToBoard: false });
  const receipt = stored(result.results[0], options, 'swarm_queue', 'rolled_back');
  assert.equal(receipt.rollback_confirmed, true);
  assert.equal(git(cwd, 'show', ':other.txt'), 'staged');
  assert.equal(read(join(cwd, 'other.txt')), 'unstaged');
  assert.equal(read(join(cwd, 'app.txt')), 'base\n');
});

for (const kind of ['http_apply', 'swarm_queue', 'worktree_race']) {
  test(`${kind} returns a queryable receipt`, async (context) => {
    const options = fixture(context);
    const { sessionsDir, worktree, cwd } = options;
    let result;
    if (kind === 'http_apply') {
      const handlers = createWorktreeHandlers({ ...options, applyShareWorktree, diffShareWorktree,
        readRun: () => ({ worktree_path: worktree, source_cwd: cwd }) });
      result = (await handlers.apply(runId)).body;
    } else if (kind === 'swarm_queue') {
      const swarmId = 'sw-guard';
      await ensureSwarm({ swarmId, cwd, sessionsDir });
      createSwarmTasks(resolveSwarmDbPath(sessionsDir), swarmId, [{ id: 'worker', title: 'Update', status: 'review', worktree_path: worktree }]);
      result = (await runSwarmMergeQueue({ ...options, swarmId, postToBoard: false })).results[0];
    } else {
      const raceId = 'race-guard';
      mkdirSync(racesDirPath(sessionsDir), { recursive: true });
      writeFileSync(raceRecordPath(sessionsDir, raceId), JSON.stringify({ cwd, recommended_winner_id: 'winner',
        candidates: [{ id: 'winner', worktree_path: worktree }] }));
      result = applyRaceWinner({ ...options, raceId });
    }
    assert.equal(stored(result, options, kind, 'applied').authorization, 'auto');
  });
}

for (const failure of [false, true]) {
  test(`workflow merge binds host verification and reports ${failure ? 'rollback failure' : 'success'}`, async (context) => {
    const options = fixture(context);
    const verify = failure ? 'exit 7' : 'echo checked';
    const workflow = executeWorkflowScript({ ...options,
      script: `const coder = harness({ cli: 'codex', workspace: 'share' }); await coder.run('Update');
        return merge(coder, { approval_policy: 'gate_destructive', verify_cmd: '${verify}' });`,
      dispatchRunImpl: async (args) => {
        writeFileSync(join(args.cwd, 'app.txt'), 'workflow\n');
        return { run_id: args.run_id, text: 'updated' };
      },
      worktreeOps: { rollbackWorkspaceCheckpoint() { throw new Error('restore unavailable'); } },
    });
    await decide(options, 'approve_once', (pending) => assert.equal(pending.verify_cmd, verify));
    if (failure) {
      await assert.rejects(workflow, (error) => {
        const receipt = stored(error, options, 'workflow_merge', 'rollback_failed');
        assert.equal(receipt.rollback_confirmed, false);
        assert.equal(receipt.verify_exit_code, 7);
        assert.match(error.message, /rollback failed.*restore unavailable/);
        return true;
      });
    } else {
      const receipt = stored((await workflow).result, options, 'workflow_merge', 'verified');
      assert.match(receipt.verify_output_tail, /checked/);
    }
  });
}
