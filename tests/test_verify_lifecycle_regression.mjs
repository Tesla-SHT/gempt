import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createWorkspaceCheckpoint, diffWorkspaceCheckpoint } from '../core/checkpoints.mjs';
import { runSummary } from '../core/live-service.mjs';
import { reapDeadLocalRuns } from '../core/reaper.mjs';
import {
  ACTIVE_STATES,
  applyTerminal,
  compactRunReceipt,
  controlReason,
  enforceRecoveredQualityGates,
  normalizeTerminalRecord,
} from '../core/runs-io.mjs';
import {
  finalizeQualityGates,
  finalizeQualityGatesAsync,
  hasQualityGates,
  runVerificationCommand,
  sanitizeVerifyEnv,
} from '../core/runs-gates.mjs';
import { reconcileRunState, saveCompletedRun, saveRun } from '../core/runs.mjs';
import { canonicalizeTouchedPath, checkOwnedPaths, dedupeTouchedPaths } from '../core/worktrees.mjs';
import { isRetryableRunState, isTerminalRunState } from '../mcp_app/live-filters.js';

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const nodeCommand = (script) => `${quote(process.execPath)} -e ${quote(script)}`;

function git(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function initRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-verify-reg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(join(repo, 'base.txt'), 'v1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return { root, repo };
}

test('reconcileRunState measures queued startup grace from queued_at and settles verify_status on timeout', () => {
  const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const justNow = new Date().toISOString();
  const freshRepair = {
    source: 'magpie_exec',
    run_id: 'a'.repeat(32),
    state: 'queued',
    created_at: fifteenMinAgo,
    queued_at: justNow,
    verify_status: 'retrying',
  };
  reconcileRunState(freshRepair);
  assert.equal(freshRepair.state, 'queued');
  assert.equal(freshRepair.verify_status, 'retrying');

  const staleRepair = {
    source: 'magpie_exec',
    run_id: 'b'.repeat(32),
    state: 'queued',
    created_at: fifteenMinAgo,
    queued_at: new Date(Date.now() - 61_000).toISOString(),
    verify_status: 'retrying',
    pending_approval: { id: 'appr-1' },
  };
  reconcileRunState(staleRepair);
  assert.equal(staleRepair.state, 'failed');
  assert.match(staleRepair.error, /timed out after 60s/);
  assert.equal(staleRepair.verify_status, 'failed');
  assert.equal(staleRepair.pending_approval, null);
  assert.ok(staleRepair.finished_at);
});

test('finalizeQualityGates propagates child repair cause and settles verify_status on failure and interruption', (t) => {
  const { repo } = initRepo(t);
  const base = {
    run_id: 'c'.repeat(32),
    session_id: 'exec-c',
    cwd: repo,
    state: 'finished',
    verify_cmd: nodeCommand('console.error("pytest plugin boom"); process.exit(3)'),
    max_verify_retries: 1,
    progress: { phase: 'finished' },
  };

  const failed = finalizeQualityGates(structuredClone(base), {
    retryTurn() {
      const err = new Error('Execution worker startup timed out after 60s.');
      err.childError = 'Execution worker startup timed out after 60s.';
      throw err;
    },
  });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.verify_status, 'failed');
  assert.equal(failed.quality_gates_complete, true);
  assert.equal(failed.failure_stage, 'verification_repair');
  assert.equal(failed.repair_error, 'Execution worker startup timed out after 60s.');
  assert.match(failed.error, /Execution worker startup timed out after 60s/);
  assert.equal(failed.verification.exit_code, 3);
  assert.match(failed.verification.output, /pytest plugin boom/);

  const interrupted = finalizeQualityGates(structuredClone(base), {
    retryTurn() {
      const err = new Error('User cancelled repair turn.');
      err.code = 'TURN_INTERRUPTED';
      throw err;
    },
  });
  assert.equal(interrupted.state, 'interrupted');
  assert.equal(interrupted.verify_status, 'cancelled');
  assert.match(interrupted.error, /User cancelled repair turn/);
});

test('old runs keep their dispatch packet through two real repair workers and report the second child failure', (t) => {
  const { root, repo } = initRepo(t);
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config', 'config.json');
  mkdirSync(join(root, 'config'));
  const cli = join(root, 'claude');
  const runId = '7'.repeat(32);
  const sessionId = 'exec-repair-regression';
  const directory = join(sessionsDir, 'runs', runId);
  const file = join(directory, 'state.json');
  const packet = join(directory, 'worker-packet.json');
  const log = join(root, 'attempts.jsonl');
  const checkLog = join(root, 'checks.jsonl');
  mkdirSync(directory, { recursive: true });
  writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--help')) {
  console.log('--effort --output-format --input-format --include-partial-messages --resume');
  process.exit(0);
}
for await (const line of createInterface({ input: process.stdin })) {
  const state = JSON.parse(readFileSync(${JSON.stringify(file)}, 'utf8'));
  const original = JSON.parse(readFileSync(${JSON.stringify(packet)}, 'utf8'));
  appendFileSync(${JSON.stringify(log)}, JSON.stringify([state.verify_attempts, state.state, state.created_at, state.queued_at, original.args.goal]) + '\\n');
  const failed = state.verify_attempts === 2;
  if (!failed) appendFileSync(${JSON.stringify(join(repo, 'base.txt'))}, 'repair-' + state.verify_attempts + '\\n');
  console.log(JSON.stringify({ type: 'result', subtype: failed ? 'error_during_execution' : 'success',
    result: failed ? 'second repair failed in child' : 'retry again', is_error: failed, session_id: 'native-77' }));
  process.exit(0);
}
`, { mode: 0o755 });
  writeFileSync(configPath, JSON.stringify({
    version: 1, magpie: { base_url: 'http://127.0.0.1:3425' }, codex: { default_sandbox: 'workspace-write' },
    execution: { default_cli: 'claude', cli_paths: { claude: cli } },
    routing_policy: { default_tier: 'sonnet', work_split: 'balanced' },
    tiers: { sonnet: { consult_model: 'claude/sonnet', exec_model: 'claude/sonnet', reasoning_effort: 'medium' } },
  }));
  writeFileSync(join(sessionsDir, `${sessionId}.json`), JSON.stringify({
    session_id: sessionId, mode: 'exec', cli: 'claude', model: 'claude/sonnet', tier: 'sonnet',
    sandbox: 'workspace-write', cwd: repo, native_session_id: 'native-77', runner_session_id: 'native-77',
    runtime_capabilities: { resume: true }, turns: [{ role: 'user', content: 'fix' }, { role: 'assistant', content: 'done' }],
  }));
  const record = {
    source: 'magpie_exec', run_id: runId, session_id: sessionId, cwd: repo, state: 'finished', cli: 'claude',
    created_at: new Date(Date.now() - 600_000).toISOString(), execution_timeout_sec: 30,
    verify_cmd: nodeCommand(`const fs = require('fs'); const state = JSON.parse(fs.readFileSync(${JSON.stringify(file)}));
      fs.appendFileSync(${JSON.stringify(checkLog)}, JSON.stringify([state.state, state.progress?.phase, state.pid]) + '\\n'); process.exit(7)`),
    max_verify_retries: 2,
  };
  const original = JSON.stringify({ file, record, args: { goal: 'fix', cwd: repo, cli: 'claude' },
    host: { configPath, sessionsDir, options: { exec: true } } });
  writeFileSync(file, JSON.stringify(record));
  writeFileSync(packet, original);
  const started = Date.now();
  const result = finalizeQualityGates(record, { file, env: { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir } });
  assert.match(result.error || '', /second repair failed in child/);
  assert.match(result.repair_error, /second repair failed in child/);
  assert.equal(result.state, 'failed');
  assert.equal(result.failure_stage, 'verification_repair');
  assert.equal(result.verify_attempts, 2);
  const checks = readFileSync(checkLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(checks.length, 2);
  assert.deepEqual(checks[1], ['running', 'verifying', process.pid]);
  const attempts = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(attempts.map(([attempt]) => attempt), [1, 2]);
  for (const [attempt, state, created, queued, goal] of attempts) {
    assert.equal(state, 'running');
    assert.equal(created, record.created_at);
    assert.ok(Date.parse(queued) >= started, `attempt ${attempt} needs a fresh queue timestamp`);
    assert.equal(goal, 'fix');
    assert.equal(existsSync(join(directory, `worker-packet-retry-${attempt}.json`)), false);
  }
  assert.equal(readFileSync(packet, 'utf8'), original);
  saveCompletedRun(file, result, sessionsDir);
  assert.equal(existsSync(packet), false);
});

test('finalizeQualityGatesAsync supports multiple consecutive repairs without premature finished state and merges touched files', async (t) => {
  const { repo } = initRepo(t);
  const counterFile = join(repo, 'attempts.txt');
  writeFileSync(counterFile, '0');
  const record = {
    run_id: 'd'.repeat(32),
    session_id: 'exec-d',
    cwd: repo,
    state: 'finished',
    verify_cmd: nodeCommand(`const fs=require('fs'); const n=Number(fs.readFileSync(${JSON.stringify(counterFile)},'utf8')); process.exit(n >= 2 ? 0 : 1)`),
    max_verify_retries: 2,
    touched_files: [join(repo, 'turn1.py'), 'turn1.py'],
    progress: { phase: 'running', touched_files: ['turn1.py'] },
  };
  const observedPhases = [];
  let retries = 0;
  const result = await finalizeQualityGatesAsync(record, {
    onProgress(cur, phase) {
      observedPhases.push(`${phase}:${cur.verify_status}`);
    },
    async retryTurn(cur) {
      retries += 1;
      writeFileSync(counterFile, String(retries));
      return {
        ...cur,
        state: 'finished',
        touched_files: [`turn${retries + 1}.py`],
      };
    },
  });
  assert.equal(retries, 2);
  assert.equal(result.state, 'finished');
  assert.equal(result.verify_status, 'passed');
  assert.equal(result.verify_attempts, 3);
  assert.deepEqual(result.touched_files, ['turn1.py', 'turn2.py', 'turn3.py']);
  assert.ok(observedPhases.includes('verifying:running'));
  assert.ok(observedPhases.includes('retrying:retrying'));
});

test('canonical path deduplication eliminates abs/rel duplicates in compact receipts and checkpoint diff catches python-written files', (t) => {
  const { repo } = initRepo(t);
  // Pre-existing dirty file should NOT appear in checkpoint diff
  writeFileSync(join(repo, 'preexisting.txt'), 'dirty-before-turn\n');
  const cp = createWorkspaceCheckpoint(repo);
  assert.equal(cp.ok, true);

  mkdirSync(join(repo, 'pkg'), { recursive: true });
  writeFileSync(join(repo, 'pkg', 'a.py'), 'x = 1\n');
  writeFileSync(join(repo, 'pkg', 'b_python_written.py'), 'y = 2\nz = 3\n');

  const diff = diffWorkspaceCheckpoint(repo, cp.oid, { includePatch: false });
  assert.equal(diff.ok, true);
  assert.equal(diff.diff, '');
  const paths = diff.files.map((f) => f.path).sort();
  assert.deepEqual(paths, ['pkg/a.py', 'pkg/b_python_written.py']);
  const pyEntry = diff.files.find((f) => f.path === 'pkg/b_python_written.py');
  assert.equal(pyEntry.added, 2);
  assert.equal(pyEntry.removed, 0);

  assert.equal(canonicalizeTouchedPath(join(repo, 'pkg', 'a.py'), { cwd: repo }), 'pkg/a.py');
  assert.deepEqual(dedupeTouchedPaths([join(repo, 'pkg', 'a.py'), './pkg/a.py', 'pkg/a.py'], { cwd: repo }), ['pkg/a.py']);

  const receipt = compactRunReceipt({
    run_id: 'e'.repeat(32),
    session_id: 'exec-e',
    cwd: repo,
    state: 'failed',
    verify_status: 'failed',
    verify_attempts: 1,
    error_reason: 'verify_failed',
    failure_stage: 'verification_repair',
    error: 'Verification repair turn failed: boom',
    verification: { status: 'failed', command: 'pytest', exit_code: 3, output: 'ModuleNotFoundError: lark' },
    touched_files: [join(repo, 'pkg', 'a.py'), 'pkg/a.py', join(repo, 'pkg', 'b_python_written.py')],
    progress: { touched_files: [join(repo, 'pkg', 'a.py'), 'pkg/a.py'] },
  });
  assert.equal(receipt.files_total, 2);
  assert.deepEqual(receipt.touched_files, ['pkg/a.py', 'pkg/b_python_written.py']);
  assert.equal(receipt.verify_status, 'failed');
  assert.equal(receipt.verify_attempts, 1);
  assert.equal(receipt.error_reason, 'verify_failed');
  assert.equal(receipt.failure_stage, 'verification_repair');
  assert.equal(receipt.verification.exit_code, 3);
  assert.match(receipt.verification.output_tail, /ModuleNotFoundError/);
});

test('checkOwnedPaths detects committed violations against baseRef without double-dash bug', (t) => {
  const { repo } = initRepo(t);
  mkdirSync(join(repo, 'allowed'), { recursive: true });
  mkdirSync(join(repo, 'forbidden'), { recursive: true });
  writeFileSync(join(repo, 'allowed', 'ok.js'), 'export const ok = 1;\n');
  writeFileSync(join(repo, 'forbidden', 'bad.js'), 'export const bad = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'worker commit');

  const res = checkOwnedPaths(repo, ['allowed/**'], 'HEAD~1');
  assert.equal(res.ok, false);
  assert.deepEqual(res.violations, ['forbidden/bad.js']);
  git(repo, 'mv', 'forbidden/bad.js', 'allowed/moved.js');
  git(repo, 'commit', '-qm', 'rename outside file');
  assert.deepEqual(checkOwnedPaths(repo, ['allowed/**'], 'HEAD~1').violations, ['forbidden/bad.js']);
  const nested = join(repo, 'allowed');
  assert.deepEqual(checkOwnedPaths(nested, ['allowed/**'], {
    workspaceMode: 'inherit', touchedFiles: ['./nested/../ok.js', join(nested, 'ok.js'), '../base.txt'],
  }).violations, ['base.txt']);
  assert.deepEqual(checkOwnedPaths(repo, ['allowed/**'], {
    workspaceMode: 'inherit', touchedFiles: ['allowed/../base.txt'],
  }).violations, ['base.txt']);
});

test('sanitizeVerifyEnv strips foreign PYTHONPATH for isolated PEP 405 virtualenvs while preserving repo paths and system Python', (t) => {
  const { root, repo } = initRepo(t);
  const venvRoot = join(root, '.venv');
  const venvBin = join(venvRoot, 'bin');
  mkdirSync(venvBin, { recursive: true });
  writeFileSync(join(venvRoot, 'pyvenv.cfg'), 'home = /usr/bin\ninclude-system-site-packages = false\n');
  const fakePy = join(venvBin, 'python');
  writeFileSync(fakePy, '#!/bin/sh\necho "PP=${PYTHONPATH:-}"\n');
  chmodSync(fakePy, 0o755);

  const repoLocal = join(repo, 'src');
  mkdirSync(repoLocal, { recursive: true });
  const rosPath = '/opt/ros/humble/lib/python3.10/site-packages';
  const env = {
    ...process.env,
    PYTHONPATH: [rosPath, repoLocal].join(delimiter),
    PYTHONHOME: '/opt/foreign-python',
  };

  const sanitized = sanitizeVerifyEnv(`${fakePy} -m pytest`, repo, env);
  assert.equal(sanitized.env.PYTHONPATH, repoLocal);
  assert.equal(sanitized.env.PYTHONHOME, undefined);
  assert.deepEqual(sanitized.diagnostics.stripped_pythonpath, [rosPath]);
  assert.equal(sanitized.diagnostics.stripped_pythonhome, true);
  const linkedPy = join(venvBin, 'python3');
  symlinkSync(process.execPath, linkedPy);
  assert.equal(sanitizeVerifyEnv(`${linkedPy} -m pytest`, repo, env).env.PYTHONPATH, repoLocal);

  // Explicit inline PYTHONPATH in command is respected
  const explicit = sanitizeVerifyEnv(`PYTHONPATH=/custom ${fakePy} -m pytest`, repo, env);
  assert.equal(explicit.env.PYTHONPATH, env.PYTHONPATH);

  // System Python without venv keeps host PYTHONPATH intact
  const sysPy = sanitizeVerifyEnv('python3 -m pytest', repo, env);
  assert.equal(sysPy.env.PYTHONPATH, env.PYTHONPATH);
  assert.equal(sysPy.diagnostics, null);
  const activated = { ...env, VIRTUAL_ENV: venvRoot };
  assert.equal(sanitizeVerifyEnv('pytest', repo, activated).env.PYTHONPATH, repoLocal);
  assert.equal(sanitizeVerifyEnv('/usr/bin/python3 -V', repo, activated).env.PYTHONPATH, env.PYTHONPATH);
  assert.equal(sanitizeVerifyEnv('npm test', repo, activated).env.PYTHONPATH, env.PYTHONPATH);

  // Live execution through runVerificationCommand strips foreign ROS path
  const check = runVerificationCommand({ cwd: repo, verify_cmd: fakePy }, { env: { ...process.env, PYTHONPATH: rosPath } });
  assert.equal(check.ok, true);
  assert.match(check.output, /^PP=\s*$/m);
  assert.deepEqual(check.env_diagnostics.stripped_pythonpath, [rosPath]);
});

test('recovered runs with incomplete quality gates cannot become finished, and waiting_approval / reaper / summary stay consistent', async (t) => {
  const { root, repo } = initRepo(t);
  const recovered = {
    run_id: 'f'.repeat(32),
    cwd: repo,
    state: 'running',
    verify_cmd: 'pytest',
    verify_status: 'running',
    progress: {},
  };
  applyTerminal(recovered, { id: 't1', status: 'completed', text: 'done' });
  enforceRecoveredQualityGates(recovered, hasQualityGates);
  assert.equal(recovered.state, 'failed');
  assert.equal(recovered.error_reason, 'verify_incomplete');
  assert.equal(recovered.verify_status, 'failed');

  assert.equal(ACTIVE_STATES.has('waiting_approval'), true);
  assert.equal(controlReason({ state: 'waiting_approval', cli: 'codex' }, { interrupt() {}, capabilities: { interrupt: true } }, 'interrupt'), null);

  const approvalRun = {
    source: 'magpie_exec',
    run_id: '1'.repeat(32),
    state: 'waiting_approval',
    pid: process.pid,
    deadline: Math.floor(Date.now() / 1000) - 300,
    pending_approval: { id: 'ap-1' },
  };
  reconcileRunState(approvalRun);
  assert.equal(approvalRun.state, 'waiting_approval');

  // Reaper preserves existing error and settles verify_status + pending_approval
  const sessionsDir = join(root, 'sessions');
  const runId = '2'.repeat(32);
  const runDir = join(sessionsDir, 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  saveRun(join(runDir, 'state.json'), {
    run_id: runId,
    session_id: 'exec-reap',
    cwd: repo,
    state: 'waiting_approval',
    pid: 999999,
    verify_status: 'retrying',
    pending_approval: { id: 'ap-stale' },
    error: 'Original failure context',
    created_at: new Date().toISOString(),
    progress: { phase: 'waiting_approval' },
  }, { sessionsDir });
  const reaped = await reapDeadLocalRuns({
    sessionsDir,
    isAlive: () => false,
    reapOpenCode: false,
  });
  assert.equal(reaped.reaped.length, 1);
  assert.equal(reaped.reaped[0].state, 'failed');
  assert.equal(reaped.reaped[0].verify_status, 'failed');
  assert.equal(reaped.reaped[0].pending_approval, null);
  assert.equal(reaped.reaped[0].error, 'Original failure context');

  const summary = runSummary(reaped.reaped[0]);
  assert.equal(summary.verify_status, 'failed');
  assert.equal(summary.pending_approval, null);

  assert.equal(isTerminalRunState('timed_out'), true);
  assert.equal(isRetryableRunState('timed_out'), true);
  assert.equal(isRetryableRunState('stopped'), true);

  // applyTerminal preserves existing detailed error when turn.error is absent
  const failedWithDetail = { state: 'running', error: 'Detailed root cause', progress: {} };
  applyTerminal(failedWithDetail, { id: 't2', status: 'failed' });
  assert.equal(failedWithDetail.error, 'Detailed root cause');

  // normalizeTerminalRecord clears stale failure fields on finished
  const normalized = normalizeTerminalRecord({
    state: 'finished',
    error: 'stale',
    error_reason: 'verify_failed',
    verify_status: 'passed',
    pending_approval: { id: 'old' },
  });
  assert.equal(normalized.error, undefined);
  assert.equal(normalized.error_reason, undefined);
  assert.equal(normalized.pending_approval, null);
});
