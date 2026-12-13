import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CircuitBreaker,
  DEFAULT_QUOTA_COOLDOWN_MS,
  getSharedBreaker,
  isQuotaLimitError,
  modelBreakerKey,
} from '../core/runners/circuit-breaker.mjs';
import { executeRunPipeline, isInterruptedError, recordRunOutcome } from '../core/run-pipeline.mjs';
import { classifyTaskEffort, resolveModelEffortProfile } from '../magpie_plugin/lib/routing.mjs';
import { configuredMaxFreshTokens, DEFAULT_MAX_FRESH_TOKENS_PER_RUN } from '../core/config.mjs';
import {
  COLD_RESUME_CONTEXT_WARNING_TOKENS,
  WARM_SESSION_TTL_MS,
  canAutoForkSession,
  canReuseSession,
  estimateSessionContextTokens,
  evaluateSessionLifecycle,
} from '../core/runs-io.mjs';
import { finalizeQualityGates } from '../core/runs-gates.mjs';

test('CircuitBreaker reloads cross-process quota trips immediately and supports cooldown', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-p0-breaker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'circuit-breaker.json');
  let now = 10_000;
  const workerA = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 60_000, now: () => now, stateFile });
  const workerB = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 60_000, now: () => now, stateFile });

  assert.equal(isQuotaLimitError(new Error("You've hit your usage limit. Upgrade to Pro")), true);
  assert.equal(isQuotaLimitError(Object.assign(new Error('Too Many Requests'), { status: 429 })), true);
  assert.equal(isQuotaLimitError(new Error('ENOENT: file not found')), false);

  const key = modelBreakerKey('codex/gpt-6.3-astra');
  assert.equal(workerB.isOpen(key), false);
  // Single quota error trips immediately (no need for 3 failures)
  assert.equal(workerA.recordQuotaLimit(key, "You've hit your usage limit", { cooldownMs: 120_000 }), 'open');
  // Detached worker B immediately sees the trip without restarting
  assert.equal(workerB.isOpen(key), true);
  assert.equal(workerB.snapshot(key).reason, 'quota_limit');
  assert.equal(workerB.remainingCooldownMs(key), 120_000);
  // Different model stays closed
  assert.equal(workerB.isOpen(modelBreakerKey('codex/gpt-6.2-sol')), false);

  now += 120_000;
  assert.equal(workerB.getState(key), 'half-open');
  assert.equal(workerB.isOpen(key), false);
  workerB.recordSuccess(key);
  assert.equal(workerA.getState(key), 'closed');
});

test('executeRunPipeline trips shared model quota breaker without blaming runner health', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-p0-pipe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const model = 'codex/gpt-6.3-astra';
  const mKey = modelBreakerKey(model);
  await assert.rejects(
    executeRunPipeline('codex', async () => {
      throw new Error("You've hit your usage limit. Upgrade to Pro");
    }, { runId: `quota-${Date.now()}`, model, sessionsDir: dir, quotaCooldownMs: 30_000 }),
    /usage limit/i,
  );
  const shared = getSharedBreaker(dir);
  assert.equal(shared.isOpen(mKey), true);
  assert.equal(shared.snapshot(mKey).reason, 'quota_limit');
  assert.equal(shared.isOpen('codex'), false);
  assert.equal(DEFAULT_QUOTA_COOLDOWN_MS, 300_000);

  // Budget stop counts as healthy interruption
  const budgetErr = Object.assign(new Error('budget exceeded'), { code: 'FRESH_TOKEN_BUDGET_EXCEEDED' });
  assert.equal(isInterruptedError(budgetErr), true);
  const rec = recordRunOutcome('codex', { runId: `budget-${Date.now()}`, error: budgetErr, model, sessionsDir: dir });
  assert.equal(rec.interrupted, true);
  assert.equal(rec.quota_tripped, undefined);
});

test('Astra 6.3 effort routing drops high floor to medium and discounts read-only inspect', () => {
  const profile = resolveModelEffortProfile('codex/gpt-6.3-astra');
  assert.equal(profile.min, 'medium');
  assert.equal(profile.max, 'xhigh');
  assert.equal(profile.default, 'medium');

  const typo = classifyTaskEffort({
    tier: 'sonnet', modelId: 'codex/gpt-6.3-astra', goal: 'fix a trivial typo in README',
  });
  assert.equal(typo.effort, 'medium');
  assert.ok(typo.signals.includes('model_floor:medium'));

  const inspect = classifyTaskEffort({
    tier: 'sonnet', modelId: 'codex/gpt-6.3-astra', access: 'inspect', goal: 'Check which file defines warm reuse',
  });
  assert.equal(inspect.effort, 'medium');
  assert.ok(inspect.signals.includes('-1:read_only_inspect'));

  // Non-Astra models drop cleanly to low on read-only inspect
  const solInspect = classifyTaskEffort({
    tier: 'sonnet', modelId: 'codex/gpt-6.2-sol', access: 'inspect', goal: 'Check which file defines warm reuse',
  });
  assert.equal(solInspect.effort, 'low');
  assert.ok(solInspect.signals.includes('-1:read_only_inspect'));

  const routineEdit = classifyTaskEffort({
    tier: 'sonnet', modelId: 'codex/gpt-6.3-astra', access: 'change', goal: 'Add a helper function to parse config limits',
  });
  assert.equal(routineEdit.effort, 'medium');

  const hardArch = classifyTaskEffort({
    tier: 'opus', modelId: 'codex/gpt-6.3-astra', access: 'change',
    goal: 'Refactor distributed state machine concurrency and prove deadlock invariant across modules',
    fileCount: 6,
  });
  assert.equal(hardArch.effort, 'xhigh');

  // Explicit fable tier keeps high floor even on trivial tasks
  const fableTiny = classifyTaskEffort({
    tier: 'fable', modelId: 'codex/gpt-6.3-astra', access: 'inspect', goal: 'quick trivial typo rename',
  });
  assert.equal(fableTiny.effort, 'high');
  assert.ok(fableTiny.signals.includes('fable_floor:high'));
});

test('configuredMaxFreshTokens returns default cap, respects overrides, and allows disabling with 0/null', () => {
  assert.equal(configuredMaxFreshTokens({}), DEFAULT_MAX_FRESH_TOKENS_PER_RUN);
  assert.equal(configuredMaxFreshTokens({ max_fresh_tokens_per_run: 500_000 }), 500_000);
  assert.equal(configuredMaxFreshTokens({ max_fresh_tokens_per_run: 0 }), null);
  assert.equal(configuredMaxFreshTokens({ max_fresh_tokens_per_run: null }), null);
});

test('canReuseSession & evaluateSessionLifecycle avoid cumulative total_tokens bug, auto-fork share worktrees, and warn on cold explicit resume', () => {
  const now = Date.now();
  const recentIso = new Date(now - 60_000).toISOString();
  const coldIso = new Date(now - WARM_SESSION_TTL_MS - 120_000).toISOString();
  const cwd = '/tmp/demo-repo';
  const target = {
    cli: 'codex',
    model: 'codex/gpt-6.3-astra',
    gateway: 'http://127.0.0.1:3425',
    sandbox: 'danger-full-access',
    access: 'change',
    unrestrictedInspect: false,
  };
  const session = {
    mode: 'exec',
    session_id: 'exec-1',
    host_conversation_id: 'conv-1',
    cwd,
    cli: 'codex',
    model: 'codex/gpt-6.3-astra',
    gateway: 'http://127.0.0.1:3425',
    access: 'inspect',
    sandbox: 'read-only',
    native_session_id: 'thread-abc',
    runtime_capabilities: { resume: true, fork: true },
    turn_details: {
      1: {
        run_id: 'run-1',
        host_conversation_id: 'conv-1',
        // Cumulative total_tokens is 1.5M across cached tool loops, but real fresh_in + out is only 35k!
        usage: { input_tokens: 1_500_000, cached_input_tokens: 1_470_000, output_tokens: 5_000, total_tokens: 1_505_000 },
      },
    },
  };
  const warmRun = {
    run_id: 'run-1',
    session_id: 'exec-1',
    host_conversation_id: 'conv-1',
    cwd,
    finished_at: recentIso,
    transport: 'exec',
  };

  assert.equal(estimateSessionContextTokens(session, warmRun, ''), 35_000);
  assert.equal(canReuseSession(session, warmRun, target, 'balanced', true, ''), true);

  // Warm inspect -> change on inherited workspace reuses cleanly
  const dContinue = evaluateSessionLifecycle({
    prior: session, candidate: warmRun, target, workspace: 'inherit', workSplit: 'balanced', allowUpgrade: true, nowMs: now,
  });
  assert.equal(dContinue.action, 'continue');
  assert.equal(dContinue.reason, 'warm_inspect_to_change_continue');
  assert.equal(dContinue.est_cache_hot, true);

  // Warm inspect -> change on share worktree auto-forks to reuse prefix cache
  assert.equal(canAutoForkSession(session, warmRun, target, '', now), true);
  const dFork = evaluateSessionLifecycle({
    prior: session, candidate: warmRun, target, workspace: 'share', workSplit: 'balanced', allowUpgrade: true, nowMs: now,
  });
  assert.equal(dFork.action, 'fork');
  assert.equal(dFork.reason, 'warm_worktree_auto_fork');

  // Cold explicit resume with heavy context emits cold_resume_warning shadow telemetry
  const heavySession = {
    ...session,
    turn_details: {
      1: { run_id: 'run-1', host_conversation_id: 'conv-1', context_tokens: COLD_RESUME_CONTEXT_WARNING_TOKENS + 25_000 },
    },
  };
  const coldRun = { ...warmRun, finished_at: coldIso };
  const dColdExplicit = evaluateSessionLifecycle({
    prior: heavySession, candidate: coldRun, target, explicitSessionId: true, nowMs: now,
  });
  assert.equal(dColdExplicit.action, 'continue');
  assert.equal(dColdExplicit.cold_resume_warning, true);
  assert.equal(dColdExplicit.reason, 'explicit_resume_cold_ttl');

  // Implicit run after TTL expiry chooses fresh
  const dColdImplicit = evaluateSessionLifecycle({
    prior: heavySession, candidate: coldRun, target, explicitSessionId: false, nowMs: now,
  });
  assert.equal(dColdImplicit.action, 'fresh');
  assert.equal(dColdImplicit.reason, 'cold_ttl_expired');
});

test('finalizeQualityGates repair retry transitions state back to queued so exec-worker runs instead of skipping', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-p0-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runId = 'a'.repeat(32);
  const runDir = join(dir, 'runs', runId);
  const stateFile = join(runDir, 'state.json');
  const packetFile = join(runDir, 'worker-packet.json');
  const record = {
    run_id: runId,
    session_id: 'exec-gate-test',
    cwd: dir,
    state: 'finished',
    verify_cmd: `${process.execPath} -e "process.exit(1)"`,
    max_verify_retries: 1,
  };
  mkdirSync(runDir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify(record));
  writeFileSync(packetFile, JSON.stringify({ file: stateFile, record, args: { goal: 'fix' }, host: { sessionsDir: dir } }));

  const res = finalizeQualityGates(record, { file: stateFile, env: process.env });
  assert.equal(res.state, 'failed');
  assert.equal(res.error_reason, 'verify_failed');
  // Before our fix, exec-worker silently exited 0 leaving state='finished' and never updating started_at.
  // With the fix, retryVerificationWorker resets state='queued' so exec-worker enters running (sets started_at) and attempts the repair turn.
  const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(persisted.quality_gates_complete, true);
  assert.ok(persisted.started_at, 'exec-worker should have entered running state after queued reset');
});
