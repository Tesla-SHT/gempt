import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inferVerifyCommand, finalizeQualityGates, hasQualityGates } from '../core/runs-gates.mjs';
import { resolveGptTarget } from '../magpie_plugin/lib/tools/targeting.mjs';
import {
  ensureSwarm, upsertWorker, listRoster, reapStaleWaitingRoster,
} from '../core/swarm-bus.mjs';
import { onWorkerTurnFinished } from '../core/swarm-engine.mjs';
import { pruneStaleConversationBindings, writeConfigAtomic } from '../core/config.mjs';

test('#8: resolveGptTarget allows tier=chore for read-only inspect and rejects it for change', async () => {
  const runtime = {
    baseUrl: 'http://127.0.0.1:3425',
    apiKey: '',
    cfg: {
      routing_policy: { default_tier: 'sonnet', auto_effort: true },
      utility: { model: 'westlake-a/deepseek-flash', reasoning_effort: 'low', api_mode: 'chat' },
    },
  };
  const inspectRes = await resolveGptTarget(
    runtime,
    { tier: 'chore', access: 'inspect', goal: 'List config keys' },
    null,
    { allowChore: true },
  );
  assert.equal(inspectRes.resolved.tier, 'chore');
  assert.equal(inspectRes.resolved.model, 'westlake-a/deepseek-flash');
  assert.equal(inspectRes.effectiveRoute.tier, 'chore');

  await assert.rejects(
    resolveGptTarget(runtime, { tier: 'chore', access: 'change', goal: 'Edit file' }, null, { allowChore: false }),
    /Invalid tier 'chore'/i,
  );
});

test('#8: inferVerifyCommand detects common repo runners and verify_cmd=auto skips cleanly when none exist', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-pp8-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Empty repo -> null -> verify_cmd='auto' marks skipped_no_runner without failing
  const emptyDir = join(dir, 'empty');
  mkdirSync(emptyDir);
  assert.equal(inferVerifyCommand(emptyDir), null);
  const recEmpty = { run_id: 'b'.repeat(32), cwd: emptyDir, state: 'finished', verify_cmd: 'auto' };
  assert.equal(hasQualityGates(recEmpty), true);
  const doneEmpty = finalizeQualityGates(recEmpty, { file: join(emptyDir, 'state.json') });
  assert.equal(doneEmpty.state, 'finished');
  assert.equal(doneEmpty.verify_status, 'skipped_no_runner');

  // Node package with real test script
  const nodeDir = join(dir, 'node-repo');
  mkdirSync(nodeDir);
  writeFileSync(join(nodeDir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } }));
  assert.equal(inferVerifyCommand(nodeDir), 'npm test');
  const recNode = { run_id: 'c'.repeat(32), cwd: nodeDir, state: 'finished', verify_cmd: 'auto', max_verify_retries: 0 };
  const doneNode = finalizeQualityGates(recNode, { file: join(nodeDir, 'state.json') });
  assert.equal(doneNode.state, 'finished');
  assert.equal(doneNode.verify_status, 'passed');

  // Node placeholder test script ignored
  const placeholderDir = join(dir, 'placeholder');
  mkdirSync(placeholderDir);
  writeFileSync(join(placeholderDir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
  assert.equal(inferVerifyCommand(placeholderDir), null);

  // Pytest & Rust & Go detection
  const pyDir = join(dir, 'py');
  mkdirSync(pyDir);
  writeFileSync(join(pyDir, 'pytest.ini'), '[pytest]\n');
  assert.equal(inferVerifyCommand(pyDir), 'pytest');

  const rsDir = join(dir, 'rs');
  mkdirSync(rsDir);
  writeFileSync(join(rsDir, 'Cargo.toml'), '[package]\nname="x"\n');
  assert.equal(inferVerifyCommand(rsDir), 'cargo test');

  const goDir = join(dir, 'go');
  mkdirSync(goDir);
  writeFileSync(join(goDir, 'go.mod'), 'module example.com/x\n');
  assert.equal(inferVerifyCommand(goDir), 'go test ./...');
});

test('#9: onWorkerTurnFinished synthesizes structured kind=done post and reapStaleWaitingRoster stops idle waiting members', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-pp9-swarm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const swarmId = 'swarm-pp9-test';
  await ensureSwarm({ swarmId, sessionsDir: dir, hostConversationId: 'host-1', cwd: dir });
  await upsertWorker(swarmId, {
    name: 'worker-a', run_id: 'd'.repeat(32), session_id: 'exec-w1', state: 'working', added_by: 'coordinator',
  }, { sessionsDir: dir });

  const fin = await onWorkerTurnFinished({
    swarmId,
    swarmAgent: 'worker-a',
    runId: 'd'.repeat(32),
    sessionId: 'exec-w1',
    startedAt: new Date(Date.now() - 5000).toISOString(),
    outcome: {
      state: 'finished',
      verify_status: 'passed',
      progress: { touched_files: ['a.mjs', 'b.mjs'] },
    },
    result: { text: 'Implemented feature cleanly.' },
    sessionsDir: dir,
  });
  assert.equal(fin.state, 'waiting');
  assert.ok(fin.auto_post);
  assert.equal(fin.auto_post.kind, 'done');
  assert.equal(fin.auto_post.meta.auto_summary, true);
  assert.equal(fin.auto_post.meta.verify_status, 'passed');
  assert.equal(fin.auto_post.meta.touched_files, 2);
  assert.match(fin.auto_post.text, /\[done\].*verify=passed.*files=2/);

  // Advance clock by 48 hours and verify reapStaleWaitingRoster stops idle waiting worker
  const reaped = await reapStaleWaitingRoster({ sessionsDir: dir, nowMs: Date.now() + 48 * 60 * 60 * 1000 });
  assert.equal(reaped.count, 1);
  assert.equal(reaped.reaped[0].name, 'worker-a');
  const roster = await listRoster(swarmId, { sessionsDir: dir });
  assert.equal(roster.find((w) => w.name === 'worker-a')?.state, 'stopped');
});

test('#10: resolveGptTarget returns effectiveRoute provenance and writeConfigAtomic prunes stale conversation_bindings', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-pp10-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const runtime = {
    baseUrl: 'http://127.0.0.1:3425',
    apiKey: '',
    cfg: {
      routing_policy: {
        default_tier: 'sonnet',
        auto_effort: true,
        pairings: { neon: 'codex/gpt-6.3-astra' },
      },
      scope_meta: { profile: null, has_overrides: false },
    },
  };
  const autoRes = await resolveGptTarget(
    runtime,
    { gemini_family: 'neon', access: 'inspect', goal: 'Check files' },
    null,
  );
  assert.deepEqual(autoRes.effectiveRoute, {
    model: 'codex/gpt-6.3-astra',
    effort: 'medium',
    tier: 'paired:neon',
    source: 'auto_effort',
  });

  const explicitRes = await resolveGptTarget(
    runtime,
    { model: 'codex/gpt-6.2-sol', reasoning_effort: 'low', goal: 'Quick check' },
    null,
  );
  assert.equal(explicitRes.effectiveRoute.source, 'explicit_model');
  assert.equal(explicitRes.effectiveRoute.model, 'codex/gpt-6.2-sol');

  // Binding pruning: old timestamped entries pruned, recent and untimestamped kept
  const now = Date.now();
  const oldIso = new Date(now - 20 * 24 * 60 * 60 * 1000).toISOString();
  const freshIso = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
  const cfg = {
    version: 1,
    conversation_bindings: {
      stale_conv: { overrides: { routing_policy: { work_split: 'delegate' } }, updated_at: oldIso },
      fresh_conv: { overrides: { routing_policy: { work_split: 'balanced' } }, updated_at: freshIso },
      pinned_no_ts: { profile: 'research' },
    },
  };
  const pruned = pruneStaleConversationBindings(cfg, { nowMs: now });
  assert.deepEqual(pruned.pruned, ['stale_conv']);
  assert.equal(pruned.remaining, 2);
  assert.equal(pruned.next.conversation_bindings.stale_conv, undefined);
  assert.ok(pruned.next.conversation_bindings.fresh_conv);
  assert.ok(pruned.next.conversation_bindings.pinned_no_ts);

  // Also verified through writeConfigAtomic
  const cfgPath = join(dir, 'config.json');
  const writeRes = writeConfigAtomic(cfgPath, cfg);
  assert.equal(writeRes.ok, true);
  const written = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.equal(written.conversation_bindings.stale_conv, undefined);
  assert.ok(written.conversation_bindings.fresh_conv);
  assert.ok(written.conversation_bindings.pinned_no_ts);
});
