import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { EFFORT_RANK } from '../core/config.mjs';
import { scoreEconomistActions } from '../core/economist.mjs';

test('explicitSessionId + explicitFresh never returns an infeasible continue decision with Infinity cost', () => {
  const nowMs = Date.parse('2026-12-13T12:00:00Z');
  const finishedAt = new Date(nowMs - 30_000).toISOString();
  const candidate = {
    run_id: 'e'.repeat(32),
    session_id: 'exec-explicit-both',
    host_conversation_id: 'host-1',
    cwd: '/tmp/ws',
    cli: 'codex',
    model: 'codex/gpt-6.2-sol',
    state: 'finished',
    finished_at: finishedAt,
    result: { usage: { input_tokens: 10_000, cached_input_tokens: 0, output_tokens: 0 } },
  };
  const prior = {
    session_id: 'exec-explicit-both',
    mode: 'exec',
    host_conversation_id: 'host-1',
    cwd: '/tmp/ws',
    cli: 'codex',
    model: 'codex/gpt-6.2-sol',
    native_session_id: 'thr_explicit',
    codex_thread_id: 'thr_explicit',
    sandbox: 'workspace-write',
    turn_details: {
      1: {
        run_id: 'e'.repeat(32),
        host_conversation_id: 'host-1',
        usage: { input_tokens: 10_000, cached_input_tokens: 0, output_tokens: 0 },
      },
    },
  };

  const scored = scoreEconomistActions({
    goal: 'Test explicitSessionId and explicitFresh combined',
    explicitSessionId: true,
    explicitFresh: true,
    target: { cli: 'codex', model: 'codex/gpt-6.2-sol', effort: 'medium', tier: 'sonnet' },
    candidates: [candidate],
    priorsBySession: new Map([[candidate.session_id, prior]]),
    cfg: {},
    nowMs,
  });

  const winnerCandidate = scored.candidates.find((c) => c.action === scored.chosen_action);
  assert.equal(winnerCandidate?.feasible, true);
  assert.ok(Number.isFinite(scored.chosen_est_cost), `expected finite chosen_est_cost, got ${scored.chosen_est_cost}`);
  assert.ok(!(scored.chosen_action === 'continue' && scored.reason === 'explicit_fresh'));
});

test('Astra model enforces medium effort floor even when incoming target effort is low', () => {
  const scored = scoreEconomistActions({
    goal: 'typo fix in README',
    access: 'inspect',
    target: {
      cli: 'codex',
      model: 'codex/gpt-6.3-astra',
      effort: 'low',
      tier: 'fable',
      fallbackModels: [],
    },
    candidates: [],
    priorsBySession: new Map(),
    cfg: {
      tiers: {
        sonnet: { exec_model: 'codex/gpt-6.3-astra', consult_model: 'codex/gpt-6.3-astra' },
      },
    },
    nowMs: Date.parse('2026-12-13T12:00:00Z'),
  });

  assert.equal(scored.selected_model, 'codex/gpt-6.3-astra');
  assert.ok(
    EFFORT_RANK[scored.selected_effort] >= EFFORT_RANK.medium,
    `expected Astra effort >= medium, got '${scored.selected_effort}'`,
  );
});

test('classifyWithUtilityModel timeout timer keeps event loop alive until timeout fallback settles', () => {
  const economistUrl = pathToFileURL(new URL('../core/economist.mjs', import.meta.url).pathname).href;
  const script = `
    import assert from 'node:assert/strict';
    import { evaluateEconomist } from ${JSON.stringify(economistUrl)};
    const res = await evaluateEconomist({
      goal: 'Check status',
      access: 'inspect',
      target: { cli: 'codex', model: 'codex/gpt-6.2-sol', effort: 'medium', tier: 'sonnet' },
      candidates: [],
      priorsBySession: new Map(),
      cfg: {
        utility: { model: 'westlake-a/deepseek-flash', use_as_classifier: true },
        economist: { enabled: true, mode: 'active', classifier_timeout_ms: 80 },
      },
    }, {
      classifierImpl: ({ signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')));
      }),
    });
    assert.equal(res.classifier.used, false);
    assert.equal(res.classifier.fallback, true);
    assert.match(res.classifier.error, /timed out/i);
    console.log(JSON.stringify({ ok: true, error: res.classifier.error }));
  `;
  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(proc.status, 0, `expected exit 0, got ${proc.status}; stderr=${proc.stderr}`);
  assert.match(proc.stdout, /"ok":true/);
});
