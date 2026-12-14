import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '../core/cli-doctor.mjs';
import { pruneHookStateFiles, pruneStaleTempDirs } from '../core/db-compact.mjs';
import { evaluateEconomist } from '../core/economist.mjs';
import { turnQuotas } from '../core/host-fresh.mjs';
import { readRun, saveCompletedRun } from '../core/runs.mjs';
import {
  CircuitBreaker,
  modelBreakerKey,
  sharesSubscriptionQuotaPool,
} from '../core/runners/circuit-breaker.mjs';
import { buildEscalationSuggestion, classifyTaskEffort } from '../magpie_plugin/lib/routing.mjs';
import { resolveGptTarget } from '../magpie_plugin/lib/tools/targeting.mjs';
import { shellWriteTargets, splitShellSegments } from '../plugin/work_split_hook.mjs';

const hookPath = fileURLToPath(new URL('../plugin/work_split_hook.mjs', import.meta.url));

function makeTemp(t, prefix = 'gempt-pp-fix-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runHook(payload, env) {
  const res = spawnSync(process.execPath, [hookPath], {
    env: { ...process.env, ...env },
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

test('PP#2: splitShellSegments treats multi-line python heredoc as 1 segment and ignores regex >]+ in shellWriteTargets', () => {
  const bodyLines = Array.from({ length: 75 }, (_, i) => `x_${i} = re.sub(r'[^>]+', '', str(${i})) if ${i} > 0 else ''`).join('\n');
  const script = `python3 - <<'EOF'\nimport re\n${bodyLines}\nprint("ok")\nEOF`;
  const segments = splitShellSegments(script);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].header, "python3 - <<'EOF'");
  assert.deepEqual(shellWriteTargets(segments[0]), []);

  // Genuine redirection on heredoc header MUST still be caught
  const genuineHeredocWrite = splitShellSegments("cat <<'EOF' > app.mjs\nconsole.log(1)\nEOF");
  assert.equal(genuineHeredocWrite.length, 1);
  assert.deepEqual(shellWriteTargets(genuineHeredocWrite[0]), ['app.mjs']);

  // Quoted > inside python -c must not trigger Write Gate
  const quoted = splitShellSegments('python3 -c "import re; print(re.sub(r\'[^>]+ \', \'\', \'a>b\'))"');
  assert.equal(quoted.length, 1);
  assert.deepEqual(shellWriteTargets(quoted[0]), []);

  // /dev/null and fd dup redirections must not be treated as workspace file writes
  assert.deepEqual(shellWriteTargets('ls -la 2>/dev/null 1>&2'), []);

  // Reviewer security regressions: quote before >, cp/mv/sed with 2>/dev/null, heredoc pipe to tee, noclobber >|, and $((1 << x))
  assert.deepEqual(shellWriteTargets('echo "x">app.mjs'), ['app.mjs']);
  assert.deepEqual(shellWriteTargets("cat <<'EOF'>app.mjs"), ['app.mjs']);
  assert.deepEqual(shellWriteTargets('cp src.mjs dst.mjs 2>/dev/null'), ['dst.mjs']);
  assert.deepEqual(shellWriteTargets("sed -i 's/a/b/' app.mjs 2>/dev/null"), ['app.mjs']);
  assert.deepEqual(shellWriteTargets('echo x >| app.mjs'), ['app.mjs']);
  const pipeAfterHeredoc = splitShellSegments("cat <<'EOF' | tee app.mjs\nhello\nEOF");
  assert.equal(pipeAfterHeredoc.length, 2);
  assert.deepEqual(pipeAfterHeredoc.flatMap((s) => shellWriteTargets(s)), ['app.mjs']);
  const ampRedir = splitShellSegments('google-chrome &> /dev/null');
  assert.equal(ampRedir.length, 1);
  const arithShift = splitShellSegments('echo $((1 << x))\necho second');
  assert.equal(arithShift.length, 2);
});

test('PP#3: recentFailures is conversation-scoped and ignores upstream quota/infra errors', (t) => {
  const root = makeTemp(t);
  const cwd = join(root, 'repo');
  const configPath = join(root, 'cfg', 'config.json');
  const sessionsDir = join(root, 'sessions');
  const healthPath = join(root, 'app-server.json');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(join(cwd, 'app.mjs'), 'export const ok = 1;\n');
  writeFileSync(configPath, JSON.stringify({ routing_policy: { work_split: 'balanced' } }));
  writeFileSync(healthPath, JSON.stringify({ status: 'running', pid: process.pid, ws_url: 'ws://127.0.0.1:1' }));

  const writeReceipt = (id, record) => {
    const dir = join(sessionsDir, 'runs', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ run_id: id, ...record }));
  };

  // Two genuine failures in conv-A must NOT cross-lock conv-B
  writeReceipt('a'.repeat(32), { state: 'failed', host_conversation_id: 'conv-A', error: 'syntax error' });
  writeReceipt('b'.repeat(32), { state: 'failed', host_conversation_id: 'conv-A', error: 'test failed' });

  const env = { GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_APP_SERVER_STATE: healthPath };
  const convB = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-B',
    cwd,
    workspacePaths: [cwd],
    turnId: 't1',
    toolCall: { name: 'run_command', args: { CommandLine: 'node build.mjs' } },
  }, env);
  assert.equal(convB.decision, 'allow');

  // Two quota-limit failures in conv-C must NOT lock Gemini local tools in conv-C
  writeReceipt('c'.repeat(32), {
    state: 'failed',
    host_conversation_id: 'conv-C',
    error: "You've hit your usage limit. Upgrade to Pro or try again at 8:44 PM.",
  });
  writeReceipt('d'.repeat(32), {
    state: 'failed',
    host_conversation_id: 'conv-C',
    error: "Model 'codex/gpt-6.3-astra' is in shared quota cooldown (7133s remaining)",
  });
  const convC = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-C',
    cwd,
    workspacePaths: [cwd],
    turnId: 't1',
    toolCall: { name: 'run_command', args: { CommandLine: 'node build.mjs' } },
  }, env);
  assert.equal(convC.decision, 'allow');
});

test('PP#4: non-code everyday workspaces and browser/campus ops are not hijacked under balanced mode', (t) => {
  assert.equal(turnQuotas({ profile: 'balanced', status: 'under_target', deep: false }, false).workspace_reads, 1);

  const root = makeTemp(t);
  const docsDir = join(root, 'courses');
  const codeDir = join(root, 'repo');
  const configPath = join(root, 'cfg', 'config.json');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(docsDir, { recursive: true });
  mkdirSync(codeDir, { recursive: true });
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(join(docsDir, 'syllabus.pdf'), '%PDF-1.4');
  writeFileSync(join(docsDir, 'courses.json'), '{}');
  writeFileSync(join(codeDir, 'package.json'), '{}');
  writeFileSync(configPath, JSON.stringify({ routing_policy: { work_split: 'balanced' } }));
  const env = { GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir };

  // Pure non-code workspace (courses PDF/JSON) allows multiple local commands without forcing Codex
  for (let i = 0; i < 3; i++) {
    const res = runHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-docs',
      cwd: docsDir,
      workspacePaths: [docsDir],
      turnId: 't1',
      toolCall: { name: 'run_command', args: { CommandLine: 'python3 -c "print(1)"' } },
    }, env);
    assert.equal(res.decision, 'allow');
  }

  // Non-engineering browser launch command even inside code repo is allowed
  const chromeRes = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-chrome',
    cwd: codeDir,
    workspacePaths: [codeDir],
    turnId: 't1',
    toolCall: { name: 'run_command', args: { CommandLine: 'google-chrome --remote-debugging-port=9222' } },
  }, env);
  assert.equal(chromeRes.decision, 'allow');
});

test('PP#1: CircuitBreaker auto-clears quota cooldown when Magpie logins.json updates and blocks same-pool failover', (t) => {
  const root = makeTemp(t);
  const loginsPath = join(root, 'logins.json');
  const stateFile = join(root, 'circuit-breaker.json');
  writeFileSync(loginsPath, JSON.stringify({ codex: [{ email: 'acct1@example.com' }] }));

  let now = 1_700_000_000_000;
  const breaker = new CircuitBreaker({
    stateFile,
    magpieLoginsPath: loginsPath,
    now: () => now,
  });

  const key = modelBreakerKey('codex/gpt-6.3-astra');
  breaker.recordQuotaLimit(key, new Error("You've hit your usage limit. try again in 2 hours."));
  assert.equal(breaker.isOpen(key), true);
  assert.ok(breaker.remainingCooldownMs(key) > 3_600_000);

  // User syncs 3 new accounts into Magpie logins.json -> cooldown must immediately move to half-open
  writeFileSync(loginsPath, JSON.stringify({
    codex: [{ email: 'acct1@example.com' }, { email: 'acct2@example.com' }, { email: 'acct3@example.com' }],
  }));
  const futureSec = Math.floor(Date.now() / 1000) + 10;
  utimesSync(loginsPath, futureSec, futureSec);
  assert.equal(breaker.isOpen(key), false);
  assert.equal(breaker.getState(key), 'half-open');

  // Re-open and verify explicit resetQuotaCooldowns()
  breaker.recordQuotaLimit(key, new Error('rate limit reached'));
  assert.equal(breaker.isOpen(key), true);
  assert.deepEqual(breaker.resetQuotaCooldowns(), [key]);
  assert.equal(breaker.isOpen(key), false);

  // Same-subscription quota pool check
  assert.equal(sharesSubscriptionQuotaPool('codex/gpt-6.3-astra', 'codex/gpt-6.2-sol'), true);
  assert.equal(sharesSubscriptionQuotaPool('codex/gpt-6.3-astra', 'claude/claude-sonnet-4'), false);
  assert.equal(sharesSubscriptionQuotaPool('codex/gpt-6.3-astra', 'openai/gpt-5'), false);

  // Quota escalation suggestion must NOT tell users to retry in a fresh thread
  const hint = buildEscalationSuggestion({
    mode: 'exec',
    tier: 'paired:neon',
    effort: 'medium',
    errorMessage: "You've hit your usage limit. Upgrade to Pro or try again at 8:44 PM.",
  });
  assert.doesNotMatch(hint, /Retry in a fresh thread/i);
  assert.match(hint, /reset-cooldown|Magpie/i);
});

test('PP#1 + PP#5: Economist blocks same-pool codex failover and avoids xhigh inflation for routine/inspect tasks', async (t) => {
  const root = makeTemp(t);
  const stateFile = join(root, 'circuit-breaker.json');
  const breaker = new CircuitBreaker({ stateFile });
  breaker.recordQuotaLimit(modelBreakerKey('codex/gpt-6.3-astra'), new Error("You've hit your usage limit. Upgrade to Pro or try again at 8:44 PM."));

  const cfg = {
    routing_policy: {
      default_tier: 'sonnet',
      auto_effort: true,
      mcp_effort: 'xhigh',
      pairings: { neon: 'codex/gpt-6.3-astra' },
    },
    tiers: {
      sonnet: {
        consult_model: 'codex/gpt-6.3-astra',
        exec_model: 'codex/gpt-6.3-astra',
        reasoning_effort: 'medium',
        fallback_models: ['codex/gpt-6.2-sol'],
      },
    },
    economist: { enabled: true, mode: 'active' },
  };

  // Quota failover must NOT pick codex/gpt-6.2-sol when codex/gpt-6.3-astra hit quota_limit
  const decision = await evaluateEconomist({
    goal: 'Check status of service',
    access: 'inspect',
    workspace: 'inherit',
    target: { cli: 'codex', model: 'codex/gpt-6.3-astra', execModel: 'codex/gpt-6.3-astra', tier: 'sonnet', effort: 'medium', fallbackModels: ['codex/gpt-6.2-sol'] },
    candidates: [],
    priorsBySession: new Map(),
    cfg,
    sharedBreaker: breaker,
  });
  assert.notEqual(decision.reason, 'portable_handoff_quota_breaker_failover');

  // Routine PDF/syllabus extraction must NOT escalate to xhigh even with a long prompt
  const syllabusEffort = classifyTaskEffort({
    tier: 'sonnet',
    modelId: 'codex/gpt-6.3-astra',
    access: 'inspect',
    goal: 'Extract AMS Spring 2027 Syllabi Grading breakdown from PDF files for Algorithm, Computer Architecture, and Optimization courses and output a Markdown table summary of all courses and schedules. ' + 'x'.repeat(260),
  });
  assert.notEqual(syllabusEffort.effort, 'xhigh');

  // Paired routing with auto_effort=true & mcp_effort='xhigh' should NOT default a simple task to xhigh
  const target = await resolveGptTarget(
    { cfg, baseUrl: 'http://127.0.0.1:3425', apiKey: '' },
    { goal: 'Extract course table from JSON and summarize schedules', access: 'inspect', gemini_family: 'neon', mcp: true },
    null,
  );
  assert.notEqual(target.resolved.effort, 'xhigh');
});

test('PP#10: saveCompletedRun persists top-level usage, workspace, and duration_ms into runs.sqlite', (t) => {
  const root = makeTemp(t);
  const sessionsDir = join(root, 'sessions');
  const runId = 'e'.repeat(32);
  const runDir = join(sessionsDir, 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  const runFile = join(runDir, 'state.json');

  const record = {
    run_id: runId,
    session_id: 'exec-test-1',
    cwd: root,
    cli: 'codex',
    model: 'codex/gpt-6.3-astra',
    state: 'finished',
    created_at: '2026-12-14T10:00:00.000Z',
    started_at: '2026-12-14T10:00:01.000Z',
    finished_at: '2026-12-14T10:00:11.000Z',
    result: {
      text: 'done',
      usage: { input_tokens: 12000, cached_input_tokens: 9000, output_tokens: 450 },
    },
  };
  saveCompletedRun(runFile, record, sessionsDir, { runQualityGates: false });
  const loaded = readRun(runId, sessionsDir);
  assert.equal(loaded.workspace, 'inherit');
  assert.equal(loaded.duration_ms, 10_000);
  assert.equal(loaded.usage.input_tokens, 12000);
  assert.equal(loaded.usage.cached_input_tokens, 9000);
  assert.equal(loaded.usage.output_tokens, 450);
});

test('PP#7/#8/#9/#10: doctor reports full storage footprint, resets cooldowns, prunes stale hook-state/tmp, and silences unused CLI nags', async (t) => {
  const root = makeTemp(t);
  const configDir = join(root, 'cfg');
  const configPath = join(configDir, 'config.json');
  const sessionsDir = join(root, 'sessions');
  const magpieDir = join(root, 'magpie');
  const hookStateDir = join(configDir, 'hook-state');
  const fakeTmp = join(root, 'tmp');
  mkdirSync(hookStateDir, { recursive: true });
  mkdirSync(magpieDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });

  writeFileSync(join(magpieDir, 'logins.json'), JSON.stringify([
    { agent: 'codex', on: true, email: 'a@x' },
    { agent: 'codex', on: true, email: 'b@x' },
    { agent: 'codex', on: false, email: 'off@x' },
  ]));
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    routing_policy: { default_tier: 'sonnet', pairings: { neon: 'codex/gpt-6.3-astra' } },
    conversation_bindings: {
      'old-conv': { overrides: { routing_policy: { work_split: 'balanced' } }, updated_at: '2026-01-01T00:00:00.000Z' },
    },
  }));

  // Seed a stale hook-state file (>14d) and stale /tmp/gempt-node-* dir (>24h)
  const oldHook = join(hookStateDir, 'old-session.json');
  writeFileSync(oldHook, '{}');
  const oldSec = Math.floor((Date.now() - 20 * 86400_000) / 1000);
  utimesSync(oldHook, oldSec, oldSec);

  const staleDir = join(fakeTmp, 'gempt-node-stale1');
  const livePoolDir = join(fakeTmp, 'gempt-opencode-pool');
  mkdirSync(staleDir, { recursive: true });
  mkdirSync(livePoolDir, { recursive: true });
  writeFileSync(join(staleDir, 'x.txt'), 'abc');
  writeFileSync(join(livePoolDir, 'pool.json'), '{}');
  utimesSync(staleDir, oldSec, oldSec);
  utimesSync(livePoolDir, oldSec, oldSec);
  assert.equal(pruneStaleTempDirs({ tempRoot: fakeTmp, dryRun: false }).pruned, 1);
  assert.equal(readFileSync(join(livePoolDir, 'pool.json'), 'utf8'), '{}');
  assert.equal(pruneHookStateFiles(configDir, { dryRun: true }).pruned, 1);

  // Seed a stuck quota cooldown
  const breaker = new CircuitBreaker({ stateFile: join(sessionsDir, 'circuit-breaker.json') });
  breaker.recordQuotaLimit(modelBreakerKey('codex/gpt-6.3-astra'), new Error("You've hit your usage limit. Upgrade to Pro or try again at 8:44 PM."));

  const report = await runDoctor({
    configPath,
    sessionsDir,
    magpieConfigDir: magpieDir,
    fix: true,
    resetCooldown: true,
    probeGatewayFn: async () => ({ reachable: true, models: ['codex/gpt-6.3-astra'], codex_models: ['codex/gpt-6.3-astra'], codex_ready: true }),
    probeConsoleFn: async () => ({ reachable: true, status: 200 }),
    listProcesses: () => [],
  });

  const magpieCheck = report.checks.find((c) => c.id === 'magpie_gateway');
  assert.match(magpieCheck.summary, /2 codex acct/);
  const storage = report.checks.find((c) => c.id === 'storage_hygiene');
  assert.ok(storage?.data);
  assert.equal(typeof storage.data.runs_dir_bytes, 'number');
  assert.equal(typeof storage.data.codex_home_bytes, 'number');
  assert.equal(storage.data.open_cooldowns.length, 0);
  assert.ok(report.fixes_applied.some((f) => f.includes('Cleared 1 shared quota cooldown')));
  assert.ok(report.fixes_applied.some((f) => f.includes('stale hook-state')));
  assert.ok(report.fixes_applied.some((f) => f.includes('stale conversation_bindings')));

  // Unused unauthenticated CLIs (e.g. kimi/qoder) must not pollute manual_remediations
  assert.equal(report.manual_remediations.some((m) => /Authenticate (kimi|qoder)/i.test(m.title)), false);

  // Confirm stale conversation_bindings were actually persisted as pruned
  const updatedCfg = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(Object.keys(updatedCfg.conversation_bindings || {}).length, 0);
});
