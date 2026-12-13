import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  VALID_CONSULT_MODES,
  augmentMessagesForMode,
  buildModePromptConfig,
  normalizeConsultMode,
  parseCodeReviewFindings,
  parseModelOpinion,
  runMultiModelConsultation,
  selectConsultationModels,
} from '../core/consensus.mjs';
import { CircuitBreaker, getSharedBreaker, modelBreakerKey } from '../core/runners/circuit-breaker.mjs';
import {
  applyRaceWinner,
  createWorktreeRace,
  getWorktreeRace,
  listWorktreeRaces,
  scoreRaceCandidates,
} from '../core/worktree-race.mjs';
import { createExecutionTools } from '../magpie_plugin/lib/tools/execution-tools.mjs';

function makeTempDir(t, prefix = 'gempt-consensus-race-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function initTempGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'GemPT Test',
      GIT_AUTHOR_EMAIL: 'test@gempt.local',
      GIT_COMMITTER_NAME: 'GemPT Test',
      GIT_COMMITTER_EMAIL: 'test@gempt.local',
    },
  });
  git('init', '-b', 'main');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'math.mjs'), [
    'export function add(a, b) {',
    '  return a - b; // intentional bug to fix in race',
    '}',
    '',
    'export function multiply(a, b) {',
    '  return a * b;',
    '}',
    '',
  ].join('\n'));
  writeFileSync(join(dir, 'verify.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { add, multiply } from './math.mjs';",
    'assert.equal(add(2, 3), 5);',
    'assert.equal(add(-1, 4), 3);',
    'assert.equal(multiply(3, 4), 12);',
    "console.log('verify ok');",
    '',
  ].join('\n'));
  git('add', 'math.mjs', 'verify.mjs');
  git('commit', '-m', 'initial buggy baseline');
  return git;
}

test('consensus core: mode validation, model selection, and parallel consensus synthesis (all succeed)', async () => {
  assert.deepEqual([...VALID_CONSULT_MODES], ['consult', 'consensus', 'challenge', 'codereview']);
  assert.equal(normalizeConsultMode(undefined), 'consult');
  assert.equal(normalizeConsultMode('CONSENSUS'), 'consensus');
  assert.throws(() => normalizeConsultMode('invalid_mode'), /Invalid consult mode/);

  const picked = selectConsultationModels({
    mode: 'consensus',
    primaryModel: 'codex/gpt-6.2-sol',
    fallbackModels: ['codex/gpt-6.3-astra', 'claude/sonnet'],
    availableModels: ['gemini/gemini-2.5-pro', 'auto/deepseek-v4.1-flash'],
    maxModels: 3,
  });
  assert.equal(picked.models.length, 3);
  assert.deepEqual(picked.models, ['codex/gpt-6.2-sol', 'claude/sonnet', 'gemini/gemini-2.5-pro']);

  let inFlight = 0;
  let maxObservedConcurrency = 0;
  const result = await runMultiModelConsultation({
    mode: 'consensus',
    goal: 'Should we adopt SQLite WAL mode for local session storage?',
    messages: [{ role: 'user', content: 'Evaluate SQLite WAL mode for local session storage.' }],
    models: ['codex/gpt-6.2-sol', 'claude/sonnet', 'gemini/gemini-2.5-pro'],
    concurrency: 2,
    caller: async ({ model, instructions, messages }) => {
      assert.match(instructions, /multi-model consensus/i);
      assert.match(messages.at(-1).content, /Consensus Response Format/i);
      inFlight += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;

      if (model === 'codex/gpt-6.2-sol') {
        return {
          text: [
            'Stance: support — Adopt WAL mode immediately.',
            'Confidence: high (90%)',
            'Key Points:',
            '- WAL mode enables concurrent readers without blocking writers.',
            '- Crash recovery stays atomic when synchronous=NORMAL is configured.',
            'Risks / Trade-offs:',
            '- Requires local filesystem; avoid network NFS shares.',
            'Recommendation: Enable WAL mode with busy_timeout=5000.',
          ].join('\n'),
          servedModel: model,
          usage: { input_tokens: 400, output_tokens: 120 },
        };
      }
      if (model === 'claude/sonnet') {
        return {
          text: [
            '**Stance:** support — WAL mode is strongly recommended.',
            '**Confidence:** 85%',
            '## Key Points',
            '- WAL mode allows concurrent readers without blocking single writers.',
            '- Checkpoint tuning keeps disk footprint bounded.',
            '## Recommendation',
            'Enable WAL mode and run periodic passive checkpoints.',
          ].join('\n'),
          servedModel: model,
          usage: { input_tokens: 450, output_tokens: 110 },
        };
      }
      return {
        text: [
          'Stance: conditional — Use WAL mode only on local disks.',
          'Confidence: medium (65%)',
          'Key Points:',
          '- WAL mode supports concurrent readers without blocking writers.',
          '- Shared network filesystems can corrupt WAL shm files.',
          'Recommendation: Enable WAL mode when local filesystem is verified.',
        ].join('\n'),
        servedModel: model,
        usage: { input_tokens: 380, output_tokens: 100 },
      };
    },
  });

  assert.equal(maxObservedConcurrency, 2, 'must respect bounded concurrency=2');
  assert.equal(result.mode, 'consensus');
  assert.equal(result.degraded, false);
  assert.equal(result.degradation_notice, null);
  assert.equal(result.succeeded_models.length, 3);
  assert.equal(result.synthesis.agreement_level, 'majority');
  assert.equal(result.synthesis.stance_distribution.support, 2);
  assert.equal(result.synthesis.stance_distribution.conditional, 1);
  assert.ok(result.synthesis.agreements.some((a) => /concurrent readers/i.test(a)));
  assert.ok(result.synthesis.disagreements.some((d) => /diverged/i.test(d)));
  assert.match(result.synthesis.recommended_verdict, /Majority support/i);
  assert.equal(result.usage.input_tokens, 1230);
  assert.equal(result.usage.output_tokens, 330);
  assert.ok(result.cost_usd > 0, 'cost_usd should be estimated from core/pricing.mjs');
  assert.match(result.text, /## Multi-Model Consensus Synthesis/);
});

test('consensus core: partial failure succeeds with degradation notice, and breaker-open models are skipped cleanly', async (t) => {
  const dir = makeTempDir(t, 'gempt-consensus-cb-');
  const breaker = new CircuitBreaker({
    failureThreshold: 2,
    cooldownMs: 60_000,
    stateFile: join(dir, 'cb.json'),
  });

  // Trip breaker for gemini before consensus starts
  breaker.recordQuotaLimit(modelBreakerKey('gemini/gemini-2.5-pro'), '429 rate limit exceeded, retry in 5m');
  assert.equal(breaker.isOpen(modelBreakerKey('gemini/gemini-2.5-pro')), true);

  const calledModels = [];
  const partial = await runMultiModelConsultation({
    mode: 'consensus',
    goal: 'Pick cache eviction strategy',
    messages: [{ role: 'user', content: 'LRU vs LFU for session cache?' }],
    models: ['codex/gpt-6.2-sol', 'claude/sonnet', 'gemini/gemini-2.5-pro'],
    breaker,
    caller: async ({ model }) => {
      calledModels.push(model);
      if (model === 'claude/sonnet') {
        throw Object.assign(new Error('HTTP 429 Too Many Requests: try again in 3 minutes'), { status: 429 });
      }
      return {
        text: 'Stance: support\nConfidence: high\nKey Points:\n- Use LRU for predictable O(1) eviction.\nRecommendation: Adopt LRU.',
        servedModel: model,
        usage: { input_tokens: 200, output_tokens: 60 },
      };
    },
  });

  assert.deepEqual(calledModels.sort(), ['claude/sonnet', 'codex/gpt-6.2-sol'], 'breaker-open gemini must not be called');
  assert.equal(partial.degraded, true);
  assert.ok(partial.degradation_notice, 'must emit clear degradation notice');
  assert.match(partial.degradation_notice, /skipped 1 model/i);
  assert.match(partial.degradation_notice, /1 model\(s\) failed/i);
  assert.equal(partial.skipped.length, 1);
  assert.equal(partial.skipped[0].model, 'gemini/gemini-2.5-pro');
  assert.equal(partial.skipped[0].reason, 'circuit_breaker_open');
  assert.ok(partial.skipped[0].remaining_cooldown_sec >= 1);
  assert.deepEqual(partial.succeeded_models, ['codex/gpt-6.2-sol']);
  assert.deepEqual(partial.failed_models, ['claude/sonnet']);
  assert.equal(breaker.isOpen(modelBreakerKey('claude/sonnet')), true, '429 failure must trip breaker for claude/sonnet');

  // If all requested models are now open in breaker, fail fast without invoking caller
  let calledAgain = false;
  await assert.rejects(
    runMultiModelConsultation({
      mode: 'consensus',
      goal: 'Blocked call',
      messages: [{ role: 'user', content: 'test' }],
      models: ['claude/sonnet', 'gemini/gemini-2.5-pro'],
      breaker,
      caller: async () => {
        calledAgain = true;
        return { text: 'should not happen' };
      },
    }),
    /shared quota cooldown|open circuit breaker/i,
  );
  assert.equal(calledAgain, false);
});

test('consensus core: challenge mode adversarial framing and codereview mode structured audit findings', async () => {
  const challengeCfg = buildModePromptConfig('challenge', { baseInstructions: 'Base prompt.' });
  assert.match(challengeCfg.instructions, /devil's advocate/i);
  assert.match(challengeCfg.instructions, /Challenged Assumptions/i);
  assert.match(challengeCfg.instructions, /Edge Cases & Failure Modes/i);
  assert.match(challengeCfg.instructions, /Blind Spots & Counterexamples/i);

  const augmentedChallenge = augmentMessagesForMode('challenge', [{ role: 'user', content: 'We will cache JWTs in localStorage.' }]);
  assert.match(augmentedChallenge[0].content, /Adversarial Challenge Mandate/i);

  const challengeRes = await runMultiModelConsultation({
    mode: 'challenge',
    goal: 'Cache JWTs in localStorage',
    messages: [{ role: 'user', content: 'Proposal: store access tokens in localStorage.' }],
    models: ['claude/sonnet'],
    caller: async () => ({
      text: [
        'Stance: oppose — Storing bearer tokens in localStorage widens XSS blast radius.',
        'Confidence: high (95%)',
        '## Challenged Assumptions',
        '- Assumes zero third-party script XSS vulnerabilities across the entire origin.',
        '## Edge Cases & Failure Modes',
        '- Compromised analytics script exfiltrates all active user tokens immediately.',
        '## Blind Spots & Counterexamples',
        '- No HttpOnly cookie flag protection; logout across tabs becomes racy.',
        '## Stress-Test Verdict',
        'Reject localStorage storage; use HttpOnly, SameSite=Lax cookies with short TTL.',
      ].join('\n'),
      usage: { input_tokens: 300, output_tokens: 140 },
    }),
  });
  assert.equal(challengeRes.mode, 'challenge');
  assert.equal(challengeRes.synthesis.challenge_summary.challenged_assumptions.length, 1);
  assert.equal(challengeRes.synthesis.challenge_summary.failure_modes.length, 1);
  assert.equal(challengeRes.synthesis.challenge_summary.blind_spots.length, 1);
  assert.match(challengeRes.text, /Adversarial Challenge Review/);

  // Code review multi-model rubric + cross-model corroboration
  const parsedFindings = parseCodeReviewFindings(
    '- [CRITICAL] [SECURITY] src/auth.mjs:42 — SQL injection via string interpolation; use parameterized queries.\n- [LOW] [PERF] src/auth.mjs:88 — Avoid repeated regex compilation inside loop.',
    'codex/gpt-6.2-sol',
  );
  assert.equal(parsedFindings.length, 2);
  assert.equal(parsedFindings[0].severity, 'critical');
  assert.equal(parsedFindings[0].category, 'security');
  assert.equal(parsedFindings[0].location, 'src/auth.mjs:42');

  const reviewRes = await runMultiModelConsultation({
    mode: 'codereview',
    goal: 'Audit src/auth.mjs before release',
    messages: [{ role: 'user', content: 'Review src/auth.mjs' }],
    models: ['codex/gpt-6.2-sol', 'claude/sonnet'],
    caller: async ({ model, instructions }) => {
      assert.match(instructions, /Bugs & Correctness/i);
      assert.match(instructions, /Security/i);
      assert.match(instructions, /Performance/i);
      if (model === 'codex/gpt-6.2-sol') {
        return {
          text: [
            'Stance: oppose — Request changes due to critical SQL injection.',
            'Confidence: high (92%)',
            '## Findings',
            '- [CRITICAL] [SECURITY] src/auth.mjs:42 — SQL injection via raw user email interpolation; switch to prepared statements.',
            '- [MEDIUM] [EDGE_CASE] src/auth.mjs:71 — Missing null check when user record is absent.',
            '## Overall Assessment',
            'Block merge until SQL injection at src/auth.mjs:42 is fixed.',
          ].join('\n'),
          usage: { input_tokens: 600, output_tokens: 150 },
        };
      }
      return {
        text: [
          'Stance: oppose — Must fix SQL injection and N+1 query.',
          'Confidence: high (90%)',
          '## Findings',
          '- [HIGH] [SECURITY] src/auth.mjs:42 — SQL injection from interpolating email string into query; use bound parameters.',
          '- [LOW] [PERF] src/auth.mjs:95 — Repeated bcrypt hash work factor lookup on every call.',
          '## Overall Assessment',
          'Do not merge before parameterizing query at src/auth.mjs:42.',
        ].join('\n'),
        usage: { input_tokens: 580, output_tokens: 160 },
      };
    },
  });

  assert.equal(reviewRes.mode, 'codereview');
  assert.equal(reviewRes.synthesis.agreement_level, 'unanimous');
  assert.equal(reviewRes.synthesis.severity_counts.critical, 1);
  assert.equal(reviewRes.synthesis.findings[0].severity, 'critical');
  assert.equal(reviewRes.synthesis.findings[0].location, 'src/auth.mjs:42');
  assert.equal(reviewRes.synthesis.findings[0].corroborated_by.length, 2, 'shared finding at src/auth.mjs:42 should be corroborated by both models');
  assert.match(reviewRes.text, /Code Review Findings/);
  assert.match(reviewRes.text, /src\/auth\.mjs:42/);

  // Verify parseModelOpinion handles unstructured fallback text cleanly
  const simpleOpinion = parseModelOpinion('Looks good overall, safe to proceed.', { mode: 'consensus', model: 'm1' });
  assert.equal(simpleOpinion.stance, 'support');
  assert.equal(simpleOpinion.confidence_label, 'medium');
});

test('gpt_ask (execution-tools consult) integration: backward-compatible consult + consensus/challenge/codereview + breaker skip', async (t) => {
  const root = makeTempDir(t, 'gempt-ask-modes-');
  const sessionsDir = join(root, 'sessions');
  const configDir = join(root, 'config');
  const repoDir = join(root, 'repo');
  const configPath = join(configDir, 'config.json');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'app.mjs'), 'export function login(email) { return `SELECT * FROM users WHERE email = ${email}`; }\n');

  const requests = [];
  let failClaudeWith429 = false;

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'codex/gpt-6.2-sol', owned_by: 'magpie' },
            { id: 'claude/sonnet', owned_by: 'magpie' },
            { id: 'gemini/gemini-2.5-pro', owned_by: 'magpie' },
          ],
        }));
        return;
      }
      const parsed = JSON.parse(body || '{}');
      requests.push(parsed);

      if (failClaudeWith429 && parsed.model === 'claude/sonnet') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '180' });
        res.end(JSON.stringify({ error: { message: 'Rate limit exceeded. Try again in 3 minutes.' } }));
        return;
      }

      let outputText = `Single consult reply from ${parsed.model}.`;
      if (/Code Review Audit Rubric/i.test(JSON.stringify(parsed.input || ''))) {
        outputText = [
          'Stance: oppose — Fix SQL injection.',
          'Confidence: high (95%)',
          '## Findings',
          '- [CRITICAL] [SECURITY] app.mjs:1 — SQL injection in login query; use bound params.',
          '## Overall Assessment',
          'Block merge until parameterized.',
        ].join('\n');
      } else if (/Adversarial Challenge Mandate/i.test(JSON.stringify(parsed.input || ''))) {
        outputText = [
          'Stance: conditional — Needs rate limiting.',
          'Confidence: high',
          '## Challenged Assumptions',
          '- Assumes input email is sanitized upstream.',
          '## Edge Cases & Failure Modes',
          '- Unbounded login attempts enable brute force.',
          '## Blind Spots & Counterexamples',
          '- Unicode homoglyph emails bypass naive filters.',
          '## Stress-Test Verdict',
          'Add rate limiting and strict parameterization.',
        ].join('\n');
      } else if (/Consensus Response Format/i.test(JSON.stringify(parsed.input || ''))) {
        outputText = [
          `Stance: support — ${parsed.model} recommends parameterized queries.`,
          'Confidence: high (88%)',
          'Key Points:',
          '- Parameterized queries eliminate SQL injection risk completely.',
          `- Verified by ${parsed.model}.`,
          'Recommendation: Refactor login() to use parameterized statements.',
        ].join('\n');
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `resp_${requests.length}`,
        model: parsed.model,
        output_text: outputText,
        usage: { input_tokens: 250, output_tokens: 90 },
      }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: `http://127.0.0.1:${port}` },
    routing_policy: { default_tier: 'sonnet', failover_mode: 'subscription_only', auto_effort: false },
    tiers: {
      sonnet: {
        consult_model: 'codex/gpt-6.2-sol',
        exec_model: 'codex/gpt-6.2-sol',
        reasoning_effort: 'medium',
        fallback_models: ['claude/sonnet', 'gemini/gemini-2.5-pro'],
      },
    },
  }));

  const tools = createExecutionTools({ configPath, sessionsDir });

  // 1. Default mode="consult" remains 100% backward-compatible
  const defaultRes = await tools.consult.execute({ goal: 'Quick sanity check' });
  assert.equal(defaultRes.model, 'codex/gpt-6.2-sol');
  assert.match(defaultRes.text, /mode=consult/);
  assert.match(defaultRes.text, /Single consult reply from codex\/gpt-6\.2-sol/);
  assert.equal(defaultRes.synthesis, undefined, 'default consult mode should not alter legacy return shape');

  // 2. mode="challenge" with file attachment
  const challengeRes = await tools.consult.execute({
    goal: 'Challenge our login implementation',
    mode: 'challenge',
    cwd: repoDir,
    file_paths: ['app.mjs'],
  });
  assert.equal(challengeRes.mode, 'challenge');
  assert.equal(challengeRes.synthesis.challenge_summary.challenged_assumptions.length, 1);
  assert.match(challengeRes.summary, /mode=challenge/);

  // 3. mode="codereview" with explicit models
  const reviewRes = await tools.consult.execute({
    goal: 'Audit app.mjs',
    mode: 'codereview',
    models: ['codex/gpt-6.2-sol', 'claude/sonnet'],
    cwd: repoDir,
    file_paths: ['app.mjs'],
  });
  assert.equal(reviewRes.mode, 'codereview');
  assert.equal(reviewRes.succeeded_models.length, 2);
  assert.equal(reviewRes.synthesis.severity_counts.critical, 1);
  assert.equal(reviewRes.synthesis.findings[0].corroborated_by.length, 2);

  // 4. mode="consensus" where 1 model returns 429 -> partial consensus succeeds + trips sharedBreaker
  failClaudeWith429 = true;
  requests.length = 0;
  const partialConsensus = await tools.consult.execute({
    goal: 'Should we switch login to prepared statements?',
    mode: 'consensus',
    models: ['codex/gpt-6.2-sol', 'claude/sonnet', 'gemini/gemini-2.5-pro'],
  });
  assert.equal(partialConsensus.mode, 'consensus');
  assert.equal(partialConsensus.degraded, true);
  assert.equal(partialConsensus.succeeded_models.length, 2);
  assert.deepEqual(partialConsensus.failed_models, ['claude/sonnet']);
  assert.equal(getSharedBreaker(sessionsDir).isOpen(modelBreakerKey('claude/sonnet')), true);

  // 5. Subsequent consensus skips claude/sonnet immediately without sending HTTP request to it
  requests.length = 0;
  const skippedConsensus = await tools.consult.execute({
    goal: 'Follow-up consensus after breaker open',
    mode: 'consensus',
    models: ['codex/gpt-6.2-sol', 'claude/sonnet', 'gemini/gemini-2.5-pro'],
  });
  assert.equal(skippedConsensus.degraded, true);
  assert.equal(skippedConsensus.skipped_models.length, 1);
  assert.equal(skippedConsensus.skipped_models[0].model, 'claude/sonnet');
  assert.ok(!requests.some((r) => r.model === 'claude/sonnet'), 'must not call model with open sharedBreaker');
});

test('worktree-race: deterministic scoreRaceCandidates ranking across verify, completion, blast radius, cost & latency', () => {
  const scorecard = scoreRaceCandidates([
    {
      id: 'fail-verify',
      cli: 'claude',
      model: 'claude/sonnet',
      completed: true,
      verify_passed: false,
      diff: { files_changed: 1, insertions: 1, deletions: 1, lines_changed: 2 },
      cost_usd: 0.001,
      elapsed_ms: 500,
    },
    {
      id: 'errored',
      cli: 'gemini',
      model: 'gemini/gemini-2.5-pro',
      completed: false,
      error: 'timeout',
      verify_passed: false,
      diff: { files_changed: 0, insertions: 0, deletions: 0, lines_changed: 0 },
      cost_usd: 0,
      elapsed_ms: 100,
    },
    {
      id: 'pass-bloated',
      cli: 'codex',
      model: 'codex/gpt-6.3-astra',
      completed: true,
      verify_passed: true,
      diff: { files_changed: 3, insertions: 40, deletions: 10, lines_changed: 50 },
      cost_usd: 0.02,
      elapsed_ms: 2000,
    },
    {
      id: 'pass-minimal-expensive',
      cli: 'claude',
      model: 'claude/opus',
      completed: true,
      verify_passed: true,
      diff: { files_changed: 1, insertions: 1, deletions: 1, lines_changed: 2 },
      cost_usd: 0.05,
      elapsed_ms: 1200,
    },
    {
      id: 'pass-minimal-cheap-slow',
      cli: 'codex',
      model: 'codex/gpt-6.2-sol',
      completed: true,
      verify_passed: true,
      diff: { files_changed: 1, insertions: 1, deletions: 1, lines_changed: 2 },
      cost_usd: 0.004,
      elapsed_ms: 3500,
    },
    {
      id: 'pass-minimal-cheap-fast',
      cli: 'codex',
      model: 'codex/gpt-6.2-sol',
      completed: true,
      verify_passed: true,
      diff: { files_changed: 1, insertions: 1, deletions: 1, lines_changed: 2 },
      cost_usd: 0.004,
      elapsed_ms: 900,
    },
  ]);

  assert.deepEqual(scorecard.ranking, [
    'pass-minimal-cheap-fast',
    'pass-minimal-cheap-slow',
    'pass-minimal-expensive',
    'pass-bloated',
    'fail-verify',
    'errored',
  ]);
  assert.equal(scorecard.winner_id, 'pass-minimal-cheap-fast');
  assert.equal(scorecard.table.length, 6);
  assert.match(scorecard.markdown, /Worktree Race Scorecard/);
  assert.match(scorecard.markdown, /Recommended Winner:.*`pass-minimal-cheap-fast`/);
});

test('worktree-race end-to-end: createWorktreeRace -> scoreRaceCandidates -> applyRaceWinner on real temp git repo', async (t) => {
  const root = makeTempDir(t, 'gempt-race-e2e-');
  const repoDir = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const worktreesDir = join(root, 'worktrees');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(worktreesDir, { recursive: true });
  initTempGitRepo(repoDir);

  const raceEnv = { ...process.env, GEMPT_WORKTREES_DIR: worktreesDir, GEMPT_SESSIONS_DIR: sessionsDir };

  // Track concurrency & distinct isolated worktrees
  let activeExecs = 0;
  let maxConcurrent = 0;
  const seenWorktrees = new Set();

  const race = await createWorktreeRace({
    cwd: repoDir,
    goal: 'Fix add(a, b) bug in math.mjs so verify.mjs passes with minimal diff.',
    verifyCmd: 'node verify.mjs',
    sessionsDir,
    env: raceEnv,
    candidates: [
      { id: 'sol-clean', cli: 'codex', model: 'codex/gpt-6.2-sol', effort: 'medium' },
      { id: 'astra-bloated', cli: 'codex', model: 'codex/gpt-6.3-astra', effort: 'high' },
      { id: 'gemini-broken', cli: 'gemini', model: 'gemini/gemini-2.5-pro', effort: 'medium' },
    ],
    executor: async ({ candidate, cwd, worktreePath }) => {
      activeExecs += 1;
      maxConcurrent = Math.max(maxConcurrent, activeExecs);
      seenWorktrees.add(worktreePath);
      await new Promise((r) => setTimeout(r, 40));
      activeExecs -= 1;

      if (candidate.id === 'sol-clean') {
        // Minimal 1-line fix + small new helper note to verify untracked file application too
        const fixed = readFileSync(join(cwd, 'math.mjs'), 'utf8').replace('return a - b; // intentional bug to fix in race', 'return a + b;');
        writeFileSync(join(cwd, 'math.mjs'), fixed);
        writeFileSync(join(cwd, 'RACE_NOTES.txt'), 'Fixed by sol-clean\n');
        return {
          ok: true,
          text: 'Fixed subtraction typo in add().',
          usage: { input_tokens: 1200, cached_input_tokens: 600, output_tokens: 150 },
        };
      }
      if (candidate.id === 'astra-bloated') {
        // Passes verify, but changes more files/lines and costs more
        const fixed = readFileSync(join(cwd, 'math.mjs'), 'utf8')
          .replace('return a - b; // intentional bug to fix in race', '// refactored\n  const sum = Number(a) + Number(b);\n  return sum;');
        writeFileSync(join(cwd, 'math.mjs'), fixed);
        writeFileSync(join(cwd, 'extra-1.txt'), 'line1\nline2\nline3\nline4\n');
        writeFileSync(join(cwd, 'extra-2.txt'), 'more bloat\n');
        return {
          ok: true,
          text: 'Refactored add() and added docs.',
          usage: { input_tokens: 4000, output_tokens: 800 },
        };
      }
      // gemini-broken introduces a wrong implementation so verifyCmd fails
      const broken = readFileSync(join(cwd, 'math.mjs'), 'utf8').replace('return a - b; // intentional bug to fix in race', 'return a * b;');
      writeFileSync(join(cwd, 'math.mjs'), broken);
      return {
        ok: true,
        text: 'Attempted fix.',
        usage: { input_tokens: 900, output_tokens: 100 },
      };
    },
  });

  assert.equal(maxConcurrent, 3, 'all 3 race candidates should run concurrently in parallel');
  assert.equal(seenWorktrees.size, 3, 'each candidate must receive its own isolated share worktree');
  assert.equal(race.status, 'completed');
  assert.equal(race.recommended_winner_id, 'sol-clean');
  assert.deepEqual(race.ranking, ['sol-clean', 'astra-bloated', 'gemini-broken']);

  const solCand = race.candidates.find((c) => c.id === 'sol-clean');
  const astraCand = race.candidates.find((c) => c.id === 'astra-bloated');
  const geminiCand = race.candidates.find((c) => c.id === 'gemini-broken');
  assert.equal(solCand.verify_passed, true);
  assert.equal(astraCand.verify_passed, true);
  assert.equal(geminiCand.verify_passed, false);
  assert.ok(solCand.cost_usd > 0 && astraCand.cost_usd > solCand.cost_usd);
  assert.ok(solCand.diff.files_changed < astraCand.diff.files_changed);

  // Race record persisted & queryable via getWorktreeRace / listWorktreeRaces
  const expectedFile = join(sessionsDir, 'races', `${race.race_id}.json`);
  assert.equal(existsSync(expectedFile), true);
  const loaded = getWorktreeRace(sessionsDir, race.race_id);
  assert.equal(loaded.race_id, race.race_id);
  assert.equal(loaded.recommended_winner_id, 'sol-clean');
  const listed = listWorktreeRaces(sessionsDir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].race_id, race.race_id);

  // Source repo is still untouched before applyRaceWinner
  assert.match(readFileSync(join(repoDir, 'math.mjs'), 'utf8'), /return a - b;/);
  assert.equal(existsSync(join(repoDir, 'RACE_NOTES.txt')), false);

  // Make a non-overlapping edit to target repo to exercise threeWay: true apply!
  writeFileSync(
    join(repoDir, 'math.mjs'),
    readFileSync(join(repoDir, 'math.mjs'), 'utf8').replace('return a * b;', 'return a * b; // concurrent main edit'),
  );

  // Apply winner and prune losing worktrees
  const applied = applyRaceWinner({
    raceId: race.race_id,
    winnerId: 'sol-clean',
    sessionsDir,
    cwd: repoDir,
    threeWay: true,
    pruneLosers: true,
    env: raceEnv,
  });

  assert.equal(applied.ok, true);
  assert.equal(applied.winner_id, 'sol-clean');
  assert.equal(applied.apply_result.applied, true);
  assert.equal(applied.pruned_losers.length, 2);
  assert.ok(applied.pruned_losers.every((item) => item.pruned === true));

  // Verify winner changes landed cleanly in target repo & verify.mjs passes in target repo!
  const finalMath = readFileSync(join(repoDir, 'math.mjs'), 'utf8');
  assert.match(finalMath, /return a \+ b;/);
  assert.match(finalMath, /concurrent main edit/, '3-way merge should preserve non-overlapping target edit');
  assert.equal(readFileSync(join(repoDir, 'RACE_NOTES.txt'), 'utf8'), 'Fixed by sol-clean\n');
  const verifyOut = execFileSync(process.execPath, ['verify.mjs'], { cwd: repoDir, encoding: 'utf8' });
  assert.match(verifyOut, /verify ok/);

  // Verify losing worktrees were removed from disk
  assert.equal(existsSync(astraCand.worktree_path), false, 'losing worktree astra-bloated must be pruned');
  assert.equal(existsSync(geminiCand.worktree_path), false, 'losing worktree gemini-broken must be pruned');
  assert.equal(existsSync(solCand.worktree_path), true, 'winner worktree kept unless pruneWinner=true');

  // Verify persisted race record reflects applied state and pruned losers
  const afterApply = getWorktreeRace(sessionsDir, race.race_id);
  assert.equal(afterApply.status, 'applied');
  assert.equal(afterApply.winner_id, 'sol-clean');
  assert.ok(afterApply.applied_at);
  assert.equal(afterApply.candidates.find((c) => c.id === 'astra-bloated').worktree_pruned, true);
  assert.equal(afterApply.candidates.find((c) => c.id === 'gemini-broken').worktree_pruned, true);
});
