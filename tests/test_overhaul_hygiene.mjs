import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isPidAlive, isRemoteRun, reapDeadLocalRuns } from '../core/reaper.mjs';
import { createRunJournal } from '../core/runners/journal.mjs';
import { closeOpenCodePool, openCodePoolDiagnostics, opencodeRunner, reapOpenCodePool } from '../core/runners/opencode.mjs';
import { buildStepChildEnv, resolveStepSessionStoreDir, stepcodeRunner } from '../core/runners/stepcode.mjs';
import { ensureSwarm, getWorker, upsertWorker } from '../core/swarm-bus.mjs';
import { waitMonitor } from '../core/wait.mjs';
import { warmPageTelemetry } from '../magpie_plugin/lib/backend.mjs';
import { startServer } from '../magpie_plugin/lib/server.mjs';

function makeTmpDir(t, prefix = 'gempt-hygiene-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMockCli(dir, name, source) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${source}\n`);
  chmodSync(path, 0o755);
  return path;
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

function mockOpenCodeServeScript({ ignoreSigterm = false } = {}) {
  return `
    import { createServer } from 'node:http';
    const args = process.argv.slice(2);
    if (args.includes('--help')) { console.log('--hostname --port'); process.exit(0); }
    ${ignoreSigterm ? "process.on('SIGTERM', () => {});" : ''}
    if (args[0] === 'serve') {
      const port = Number(args[args.indexOf('--port') + 1]);
      const sseClients = new Set();
      const broadcast = (payload) => {
        const chunk = 'data: ' + JSON.stringify({ payload }) + '\\n\\n';
        for (const c of sseClients) c.write(chunk);
      };
      const server = createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1:' + port);
        if (url.pathname === '/global/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ healthy: true }));
        }
        if (url.pathname === '/event') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.flushHeaders();
          sseClients.add(res);
          req.on('close', () => sseClients.delete(res));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/session') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ id: 'oc-hygiene-1' }));
        }
        if (req.method === 'POST' && url.pathname === '/session/oc-hygiene-1/message') {
          broadcast({ type: 'message.part.updated', properties: { sessionID: 'oc-hygiene-1', part: { id: 'p1', type: 'text', text: 'ok' } } });
          broadcast({ type: 'session.idle', properties: { sessionID: 'oc-hygiene-1' } });
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ info: { id: 'm1' }, parts: [{ type: 'text', text: 'ok' }] }));
        }
        res.writeHead(404).end();
      });
      server.listen(port, '127.0.0.1');
    }
  `;
}

// 1. OpenCode Orphan Daemon Leak (P0 #1)
test('OpenCode pool idle watchdog self-reaps orphaned serve daemon and exits cleanly', async (t) => {
  const dir = makeTmpDir(t, 'gempt-oc-watchdog-');
  const poolDir = join(dir, 'pool');
  const env = {
    ...process.env,
    GEMPT_OPENCODE_POOL_DIR: poolDir,
    GEMPT_OPENCODE_POOL_IDLE_MS: '1000',
    GEMPT_OPENCODE_POOL_WATCHDOG: '1',
  };
  t.after(() => closeOpenCodePool({ all: true, env }));

  const cliPath = makeMockCli(dir, 'mock-oc', mockOpenCodeServeScript());
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');

  const res = await opencodeRunner.runTurn({
    cliPath, cwd: dir, runFile, prompt: 'ping', sandbox: 'workspace-write', timeoutSec: 5, env,
  });
  assert.equal(res.text, 'ok');
  const serverPid = res.serverPoolPid;
  assert.ok(isPidAlive(serverPid), 'pooled server should be alive immediately after turn');

  const wdPath = join(poolDir, '.watchdog.json');
  assert.equal(existsSync(wdPath), true, 'singleton pool watchdog should be registered');
  const wdPid = JSON.parse(readFileSync(wdPath, 'utf8')).pid;

  const serverExited = await waitFor(() => !isPidAlive(serverPid), 4500, 50);
  assert.equal(serverExited, true, 'idle watchdog should terminate orphaned opencode serve after TTL');

  const wdExited = await waitFor(() => !isPidAlive(wdPid), 3000, 50);
  assert.equal(wdExited, true, 'watchdog should exit cleanly once pool has zero live servers');
  assert.equal(existsSync(wdPath), false, '.watchdog.json should be unlinked on clean watchdog exit');
  assert.deepEqual(await openCodePoolDiagnostics(env), []);
});

test('OpenCode pool idle watchdog escalates SIGKILL for a SIGTERM-ignoring last server and cleans up pool and watchdog files', async (t) => {
  const dir = makeTmpDir(t, 'gempt-oc-wd-sigkill-');
  const poolDir = join(dir, 'pool');
  const env = {
    ...process.env,
    GEMPT_OPENCODE_POOL_DIR: poolDir,
    GEMPT_OPENCODE_POOL_IDLE_MS: '1000',
    GEMPT_OPENCODE_POOL_WATCHDOG: '1',
  };
  t.after(() => closeOpenCodePool({ all: true, env }));

  const cliPath = makeMockCli(dir, 'mock-oc-stubborn', mockOpenCodeServeScript({ ignoreSigterm: true }));
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');

  const res = await opencodeRunner.runTurn({
    cliPath, cwd: dir, runFile, prompt: 'ping', sandbox: 'workspace-write', timeoutSec: 5, env,
  });
  const serverPid = res.serverPoolPid;
  assert.ok(isPidAlive(serverPid));
  const wdPath = join(poolDir, '.watchdog.json');
  assert.equal(existsSync(wdPath), true);
  const wdPid = JSON.parse(readFileSync(wdPath, 'utf8')).pid;

  const serverExited = await waitFor(() => !isPidAlive(serverPid), 5000, 50);
  assert.equal(serverExited, true, 'watchdog must escalate to SIGKILL for SIGTERM-ignoring last server');

  const wdExited = await waitFor(() => !isPidAlive(wdPid), 3000, 50);
  assert.equal(wdExited, true, 'watchdog must exit after pending SIGKILL + unlink completes');
  assert.equal(existsSync(wdPath), false, '.watchdog.json must be removed');
  assert.deepEqual(readdirSync(poolDir).filter((n) => n.endsWith('.json')), [], 'pool json record must be removed');
});

test('reapDeadLocalRuns reaps expired OpenCode pool servers even before runs directory exists', async (t) => {
  const dir = makeTmpDir(t, 'gempt-oc-missing-runs-');
  const poolDir = join(dir, 'pool');
  const env = {
    ...process.env,
    GEMPT_OPENCODE_POOL_DIR: poolDir,
    GEMPT_OPENCODE_POOL_IDLE_MS: '1000',
    GEMPT_OPENCODE_POOL_WATCHDOG: '0',
  };
  t.after(() => closeOpenCodePool({ all: true, env }));

  const cliPath = makeMockCli(dir, 'mock-oc-early', mockOpenCodeServeScript());
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');
  const res = await opencodeRunner.runTurn({
    cliPath, cwd: dir, runFile, prompt: 'ping', sandbox: 'workspace-write', timeoutSec: 5, env,
  });
  assert.ok(isPidAlive(res.serverPoolPid));

  const reapRes = await reapDeadLocalRuns({
    sessionsDir: join(dir, 'missing-sessions'),
    env,
    nowMs: Date.now() + 600_000,
  });
  assert.equal(reapRes.opencode_servers_reaped, 1);
  assert.equal(isPidAlive(res.serverPoolPid), false);
});

test('reapOpenCodePool respects active leases, reaps idle servers via reapDeadLocalRuns, and closeOpenCodePool escalates SIGKILL', async (t) => {
  const dir = makeTmpDir(t, 'gempt-oc-reap-');
  const poolDir = join(dir, 'pool');
  const sessionsDir = join(dir, 'sessions');
  mkdirSync(join(sessionsDir, 'runs'), { recursive: true });
  const env = {
    ...process.env,
    GEMPT_OPENCODE_POOL_DIR: poolDir,
    GEMPT_OPENCODE_POOL_IDLE_MS: '1000',
    GEMPT_OPENCODE_POOL_WATCHDOG: '0',
  };
  t.after(() => closeOpenCodePool({ all: true, env }));

  const cliPath = makeMockCli(dir, 'mock-oc-sigterm', mockOpenCodeServeScript({ ignoreSigterm: true }));
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');
  const res = await opencodeRunner.runTurn({
    cliPath, cwd: dir, runFile, prompt: 'ping', sandbox: 'workspace-write', timeoutSec: 5, env,
  });
  const serverPid = res.serverPoolPid;
  assert.ok(isPidAlive(serverPid));

  // Simulate an active lease held by current live PID: reapOpenCodePool must NOT kill it even at future nowMs.
  const entries = await openCodePoolDiagnostics(env);
  assert.equal(entries.length, 1);
  const poolJsonName = readdirSync(poolDir).find((name) => name.endsWith('.json') && name !== '.watchdog.json');
  assert.ok(poolJsonName, 'pool metadata file should exist');
  const recordFile = join(poolDir, poolJsonName);
  const origRecord = JSON.parse(readFileSync(recordFile, 'utf8'));
  writeFileSync(recordFile, JSON.stringify({ ...origRecord, lease_pids: [process.pid] }));
  const skipped = await reapOpenCodePool(env, { nowMs: Date.now() + 600_000 });
  assert.equal(skipped.reaped, 0);
  assert.ok(isPidAlive(serverPid), 'server with active lease must not be reaped');

  // Release lease -> reapDeadLocalRuns invokes reapOpenCodePool and kills the SIGTERM-ignoring server via SIGKILL escalation.
  writeFileSync(recordFile, JSON.stringify({ ...origRecord, lease_pids: [] }));
  const reapRes = await reapDeadLocalRuns({ sessionsDir, env, nowMs: Date.now() + 600_000 });
  assert.equal(reapRes.opencode_servers_reaped, 1);
  assert.equal(isPidAlive(serverPid), false, 'SIGTERM-ignoring server must be killed via SIGKILL escalation');
  assert.deepEqual(await openCodePoolDiagnostics(env), []);
});

// 2. Step Runner Shared Sessions & Host Cache Forwarding (P0 #2)
test('Step runner shares session store across runs for multi-turn --resume and forwards host cache env vars', async (t) => {
  const dir = makeTmpDir(t, 'gempt-step-resume-');
  const realHome = join(dir, 'real-home');
  const sessionsDir = join(dir, 'sessions');
  mkdirSync(realHome, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  // Cache env forwarding when unset, preserving explicit overrides.
  const forwarded = buildStepChildEnv({
    env: {},
    stepHome: join(dir, 'step-home'),
    gatewayUrl: 'http://127.0.0.1:3425',
    realHome,
  });
  assert.equal(forwarded.XDG_CACHE_HOME, join(realHome, '.cache'));
  assert.equal(forwarded.UV_CACHE_DIR, join(realHome, '.cache', 'uv'));
  assert.equal(forwarded.PIP_CACHE_DIR, join(realHome, '.cache', 'pip'));
  assert.equal(forwarded.NPM_CONFIG_CACHE, join(realHome, '.npm'));
  assert.equal(forwarded.CUDA_CACHE_PATH, join(realHome, '.nv', 'ComputeCache'));

  const explicit = buildStepChildEnv({
    env: { UV_CACHE_DIR: '/custom/uv', XDG_CACHE_HOME: '/custom/cache' },
    stepHome: join(dir, 'step-home'),
    gatewayUrl: 'http://127.0.0.1:3425',
    realHome,
  });
  assert.equal(explicit.UV_CACHE_DIR, '/custom/uv');
  assert.equal(explicit.XDG_CACHE_HOME, '/custom/cache');
  assert.equal(explicit.PIP_CACHE_DIR, join('/custom/cache', 'pip'));

  // Multi-turn Step runTurn across two separate runDirs finds Turn 1's session file on Turn 2 --resume!
  const cliPath = makeMockCli(dir, 'mock-step', `
    import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('--help')) {
      console.log('--mode json --thinking --resume --session-dir');
      process.exit(0);
    }
    let prompt = '';
    for await (const c of process.stdin) prompt += c;
    const homeSessions = join(process.env.HOME, '.stepcode', 'agent', 'sessions');
    const sessionDirFlag = args.includes('--session-dir') ? args[args.indexOf('--session-dir') + 1] : '';
    const resumeIdx = args.indexOf('--resume');
    if (resumeIdx >= 0) {
      const id = args[resumeIdx + 1];
      const file = join(homeSessions, id + '.jsonl');
      if (!existsSync(file)) {
        console.error('No session found: ' + id);
        process.exit(1);
      }
      const prior = readFileSync(file, 'utf8').trim();
      console.log(JSON.stringify({ type: 'message_end', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'resumed:' + prior + '|dir=' + sessionDirFlag }] } }));
      console.log(JSON.stringify({ type: 'agent_end', messages: [] }));
      process.exit(0);
    }
    mkdirSync(homeSessions, { recursive: true });
    writeFileSync(join(homeSessions, 'uuid-turn-1.jsonl'), 'turn1-memory\\n');
    console.log(JSON.stringify({ type: 'entry_appended', sessionId: 'uuid-turn-1' }));
    console.log(JSON.stringify({ type: 'message_end', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'turn1-ok' }] } }));
    console.log(JSON.stringify({ type: 'agent_end', messages: [] }));
  `);

  const run1Dir = join(sessionsDir, 'runs', '1'.repeat(32));
  const run2Dir = join(sessionsDir, 'runs', '2'.repeat(32));
  mkdirSync(run1Dir, { recursive: true });
  mkdirSync(run2Dir, { recursive: true });
  writeFileSync(join(run1Dir, 'state.json'), '{}');
  writeFileSync(join(run2Dir, 'state.json'), '{}');
  const env = { ...process.env, GEMPT_STEP_FORCE_JSON: '1' };

  const turn1 = await stepcodeRunner.runTurn({
    cliPath, cwd: dir, runFile: join(run1Dir, 'state.json'), runDir: run1Dir, sessionsDir,
    env, gatewayUrl: 'http://127.0.0.1:3425', apiKey: 'k', model: 'step-5', sandbox: 'workspace-write',
    prompt: 'first turn', timeoutSec: 5,
  });
  assert.equal(turn1.text, 'turn1-ok');
  assert.equal(turn1.runnerSessionId, 'uuid-turn-1');

  const expectedShared = resolveStepSessionStoreDir({ sessionsDir });
  assert.equal(lstatSync(join(run1Dir, 'step-home', '.stepcode', 'agent', 'sessions')).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(run1Dir, 'step-home', '.stepcode', 'agent', 'sessions')), expectedShared);

  const turn2 = await stepcodeRunner.runTurn({
    cliPath, cwd: dir, runFile: join(run2Dir, 'state.json'), runDir: run2Dir, sessionsDir,
    env, gatewayUrl: 'http://127.0.0.1:3425', apiKey: 'k', model: 'step-5', sandbox: 'read-only',
    runnerSessionId: turn1.runnerSessionId, prompt: 'second turn', timeoutSec: 5,
  });
  assert.match(turn2.text, /resumed:turn1-memory/);
  assert.ok(turn2.text.includes(`dir=${expectedShared}`), 'should pass --session-dir when supported');
  // Per-run config.toml isolation preserved!
  assert.match(readFileSync(join(run1Dir, 'step-home', '.stepcode', 'config.toml'), 'utf8'), /nonInteractiveApproval = "allow"/);
  assert.match(readFileSync(join(run2Dir, 'step-home', '.stepcode', 'config.toml'), 'utf8'), /nonInteractiveApproval = "deny"/);
});

// 3. Dead-Run Reaper isRemoteRun Fix, Swarm Roster Sync, & Periodic Reaper (P0 #3)
test('isRemoteRun only skips genuine remote/reconcilable turns and reaper syncs dead mid-turn local runs & implicit swarm workers', async (t) => {
  const dir = makeTmpDir(t, 'gempt-reaper-hygiene-');
  const sessionsDir = join(dir, 'sessions');
  const runsDir = join(sessionsDir, 'runs');
  mkdirSync(runsDir, { recursive: true });

  // Unit assertions on isRemoteRun
  assert.equal(isRemoteRun({ cli: 'step', codex_thread_id: 'step-1', turn_id: 'step-turn-1', pid: 999999999 }), false);
  assert.equal(isRemoteRun({ cli: 'claude', thread_id: 'c-1', turn_id: 't-1', pid: 999999999 }), false);
  assert.equal(isRemoteRun({ cli: 'opencode', transport: 'cli', thread_id: 'o-1', turn_id: 't-1' }), false);
  assert.equal(isRemoteRun({
    cli: 'opencode', transport: 'serve', server_url: 'http://127.0.0.1:9',
    runner_session_id: 's1', runner_pid: 999999999,
  }, { isAlive: () => false }), false);
  assert.equal(isRemoteRun({
    cli: 'opencode', transport: 'serve', server_url: 'http://127.0.0.1:9',
    runner_session_id: 's1', runner_pid: process.pid,
  }, { isAlive: (p) => p === process.pid }), true);
  assert.equal(isRemoteRun({
    cli: 'opencode', transport: 'serve', server_url: 'http://remote-oc:4096',
    runner_session_id: 's1',
  }), true);
  assert.equal(isRemoteRun({ cli: 'codex', transport: 'app-server', codex_thread_id: 'th-1', turn_id: 'tu-1' }), true);
  assert.equal(isRemoteRun({ cli: 'codex', transport: 'cli', codex_thread_id: 'th-1', turn_id: 'tu-1' }), false);
  assert.equal(isRemoteRun({ remote: true, pid: 999999999 }), true);
  assert.equal(isRemoteRun({ ssh: true, pid: 999999999 }), true);
  assert.equal(isRemoteRun({ remote_turn_unconfirmed: true, cli: 'step', pid: 999999999 }), true);

  // Set up swarm with:
  // (a) dead mid-turn local Step run belonging to an explicit swarm worker
  // (b) dead mid-turn local Step run belonging to an implicit_swarm_worker (solo-*)
  // (c) orphaned working roster row whose run was already marked failed on disk (e.g. by readRun())
  const swarmId = 'reaper-swarm';
  const orphanSwarmId = 'orphan-solo-swarm';
  await ensureSwarm({ swarmId, cwd: dir, sessionsDir });
  await ensureSwarm({ swarmId: orphanSwarmId, cwd: dir, sessionsDir });

  const deadStepId = 'a'.repeat(32);
  const deadSoloId = 'b'.repeat(32);
  const orphanRunId = 'c'.repeat(32);

  await upsertWorker(swarmId, { name: 'alpha', state: 'working', run_id: deadStepId, session_id: 's-alpha' }, { sessionsDir });
  await upsertWorker(swarmId, { name: 'solo-dead', state: 'working', run_id: deadSoloId, session_id: 's-solo', implicit: true }, { sessionsDir });
  await upsertWorker(orphanSwarmId, { name: 'solo-orphan', state: 'working', run_id: orphanRunId, session_id: 's-beta', implicit: true }, { sessionsDir });

  const writeState = (id, rec) => {
    const d = join(runsDir, id);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'state.json'), JSON.stringify({ run_id: id, ...rec }) + '\n');
  };
  writeState(deadStepId, {
    source: 'magpie_exec', cli: 'step', state: 'running', pid: 999_999_991,
    codex_thread_id: 'step-abc', turn_id: 'step-turn-1',
    swarm_id: swarmId, swarm_agent: 'alpha', session_id: 's-alpha',
  });
  writeState(deadSoloId, {
    source: 'magpie_exec', cli: 'step', state: 'running', pid: 999_999_992,
    codex_thread_id: 'step-def', turn_id: 'step-turn-2',
    swarm_id: swarmId, swarm_agent: 'solo-dead', implicit_swarm_worker: true, session_id: 's-solo',
  });
  writeState(orphanRunId, {
    source: 'magpie_exec', cli: 'step', state: 'failed', error: 'step worker exited without saving its result.',
    swarm_id: orphanSwarmId, swarm_agent: 'solo-orphan', implicit_swarm_worker: true, session_id: 's-beta',
  });

  const res = await reapDeadLocalRuns({ sessionsDir, isAlive: () => false, reapOpenCode: false });
  assert.deepEqual(res.reaped.map((r) => r.run_id).sort(), [deadStepId, deadSoloId]);
  assert.equal(res.orphaned_working_reaped, 1);

  assert.equal((await getWorker(swarmId, 'alpha', { sessionsDir })).state, 'stopped');
  assert.equal((await getWorker(swarmId, 'solo-dead', { sessionsDir })).state, 'stopped');
  assert.equal((await getWorker(orphanSwarmId, 'solo-orphan', { sessionsDir })).state, 'stopped');
});

test('startServer periodic reaper automatically reaps dead runs without /api/state traffic and cancels warmPageTelemetry cleanly on close', async (t) => {
  const dir = makeTmpDir(t, 'gempt-server-reaper-');
  const sessionsDir = join(dir, 'sessions');
  const configPath = join(dir, 'config.json');
  const magpieConfigDir = join(dir, 'magpie');
  mkdirSync(join(sessionsDir, 'runs'), { recursive: true });
  mkdirSync(magpieConfigDir, { recursive: true });
  writeFileSync(configPath, '{}\n');

  const deadId = 'd'.repeat(32);
  const deadDir = join(sessionsDir, 'runs', deadId);
  mkdirSync(deadDir, { recursive: true });
  writeFileSync(join(deadDir, 'state.json'), JSON.stringify({
    run_id: deadId, session_id: 's-dead', source: 'magpie_exec', cli: 'step',
    state: 'running', pid: 999_999_993, codex_thread_id: 'step-x', turn_id: 'step-turn-x',
  }) + '\n');

  const svc = await startServer({
    port: 0, configPath, sessionsDir, magpieConfigDir, manageAppServer: false,
    reaperIntervalMs: 40,
    appServerOptions: { env: { ...process.env, GEMPT_OPENCODE_POOL_DIR: join(dir, 'oc-pool') } },
  });
  try {
    const reaped = await waitFor(() => {
      const rec = JSON.parse(readFileSync(join(deadDir, 'state.json'), 'utf8'));
      return rec.state === 'failed' && rec.error === 'reaped_dead_local_process';
    }, 3000, 30);
    assert.equal(reaped, true, 'periodic reaper should reap dead local run automatically');
  } finally {
    await svc.close();
  }
});

// 4. Flaky Baseline Test Fix: warmPageTelemetry + closeRunStoreCache (P2 #10)
test('warmPageTelemetry cancels cleanly and repeated server open/close/rmSync never races with ENOTEMPTY', async () => {
  for (let i = 0; i < 8; i += 1) {
    const root = mkdtempSync(join(tmpdir(), `gempt-close-race-${i}-`));
    const sessionsDir = join(root, 'sessions');
    const configPath = join(root, 'config.json');
    const magpieConfigDir = join(root, 'magpie');
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(magpieConfigDir, { recursive: true });
    writeFileSync(configPath, '{}\n');

    const handle = warmPageTelemetry({ sessionsDir, configPath, magpieConfigDir });
    await handle.cancel();

    const svc = await startServer({
      port: 0, configPath, sessionsDir, magpieConfigDir, manageAppServer: false, reaperIntervalMs: 0,
    });
    if (i % 2 === 1) await new Promise((r) => setImmediate(r));
    await svc.close();
    // Must not throw ENOTEMPTY on immediate synchronous cleanup!
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  }
});

// 5A. Cross-Runner Journal Stall, Idle Watchdog, & Fresh-Token Guard (P1 #6)
test('createRunJournal enforces idle stall_warning, consecutive failure auto-interrupt, and maxFreshTokens guard', async (t) => {
  const dir = makeTmpDir(t, 'gempt-journal-guards-');

  // (a) Idle watchdog + consecutive failure recovery + RUN_STALLED auto-interrupt
  const runFile1 = join(dir, 'run1.json');
  writeFileSync(runFile1, '{}');
  let guardErr1 = null;
  const j1 = createRunJournal({
    runFile: runFile1, sessionId: 's1', cli: 'step', model: 'step-5', sandbox: 'workspace-write',
    limits: { stall_warning_sec: 1, stall_consecutive_fails: 2, auto_interrupt_consecutive_fails: 3 },
    onGuard: (err) => { guardErr1 = err; },
  });
  t.after(() => j1.dispose());

  const warned = await waitFor(() => /No progress/.test(j1.progress.stall_warning || ''), 2500, 50);
  assert.equal(warned, true, 'idle watchdog should populate progress.stall_warning');
  assert.ok(j1.progress.stall_warning_since, 'stall_warning_since should be recorded');

  j1.recordCommand('c1', 'pytest', 1, 'fail');
  j1.recordCommand('c2', 'pytest', 1, 'fail');
  assert.equal(j1.progress.consecutive_failed_commands, 2);
  assert.match(j1.progress.stall_warning, /2 consecutive failed commands/);

  // Recovery via exit 0 resets streak and clears stall_warning.
  j1.recordCommand('c3', 'pytest', 0, 'ok');
  assert.equal(j1.progress.consecutive_failed_commands, 0);
  assert.equal(j1.progress.stall_warning, null);
  assert.equal(j1.progress.stall_warning_since, null);

  // Recovery via file edit resets streak.
  j1.recordCommand('c4', 'pytest', 1, 'fail');
  j1.recordFiles('f1', ['src/a.js']);
  assert.equal(j1.progress.consecutive_failed_commands, 0);

  // 3 consecutive failures trigger RUN_STALLED auto-interrupt.
  j1.recordCommand('c5', 'pytest', 1, 'fail');
  j1.recordCommand('c6', 'pytest', 1, 'fail');
  j1.recordCommand('c7', 'pytest', 1, 'fail');
  assert.equal(guardErr1?.code, 'RUN_STALLED');
  assert.equal(j1.getGuardError(), guardErr1);

  // (b) maxFreshTokens guard (fresh = input_tokens - cached_input_tokens)
  const runFile2 = join(dir, 'run2.json');
  writeFileSync(runFile2, '{}');
  let guardErr2 = null;
  const j2 = createRunJournal({
    runFile: runFile2, sessionId: 's2', cli: 'opencode', model: 'm', sandbox: 'workspace-write',
    maxFreshTokens: 100,
    onGuard: (err) => { guardErr2 = err; },
  });
  t.after(() => j2.dispose());

  // 200 total input with 150 cached => 50 fresh (< 100): must NOT trigger!
  j2.recordUsage({ input_tokens: 200, cached_input_tokens: 150, output_tokens: 10 }, 'm1');
  assert.equal(guardErr2, null);
  // Another message adds 80 fresh => 130 fresh >= 100: MUST trigger!
  j2.recordUsage({ input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 }, 'm2');
  assert.equal(guardErr2?.code, 'FRESH_TOKEN_BUDGET_EXCEEDED');
  assert.equal(guardErr2?.budget_guard?.triggered, true);
  assert.equal(guardErr2?.budget_guard?.limit_fresh_tokens, 100);
  assert.equal(guardErr2?.budget_guard?.observed_fresh_tokens, 130);
});

// 5B. pi-rpc Startup Timeout Rejects Pending RPC & Falls Back + Step RPC Guard Propagation (P1 #6)
test('pi-rpc startupTimer rejects pending get_state cleanly and falls back to json without hanging', async (t) => {
  const dir = makeTmpDir(t, 'gempt-pirpc-startup-');
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');

  const cliPath = makeMockCli(dir, 'mock-step-hang-rpc', `
    const args = process.argv.slice(2);
    if (args.includes('--help')) { console.log('--mode rpc --mode json'); process.exit(0); }
    if (args.includes('rpc')) {
      // Hang silently without responding to get_state!
      setInterval(() => {}, 10000);
    } else {
      for await (const _ of process.stdin) {}
      console.log(JSON.stringify({ type: 'message_end', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'json-fallback-ok' }] } }));
      console.log(JSON.stringify({ type: 'agent_end', messages: [] }));
    }
  `);

  const started = Date.now();
  const res = await stepcodeRunner.runTurn({
    cliPath, cwd: dir, runFile, runDir: dir, env: process.env,
    gatewayUrl: 'http://127.0.0.1:3425', apiKey: 'k', model: 'step-5',
    prompt: 'hello', timeoutSec: 10, startupTimeoutSec: 0.25,
  });
  const elapsed = Date.now() - started;
  assert.equal(res.text, 'json-fallback-ok');
  assert.equal(res.transport, 'cli');
  assert.ok(elapsed < 4000, `startup timeout should resolve quickly, took ${elapsed}ms`);
});

test('Step RPC enforces maxFreshTokens and consecutive-failure RUN_STALLED guards end-to-end', async (t) => {
  const dir = makeTmpDir(t, 'gempt-step-rpc-guard-');
  const cliPath = makeMockCli(dir, 'mock-step-loop', `
    import { createInterface } from 'node:readline';
    if (process.argv.includes('--help')) { console.log('--mode rpc'); process.exit(0); }
    const rl = createInterface({ input: process.stdin });
    const send = (v) => console.log(JSON.stringify(v));
    rl.on('line', (line) => {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') return send({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 's-loop' } });
      if (cmd.type === 'prompt') {
        send({ id: cmd.id, type: 'response', command: 'prompt', success: true });
        if (cmd.message === 'loop') {
          for (let i = 1; i <= 4; i += 1) {
            send({ type: 'tool_execution_end', toolCallId: 't' + i, toolName: 'bash', args: { command: 'false' }, result: { exitCode: 1, output: 'err' } });
          }
        } else {
          send({ type: 'message_end', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'spending' }], usage: { input: 500, output: 10, cacheRead: 100 } } });
        }
      }
      if (cmd.type === 'abort') {
        send({ id: cmd.id, type: 'response', command: 'abort', success: true });
      }
    });
  `);

  const run1 = join(dir, 'r1');
  mkdirSync(run1);
  writeFileSync(join(run1, 'state.json'), '{}');
  await assert.rejects(
    stepcodeRunner.runTurn({
      cliPath, cwd: dir, runFile: join(run1, 'state.json'), runDir: run1, env: process.env,
      prompt: 'loop', timeoutSec: 5,
      limits: { stall_warning_sec: 300, stall_consecutive_fails: 2, auto_interrupt_consecutive_fails: 3 },
    }),
    (err) => err?.code === 'RUN_STALLED',
  );

  const run2 = join(dir, 'r2');
  mkdirSync(run2);
  writeFileSync(join(run2, 'state.json'), '{}');
  await assert.rejects(
    stepcodeRunner.runTurn({
      cliPath, cwd: dir, runFile: join(run2, 'state.json'), runDir: run2, env: process.env,
      prompt: 'budget', timeoutSec: 5, maxFreshTokens: 300,
    }),
    (err) => err?.code === 'FRESH_TOKEN_BUDGET_EXCEEDED' && err?.budget_guard?.observed_fresh_tokens === 500,
  );
});

// 5C. gempt-wait Two-Stage Wakeup (P1 #6)
test('waitMonitor performs two-stage wakeup: warn at staleSec, stalled at 2*staleSec or persistent stall_warning, and respects disable flag', (t) => {
  const sessionsDir = makeTmpDir(t, 'gempt-wait-2stage-');
  const runId = 'e'.repeat(32);
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));

  // Stage 1: age = 180s (>= 1x staleSec, < 2x staleSec) -> stderr warning only, no stall receipt.
  const monitor = waitMonitor(0, 180, sessionsDir, true);
  const stage1 = monitor.inspect([{
    label: 'worker-a',
    record: { run_id: runId, state: 'running', pid: process.pid, created_at: new Date(Date.now() - 185_000).toISOString() },
  }]);
  assert.equal(stage1.size, 0);
  assert.ok(errors.some((e) => /stale: worker-a/.test(e) && /hard_threshold=360s/.test(e)));

  // Stage 2: age = 365s (>= 2x staleSec) -> actionable stalled receipt!
  const stage2 = monitor.inspect([{
    label: 'worker-a',
    record: { run_id: runId, state: 'running', pid: process.pid, created_at: new Date(Date.now() - 365_000).toISOString() },
  }]);
  assert.equal(stage2.size, 1);
  assert.equal(stage2.get('worker-a').stalled, true);
  assert.equal(stage2.get('worker-a').reason, 'no_progress');
  assert.equal(stage2.get('worker-a').hard_stale_sec, 360);

  // Persistent progress.stall_warning wakes up once persisted >= stallWarningPersistSec.
  const warnMonitor = waitMonitor(0, 180, sessionsDir, true, { stallWarningPersistSec: 30 });
  const freshWarning = warnMonitor.inspect([{
    label: 'worker-b',
    record: {
      run_id: runId, state: 'running', pid: process.pid,
      created_at: new Date().toISOString(),
      progress: { updated_at: new Date().toISOString(), stall_warning: '5 consecutive failed commands', stall_warning_since: new Date().toISOString() },
    },
  }]);
  assert.equal(freshWarning.size, 0, 'brand new stall_warning should not wake up before persist window');

  const persistedWarningMonitor = waitMonitor(0, 180, sessionsDir, true, { stallWarningPersistSec: 30 });
  const persisted = persistedWarningMonitor.inspect([{
    label: 'worker-b',
    record: {
      run_id: runId, state: 'running', pid: process.pid,
      created_at: new Date().toISOString(),
      progress: {
        updated_at: new Date().toISOString(),
        stall_warning: '5 consecutive failed commands',
        stall_warning_since: new Date(Date.now() - 35_000).toISOString(),
      },
    },
  }]);
  assert.equal(persisted.size, 1);
  assert.equal(persisted.get('worker-b').stalled, true);
  assert.equal(persisted.get('worker-b').reason, 'stall_warning');
  assert.equal(persisted.get('worker-b').stall_warning, '5 consecutive failed commands');

  // Explicitly disabling hardStall keeps pure warn-only mode.
  const disabledMonitor = waitMonitor(0, 180, sessionsDir, true, { hardStall: false });
  const noWake = disabledMonitor.inspect([{
    label: 'worker-c',
    record: { run_id: runId, state: 'running', pid: process.pid, created_at: new Date(Date.now() - 900_000).toISOString() },
  }]);
  assert.equal(noWake.size, 0);
});
