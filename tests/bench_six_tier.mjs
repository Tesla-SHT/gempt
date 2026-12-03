import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfigPath } from '../core/config.mjs';
import { readHostFreshRatio } from '../core/host-fresh.mjs';
import { handleTool } from '../core/mcp-server.mjs';
import { childRuns, compactRunReceipt, interruptRun, listActiveRoster, readRun, waitForRuns } from '../core/runs.mjs';
import { startServer } from '../magpie_plugin/lib/server.mjs';

const source = JSON.parse(readFileSync(resolveConfigPath(), 'utf8'));
const root = mkdtempSync(join(tmpdir(), 'gempt-six-tier-'));
const settings = join(root, 'settings');
mkdirSync(settings);
const configPath = join(settings, 'config.json');
const sessionsDir = join(root, 'sessions');
const model = process.env.GEMPT_BENCH_CODEX_MODEL || 'codex/gpt-6.2-sol';
const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir,
  GEMPT_WORKSPACE_ROOT: root, GEMPT_DISABLE_CIM: '1', GEMPT_DISABLE_IPC_DISPATCH: '1', GEMPT_CODEX_HOME: join(root, 'codex-home'),
  GEMPT_APP_SERVER_STATE: join(root, 'app-server.json') };
const options = { configPath, sessionsDir, env };
const config = { ...source, sessionsDir, routing_policy: { ...source.routing_policy, default_tier: 'sonnet',
  concurrency: 'auto', pairings: {}, mcp_effort: 'low', auto_effort: false },
  codex: { ...source.codex, default_sandbox: 'workspace-write', network_access: false },
  tiers: { ...source.tiers, sonnet: { ...source.tiers?.sonnet, exec_model: model, consult_model: model, reasoning_effort: 'low' } } };
const tasks = [
  { name: 'clamp', brief: 'For clamp(x, min, max) = Math.max(min, Math.min(max, x)), evaluate x = -4, 9, 3 with min = 0 and max = 5. Return CLAMP=<comma-separated answers in order>. This is a reasoning task. Use no shell commands.' },
  { name: 'slug', brief: 'For slug(text) = text.trim().toLowerCase().replace(/\\s+/g, "-"), evaluate "  Two   WORDS " and "single". Return SLUG=<comma-separated answers in order>. This is a reasoning task. Use no shell commands.' },
];
const verification = 'Independently verify both answers against the formulas and cases. Report CLAMP= followed by the three answers, SLUG= followed by both answers, and VERIFY=pass if they agree. Use no shell commands.';
const verifyOutputs = (result) => {
  assert.match(result, /CLAMP=0,\s*5,\s*3/);
  assert.match(result, /SLUG=two-words,\s*single/);
  assert.match(result, /VERIFY=pass/i);
};

async function measure(profile) {
  config.routing_policy.work_split = profile;
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const cwd = join(root, profile);
  mkdirSync(cwd);
  const base = { cwd, access: 'inspect', host_conversation_id: `six-tier-live-${profile}`, cli: 'codex', timeout_sec: 180 };
  const plannerPackets = [];
  const started = performance.now();
  const dispatch = async (name, args) => {
    plannerPackets.push({ name, args });
    const result = await handleTool(name, { ...base, ...args }, env, options);
    assert.equal(Boolean(result.isError), false, result.content[0]?.text);
    plannerPackets.push(JSON.parse(result.content[0].text));
    return plannerPackets.at(-1);
  };
  const waitForReceipts = async (ids) => {
    plannerPackets.push({ wait: ids });
    const { runs } = await waitForRuns(ids, { ...options, waitAll: true, timeoutSec: 240 });
    for (const run of Object.values(runs)) {
      assert.equal(run.state, 'finished', `${run.actor || run.run_id}: ${run.error || run.state}`);
      plannerPackets.push(compactRunReceipt(run));
    }
    return Object.values(runs);
  };
  let lead;
  if (profile === 'delegate') {
    const workers = await Promise.all(tasks.map((task) => handleTool('gpt_swarm', { ...base, ...task, action: 'add' }, env, options)));
    for (const [index, result] of workers.entries()) {
      plannerPackets.push({ name: 'gpt_swarm', args: tasks[index] }, JSON.parse(result.content[0].text));
    }
    const receipts = await waitForReceipts(workers.flatMap((response) => JSON.parse(response.content[0].text).workers.map((worker) => worker.run_id)));
    const verifier = await dispatch('gpt_run', { goal: [verification, ...tasks.map(({ brief }) => brief),
      ...receipts.map((run) => run.result.text)].join('\n') });
    const [result] = await waitForReceipts([verifier.run_id]);
    verifyOutputs(result.result.text);
  } else {
    lead = await dispatch('gpt_run', { access: 'inspect', goal: [
      'This benchmark has two independent reasoning cases and an independent validation step.',
      'Use board_swarm to assign both cases to two named helpers, then call board_join to get their receipts.',
      ...tasks.map(({ name, brief }) => `${name} helper. ${brief}`), verification,
    ].join('\n') });
    const [result] = await waitForReceipts([lead.run_id]);
    verifyOutputs(result.result.text);
    const children = childRuns(lead.run_id, sessionsDir);
    assert.equal(children.length, 2);
    assert.ok(children.every((run) => run.root_run_id === lead.run_id && run.depth === 1 && run.state === 'finished'));
    assert.equal(readRun(lead.run_id, sessionsDir).actor, 'lead');
  }
  const transcriptPath = join(root, `gemini-${profile}.jsonl`);
  const estimatedGeminiTokens = plannerPackets.reduce((sum, packet) => sum + Math.ceil(Buffer.byteLength(JSON.stringify(packet)) / 4), 0);
  writeFileSync(transcriptPath, JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini', input_tokens: estimatedGeminiTokens }) + '\n');
  const ratio = readHostFreshRatio(base.host_conversation_id, { ...options, profile, transcriptPath });
  assert.ok(ratio.gpt_fresh_tokens > 0, 'Expected live GPT usage');
  return { profile, gemini_dispatches: plannerPackets.filter((packet) => packet.name).length,
    gemini_waits: plannerPackets.filter((packet) => packet.wait).length, estimated_gemini_fresh_tokens: estimatedGeminiTokens,
    gpt_fresh_tokens: ratio.gpt_fresh_tokens, estimated_gpt_share_pct: ratio.actual_gpt_share,
    helpers: lead ? childRuns(lead.run_id, sessionsDir).length : 0,
    elapsed_seconds: Math.round((performance.now() - started) / 100) / 10 };
}

let server;
try {
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  server = await startServer({ configPath, sessionsDir, port: 0, manageAppServer: true,
    appServerOptions: { env, port: 0, healthIntervalMs: 0 } });
  const status = await server.appServer.ensureRunning();
  assert.ok(status.running, status.error);
  const delegate = await measure('delegate');
  const autopilot = await measure('autopilot');
  const reduction = Math.round(100 * (1 - autopilot.estimated_gemini_fresh_tokens / delegate.estimated_gemini_fresh_tokens));
  console.log(JSON.stringify({ source: 'live GPT usage; Gemini coordination estimated from serialized tool packets (UTF-8 bytes / 4)',
    delegate, autopilot, estimated_gemini_reduction_pct: reduction }, null, 2));
  assert.ok(autopilot.estimated_gpt_share_pct >= 90 && reduction > 0);
} finally {
  for (const run of listActiveRoster({ sessionsDir, limit: 32 })) {
    await interruptRun(run.run_id, options).catch(() => {});
  }
  await server?.close();
  if (process.argv.includes('--keep-tmp')) console.error(`Retained ${root}`);
  else rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}
