import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLI_CHOICES, RUNNER_IDS, getExecutionConfig } from '../core/config.mjs';
import { TOOLS } from '../core/tool-schemas.mjs';
import { controlReason, runDirectory, saveRun, steerRun } from '../core/runs.mjs';
import { getRunner } from '../core/runners/registry.mjs';

test('controlReason accepts any callable runner steer method', () => {
  const record = { state: 'running' };
  const runner = { id: 'custom', capabilities: {}, steer() {} };
  assert.equal(controlReason(record, runner, 'steer'), null);
  runner.capabilities.steer = false;
  assert.equal(controlReason(record, runner, 'steer'), 'unsupported');
  runner.capabilities.steer = true;
  assert.equal(controlReason({ ...record, runtime_capabilities: { steer: false } }, runner, 'steer'), 'unsupported');
  runner.steer = true;
  assert.equal(controlReason(record, runner, 'steer'), 'unsupported');
});

test('steerRun dispatches generically to a registered runner steer method', async (t) => {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'gempt-steer-'));
  t.after(() => rmSync(sessionsDir, { recursive: true, force: true }));
  const runner = getRunner('qoder');
  const originalSteer = runner.steer;
  const originalCapabilities = runner.capabilities;
  const runId = 'b'.repeat(32);
  let received;
  runner.capabilities = { ...originalCapabilities, steer: true };
  runner.steer = async (record, message, options) => {
    received = { record, message, options };
    return { ok: true, run_id: record.run_id };
  };
  t.after(() => {
    if (originalSteer === undefined) delete runner.steer;
    else runner.steer = originalSteer;
    runner.capabilities = originalCapabilities;
  });
  saveRun(join(runDirectory(runId, sessionsDir), 'state.json'), {
    run_id: runId, state: 'running', cli: 'qoder', session_id: 'exec-generic-steer', cwd: sessionsDir,
  });
  assert.deepEqual(await steerRun(runId, 'Keep going.', { sessionsDir }), { ok: true, run_id: runId });
  assert.equal(received.record.cli, 'qoder');
  assert.equal(received.message, 'Keep going.');
  assert.equal(received.options.runDir, runDirectory(runId, sessionsDir));
});

test('step and acp are accepted by CLI validation, MCP schemas, and cli_paths', () => {
  for (const id of ['step', 'acp']) {
    assert.ok(RUNNER_IDS.includes(id));
    assert.ok(CLI_CHOICES.includes(id));
    for (const tool of TOOLS) {
      const schema = tool.inputSchema?.properties?.cli;
      if (schema) assert.ok(schema.enum.includes(id), `${tool.name} cli enum must include ${id}`);
    }
    assert.deepEqual(getExecutionConfig({ execution: { default_cli: id, cli_paths: { [id]: ' /custom/' + id + ' ' } } }), {
      default_cli: id, cli_paths: { [id]: '/custom/' + id },
    });
  }
});
