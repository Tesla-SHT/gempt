import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { resolveConfigPath } from '../core/config.mjs';
import { dispatchRun as startRun, interruptRun, runDirectory, waitForRuns } from '../core/runs.mjs';
import { startServer } from '../magpie_plugin/lib/server.mjs';

const fixture = {
  'package.json': '{"name":"discount-demo","private":true,"type":"module"}\n',
  'src/parser.mjs': `export function parseCents(text) {
  return Math.round(Number(text) * 100);
}
`,
  'src/pricing.mjs': `export function applyDiscount(cents, pct) {
  return Math.floor(cents * (100 - pct) / 100);
}
`,
  'src/formatter.mjs': `export function formatCents(cents) {
  return (cents / 100).toFixed(2);
}
`,
  'src/index.mjs': `export * from './parser.mjs';
export * from './pricing.mjs';
export * from './formatter.mjs';
`,
  'tests/app.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { applyDiscount, formatCents, parseCents } from '../src/index.mjs';

test('parse a decimal price', () => assert.equal(parseCents('1.25'), 125));
test('format cents', () => assert.equal(formatCents(125), '1.25'));
test('discount rounds half a cent up', () => assert.equal(applyDiscount(105, 10), 95));
`,
};

const goals = [
  'Run `node --test tests/app.test.mjs`, inspect `src/pricing.mjs` and `tests/app.test.mjs`, and concisely report the exact file:line and root cause of the failing discount test. Do not edit files.',
  'Fix the discount rounding bug in `src/pricing.mjs` so `node --test tests/app.test.mjs` passes. Return a one-line verification summary.',
  "Add an exported `formatPercent(ratio)` function to `src/formatter.mjs` returning `(ratio * 100).toFixed(1) + '%'` and add one unit test in `tests/app.test.mjs`. Verify with `node --test tests/app.test.mjs`.",
];

function appTests(cwd) {
  const result = spawnSync(process.execPath, ['--test', 'tests/app.test.mjs'], { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

function seed(cwd) {
  for (const [path, content] of Object.entries(fixture)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  git('add', '--', ...Object.keys(fixture));
  git('-c', 'user.name=Benchmark', '-c', 'user.email=benchmark@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Seed discount fixture');
  const initial = appTests(cwd);
  assert.equal(initial.status, 1);
  assert.match(initial.stdout, /(?:fail|failing) 1\b/);
  assert.match(initial.stdout, /discount rounds half a cent up/);
}

function journalCommands(record, sessionsDir) {
  const journal = readFileSync(join(runDirectory(record.run_id, sessionsDir), 'events.jsonl'), 'utf8');
  const items = new Map();
  for (const line of journal.trim().split('\n')) {
    const { method, params } = JSON.parse(line);
    if (params?.threadId !== record.codex_thread_id || (params.turnId ?? params.turn?.id) !== record.turn_id) continue;
    const entries = method === 'turn/completed' ? params.turn.items : [params.item];
    for (const item of entries ?? []) {
      if (item?.type === 'commandExecution') items.set(item.id, item);
    }
  }
  assert.equal(items.size, record.result.commands.length, 'Command journal and final receipt disagree');
  return [...items.values()];
}

function filesRead(item, cwd) {
  const files = new Set();
  const command = item.command || '';
  const reader = /\b(?:cat|nl|head|tail|awk|grep|rg|less|more|sed)\b/.test(command);
  if (reader) {
    for (const file of Object.keys(fixture)) {
      if (command.includes(file) || command.includes(join(cwd, file))) files.add(file);
    }
  }
  for (const action of item.commandActions ?? []) {
    if (action.type !== 'read' || !action.path) continue;
    const path = relative(cwd, resolve(item.cwd || cwd, action.path)).split('\\').join('/');
    if (Object.hasOwn(fixture, path)) files.add(path);
  }
  const shell = command.replace(/^\S*(?:bash|sh)\s+-\w*c\s+(['"])([\s\S]*)\1$/, '$2');
  for (const part of shell.split(/&&|\|\||[;|\n]/)) {
    if (!/^\s*(?:cat|nl|head|tail|awk|grep|rg|less|more|sed)\b/.test(part) || /\bsed\s+-\w*i|\brg\s+--files\b/.test(part)) continue;
    const inputs = part.replace(/\d*>>?\s*('[^']*'|"[^"]*"|\S+)/g, '');
    for (const file of Object.keys(fixture)) {
      if (inputs.split(/[\s'"<>]+/).some(word => word === file || word === `./${file}` || word === join(cwd, file))) files.add(file);
    }
  }
  return [...files];
}

function isToolProbe({ command }) {
  return /\b(?:type\s+-a|which|command\s+-v)\s+|\.codex\/tmp\b|\bapply_patch\s+(?:-h\b|--help\b|--version\b)|\b(?:find|whereis|type|ls|test)\b[^\n;&|]*\bapply_patch\b/.test(command.split('*** Begin Patch')[0]);
}

const seconds = (milliseconds) => Number((milliseconds / 1000).toFixed(3));

async function measure(cwd, options, config) {
  const warmSessions = new Map();
  async function step(goal, access, host) {
    const begin = performance.now();
    const priorSessionId = warmSessions.get(host);
    const { run_id } = await startRun({ goal, cwd, access, workspace: 'inherit', cli: 'codex', mcp: true,
      gemini_family: 'hydrogen', host_conversation_id: host, background: true, timeout_sec: 300,
      ...(priorSessionId ? { session_id: priorSessionId } : {}),
      sandbox: access === 'inspect' ? 'read-only' : undefined,
      expected_report: 'Report concisely: changed files, verification commands/results, and any remaining blockers. Omit verbose raw logs.',
    }, options);
    const { runs } = await waitForRuns(run_id, { ...options, timeoutSec: 330 });
    const end = performance.now();
    const record = runs[run_id];
    if (['queued', 'running', 'waiting_gemini'].includes(record.state)) await interruptRun(run_id, options);
    assert.equal(record.state, 'finished', record.error || `Run ${run_id} ended in ${record.state}`);
    assert.equal(record.result.cli, 'codex');
    assert.ok(record.codex_thread_id && record.turn_id && record.result.applied_effort);
    warmSessions.set(host, record.result.session_id);
    const usage = record.result.usage;
    assert.ok([usage.input_tokens, usage.cached_input_tokens, usage.output_tokens].every(Number.isSafeInteger));
    assert.ok(Number.isFinite(usage.cache_hit_ratio));
    return { begin, end, id: record.codex_thread_id, sessionId: record.result.session_id,
      autoEffort: record.result.auto_effort ?? null, effort: record.result.applied_effort, usage,
      commands: journalCommands(record, options.sessionsDir) };
  }

  const first = await step(goals[0], 'inspect', 'bench-round4-task-a');
  const firstFiles = new Set(first.commands.filter(item => item.exitCode === 0).flatMap(item => filesRead(item, cwd)));
  assert.ok(firstFiles.has('src/pricing.mjs') && firstFiles.has('tests/app.test.mjs'), 'Inspection did not read both requested files');
  assert.ok(first.commands.some(item => /node --test tests\/app\.test\.mjs/.test(item.command)),
    'Inspection did not run the requested test');
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }), '');
  const fix = await step(goals[1], 'change', 'bench-round4-task-a');
  const taskA = appTests(cwd).status === 0;
  const edit = await step(goals[2], 'change', 'bench-round4-task-b');
  assert.ok(edit.id !== first.id && edit.id !== fix.id, 'Task B reused a Task A thread');
  const percent = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import assert from 'node:assert/strict'; import { formatPercent } from './src/formatter.mjs'; assert.equal(formatPercent(0.1234), '12.3%');"], { cwd });
  if (percent.error) throw percent.error;
  const finalTests = appTests(cwd);
  const taskB = percent.status === 0 && finalTests.status === 0 && /(?:pass|passing) 4\b/.test(finalTests.stdout);
  const end = performance.now();
  const steps = [first, fix, edit];
  const commands = steps.flatMap(step => step.commands);
  const fixReads = fix.commands.map(item => filesRead(item, cwd));
  return {
    task_a_step1_sec: seconds(first.end - first.begin), task_a_step2_sec: seconds(fix.end - fix.begin),
    task_a_total_sec: seconds(fix.end - first.begin), task_b_sec: seconds(edit.end - edit.begin),
    total_wall_clock_sec: seconds(end - first.begin), task_a_step2_reused_thread: fix.id === first.id,
    total_commands: commands.length, step1_files_read: [...firstFiles].sort(), step2_files_read: [...new Set(fixReads.flat())].sort(),
    redundant_read_cmds: fix.commands.filter(item => filesRead(item, cwd).some(file => firstFiles.has(file))).map(item => item.command),
    tool_probe_cmds: commands.filter(isToolProbe).map(item => item.command),
    total_fresh_input_tokens: steps.reduce((sum, { usage }) => sum + usage.input_tokens - usage.cached_input_tokens, 0),
    total_output_tokens: steps.reduce((sum, { usage }) => sum + usage.output_tokens, 0),
    mean_cache_hit_ratio: steps.reduce((sum, { usage }) => sum + usage.cache_hit_ratio, 0) / steps.length,
    applied_efforts: { a1: first.effort, a2: fix.effort, b: edit.effort },
    auto_effort: { enabled: Boolean(config.routing_policy?.auto_effort), a1: first.autoEffort, a2: fix.autoEffort, b: edit.autoEffort },
    session_ids: { a1: first.sessionId, a2: fix.sessionId, b: edit.sessionId },
    task_a_passed: taskA, task_b_passed: taskB, all_tasks_passed: taskA && taskB,
  };
}

const config = JSON.parse(readFileSync(resolveConfigPath(), 'utf8'));
const root = mkdtempSync(join(tmpdir(), 'gempt-wallclock-'));
let server;
let codexHome;
try {
  const cwd = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const settings = join(root, 'settings');
  const configPath = join(settings, 'config.json');
  mkdirSync(settings);
  mkdirSync(sessionsDir);
  codexHome = mkdtempSync(join(homedir(), '.gempt-wallclock-codex-'));
  Object.assign(process.env, { GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_WORKSPACE_ROOT: cwd,
    GEMPT_APP_SERVER_STATE: join(settings, 'app-server.json'), GEMPT_CODEX_HOME: codexHome });
  config.sessionsDir = sessionsDir;
  config.routing_policy = { ...config.routing_policy, work_split: 'delegate' };
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  seed(cwd);
  const options = { configPath, sessionsDir, env: process.env };
  server = await startServer({ configPath, sessionsDir, port: 0, manageAppServer: true,
    appServerOptions: { env: process.env, port: 0, healthIntervalMs: 0 } });
  const status = await server.appServer.ensureRunning();
  assert.ok(status.running, status.error);
  const result = await measure(cwd, options, config);
  console.log(JSON.stringify(result, null, 2));
  if (!result.all_tasks_passed) process.exitCode = 1;
} finally {
  try { await server?.close(); }
  finally {
    for (const path of [root, codexHome].filter(Boolean)) {
      if (process.argv.includes('--keep-tmp')) console.error(`Retained ${path}`);
      else rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}
