import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultEffortForRole, handleSwarmAction, onWorkerTurnFinished } from '../core/swarm-engine.mjs';
import { getWorker, ensureSwarm, openSwarmDb, upsertWorker } from '../core/swarm-bus.mjs';
import { runDirectory, saveRun } from '../core/runs.mjs';
import { filterStaleSystemAttention, waitForBoard } from '../core/wait.mjs';
import { createGemptTools } from '../magpie_plugin/lib/tools.mjs';

const testsDir = dirname(fileURLToPath(import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(testsDir, '.tmp-evolution-'));
  const cwd = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config.json');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_WORKSPACE_ROOT: cwd };
  for (const key of ['GEMPT_RUN_ID', 'GEMPT_SWARM_ID', 'GEMPT_AGENT_NAME', 'GEMPT_WORKER_CONTEXT']) delete env[key];
  const dispatched = [];
  const runs = new Map();
  const options = {
    cwd,
    sessionsDir,
    configPath,
    env,
    dispatchRunImpl: async (args) => {
      const run = {
        run_id: args.run_id,
        session_id: args.session_id || `session-${args.swarm_agent}`,
        state: 'queued',
        cwd: args.cwd,
        model: args.model || 'codex/gpt-5',
      };
      dispatched.push({ args, run });
      runs.set(run.run_id, run);
      return run;
    },
    readRunImpl: (runId) => runs.get(runId) || null,
  };
  return { root, cwd, sessionsDir, configPath, env, dispatched, runs, options };
}

async function finish(fixtureData, swarmId, worker, outcome = { state: 'finished' }) {
  const run = fixtureData.runs.get(worker.run_id);
  if (run) run.state = outcome.state;
  return onWorkerTurnFinished({
    swarmId,
    swarmAgent: worker.name,
    runId: worker.run_id,
    sessionId: worker.session_id,
    startedAt: new Date().toISOString(),
    outcome,
    result: outcome.state === 'finished' ? { text: 'done', session_id: worker.session_id } : undefined,
    error: outcome.state === 'finished' ? undefined : 'dependency exploded',
    ...fixtureData.options,
  });
}

test('defaultEffortForRole maps evolution roles without overriding normal worker effort', () => {
  assert.equal(defaultEffortForRole('scout'), 'low');
  assert.equal(defaultEffortForRole('narrator'), 'low');
  assert.equal(defaultEffortForRole('integrator'), 'medium');
  for (const role of ['worker', 'verifier', 'monitor', undefined, null, 'unknown']) {
    assert.equal(defaultEffortForRole(role), undefined);
  }
});

test('swarm add applies role effort defaults and preserves explicit effort', async (t) => {
  const f = fixture(t);
  const swarmId = 'effort';
  const add = (name, role, extra = {}) => handleSwarmAction({
    action: 'add', swarm_id: swarmId, cwd: f.cwd, name, role, brief: 'work', ...extra,
  }, f.options);

  const scout = await add('scout', 'scout');
  assert.equal(f.dispatched.at(-1).args.reasoning_effort, 'low');
  await finish(f, swarmId, scout.workers[0]);

  const integrator = await add('integrator', 'integrator', { reasoning_effort: 'high' });
  assert.equal(f.dispatched.at(-1).args.reasoning_effort, 'high');
  await finish(f, swarmId, integrator.workers[0]);

  const verifier = await add('verifier', 'verifier');
  assert.equal(Object.hasOwn(f.dispatched.at(-1).args, 'reasoning_effort'), false);
  await finish(f, swarmId, verifier.workers[0]);
});

test('depends_on holds workers and dispatches them in DAG order', async (t) => {
  const f = fixture(t);
  const swarmId = 'dag';
  const add = (name, dependsOn) => handleSwarmAction({
    action: 'add', swarm_id: swarmId, cwd: f.cwd, name, brief: `build ${name}`, depends_on: dependsOn,
  }, f.options);

  const scout = await add('scout', []);
  const integrator = await add('integrator', [scout.workers[0].run_id]);
  const verifier = await add('verifier', ['integrator']);
  assert.deepEqual(f.dispatched.map(({ args }) => args.swarm_agent), ['scout']);
  for (const name of ['integrator', 'verifier']) {
    const worker = await getWorker(swarmId, name, { sessionsDir: f.sessionsDir });
    assert.equal(worker.state, 'waiting');
    assert.match(worker.parked_on, /^board_deps:/);
    const meta = JSON.parse(worker.parked_on.slice('board_deps:'.length));
    assert.deepEqual(meta.depends_on, name === 'integrator' ? [scout.workers[0].run_id] : ['integrator']);
    assert.equal(worker.blocked_on_deps, undefined);
  }

  await finish(f, swarmId, scout.workers[0]);
  assert.deepEqual(f.dispatched.map(({ args }) => args.swarm_agent), ['scout', 'integrator']);
  assert.equal((await getWorker(swarmId, 'verifier', { sessionsDir: f.sessionsDir })).state, 'waiting');

  await finish(f, swarmId, integrator.workers[0]);
  assert.deepEqual(f.dispatched.map(({ args }) => args.swarm_agent), ['scout', 'integrator', 'verifier']);
  assert.equal((await getWorker(swarmId, 'verifier', { sessionsDir: f.sessionsDir })).state, 'working');
});

test('depends_on rejects cycles before creating workers', async (t) => {
  const f = fixture(t);
  await assert.rejects(handleSwarmAction({
    action: 'add', swarm_id: 'cycle', cwd: f.cwd, name: 'loop', brief: 'loop', depends_on: ['loop'],
  }, f.options), /dependency cycle/i);
  assert.equal(f.dispatched.length, 0);
  assert.equal(await getWorker('cycle', 'loop', { sessionsDir: f.sessionsDir }), null);
});

test('dependency failure cancels blocked workers transitively', async (t) => {
  const f = fixture(t);
  const swarmId = 'failure';
  const add = (name, dependsOn) => handleSwarmAction({
    action: 'add', swarm_id: swarmId, cwd: f.cwd, name, brief: `build ${name}`, depends_on: dependsOn,
  }, f.options);
  const root = await add('root', []);
  await add('child', ['root']);
  await add('grandchild', ['child']);

  await finish(f, swarmId, root.workers[0], { state: 'failed' });
  assert.equal(f.dispatched.length, 1);
  const child = await getWorker(swarmId, 'child', { sessionsDir: f.sessionsDir });
  const grandchild = await getWorker(swarmId, 'grandchild', { sessionsDir: f.sessionsDir });
  assert.equal(child.state, 'failed');
  assert.match(child.error, /root/i);
  assert.equal(grandchild.state, 'failed');
  assert.match(grandchild.error, /child/i);
});

test('Magpie tool schemas expose evolution routing parameters', () => {
  const tools = createGemptTools();
  for (const key of ['run', 'swarm']) {
    const properties = tools[key].args.properties;
    assert.equal(properties.verify_cmd.type, 'string');
    assert.equal(properties.max_verify_retries.type, 'integer');
    assert.deepEqual(properties.owned_paths.items, { type: 'string' });
  }
  assert.deepEqual(tools.swarm.args.properties.depends_on.items, { type: 'string' });
  assert.ok(tools.swarm.args.properties.role.enum.includes('scout'));
  assert.ok(tools.swarm.args.properties.role.enum.includes('integrator'));
  assert.ok(tools.swarm.args.properties.role.enum.includes('verifier'));
});

test('waitForBoard ignores system_attention errors older than the active run watermark', async (t) => {
  const f = fixture(t);
  const swarmId = 'wait-watermark';
  await ensureSwarm({ swarmId, cwd: f.cwd, sessionsDir: f.sessionsDir });
  const oldRun = '1'.repeat(32);
  const activeRun = '2'.repeat(32);
  const oldTime = '2026-01-01T00:00:00.000Z';
  const activeTime = '2026-01-01T01:00:00.000Z';
  const oldFile = join(runDirectory(oldRun, f.sessionsDir), 'state.json');
  const activeFile = join(runDirectory(activeRun, f.sessionsDir), 'state.json');
  mkdirSync(dirname(oldFile), { recursive: true });
  mkdirSync(dirname(activeFile), { recursive: true });
  saveRun(oldFile, { run_id: oldRun, swarm_id: swarmId, swarm_agent: 'old', state: 'failed', started_at: oldTime, finished_at: oldTime, error: 'old failure' });
  saveRun(activeFile, { run_id: activeRun, swarm_id: swarmId, swarm_agent: 'active', state: 'running', started_at: activeTime, created_at: activeTime, pid: process.pid });
  await upsertWorker(swarmId, { name: 'old', run_id: oldRun, state: 'stopped', error: 'old failure' }, { sessionsDir: f.sessionsDir });
  await upsertWorker(swarmId, { name: 'active', run_id: activeRun, state: 'working' }, { sessionsDir: f.sessionsDir });
  const db = await openSwarmDb(f.sessionsDir);
  try {
    db.run('UPDATE roster SET updated_at = ? WHERE swarm_id = ? AND name = ?', oldTime, swarmId, 'old');
  } finally {
    db.close();
  }

  const snapshot = await waitForBoard(swarmId, { sessionsDir: f.sessionsDir, timeoutMs: 0 });
  assert.equal(snapshot.system_attention.some(({ kind, agent }) => kind === 'error' && agent === 'old'), false);
});

test('filterStaleSystemAttention honors the --since board timestamp and keeps fresh errors', () => {
  const roster = [{ name: 'old', state: 'stopped', error: 'stale', updated_at: '2026-01-01T00:00:00.000Z' }];
  const attention = [{ kind: 'error', agent: 'old', text: 'stale' }];
  const messages = [{ seq: 4, created_at: '2025-12-31T23:59:59.000Z' }, { seq: 5, created_at: '2026-01-01T00:00:01.000Z' }];
  assert.deepEqual(filterStaleSystemAttention(attention, { roster, messages, since: 4 }), attention);
  assert.deepEqual(filterStaleSystemAttention(attention, { roster, messages, since: 5 }), []);
  const boardErrors = [{ kind: 'error', seq: 4, text: 'stale board error' }];
  assert.deepEqual(filterStaleSystemAttention(boardErrors, { messages, since: 5 }), []);
  const fresh = [{ kind: 'error', agent: 'old', text: 'fresh', created_at: '2026-01-01T00:00:02.000Z' }];
  assert.deepEqual(filterStaleSystemAttention(fresh, { roster, messages, since: 5 }), fresh);
});
