import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCliContractChecks, runDoctor } from '../core/cli-doctor.mjs';
import { handleTool } from '../core/mcp-server.mjs';
import {
  captureProcessIdentity,
  compareProcessIdentity,
  parseLinuxProcStarttime,
  parseWindowsCreationDate,
} from '../core/process-identity.mjs';
import { reapDeadLocalRuns } from '../core/reaper.mjs';
import { terminateProcessTree } from '../core/runners/detect.mjs';
import { isFlowModuleSource, listAvailableFlows, resolveNamedFlow } from '../core/workflow-loader.mjs';
import { dispatchWorkflow, executeWorkflowScript } from '../core/workflow-runtime.mjs';
import {
  buildWorkflowTrace,
  renderTraceMarkdown,
  renderTraceMermaid,
  upsertTraceInMarkdown,
} from '../core/workflow-trace.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const GEMPT_BIN = join(REPO_ROOT, 'bin', 'gempt.mjs');

function makeTempDir(prefix = 'gempt-cospan-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@gempt.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'GemPT Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'app.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('workflow-trace: aggregates timing, tokens, USD cost, bottleneck, Mermaid & idempotent markdown upsert', () => {
  const t0 = 1_700_000_000_000;
  const trace = buildWorkflowTrace({
    workflowId: 'wf-trace-1',
    description: 'Security Audit Flow',
    startedAtMs: t0,
    finishedAtMs: t0 + 15_000,
    phases: [
      { name: 'Plan', started_at: new Date(t0).toISOString(), runs: ['r1', 'r2'], logs: [] },
      { name: 'Implement', started_at: new Date(t0 + 4_000).toISOString(), runs: ['r3'], logs: [] },
    ],
    runs: [
      {
        run_id: 'r1',
        cli: 'codex',
        model: 'gpt-5.4',
        role: 'Architect',
        phase: 'Plan',
        state: 'finished',
        started_at: new Date(t0 + 100).toISOString(),
        finished_at: new Date(t0 + 3_100).toISOString(),
        usage: { input_tokens: 1000, output_tokens: 500 },
      },
      {
        run_id: 'r2',
        cli: 'claude',
        model: 'claude-sonnet-4-6',
        role: 'Reviewer',
        phase: 'Plan',
        state: 'finished',
        started_at: new Date(t0 + 200).toISOString(),
        finished_at: new Date(t0 + 2_200).toISOString(),
        usage: { input_tokens: 800, output_tokens: 200 },
      },
      {
        run_id: 'r3',
        cli: 'codex',
        model: 'gpt-5.4',
        role: 'Builder',
        phase: 'Implement',
        state: 'finished',
        started_at: new Date(t0 + 4_000).toISOString(),
        finished_at: new Date(t0 + 14_000).toISOString(),
        usage: { input_tokens: 4000, output_tokens: 1000 },
      },
    ],
  });

  assert.equal(trace.total_elapsed_ms, 15_000);
  assert.equal(trace.runs.length, 3);
  assert.equal(trace.phases.length, 2);
  assert.equal(trace.tokens.fresh_input, 5800);
  assert.equal(trace.tokens.output, 1700);
  assert.ok(trace.total_cost_usd > 0);
  assert.equal(trace.bottleneck?.phase, 'Implement');

  const mermaid = renderTraceMermaid(trace);
  assert.match(mermaid, /flowchart LR/);
  assert.match(mermaid, /Plan/);
  assert.match(mermaid, /Implement/);

  const md = renderTraceMarkdown(trace);
  assert.match(md, /### GemPT Workflow Trace · Security Audit Flow/);
  assert.match(md, /```mermaid/);

  const doc1 = upsertTraceInMarkdown('# PR Summary\n\nAll tests pass.', trace);
  assert.match(doc1, /<!-- gempt-workflow-trace:start -->/);
  assert.match(doc1, /<!-- gempt-workflow-trace:end -->/);

  const doc2 = upsertTraceInMarkdown(doc1, { ...trace, description: 'Security Audit Flow v2' });
  assert.equal((doc2.match(/<!-- gempt-workflow-trace:start -->/g) || []).length, 1);
  assert.match(doc2, /Security Audit Flow v2/);
  assert.doesNotMatch(doc2, /Security Audit Flow\n/);
});

test('workflow-loader: resolves repo-local .gempt/flows over global and imports sibling .md prompt via ESM loader', async () => {
  const dir = makeTempDir();
  const cfgDir = makeTempDir('gempt-cfg-');
  try {
    const repoFlowDir = join(dir, '.gempt', 'flows', 'audit');
    const globalFlowDir = join(cfgDir, 'flows', 'audit');
    const globalOnlyDir = join(cfgDir, 'flows', 'triage');
    mkdirSync(repoFlowDir, { recursive: true });
    mkdirSync(globalFlowDir, { recursive: true });
    mkdirSync(globalOnlyDir, { recursive: true });

    writeFileSync(join(repoFlowDir, 'spec.md'), '# Repo Audit Rubric\nCheck SQL injection.\n', 'utf8');
    writeFileSync(join(repoFlowDir, 'flow.mjs'), [
      "import rubric from './" + "spec.md';",
      'export default async function ({ harness, prompt, trace }) {',
      "  const res = await harness('codex/gpt-5.4', { readonly: true, prompt: rubric + '\\nTask: ' + prompt });",
      "  return { res, hasMermaid: trace.mermaid().includes('flowchart LR') };",
      '}',
      '',
    ].join('\n'), 'utf8');
    writeFileSync(join(globalFlowDir, 'flow.mjs'), 'export default async function () { return "global"; }\n', 'utf8');
    writeFileSync(join(globalOnlyDir, 'flow.mjs'), 'export default async function () { return "triage"; }\n', 'utf8');

    const configPath = join(cfgDir, 'config.json');
    writeFileSync(configPath, '{}', 'utf8');

    const listed = listAvailableFlows({ cwd: dir, configPath });
    assert.deepEqual(
      listed.map((f) => `${f.name}:${f.scope}`),
      ['audit:repo', 'triage:global'],
    );

    const resolved = resolveNamedFlow('audit', { cwd: dir, configPath });
    assert.equal(resolved.scope, 'repo');
    assert.equal(resolved.path, join(repoFlowDir, 'flow.mjs'));

    const dispatches = [];
    const outcome = await executeWorkflowScript({
      scriptPath: 'audit',
      cwd: dir,
      configPath,
      sessionsDir: join(cfgDir, 'sessions'),
      args: { prompt: 'Inspect login route' },
      dispatchRunImpl: async (dispatchArgs) => {
        dispatches.push(dispatchArgs);
        return {
          run_id: dispatchArgs.run_id,
          session_id: 'sess-md-1',
          cli: dispatchArgs.cli,
          model: dispatchArgs.model,
          text: 'NO_VULNS_FOUND',
          usage: { input_tokens: 200, output_tokens: 40 },
          cwd: dispatchArgs.cwd,
        };
      },
    });

    assert.equal(outcome.ok, true);
    assert.equal(outcome.result.res, 'NO_VULNS_FOUND');
    assert.equal(outcome.result.hasMermaid, true);
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].cli, 'codex');
    assert.equal(dispatches[0].model, 'gpt-5.4');
    assert.equal(dispatches[0].access, 'inspect');
    assert.match(dispatches[0].goal, /# Repo Audit Rubric/);
    assert.match(dispatches[0].goal, /Inspect login route/);
    assert.equal(outcome.trace.tokens.fresh_input, 200);
    assert.equal(outcome.trace.tokens.output, 40);
    assert.ok(outcome.trace.total_cost_usd > 0);

    // MCP gpt_swarm(action="workflow", op="list") returns discovered flows
    const mcpRes = await handleTool('gpt_swarm', { action: 'workflow', op: 'list', cwd: dir }, process.env, {
      configPath,
      sessionsDir: join(cfgDir, 'sessions'),
      root: dir,
    });
    const mcpData = JSON.parse(mcpRes.content[0].text);
    assert.equal(mcpData.ok, true);
    assert.equal(mcpData.count, 2);
    assert.equal(mcpData.flows[0].name, 'audit');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('workflow-runtime: synthesize() enforces read-only anonymous proposals and refine() reuses evaluator session + Scope Freeze', async () => {
  const dir = makeTempDir();
  const sessionsDir = join(dir, '.sessions');
  try {
    initGitRepo(dir);
    const dispatches = [];
    let evalRound = 0;

    const script = `
phase('Synthesize');
const synth = await synthesize(
  ['codex/gpt-5.4', 'claude/claude-sonnet-4-6'],
  { prompt: 'Propose caching design', judge: 'gemini/gemini-2.5-pro' },
);

phase('Build & Refine');
const coder = harness('codex/gpt-5.4', { role: 'Coder', workspace: 'share' });
await coder.run('Implement: ' + synth.synthesis);

const evalHandle = harness('claude/claude-sonnet-4-6', { role: 'Critic', readonly: true });
const llmRefined = await refine(coder, {
  evaluator: evalHandle,
  maxRounds: 2,
  criteria: 'Ensure no race conditions',
});

const fnRefined = await refine(coder, {
  evaluator: async (h, ctx) => ({
    passed: ctx.round >= 1,
    summary: 'JS check ok for ' + h.role,
  }),
  maxRounds: 1,
});

return {
  sameHandle: llmRefined.handle === coder,
  synthSummary: synth.synthesis,
  llmPassed: llmRefined.passed,
  llmRounds: llmRefined.rounds,
  fnPassed: fnRefined.passed,
  fnSummary: fnRefined.summary,
};
`;

    const outcome = await executeWorkflowScript({
      script,
      cwd: dir,
      sessionsDir,
      dispatchRunImpl: async (dispatchArgs) => {
        dispatches.push(dispatchArgs);
        if (dispatchArgs.goal.includes('### Proposal A') && dispatchArgs.goal.includes('### Proposal B')) {
          return {
            run_id: dispatchArgs.run_id,
            session_id: 'sess-judge',
            cli: dispatchArgs.cli,
            model: dispatchArgs.model,
            text: 'Unified Cache Plan',
            usage: { input_tokens: 200, output_tokens: 80 },
            cwd: dispatchArgs.cwd,
          };
        }
        if (dispatchArgs.title?.startsWith('Proposal') || dispatchArgs.goal.includes('Propose caching design')) {
          return {
            run_id: dispatchArgs.run_id,
            session_id: `sess-${dispatchArgs.cli}`,
            cli: dispatchArgs.cli,
            model: dispatchArgs.model,
            text: `Plan from ${dispatchArgs.cli}`,
            usage: { input_tokens: 100, output_tokens: 50 },
            cwd: dispatchArgs.cwd,
          };
        }
        if (dispatchArgs.cli === 'claude' && dispatchArgs.goal.includes('Review round')) {
          evalRound += 1;
          const verdict = evalRound === 1
            ? { verdict: 'revise', summary: 'Fix null check', feedback: 'Guard cache key null' }
            : { verdict: 'pass', summary: 'Clean', feedback: '' };
          return {
            run_id: dispatchArgs.run_id,
            session_id: dispatchArgs.session_id || 'sess-eval-sticky',
            cli: 'claude',
            model: dispatchArgs.model,
            text: JSON.stringify(verdict),
            usage: { input_tokens: 150, output_tokens: 60 },
            cwd: dispatchArgs.cwd,
          };
        }
        // Coder turn: edit app.txt in share worktree so L0 manifest has a real git diff
        writeFileSync(join(dispatchArgs.cwd, 'app.txt'), `v2-${dispatches.length}\n`, 'utf8');
        return {
          run_id: dispatchArgs.run_id,
          session_id: dispatchArgs.session_id || 'sess-coder-sticky',
          cli: dispatchArgs.cli,
          model: dispatchArgs.model,
          text: 'Updated app.txt',
          usage: { input_tokens: 300, output_tokens: 100 },
          cwd: dispatchArgs.cwd,
        };
      },
    });

    assert.equal(outcome.ok, true);
    assert.equal(outcome.result.sameHandle, true);
    assert.equal(outcome.result.synthSummary, 'Unified Cache Plan');
    assert.equal(outcome.result.llmPassed, true);
    assert.equal(outcome.result.llmRounds, 2);
    assert.equal(outcome.result.fnPassed, true);
    assert.equal(outcome.result.fnSummary, 'JS check ok for Coder');

    // Proposals must be forced read-only (access: 'inspect')
    const proposalCalls = dispatches.filter((d) => d.goal.includes('Propose caching design') && !d.goal.includes('### Proposal A'));
    assert.equal(proposalCalls.length, 2);
    assert.ok(proposalCalls.every((d) => d.access === 'inspect'));

    // Evaluator round 2 must reuse session_id, run in coder's share worktree, and include [Scope Freeze]
    const evalCalls = dispatches.filter((d) => d.cli === 'claude' && d.goal.includes('Review round'));
    assert.equal(evalCalls.length, 2);
    assert.equal(evalCalls[0].access, 'inspect');
    assert.equal(evalCalls[1].access, 'inspect');
    assert.equal(evalCalls[1].session_id, 'sess-eval-sticky');
    assert.match(evalCalls[1].goal, /\[Scope Freeze\]/);
    assert.notEqual(evalCalls[0].cwd, dir); // Evaluated inside coder's share worktree
    assert.match(evalCalls[0].goal, /app\.txt/); // L0 manifest included modified file
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('process-identity: parses Linux/Windows start times, guards terminateProcessTree, and detects pid_reused in reaper', async () => {
  // Linux /proc/<pid>/stat with spaces and nested parens in comm field
  const sampleStat = '4242 (my (weird) app 2) S 1 4242 4242 0 -1 4194304 100 0 0 0 5 2 0 0 20 0 1 0 987654321 12345 100';
  assert.equal(parseLinuxProcStarttime(sampleStat), 'linux-ticks:987654321');
  assert.equal(parseLinuxProcStarttime('broken'), null);

  assert.equal(parseWindowsCreationDate('133700000000000000\r\n'), 'win-filetime:133700000000000000');
  assert.equal(parseWindowsCreationDate('20261214102030.123456+480'), 'win-wmic:20261214102030.123456+480');

  // Real live process identity match & mismatch
  const selfId = captureProcessIdentity(process.pid);
  assert.ok(typeof selfId === 'string' && selfId.length > 5);
  assert.equal(compareProcessIdentity(process.pid, selfId), 'match');
  assert.equal(compareProcessIdentity(process.pid, 'linux-ticks:1'), 'mismatch');

  // Real spawned child: mismatched expectedIdentity MUST NOT kill it; matching identity kills it
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
  try {
    const childId = captureProcessIdentity(child.pid);
    assert.ok(childId);
    const blocked = terminateProcessTree(child.pid, process.platform, { expectedIdentity: 'fake-wrong-identity:0' });
    assert.equal(blocked, false);
    // Child must still be alive
    assert.equal(compareProcessIdentity(child.pid, childId), 'match');
    const killed = terminateProcessTree(child.pid, process.platform, { expectedIdentity: childId });
    assert.equal(killed, true);
  } finally {
    try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
  }

  // Reaper detects pid_reused when compareIdentity reports mismatch
  const sessionsDir = makeTempDir('gempt-reaper-id-');
  try {
    const runId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const runDir = join(sessionsDir, 'runs', runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'state.json'), JSON.stringify({
      run_id: runId,
      session_id: 'sess-reused',
      state: 'running',
      pid: process.pid,
      pid_identity: 'linux-ticks:1',
      started_at: new Date().toISOString(),
    }), 'utf8');

    const reaped = await reapDeadLocalRuns({
      sessionsDir,
      reapOpenCode: false,
      isAlive: () => true,
      compareIdentity: () => 'mismatch',
    });
    assert.equal(reaped.reaped.length, 1);
    assert.equal(reaped.reaped[0].run_id, runId);
    assert.equal(reaped.reaped[0].reap_reason, 'pid_reused');
  } finally {
    rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test('cli-doctor: runCliContractChecks audits required/optional flags with 0 tokens and wires into runDoctor(--check)', async () => {
  const mockRunners = [
    { id: 'codex', available: true, path: '/mock/codex' },
    { id: 'claude', available: true, path: '/mock/claude' },
    { id: 'gemini', available: true, path: '/mock/gemini' },
  ];
  const helpMap = {
    codex: { ok: true, text: 'Commands: app-server exec resume fork' },
    claude: { ok: true, text: 'Options: --print --output-format --resume --permission-mode' }, // missing optional --json-schema
    gemini: { ok: true, text: 'Options: --output-format --resume' }, // missing required --approval-mode
  };
  const audit = await runCliContractChecks({
    runners: mockRunners,
    probeHelpFn: async (_path, { id }) => helpMap[id],
  });
  assert.equal(audit.id, 'cli_contracts');
  assert.equal(audit.status, 'fail');
  assert.equal(audit.data.pass, 1);
  assert.equal(audit.data.warn, 1);
  assert.equal(audit.data.fail, 1);
  assert.deepEqual(audit.data.runners.find((r) => r.id === 'claude').missing_optional, ['--json-schema']);
  assert.deepEqual(audit.data.runners.find((r) => r.id === 'gemini').missing_required, ['--approval-mode']);

  const tmp = makeTempDir('gempt-doc-check-');
  try {
    const configPath = join(tmp, 'config.json');
    const sessionsDir = join(tmp, 'sessions');
    writeFileSync(configPath, '{}', 'utf8');
    const reportWithout = await runDoctor({
      configPath,
      sessionsDir,
      cwd: tmp,
      check: false,
      probeGatewayFn: async () => ({ reachable: false, error: 'offline' }),
      probeConsoleFn: async () => ({ reachable: false, error: 'offline' }),
      probeVersionFn: async () => ({ ok: true, version: '1.0.0' }),
    });
    assert.ok(!reportWithout.checks.some((c) => c.id === 'cli_contracts'));

    const reportWith = await runDoctor({
      configPath,
      sessionsDir,
      cwd: tmp,
      check: true,
      probeGatewayFn: async () => ({ reachable: false, error: 'offline' }),
      probeConsoleFn: async () => ({ reachable: false, error: 'offline' }),
      probeVersionFn: async () => ({ ok: true, version: '1.0.0' }),
      probeHelpFn: async () => ({
        ok: true,
        text: 'app-server exec resume fork --print --output-format --resume --permission-mode --json-schema --approval-mode --prompt serve run session --mode --session --thinking',
      }),
    });
    assert.ok(reportWith.checks.some((c) => c.id === 'cli_contracts'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI: gempt workflow list & gempt workflow trace --markdown work end-to-end', () => {
  const tmp = makeTempDir('gempt-cli-wf-');
  try {
    const flowDir = join(tmp, '.gempt', 'flows', 'review-pr');
    const sessionsDir = join(tmp, 'sessions');
    const configPath = join(tmp, 'config.json');
    mkdirSync(flowDir, { recursive: true });
    writeFileSync(join(flowDir, 'flow.mjs'), 'export default async function () { return "ok"; }\n', 'utf8');
    writeFileSync(configPath, '{}', 'utf8');

    const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir };
    const listOut = execFileSync(process.execPath, [GEMPT_BIN, 'workflow', 'list', '--cwd', tmp, '--json'], {
      env,
      encoding: 'utf8',
    });
    const listed = JSON.parse(listOut);
    assert.equal(listed.ok, true);
    assert.equal(listed.count, 1);
    assert.equal(listed.flows[0].name, 'review-pr');

    // Seed a finished workflow run with trace and inspect via `gempt workflow trace <id> --markdown`
    const runId = '11223344556677889900aabbccddeeff';
    const runDir = join(sessionsDir, 'runs', runId);
    mkdirSync(runDir, { recursive: true });
    const trace = buildWorkflowTrace({
      workflowId: runId,
      description: 'CLI Trace Smoke',
      startedAtMs: 1_700_000_000_000,
      finishedAtMs: 1_700_000_005_000,
      phases: [{ name: 'Audit', runs: ['child1'], logs: [] }],
      runs: [{
        run_id: 'child1',
        cli: 'codex',
        model: 'gpt-5.4',
        phase: 'Audit',
        state: 'finished',
        started_at: new Date(1_700_000_000_000).toISOString(),
        finished_at: new Date(1_700_000_005_000).toISOString(),
        usage: { input_tokens: 500, output_tokens: 100 },
      }],
    });
    writeFileSync(join(runDir, 'state.json'), JSON.stringify({
      run_id: runId,
      session_id: 'wf-cli',
      kind: 'workflow',
      state: 'finished',
      title: 'CLI Trace Smoke',
      result: { ok: true, trace },
    }), 'utf8');

    const traceMd = execFileSync(process.execPath, [GEMPT_BIN, 'workflow', 'trace', runId, '--markdown'], {
      env,
      encoding: 'utf8',
    });
    assert.match(traceMd, /### GemPT Workflow Trace · CLI Trace Smoke/);
    assert.match(traceMd, /```mermaid/);
    assert.match(traceMd, /Audit/);
    assert.doesNotMatch(traceMd, /\$0\.0000/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('reviewer regressions: global named flow under workspace root, symlink escape, isFlowModuleSource, token boundaries & non-git refine', async () => {
  const tmp = makeTempDir('gempt-rev-reg-');
  const cfgDir = makeTempDir('gempt-rev-cfg-');
  try {
    // 1. Global named flow dispatched via dispatchWorkflow WITH `root` set runs through workflow-worker cleanly
    const globalFlowDir = join(cfgDir, 'flows', 'hello-global');
    mkdirSync(globalFlowDir, { recursive: true });
    writeFileSync(join(globalFlowDir, 'flow.mjs'), 'export default async function ({ prompt }) { return "global:" + prompt; }\n', 'utf8');
    const configPath = join(cfgDir, 'config.json');
    const sessionsDir = join(cfgDir, 'sessions');
    writeFileSync(configPath, '{}', 'utf8');

    const dispatched = await dispatchWorkflow({
      script_path: 'hello-global',
      cwd: tmp,
      args: { prompt: 'ping' },
      wait_sec: 10,
    }, { configPath, sessionsDir, root: tmp });
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.state, 'finished');
    assert.equal(dispatched.value, 'global:ping');
    assert.equal(dispatched.title, 'Workflow: hello-global');

    // 2. Symlink escape inside repo flows dir is blocked
    const outsideFile = join(cfgDir, 'secret.mjs');
    writeFileSync(outsideFile, 'export default async function () { return "escaped"; }\n', 'utf8');
    const evilFlowDir = join(tmp, '.gempt', 'flows', 'evil');
    mkdirSync(evilFlowDir, { recursive: true });
    symlinkSync(outsideFile, join(evilFlowDir, 'flow.mjs'));
    assert.throws(() => resolveNamedFlow('evil', { cwd: tmp, configPath }), /escaped flows directory/);

    // 3. isFlowModuleSource ignores `export default` inside string literals
    assert.equal(isFlowModuleSource('const s = `\nexport default 1\n`;\nreturn s;'), false);
    assert.equal(isFlowModuleSource('export default async function () { return 1; }'), true);

    // 4. CLI contract audit uses token boundaries (rejects "server", "running", "--prompt-interactive")
    const boundaryAudit = await runCliContractChecks({
      runners: [
        { id: 'opencode', available: true, path: '/mock/opencode' },
        { id: 'gemini', available: true, path: '/mock/gemini' },
      ],
      probeHelpFn: async (_p, { id }) => id === 'opencode'
        ? { ok: true, text: 'Starts a background server when running tasks' }
        : { ok: true, text: 'Options: --output-format --resume --approval-mode --prompt-interactive' },
    });
    assert.deepEqual(boundaryAudit.data.runners.find((r) => r.id === 'opencode').missing_required, ['serve', 'run']);
    assert.deepEqual(boundaryAudit.data.runners.find((r) => r.id === 'gemini').missing_optional, ['--prompt']);

    // 5. refine() on a non-git subdirectory degrades gracefully and strictly enforces rounds <= maxRounds
    const subDir = join(tmp, 'sub-pkg');
    mkdirSync(subDir, { recursive: true });
    const refineOut = await executeWorkflowScript({
      script: `
const worker = harness('codex', { cwd: 'sub-pkg' });
await worker.run('do work');
return await refine(worker, {
  evaluator: async () => ({ verdict: 'REVISE', summary: 'still needs work', feedback: 'try again' }),
  maxRounds: 2,
});
`,
      cwd: tmp,
      configPath,
      sessionsDir,
      dispatchRunImpl: async (d) => ({
        run_id: d.run_id,
        session_id: d.session_id || 'sess-nongit',
        cli: d.cli,
        model: 'gpt-5.4',
        text: 'ok',
        cwd: d.cwd,
      }),
    });
    assert.equal(refineOut.ok, true);
    assert.equal(refineOut.result.passed, false);
    assert.equal(refineOut.result.rounds, 2);

    // 6. Markdown/Mermaid trace escaping strips backticks and escapes table pipes
    const escapedMd = renderTraceMarkdown(buildWorkflowTrace({
      workflowId: 'wf-esc',
      description: 'Title | ```inject```',
      startedAtMs: 1000,
      finishedAtMs: 2000,
      phases: [{ name: 'Stage | ```bad```', started_at: new Date(1000).toISOString(), runs: [] }],
      runs: [],
    }));
    assert.match(escapedMd, /Stage \\\| '''bad'''/);
    assert.doesNotMatch(escapedMd, /```bad```/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(cfgDir, { recursive: true, force: true });
  }
});
