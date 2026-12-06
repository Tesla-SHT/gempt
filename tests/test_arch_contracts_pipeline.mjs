import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getState, recordFailure, reset } from '../core/runners/circuit-breaker.mjs';
import { TurnInterrupted } from '../core/runners/journal.mjs';
import { resolveRunnerId } from '../core/runners/registry.mjs';
import { runDirectory, saveCompletedRun } from '../core/runs.mjs';
import { executeRunPipeline } from '../core/run-pipeline.mjs';
import { createGemptTools } from '../magpie_plugin/lib/tools.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const testsDir = dirname(fileURLToPath(import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(testsDir, '.arch-pipeline-'));
  const cwd = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  const configDir = join(root, 'config');
  const configPath = join(configDir, 'config.json');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    routing_policy: { work_split: 'balanced' },
    execution: { default_cli: 'step' },
  }));
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_WORKSPACE_ROOT: cwd };
  for (const key of ['GEMPT_RUN_ID', 'GEMPT_SWARM_ID', 'GEMPT_AGENT_NAME', 'GEMPT_WORKER_CONTEXT']) delete env[key];
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  return { root, cwd, sessionsDir, configPath, env };
}

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function fakeCli(directory, name, help) {
  const file = join(directory, process.platform === 'win32' ? `${name}.cmd` : name);
  const script = process.platform === 'win32'
    ? `@echo off\r\nif "%~1"=="--version" (echo ${name}-cli 1.0) else (echo ${help})\r\n`
    : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${name}-cli 1.0; else echo '${help}'; fi\n`;
  writeFileSync(file, script, 'utf8');
  if (process.platform !== 'win32') chmodSync(file, 0o755);
  return file;
}

test('direct tool-schemas import is the complete evolution schema source', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { TOOLS } from './core/tool-schemas.mjs';
    import { VALID_EFFORTS } from './core/config.mjs';
    const tools = Object.fromEntries(TOOLS.map((tool) => [tool.name, tool.inputSchema.properties]));
    for (const name of ['gpt_run', 'gpt_swarm']) {
      assert.equal(tools[name].verify_cmd.type, 'string');
      assert.equal(tools[name].max_verify_retries.type, 'integer');
      assert.equal(tools[name].max_verify_retries.minimum, 0);
      assert.equal(tools[name].max_verify_retries.maximum, 10);
      assert.deepEqual(tools[name].owned_paths.items, { type: 'string' });
    }
    assert.deepEqual(tools.gpt_swarm.depends_on.items, { type: 'string' });
    assert.deepEqual(tools.gpt_swarm.reasoning_effort.enum, VALID_EFFORTS);
    assert.deepEqual(tools.gpt_swarm.effort.enum, VALID_EFFORTS);
    for (const role of ['scout', 'integrator', 'verifier']) assert.ok(tools.gpt_swarm.role.enum.includes(role));
    assert.equal(tools.gpt_ask.verify_cmd, undefined);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoRoot, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('gpt_run dispatch carries quality gates through MCP into persisted run state', async (t) => {
  const f = fixture(t);
  let launched = 0;
  const tools = createGemptTools({
    configPath: f.configPath,
    sessionsDir: f.sessionsDir,
    env: f.env,
    options: { exec: true },
    launchDetachedImpl: async () => {
      launched += 1;
      return { pid: 424242, unref() {} };
    },
  });
  const verifyCmd = `${quote(process.execPath)} -e ${quote('process.exit(0)')}`;
  const ownedPaths = ['core/**/*.mjs', 'tests/test_arch_contracts_pipeline.mjs'];
  const receipt = await tools.run.execute({
    goal: 'Verify quality-gate forwarding',
    cwd: f.cwd,
    access: 'change',
    workspace: 'inherit',
    cli: 'step',
    background: true,
    verify_cmd: verifyCmd,
    max_verify_retries: 7,
    owned_paths: ownedPaths,
  });
  assert.equal(receipt.isError, undefined);
  assert.equal(launched, 1);
  const directory = runDirectory(receipt.run_id, f.sessionsDir);
  const record = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
  const packet = JSON.parse(readFileSync(join(directory, 'worker-packet.json'), 'utf8'));
  for (const value of [record, packet.args]) {
    assert.equal(value.verify_cmd, verifyCmd);
    assert.equal(value.max_verify_retries, 7);
    assert.deepEqual(value.owned_paths, ownedPaths);
  }
});

test('repeated pipeline failures trip auto-mode runner failover', async (t) => {
  const f = fixture(t);
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  fakeCli(bin, 'codex', '--listen --ws-auth --ws-token-file');
  fakeCli(bin, 'claude', 'ok');
  const opts = { includeFallbackDirs: false };
  const env = { PATH: bin };
  reset('codex');
  t.after(() => reset('codex'));
  const route = () => resolveRunnerId({ requested: 'auto', model: 'codex/gpt-test', env, opts });
  assert.equal(route().cli, 'codex');
  for (let index = 0; index < 3; index++) {
    await assert.rejects(executeRunPipeline('codex', async () => {
      throw new Error(`failure-${index}`);
    }), new RegExp(`failure-${index}`));
  }
  assert.equal(getState('codex'), 'open');
  const fallback = route();
  assert.equal(fallback.ok, true);
  assert.equal(fallback.cli, 'claude');
  assert.equal(fallback.reason, 'circuit_breaker_fallback');
});

test('pipeline outcome hooks report success and treat interruption as healthy', async (t) => {
  reset('pi');
  t.after(() => reset('pi'));
  const events = [];
  const result = await executeRunPipeline('pi', async () => 'done', {
    onSuccess(value, receipt) { events.push(['success', value, receipt.state]); },
    onOutcome(receipt) { events.push(['outcome', receipt.state]); },
  });
  assert.equal(result, 'done');
  assert.deepEqual(events, [['success', 'done', 'finished'], ['outcome', 'finished']]);
  const interrupted = new TurnInterrupted('cancelled');
  await assert.rejects(executeRunPipeline('pi', async () => { throw interrupted; }), interrupted);
  assert.equal(getState('pi'), 'closed');
});

test('auto mode refuses to select an open breaker when no healthy CLI exists', (t) => {
  const f = fixture(t);
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  fakeCli(bin, 'codex', '--listen --ws-auth --ws-token-file');
  reset('codex');
  t.after(() => reset('codex'));
  for (let index = 0; index < 3; index++) recordFailure('codex', `failure-${index}`);
  const route = resolveRunnerId({
    requested: 'auto', model: 'codex/gpt-test', env: { PATH: bin }, opts: { includeFallbackDirs: false },
  });
  assert.equal(route.ok, false);
  assert.equal(route.circuit_breaker_open, true);
});

test('completed run persistence records each runner outcome once', (t) => {
  const f = fixture(t);
  reset('qoder');
  t.after(() => reset('qoder'));
  for (let index = 0; index < 3; index++) {
    const runId = (index + 1).toString(16).padStart(32, '0');
    const file = join(runDirectory(runId, f.sessionsDir), 'state.json');
    mkdirSync(dirname(file), { recursive: true });
    const record = {
      run_id: runId,
      session_id: `exec-${index}`,
      cli: 'qoder',
      cwd: f.cwd,
      state: 'failed',
      error: `failure-${index}`,
      progress: {},
    };
    saveCompletedRun(file, record, f.sessionsDir);
    saveCompletedRun(file, record, f.sessionsDir);
  }
  assert.equal(getState('qoder'), 'open');
});
