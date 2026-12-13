import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BOARD_TOOLS, handleBoardMcpTool } from '../core/board-mcp.mjs';
import { formatMergeQueueResult, formatSwarmTasks, stripAnsi } from '../core/cli-format.mjs';
import { handleTool, TOOLS } from '../core/mcp-server.mjs';
import { openDatabaseSync } from '../core/sqlite.mjs';
import { ensureSwarm, openSwarmDb, readBoardMessages, resolveSwarmDbPath, upsertWorker } from '../core/swarm-bus.mjs';
import { runSwarmMergeQueue } from '../core/swarm-merge-queue.mjs';
import {
  claimSwarmTask,
  completeSwarmTask,
  createSwarmTasks,
  detectDependencyCycle,
  getSwarmTask,
  listSwarmTasks,
  pathsOverlap,
  topologicalSortTasks,
  updateSwarmTask,
} from '../core/swarm-tasks.mjs';
import { ensureShareWorktree } from '../core/worktrees.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI_PATH = join(REPO_ROOT, 'bin', 'gempt.mjs');

function git(cwd, ...args) {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout;
}

function makeFixture(t, prefix = 'gempt-tasks-mergeq-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  const sessionsDir = join(root, 'sessions');
  const worktreesDir = join(root, 'worktrees');
  const configPath = join(root, 'config.json');
  const repo = join(root, 'repo');
  for (const dir of [sessionsDir, worktreesDir, repo]) mkdirSync(dir, { recursive: true });

  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test User');
  writeFileSync(join(repo, 'a.txt'), 'alpha-1\nalpha-2\nalpha-3\n');
  writeFileSync(join(repo, 'b.txt'), 'beta-1\nbeta-2\nbeta-3\n');
  writeFileSync(join(repo, 'shared.txt'), 'line1-base\nline2-base\nline3-base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'initial commit');

  const env = {
    ...process.env,
    GEMPT_CONFIG: configPath,
    GEMPT_SESSIONS_DIR: sessionsDir,
    GEMPT_WORKTREES_DIR: worktreesDir,
    NO_COLOR: '1',
  };
  const dbPath = resolveSwarmDbPath(sessionsDir);
  return { root, sessionsDir, worktreesDir, configPath, repo, env, dbPath };
}

test('SQLite task ledger: schema migration, DAG creation, forward refs, and cycle rejection', async (t) => {
  const f = makeFixture(t, 'gempt-tasks-dag-');

  // Seed a legacy v5 swarm.sqlite without swarm_tasks to verify auto-migration.
  const rawDb = openDatabaseSync(f.dbPath);
  rawDb.exec(`
    CREATE TABLE swarms (id TEXT PRIMARY KEY, host_conversation_id TEXT, cwd TEXT, title TEXT,
      goal_title TEXT, goal_line TEXT, threads_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO swarms (id, cwd, title, created_at, updated_at)
      VALUES ('sw-mig', '${f.repo.replaceAll("'", "''")}', 'Legacy Swarm', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    PRAGMA user_version = 5;
  `);
  rawDb.close();

  // Opening via openSwarmDb auto-migrates swarm_tasks cleanly without losing swarms row.
  const migrated = await openSwarmDb(f.sessionsDir);
  const tbl = migrated.get("SELECT name FROM sqlite_master WHERE type='table' AND name='swarm_tasks'");
  assert.equal(tbl?.name, 'swarm_tasks');
  assert.equal(migrated.get('SELECT title FROM swarms WHERE id = ?', 'sw-mig')?.title, 'Legacy Swarm');
  migrated.close();

  // Forward-referenced DAG creation in one atomic batch.
  const created = createSwarmTasks(f.dbPath, 'sw-mig', [
    { id: 't3', title: 'Integrate API', depends_on: ['t1', 't2'], owned_paths: ['core/api.mjs'] },
    { id: 't1', title: 'Build schema', owned_paths: ['core/schema.mjs'] },
    { id: 't2', title: 'Build store', depends_on: ['t1'], owned_paths: ['core/store.mjs'] },
  ]);
  assert.equal(created.ok, true);
  assert.equal(created.created_count, 3);

  const sorted = topologicalSortTasks(created.tasks);
  assert.deepEqual(sorted.map((x) => x.id), ['t1', 't2', 't3']);

  // Cycle detection: self-dependency, 2-node cycle, 3-node cycle, and update-induced cycle.
  assert.throws(
    () => createSwarmTasks(f.dbPath, 'sw-mig', [{ id: 'self-loop', title: 'Self', depends_on: ['self-loop'] }]),
    /cannot depend on itself/i,
  );
  assert.throws(
    () => createSwarmTasks(f.dbPath, 'sw-mig', [
      { id: 'c1', title: 'C1', depends_on: ['c2'] },
      { id: 'c2', title: 'C2', depends_on: ['c1'] },
    ]),
    /Circular task dependency/i,
  );
  // Atomic rollback: neither c1 nor c2 was persisted.
  assert.equal(getSwarmTask(f.dbPath, 'sw-mig', 'c1'), null);
  assert.equal(getSwarmTask(f.dbPath, 'sw-mig', 'c2'), null);

  assert.throws(
    () => createSwarmTasks(f.dbPath, 'sw-mig', [
      { id: 'x1', title: 'X1', depends_on: ['x2'] },
      { id: 'x2', title: 'X2', depends_on: ['x3'] },
      { id: 'x3', title: 'X3', depends_on: ['x1'] },
    ]),
    /Circular task dependency/i,
  );
  assert.throws(
    () => createSwarmTasks(f.dbPath, 'sw-mig', [{ id: 'orphan', title: 'Orphan', depends_on: ['does-not-exist'] }]),
    /unknown task 'does-not-exist'/i,
  );
  assert.throws(
    () => updateSwarmTask(f.dbPath, 'sw-mig', 't1', { depends_on: ['t3'] }),
    /Circular task dependency/i,
  );

  // Direct detectDependencyCycle helper check.
  const cyc = detectDependencyCycle(new Map([['a', ['b']], ['b', ['c']], ['c', ['a']]]));
  assert.ok(Array.isArray(cyc) && cyc.length === 4 && cyc[0] === cyc.at(-1));
});

test('SQLite task ledger: atomic claim prevention, dependency unblocking, and owned_paths overlap warnings/guards', (t) => {
  const f = makeFixture(t, 'gempt-tasks-claim-');

  createSwarmTasks(f.dbPath, 'sw-claim', [
    { id: 'base', title: 'Foundation', owned_paths: ['core/base.mjs', 'core/shared/'] },
    { id: 'overlap', title: 'Sibling touching shared', owned_paths: ['core/shared/helper.mjs'] },
    { id: 'glob-overlap', title: 'Glob touching core', owned_paths: ['core/*.mjs'] },
    { id: 'child', title: 'Dependent feature', depends_on: ['base'], owned_paths: ['core/child.mjs'] },
  ]);

  // Verify initial unblocked/claimable computation.
  const initial = listSwarmTasks(f.dbPath, 'sw-claim', { claimableOnly: true });
  assert.deepEqual(initial.tasks.map((x) => x.id).sort(), ['base', 'glob-overlap', 'overlap']);
  assert.equal(getSwarmTask(f.dbPath, 'sw-claim', 'child').unblocked, false);

  // Reject claiming child while base is still open.
  assert.throws(
    () => claimSwarmTask(f.dbPath, 'sw-claim', 'child', 'worker-c'),
    /blocked by unfinished dependencies: base \(open\)/i,
  );

  // Simulate two separate connections racing to claim 'base' atomically.
  const connA = openDatabaseSync(f.dbPath);
  const connB = openDatabaseSync(f.dbPath);
  t.after(() => { connA.close(); connB.close(); });

  const claimA = claimSwarmTask(f.dbPath, 'sw-claim', 'base', 'worker-a', { db: connA });
  assert.equal(claimA.ok, true);
  assert.equal(claimA.task.status, 'claimed');
  assert.equal(claimA.task.owner, 'worker-a');

  // Second owner attempting to claim 'base' on connB is atomically rejected.
  assert.throws(
    () => claimSwarmTask(f.dbPath, 'sw-claim', 'base', 'worker-b', { db: connB }),
    /already claimed by 'worker-a'/i,
  );

  // Same owner re-claiming is idempotent.
  const reclaimA = claimSwarmTask(f.dbPath, 'sw-claim', 'base', 'worker-a');
  assert.equal(reclaimA.already_claimed_by_owner, true);

  // Path overlap checks (exact, prefix, glob).
  assert.equal(pathsOverlap('core/shared/', 'core/shared/helper.mjs'), true);
  assert.equal(pathsOverlap('core/*.mjs', 'core/base.mjs'), true);
  assert.equal(pathsOverlap('core/a.mjs', 'core/b.mjs'), false);

  // listSwarmTasks computes path_conflicts against active claimed tasks.
  const overlapInfo = getSwarmTask(f.dbPath, 'sw-claim', 'overlap');
  assert.equal(overlapInfo.path_conflicts.length, 1);
  assert.equal(overlapInfo.path_conflicts[0].task_id, 'base');

  // Claiming with strictPaths: true rejects overlapping task.
  assert.throws(
    () => claimSwarmTask(f.dbPath, 'sw-claim', 'overlap', 'worker-b', { strictPaths: true }),
    /owned_paths conflict/i,
  );

  // Claiming with default mode succeeds with explicit warnings + path_conflicts.
  const claimOverlap = claimSwarmTask(f.dbPath, 'sw-claim', 'overlap', 'worker-b');
  assert.equal(claimOverlap.ok, true);
  assert.equal(claimOverlap.path_conflicts.length, 1);
  assert.equal(claimOverlap.warnings.length, 1);
  assert.match(claimOverlap.warnings[0], /core\/shared\/helper\.mjs/);

  // Complete 'base' to 'review': still blocked under default (merged-only), unblocked under allowReviewDeps.
  completeSwarmTask(f.dbPath, 'sw-claim', 'base', { owner: 'worker-a', status: 'review', notes: 'ready for review' });
  assert.throws(
    () => claimSwarmTask(f.dbPath, 'sw-claim', 'child', 'worker-c'),
    /blocked by unfinished dependencies: base \(review\)/i,
  );
  assert.equal(listSwarmTasks(f.dbPath, 'sw-claim', { allowReviewDeps: true }).tasks.find((x) => x.id === 'child').unblocked, true);

  // Complete 'base' to 'merged': child is now newly_unblocked and claimable!
  const mergedBase = completeSwarmTask(f.dbPath, 'sw-claim', 'base', { owner: 'worker-a', status: 'merged' });
  assert.deepEqual(mergedBase.newly_unblocked, ['child']);
  const claimChild = claimSwarmTask(f.dbPath, 'sw-claim', 'child', 'worker-c');
  assert.equal(claimChild.task.status, 'claimed');
  assert.equal(claimChild.task.owner, 'worker-c');
});

test('board_task MCP tool, updated tool-schemas, and gpt_swarm tasks/merge_queue MCP dispatch', async (t) => {
  const f = makeFixture(t, 'gempt-tasks-mcp-');

  // Verify BOARD_TOOLS exposes board_task.
  const boardTaskTool = BOARD_TOOLS.find((tool) => tool.name === 'board_task');
  assert.ok(boardTaskTool, 'BOARD_TOOLS must expose board_task');
  assert.deepEqual(boardTaskTool.inputSchema.properties.action.enum, ['list', 'create', 'claim', 'update', 'complete']);

  // Verify TOOLS exposes mode/models on gpt_ask and tasks/merge_queue on gpt_swarm.
  const gptAsk = TOOLS.find((tool) => tool.name === 'gpt_ask');
  assert.deepEqual(gptAsk.inputSchema.properties.mode.enum, ['consult', 'consensus', 'challenge', 'codereview']);
  assert.deepEqual(gptAsk.inputSchema.properties.models, { type: 'array', items: { type: 'string' } });
  const gptSwarm = TOOLS.find((tool) => tool.name === 'gpt_swarm');
  assert.ok(gptSwarm.inputSchema.properties.action.enum.includes('tasks'));
  assert.ok(gptSwarm.inputSchema.properties.action.enum.includes('merge_queue'));

  await ensureSwarm({ swarmId: 'sw-mcp', cwd: f.repo, sessionsDir: f.sessionsDir });
  await upsertWorker('sw-mcp', {
    name: 'worker-1',
    role: 'worker',
    state: 'working',
    run_id: 'run1234567890abcdef1234567890ab',
    worktree_path: '/tmp/wt-worker-1',
  }, { sessionsDir: f.sessionsDir });
  await upsertWorker('sw-mcp', { name: 'narrator', role: 'narrator', state: 'working' }, { sessionsDir: f.sessionsDir });

  // board_task create -> list -> claim -> update -> complete.
  const created = JSON.parse((await handleBoardMcpTool('board_task', {
    action: 'create',
    tasks: [{ id: 'mcp-1', title: 'Wire MCP task', owned_paths: ['core/board-mcp.mjs'] }],
  }, f.env, { swarmId: 'sw-mcp', agentName: 'coordinator', sessionsDir: f.sessionsDir })).content[0].text);
  assert.equal(created.created_count, 1);

  // Narrator can list but cannot claim/create.
  const narratorList = JSON.parse((await handleBoardMcpTool('board_task', { action: 'list' }, f.env, {
    swarmId: 'sw-mcp', agentName: 'narrator', sessionsDir: f.sessionsDir,
  })).content[0].text);
  assert.equal(narratorList.tasks.length, 1);
  await assert.rejects(
    handleBoardMcpTool('board_task', { action: 'claim', task_id: 'mcp-1' }, f.env, {
      swarmId: 'sw-mcp', agentName: 'narrator', sessionsDir: f.sessionsDir,
    }),
    /Narrator is read-only/i,
  );

  const claimed = JSON.parse((await handleBoardMcpTool('board_task', {
    action: 'claim', task_id: 'mcp-1',
  }, f.env, { swarmId: 'sw-mcp', agentName: 'worker-1', runId: 'run1234567890abcdef1234567890ab', sessionsDir: f.sessionsDir })).content[0].text);
  assert.equal(claimed.task.owner, 'worker-1');
  assert.equal(claimed.task.status, 'claimed');

  const updated = JSON.parse((await handleBoardMcpTool('board_task', {
    action: 'update', task_id: 'mcp-1', notes: 'halfway done',
  }, f.env, { swarmId: 'sw-mcp', agentName: 'worker-1', sessionsDir: f.sessionsDir })).content[0].text);
  assert.equal(updated.task.notes, 'halfway done');

  const completed = JSON.parse((await handleBoardMcpTool('board_task', {
    action: 'complete', task_id: 'mcp-1', status: 'review', notes: 'all green',
  }, f.env, { swarmId: 'sw-mcp', agentName: 'worker-1', runId: 'run1234567890abcdef1234567890ab', sessionsDir: f.sessionsDir })).content[0].text);
  assert.equal(completed.task.status, 'review');
  assert.equal(completed.task.worktree_run_id, 'run1234567890abcdef1234567890ab');
  assert.equal(completed.task.worktree_path, '/tmp/wt-worker-1');

  // gpt_swarm(action="tasks", op="list") via handleTool.
  const mcpList = JSON.parse((await handleTool('gpt_swarm', {
    action: 'tasks', op: 'list', swarm_id: 'sw-mcp', cwd: f.repo,
  }, f.env)).content[0].text);
  assert.equal(mcpList.summary.review, 1);
  assert.equal(mcpList.tasks[0].id, 'mcp-1');
});

test('runSwarmMergeQueue E2E: clean sequential DAG merge with dry-run, verify_cmd, and board posts', async (t) => {
  const f = makeFixture(t, 'gempt-mergeq-clean-');
  await ensureSwarm({ swarmId: 'sw-clean', cwd: f.repo, sessionsDir: f.sessionsDir });

  const wt1 = ensureShareWorktree(f.repo, 'sess-t1', f.env);
  const wt2 = ensureShareWorktree(f.repo, 'sess-t2', f.env);

  // Worker 1 edits a.txt and creates a new untracked file new_from_t1.txt.
  writeFileSync(join(wt1.worktree_root, 'a.txt'), 'alpha-1\nalpha-2-from-t1\nalpha-3\n');
  writeFileSync(join(wt1.worktree_root, 'new_from_t1.txt'), 'created by t1\n');

  // Worker 2 edits b.txt (depends on t1).
  writeFileSync(join(wt2.worktree_root, 'b.txt'), 'beta-1\nbeta-2-from-t2\nbeta-3\n');

  // Insert t2 BEFORE t1 to prove topological sorting orders t1 -> t2.
  createSwarmTasks(f.dbPath, 'sw-clean', [
    {
      id: 't2',
      title: 'Update beta module',
      status: 'review',
      owner: 'worker-b',
      depends_on: ['t1'],
      worktree_path: wt2.worktree_root,
      verify_cmd: 'node -e "const fs = require(\'node:fs\'); if (!fs.existsSync(\'new_from_t1.txt\') || !fs.readFileSync(\'b.txt\',\'utf8\').includes(\'from-t2\')) process.exit(1)"',
    },
    {
      id: 't1',
      title: 'Update alpha module',
      status: 'review',
      owner: 'worker-a',
      worktree_path: wt1.worktree_root,
    },
  ]);

  // 1. Dry-run checks topological order without mutating repo, DB, or board.
  const dry = await runSwarmMergeQueue({
    dbPath: f.dbPath,
    swarmId: 'sw-clean',
    cwd: f.repo,
    dryRun: true,
    threeWay: true,
    postToBoard: true,
    env: f.env,
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.dry_run, true);
  assert.deepEqual(dry.order, ['t1', 't2']);
  assert.equal(dry.summary.dry_run_ok, 2);
  assert.equal(existsSync(join(f.repo, 'new_from_t1.txt')), false);
  assert.equal(getSwarmTask(f.dbPath, 'sw-clean', 't1').status, 'review');
  assert.equal((await readBoardMessages('sw-clean', { sessionsDir: f.sessionsDir })).length, 0);

  // 2. Real merge queue applies t1 then t2, runs t2's verify_cmd seeing t1's merged file, marks merged, posts to board.
  const res = await runSwarmMergeQueue({
    dbPath: f.dbPath,
    swarmId: 'sw-clean',
    cwd: f.repo,
    dryRun: false,
    threeWay: true,
    verifyCmd: 'node -e "process.exit(0)"',
    postToBoard: true,
    env: f.env,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.order, ['t1', 't2']);
  assert.equal(res.summary.merged, 2);
  assert.equal(res.summary.blocked, 0);

  assert.match(readFileSync(join(f.repo, 'a.txt'), 'utf8'), /alpha-2-from-t1/);
  assert.equal(readFileSync(join(f.repo, 'new_from_t1.txt'), 'utf8'), 'created by t1\n');
  assert.match(readFileSync(join(f.repo, 'b.txt'), 'utf8'), /beta-2-from-t2/);

  assert.equal(getSwarmTask(f.dbPath, 'sw-clean', 't1').status, 'merged');
  assert.equal(getSwarmTask(f.dbPath, 'sw-clean', 't2').status, 'merged');

  const msgs = await readBoardMessages('sw-clean', { sessionsDir: f.sessionsDir });
  assert.equal(msgs.length, 2);
  assert.match(msgs[0].text, /^\[merged\] #t1 /);
  assert.match(msgs[1].text, /^\[merged\] #t2 /);
});

test('runSwarmMergeQueue E2E: conflict rollback preserves prior merge, marks blocked, posts @owner [rebase], skips downstream', async (t) => {
  const f = makeFixture(t, 'gempt-mergeq-conflict-');
  await ensureSwarm({ swarmId: 'sw-conflict', cwd: f.repo, sessionsDir: f.sessionsDir });

  const wt1 = ensureShareWorktree(f.repo, 'sess-c1', f.env);
  const wt2 = ensureShareWorktree(f.repo, 'sess-c2', f.env);
  const wt3 = ensureShareWorktree(f.repo, 'sess-c3', f.env);

  // t1 modifies line 1 of shared.txt cleanly.
  writeFileSync(join(wt1.worktree_root, 'shared.txt'), 'line1-from-t1\nline2-base\nline3-base\n');

  // t2 conflicts on line 1 of shared.txt AND creates poison.txt which must be rolled back.
  writeFileSync(join(wt2.worktree_root, 'shared.txt'), 'line1-conflicting-t2\nline2-base\nline3-base\n');
  writeFileSync(join(wt2.worktree_root, 'poison.txt'), 'must not land on main\n');

  // t3 depends on t2 and edits b.txt; must be skipped once t2 blocks.
  writeFileSync(join(wt3.worktree_root, 'b.txt'), 'beta-1-from-t3\nbeta-2\nbeta-3\n');

  createSwarmTasks(f.dbPath, 'sw-conflict', [
    { id: 'c1', title: 'Land shared v1', status: 'review', owner: 'worker-a', worktree_path: wt1.worktree_root },
    { id: 'c2', title: 'Conflicting shared v2', status: 'review', owner: 'worker-b', worktree_path: wt2.worktree_root },
    { id: 'c3', title: 'Downstream of c2', status: 'review', owner: 'worker-c', depends_on: ['c2'], worktree_path: wt3.worktree_root },
  ]);

  const res = await runSwarmMergeQueue({
    dbPath: f.dbPath,
    swarmId: 'sw-conflict',
    cwd: f.repo,
    threeWay: true,
    postToBoard: true,
    env: f.env,
  });

  assert.equal(res.ok, false);
  assert.equal(res.summary.merged, 1);
  assert.equal(res.summary.blocked, 1);
  assert.equal(res.summary.skipped, 1);

  // c1 changes preserved; c2 conflict & poison.txt cleanly rolled back; c3 untouched.
  const sharedNow = readFileSync(join(f.repo, 'shared.txt'), 'utf8');
  assert.equal(sharedNow, 'line1-from-t1\nline2-base\nline3-base\n');
  assert.equal(existsSync(join(f.repo, 'poison.txt')), false);
  assert.equal(readFileSync(join(f.repo, 'b.txt'), 'utf8'), 'beta-1\nbeta-2\nbeta-3\n');

  // Git index has zero unmerged conflict entries.
  const unmerged = git(f.repo, 'diff', '--name-only', '--diff-filter=U').trim();
  assert.equal(unmerged, '');

  assert.equal(getSwarmTask(f.dbPath, 'sw-conflict', 'c1').status, 'merged');
  const blockedTask = getSwarmTask(f.dbPath, 'sw-conflict', 'c2');
  assert.equal(blockedTask.status, 'blocked');
  assert.match(blockedTask.notes, /conflict/i);
  assert.equal(getSwarmTask(f.dbPath, 'sw-conflict', 'c3').status, 'review');

  const msgs = await readBoardMessages('sw-conflict', { sessionsDir: f.sessionsDir });
  const rebaseMsg = msgs.find((m) => m.text.includes('[rebase]'));
  assert.ok(rebaseMsg, 'Expected @owner [rebase] message on swarm-bus');
  assert.match(rebaseMsg.text, /^@worker-b \[rebase\] Task c2 failed merge\/verify:/);
  assert.ok(rebaseMsg.mentions.includes('worker-b'));
});

test('runSwarmMergeQueue E2E: verify_cmd failure rolls back applied files cleanly and posts @owner [rebase]', async (t) => {
  const f = makeFixture(t, 'gempt-mergeq-verify-fail-');
  await ensureSwarm({ swarmId: 'sw-vfail', cwd: f.repo, sessionsDir: f.sessionsDir });

  const wt1 = ensureShareWorktree(f.repo, 'sess-v1', f.env);
  const wt2 = ensureShareWorktree(f.repo, 'sess-v2', f.env);

  writeFileSync(join(wt1.worktree_root, 'a.txt'), 'alpha-good\nalpha-2\nalpha-3\n');
  writeFileSync(join(wt2.worktree_root, 'b.txt'), 'beta-broken\nbeta-2\nbeta-3\n');
  writeFileSync(join(wt2.worktree_root, 'broken_artifact.txt'), 'should be deleted on rollback\n');

  createSwarmTasks(f.dbPath, 'sw-vfail', [
    { id: 'v1', title: 'Good change', status: 'review', owner: 'alice', worktree_path: wt1.worktree_root },
    {
      id: 'v2',
      title: 'Failing verify change',
      status: 'review',
      owner: 'bob',
      worktree_path: wt2.worktree_root,
      verify_cmd: 'node -e "console.error(\'unit test assertion failed\'); process.exit(2)"',
    },
  ]);

  const res = await runSwarmMergeQueue({
    dbPath: f.dbPath,
    swarmId: 'sw-vfail',
    cwd: f.repo,
    threeWay: true,
    postToBoard: true,
    env: f.env,
  });

  assert.equal(res.ok, false);
  assert.equal(res.summary.merged, 1);
  assert.equal(res.summary.blocked, 1);
  const v2Res = res.results.find((r) => r.task_id === 'v2');
  assert.equal(v2Res.failure_stage, 'verify');
  assert.equal(v2Res.rolled_back, true);

  // v1 remains applied; v2's modified b.txt and newly created broken_artifact.txt are completely rolled back!
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'alpha-good\nalpha-2\nalpha-3\n');
  assert.equal(readFileSync(join(f.repo, 'b.txt'), 'utf8'), 'beta-1\nbeta-2\nbeta-3\n');
  assert.equal(existsSync(join(f.repo, 'broken_artifact.txt')), false);

  assert.equal(getSwarmTask(f.dbPath, 'sw-vfail', 'v1').status, 'merged');
  assert.equal(getSwarmTask(f.dbPath, 'sw-vfail', 'v2').status, 'blocked');

  const msgs = await readBoardMessages('sw-vfail', { sessionsDir: f.sessionsDir });
  const rebaseMsg = msgs.find((m) => m.text.includes('[rebase]'));
  assert.ok(rebaseMsg);
  assert.match(rebaseMsg.text, /^@bob \[rebase\] Task v2 failed merge\/verify:.*unit test assertion failed/);
});

test('CLI integration: gempt swarm tasks, gempt swarm merge-queue, gempt board task, and human table formatters', async (t) => {
  const f = makeFixture(t, 'gempt-tasks-cli-');
  const runCli = (args, { expectStatus = 0 } = {}) => {
    const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
      cwd: f.repo,
      env: f.env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(res.status, expectStatus, `CLI failed (${res.status}): ${res.stderr}\n${res.stdout}`);
    return res;
  };

  // Create tasks via CLI --create JSON + --json.
  const createOut = JSON.parse(runCli([
    'swarm', 'tasks', 'sw-cli-tasks',
    '--create', JSON.stringify([
      { id: 'cli-1', title: 'CLI task one', owned_paths: ['a.txt'] },
      { id: 'cli-2', title: 'CLI task two', depends_on: ['cli-1'], owned_paths: ['b.txt'] },
    ]),
    '--json',
  ]).stdout);
  assert.equal(createOut.created_count, 2);

  // Claim via CLI with --human to verify human-readable table rendering.
  const claimHuman = runCli([
    'swarm', 'tasks', 'sw-cli-tasks', '--claim', 'cli-1', '--owner', 'dev-a', '--human',
  ]).stdout;
  assert.match(stripAnsi(claimHuman), /Swarm Tasks\s+sw-cli-tasks/);
  assert.match(stripAnsi(claimHuman), /cli-1/);
  assert.match(stripAnsi(claimHuman), /@dev-a/);

  // Attach a real share worktree and complete cli-1 to review via CLI.
  const wt = ensureShareWorktree(f.repo, 'sess-cli-1', f.env);
  writeFileSync(join(wt.worktree_root, 'a.txt'), 'alpha-cli-merged\nalpha-2\nalpha-3\n');

  const completeJson = JSON.parse(runCli([
    'swarm', 'tasks', 'sw-cli-tasks',
    '--complete', 'cli-1', '--owner', 'dev-a', '--status', 'review',
    '--worktree-path', wt.worktree_root, '--json',
  ]).stdout);
  assert.equal(completeJson.task.status, 'review');

  // Run gempt board task list to verify board CLI parity with BOARD_TOOLS.
  const boardTaskOut = JSON.parse(runCli([
    'board', 'task', 'list', '--swarm', 'sw-cli-tasks', '--json',
  ]).stdout);
  assert.equal(boardTaskOut.tasks.length, 2);

  // Dry-run merge-queue via CLI (--json).
  const mqDry = JSON.parse(runCli([
    'swarm', 'merge-queue', 'sw-cli-tasks', '--cwd', f.repo, '--dry-run', '--json',
  ]).stdout);
  assert.equal(mqDry.ok, true);
  assert.equal(mqDry.summary.dry_run_ok, 1);

  // Real merge-queue via CLI (--human + --verify).
  const mqHuman = runCli([
    'swarm', 'merge-queue', 'sw-cli-tasks', '--cwd', f.repo, '--verify', 'node -e "process.exit(0)"', '--human',
  ]).stdout;
  assert.match(stripAnsi(mqHuman), /Swarm Merge Queue\s+sw-cli-tasks/);
  assert.match(stripAnsi(mqHuman), /cli-1/);
  assert.match(stripAnsi(mqHuman), /merged/);
  assert.match(readFileSync(join(f.repo, 'a.txt'), 'utf8'), /alpha-cli-merged/);

  // Direct formatter sanity checks.
  const formattedTasks = stripAnsi(formatSwarmTasks(boardTaskOut, { color: false }));
  assert.match(formattedTasks, /CLI task one/);
  const formattedMq = stripAnsi(formatMergeQueueResult(mqDry, { color: false }));
  assert.match(formattedMq, /dry-run/);
});
