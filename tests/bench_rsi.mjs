import assert from 'node:assert/strict';
import children from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = fs.mkdtempSync(join(tmpdir(), 'gempt-rsi-'));
if (!process.env.RSI_CHILD) {
  try {
    const result = children.spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { cwd: root, stdio: 'inherit',
      env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, RSI_CHILD: '1', GEMPT_DISABLE_CIM: '1' } });
    process.exitCode = result.status ?? 1;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
} else {
  try { console.log(JSON.stringify(await benchmark())); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function benchmark() {
  const host = 'rsi-conversation', model = 'codex/gpt-bench';
  const json = (path, value) => fs.writeFileSync(path, JSON.stringify(value));
  const read = path => JSON.parse(fs.readFileSync(path, 'utf8'));
  const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
  const round = value => Math.round(value * 1000) / 1000;
  const tokenCost = text => Math.ceil(Buffer.byteLength(text) / 4);
  const planner = fresh => JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-pro', input_tokens: fresh - 100,
    cache_read_tokens: 8000, output_tokens: 100 }) + '\n';
  let meter, depth = 0;
  for (const key of ['openSync', 'closeSync', 'readSync', 'readFileSync', 'statSync', 'fstatSync', 'readdirSync', 'existsSync']) {
    const original = fs[key];
    fs[key] = function (...args) {
      if (!meter || depth) return original.apply(this, args);
      meter.ops++;
      depth++;
      try {
        const value = original.apply(this, args);
        if (key === 'readFileSync') meter.bytes += Buffer.byteLength(value);
        if (key === 'readSync') meter.bytes += value;
        return value;
      } finally { depth--; }
    };
  }
  children.spawn = (_bin, args) => {
    assert(args.includes('--packet'), 'only worker transport can be simulated');
    return { pid: process.pid };
  };
  syncBuiltinESMExports();
  const { readHostFreshRatio } = await import('../core/host-fresh.mjs');
  const { dispatchRun } = await import('../core/runs.mjs');
  const { runWait, fullRunReceipt } = await import('../core/wait.mjs');
  const { createExecutionTools } = await import('../magpie_plugin/lib/tools.mjs');
  const gateway = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ model, status: 'completed', output_text: 'Review complete.',
      usage: { input_tokens: tokenCost(JSON.stringify(body.input)), output_tokens: 120 } }));
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const large = { run_id: 'large', state: 'finished', model, host_conversation_id: host,
    progress: { last_message: 'Applied fix and re-ran tests.', recent_commands: [
      { command: 'npm test', exit_code: 0, output: 'ok - fixture test passed\n'.repeat(14600) },
      { command: 'lint', exit_code: 1, output: 'unused import' }] },
    failed_commands: [{ command: 'lint', exit_code: 1, output_tail: 'unused import' }],
    result: { text: 'Patch complete.', verification: { checks: [{ command: 'npm test', exit_code: 0 }] },
      usage: { input_tokens: 17500, output_tokens: 2500 } }, changed_files: ['M main.js'],
    error: 'first check failed', pending_tool_call: { call_id: 'clarify', question: 'Which target?' } };
  async function fixture(name) {
    const base = join(root, name), cwd = join(base, 'workspace'), sessionsDir = join(base, 'sessions'), configPath = join(base, 'settings', 'config.json');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(join(base, 'settings'));
    fs.mkdirSync(join(sessionsDir, 'runs'), { recursive: true });
    const transcriptPath = join(cwd, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, '');
    Object.assign(process.env, { GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir,
      GEMPT_WORKSPACE_ROOT: cwd, GEMPT_AGY_BRAIN_DIR: join(base, 'brain'), MAGPIE_CONFIG_DIR: join(base, 'magpie'),
      GEMPT_APP_SERVER_STATE: join(cwd, 'health.json') });
    json(process.env.GEMPT_APP_SERVER_STATE, { status: 'running', pid: process.pid, ws_url: 'ws://127.0.0.1' });
    const { handle } = await import(`../plugin/work_split_hook.mjs?fixture=${name}`);
    const mode = profile => json(configPath, { version: 1, routing_policy: { work_split: profile },
      magpie: { base_url: `http://127.0.0.1:${gateway.address().port}` } });
    const hook = (turnId, name, args, bypass = false) => handle({ conversationId: host, turnId, cwd, transcriptPath,
      workspacePaths: [cwd], lastUserInput: bypass ? 'skip GemPT' : `Review change ${turnId}`,
      hookEventName: name ? 'PreToolUse' : 'PreInvocation', ...(name && { toolCall: { name, args } }) });
    const run = (id, record) => {
      const dir = join(sessionsDir, 'runs', id);
      fs.mkdirSync(dir, { recursive: true });
      json(join(dir, 'state.json'), { ...record, run_id: id });
    };
    const paths = { transcriptPath, sessionsDir, configPath };
    const ratio = profile => readHostFreshRatio(host, { ...paths, profile });
    return { cwd, ...paths, mode, hook, run, ratio, handle };
  }
  function oracle(fix) {
    let gemini = 0, gpt = 0;
    const add = (family, usage) => {
      const fresh = usage.input_tokens - (usage.cached_input_tokens ?? 0) + usage.output_tokens;
      if (family === model) gpt += fresh;
      else { assert(family.startsWith('gemini')); gemini += fresh; }
    };
    for (const line of fs.readFileSync(fix.transcriptPath, 'utf8').trim().split('\n').filter(Boolean)) {
      const row = JSON.parse(line);
      if (row.type === 'PLANNER_RESPONSE') add(row.model, row);
    }
    for (const id of fs.readdirSync(join(fix.sessionsDir, 'runs'))) {
      const row = read(join(fix.sessionsDir, 'runs', id, 'state.json'));
      if (row.host_conversation_id === host) add(row.model, row.result?.usage ?? row.progress.token_usage);
    }
    for (const id of fs.readdirSync(fix.sessionsDir).filter(id => id.startsWith('consult-'))) {
      for (const turn of Object.values(read(join(fix.sessionsDir, id)).turn_details)) {
        if (turn.host_conversation_id === host) add(turn.served_model, turn.usage);
      }
    }
    return { gpt, gemini };
  }
  const modes = { balanced: [50, 45, 55], assist: [15, 10, 20], delegate: [80, 80, 100] };
  const roundTwoScenarios = ['balanced_explore_heavy', 'balanced_gpt_heavy', 'assist_burst_consult', 'delegate_large_receipt',
    'mode_switch_assist_to_delegate', 'mode_switch_delegate_to_assist'];
  const maes = [], errors = [], violations = [], recoveries = [], shares = {};
  let deadlocks = 0;
  try {
    for (const name of [...roundTwoScenarios, 'balanced_large_reads']) {
      const fix = await fixture(name);
      const consult = createExecutionTools(fix).consult;
      const files = ['parser.js', 'printer.js', 'tests.js'];
      for (const file of files) fs.writeFileSync(join(fix.cwd, file), 'export function parse(value) { return String(value); }\n'.repeat(540));
      const switching = name.startsWith('mode_switch');
      const phases = switching ? name.slice(12).split('_to_') : [name.split('_')[0]];
      let anchor = { gpt: 0, gemini: 0 }, recovery = 99;
      const mae = [], error = [];
      for (let turn = 1; turn <= 18; turn++) {
        const profile = phases[Number(switching && turn > 8)];
        const id = turn.toString(16).padStart(32, '0');
        if (turn === 1 || (switching && turn === 9)) { anchor = oracle(fix); fix.mode(profile); }
        const note = await fix.hook(turn);
        const allowed = async (tool, args, bypass) => (await fix.hook(turn, tool, args, bypass)).decision === 'allow';
        let local = 1000, work = 0;
        if (name === 'balanced_large_reads') {
          for (const file of ['parser', 'printer']) {
            const path = join(fix.cwd, `${file}-${turn}.js`);
            const line = `// ${file} review fixture for turn ${turn}\n`;
            fs.writeFileSync(path, line.repeat(Math.ceil(26000 / line.length)).slice(0, 26000));
            const direct = await allowed('read_file', { path });
            const cost = tokenCost(fs.readFileSync(path));
            if (direct) local += cost;
            else work += cost;
          }
        } else if (profile === 'balanced') {
          const eager = name === 'balanced_gpt_heavy';
          const routeLocal = !eager || JSON.stringify(note).includes('over_target');
          for (const tool of ['read_file', 'read_file', 'read_file', 'run_command', 'run_command']) {
            const cost = tool === 'read_file' ? 2400 : 3200;
            const args = tool === 'read_file' ? { path: 'parser.js', offset: 0, limit: 100 } : { CommandLine: 'npm test' };
            if (routeLocal && await allowed(tool, args)) local += cost;
            else work += cost;
          }
        } else if (profile === 'assist') {
          local += 11600;
          const args = { cwd: fix.cwd, host_conversation_id: host, model, goal: 'Check parser contract and edge cases.',
            file_paths: name === 'assist_burst_consult' && turn % 3 === 1 ? files : [] };
          if (await allowed('gpt_ask', args)) await consult.execute(args); else deadlocks++;
          if (await allowed('gpt_run', { access: 'inspect', workspace: 'inherit' })) {
            await dispatchRun({ cwd: fix.cwd, goal: 'Inspect parser implementation', host_conversation_id: host,
              run_id: id, access: 'inspect', model, background: true }, { ...fix, legacyNative: true });
            work = 4200;
          }
        } else {
          local += 1100;
          work = 20000;
        }
        if (work) {
          const access = name === 'balanced_large_reads' ? 'inspect' : 'change';
          if (profile !== 'assist' && !await allowed('gpt_run', { access })) deadlocks++;
          else {
            const record = name === 'delegate_large_receipt' ? large : { state: 'finished', host_conversation_id: host, model,
              result: { text: 'Completed review.', usage: { input_tokens: work - 300, output_tokens: 300 } } };
            fix.run(id, record);
            if (name === 'delegate_large_receipt') {
              if (!await allowed('run_command', { CommandLine: `gempt-wait --full ${id}` })) deadlocks++;
              const log = console.log;
              try { console.log = text => { local += tokenCost(text); }; assert.equal(await runWait(['--full', id], fix), 0); }
              finally { console.log = log; }
            }
          }
        }
        if (!await allowed('gpt_ctl', { action: 'status' }) || !await allowed('read_file', { path: 'parser.js' }, true)) deadlocks++;
        fs.appendFileSync(fix.transcriptPath, planner(local));
        const actual = oracle(fix), measured = fix.ratio(profile);
        assert(measured.combined_fresh > 0);
        const total = actual.gpt + actual.gemini - anchor.gpt - anchor.gemini;
        if (total < 20000) continue;
        const share = 100 * (actual.gpt - anchor.gpt) / total;
        const [target, low, high] = modes[profile];
        const distance = Math.max(0, low - share, share - high);
        shares[name] = share;
        mae.push(Math.abs(share - target)); error.push(distance); violations.push(Number(distance > 0));
        if (switching && turn > 8 && !distance && recovery === 99) recovery = turn - 8;
      }
      assert(mae.length > 0);
      maes.push(mean(mae)); errors.push(mean(error));
      if (switching) recoveries.push(recovery);
    }
    const fix = await fixture('efficiency');
    fix.mode('balanced');
    fs.writeFileSync(fix.transcriptPath, planner(610).repeat(400));
    const record = index => ({ model: index % 5 ? model : 'gemini-pro', host_conversation_id: host,
      state: index < 100 ? 'finished' : 'running', progress: { token_usage: { input_tokens: 1800 + index,
        cached_input_tokens: 700, output_tokens: 200 }, last_message: `Review ${index} complete.` } });
    for (let index = 0; index < 105; index++) fix.run(`run-${index}`, record(index));
    fix.run('large', large);
    for (let index = 0; index < 5; index++) json(join(fix.sessionsDir, `consult-${index}.json`), { mode: 'consult',
      turn_details: { 1: { host_conversation_id: host, served_model: model, usage: { input_tokens: 1300, output_tokens: 400 } } } });
    const times = [], counts = { ops: 0, bytes: 0 };
    let parity = true;
    for (let turn = 1; turn <= 40; turn++) {
      if (turn === 12) fix.run('run-104', { ...record(104), state: 'finished', result: { usage: { input_tokens: 4100, output_tokens: 320 } } });
      if (turn === 21) {
        fs.writeFileSync(fix.transcriptPath + '.new', planner(320).repeat(40));
        fs.renameSync(fix.transcriptPath + '.new', fix.transcriptPath);
      }
      if (turn === 30) fs.truncateSync(fix.transcriptPath, 0);
      fs.appendFileSync(fix.transcriptPath, planner(450 + turn).repeat(4));
      const expected = oracle(fix);
      meter = counts;
      const start = performance.now();
      const actual = fix.ratio('balanced');
      times.push(performance.now() - start);
      await fix.hook(turn);
      await fix.hook(turn, 'read_file', { path: 'source.js' });
      meter = null;
      parity &&= expected.gpt === actual.gpt_fresh_tokens && expected.gemini === actual.gemini_fresh_tokens;
    }
    times.sort((left, right) => left - right);
    const receipt = fullRunReceipt(large);
    const signal = ['failed_commands', 'changed_files', 'error', 'pending_tool_call', 'result'].every(key => isDeepStrictEqual(receipt[key], large[key]))
      && receipt.progress.last_message === large.progress.last_message;
    const small = await fixture('balanced_small_reads');
    small.mode('balanced');
    fs.writeFileSync(join(small.cwd, 'small.js'), 'export default 42;\n');
    fs.appendFileSync(small.transcriptPath, planner(28000));
    small.run('2'.repeat(32), { state: 'finished', host_conversation_id: host, model,
      result: { usage: { input_tokens: 19700, output_tokens: 300 } } });
    await small.hook(1);
    assert.equal((await small.hook(1, 'read_file', { path: 'small.js', offset: 0, limit: 1 })).decision, 'allow',
      'balanced small targeted read deadlocked');

    const overhead = await fixture('plugin_overhead');
    overhead.mode('balanced');
    const start = await overhead.handle({ hookEventName: 'SessionStart', conversationId: host, cwd: overhead.cwd,
      workspacePaths: [overhead.cwd], transcriptPath: overhead.transcriptPath });
    assert(start.injectSteps?.length, 'expected first SessionStart injection');
    const { TOOLS } = await import('../core/tool-schemas.mjs');
    assertSchemaContract(TOOLS);
    const polling = await measureWaits(overhead, round);
    return { mean_mae_pp: round(mean(maes)), mean_band_error_pp: round(mean(errors)), band_violation_rate: round(mean(violations)),
      r2_6scenario_band_error_pp: round(mean(errors.slice(0, roundTwoScenarios.length))),
      balanced_large_reads_share_pct: round(shares.balanced_large_reads),
      mode_switch_recovery_turns: mean(recoveries), delegate_large_receipt_share_pct: round(shares.delegate_large_receipt),
      assist_burst_share_pct: round(shares.assist_burst_consult), deadlock_count: deadlocks,
      fresh_ratio_p50_ms: round(times[19]), fresh_ratio_p95_ms: round(times[37]), fs_ops_per_turn: counts.ops / 40,
      bytes_read_per_turn: counts.bytes / 40, exact_parity: parity, full_receipt_bytes: Buffer.byteLength(JSON.stringify(receipt)), receipt_signal_retained: signal,
      mcp_schema_bytes: Buffer.byteLength(JSON.stringify(TOOLS)), session_start_bytes: Buffer.byteLength(JSON.stringify(start)),
      schema_contract_intact: true, ...polling };
  } finally { gateway.close(); }
}

function assertSchemaContract(tools) {
  const string = { type: 'string' }, boolean = { type: 'boolean' };
  const strings = { type: 'array', items: string };
  const choice = (values, fallback) => ({ type: 'string', enum: values.split(' '),
    ...(fallback === undefined ? {} : { default: fallback }) });
  const cli = choice('auto codex opencode claude gemini pi cursor kimi grok kilo copilot qoder');
  const gemini_family = choice('hydrogen neon carbon');
  const access = choice('change inspect', 'change');
  const timeout_sec = { type: ['number', 'null'], minimum: 0 };
  const launcher = { ui: { resourceUri: 'ui://gempt/launcher.html' } };
  const object = (properties, additionalProperties = false) => ({ type: 'object', properties, additionalProperties });
  const expected = [
    { name: 'gpt_run', _meta: launcher, inputSchema: { ...object({ goal: string, cwd: string, gemini_family,
      host_conversation_id: string, access, workspace: choice('inherit share', 'inherit'), cli, session_id: string,
      title: string, tier: string, timeout_sec, wait_sec: { type: 'number', minimum: 0, maximum: 10 }, background: boolean }), required: ['goal'] } },
    { name: 'gpt_ask', inputSchema: { ...object({ goal: string, max_output_tokens: { type: ['integer', 'null'], minimum: 1 },
      file_paths: strings, cwd: string, gemini_family, host_conversation_id: string, tier: choice('chore sonnet opus fable'), session_id: string }), required: ['goal'] } },
    { name: 'gpt_ctl', inputSchema: object({ action: choice('status steer interrupt reply restart_server', 'status'), force: boolean,
      full: { ...boolean, default: false }, run_id: { ...string, pattern: '^[0-9a-f]{32}$' }, message: string,
      call_id: string, host_conversation_id: string, scope: choice('session all', 'session') }) },
    { name: 'gpt_swarm', _meta: launcher, inputSchema: object({ action: choice('title plan add status model models kill channel', 'status'),
      all: boolean, swarm_id: string, host_conversation_id: string, cwd: string, gemini_family, title: string, name: string,
      op: choice('create archive subscribe unsubscribe list'), channel: string, channels: strings, targets: strings, topic: string,
      role: choice('worker narrator monitor'), fork: string, brief: string, cli, model: string, tier: string, access,
      workspace: choice('inherit share branch', 'inherit'), n: { type: 'integer', minimum: 1, maximum: 32 }, tasks: {},
      goal: object({ title: string, line: string }), threads: { type: 'array', items: object({ id: string, title: string, goal: string, tasks: strings }, true) },
      reason: string, timeout_sec }) },
    { name: 'gpt_board', inputSchema: object({ action: choice('post read wait roster', 'read'), swarm_id: string,
      host_conversation_id: string, cwd: string, channel: string, status: boolean, request_id: string, from: string,
      kind: choice('message brief question summary system error'), text: string, since: { type: 'integer', minimum: 0 },
      seqs: { type: 'array', items: { type: 'integer' } }, limit: { type: 'integer', minimum: 1, maximum: 500 },
      mentions_only: { ...boolean, default: true }, reply_to_seq: { type: 'integer' } }) },
  ];
  const hints = { gpt_run: ['WaitMsBeforeAsync=500', 'share', '--full', 'gempt-wait'],
    gpt_ask: ['chore'], gpt_ctl: ['sidecar://gempt/gempt_live/'], gpt_board: ['gempt-wait'] };
  const contract = tools.map(({ name, description, inputSchema, ...rest }) => {
    for (const hint of hints[name] ?? []) assert(description.includes(hint), `${name} description missing ${hint}`);
    const schema = JSON.parse(JSON.stringify(inputSchema, (key, value) => key === 'description' && typeof value === 'string' ? undefined : value));
    return { name, inputSchema: schema, ...rest };
  });
  assert.deepEqual(contract, expected);
}

async function measureWaits(fix, round) {
  const { ensureSwarm, postBoardMessage } = await import('../core/swarm-bus.mjs');
  const { waitForBoard } = await import('../core/wait.mjs');
  const { waitForRuns } = await import('../core/runs.mjs');
  const { StatementSync } = await import('node:sqlite');
  const swarmId = 'rsi-poll', { sessionsDir } = fix;
  await ensureSwarm({ swarmId, cwd: fix.cwd, sessionsDir });
  let boardIdlePolls = 0, postedAt, boardLatency;
  const get = StatementSync.prototype.get;
  StatementSync.prototype.get = function (...params) {
    const row = get.apply(this, params);
    if (postedAt === undefined && params[0] === swarmId && Object.hasOwn(row ?? {}, 'head')) boardIdlePolls++;
    return row;
  };
  try {
    const waiter = waitForBoard(swarmId, { sessionsDir, timeoutMs: 4000 });
    const [board, post] = await Promise.all([waiter.then(snapshot => ({ snapshot, at: performance.now() })),
      sleep(1500).then(async () => {
        const message = await postBoardMessage(swarmId, { from: 'human', text: '@coordinator wake' }, { sessionsDir });
        postedAt = performance.now();
        return message;
      })]);
    assert(board.snapshot.messages.some(message => message.seq === post.seq));
    assert(boardIdlePolls > 0, 'board head probe was not observed');
    boardLatency = board.at - postedAt;
  } finally { StatementSync.prototype.get = get; }

  const id = '1'.repeat(32);
  fix.run(id, { state: 'running', pid: process.pid });
  let runIdlePolls = 0, finishedAt;
  const waiter = waitForRuns(id, { sessionsDir, timeoutSec: 4, shouldReturn: ({ active }) => {
    if (active.includes(id)) runIdlePolls++;
    return false;
  } });
  const [run] = await Promise.all([waiter.then(snapshot => ({ snapshot, at: performance.now() })), sleep(1500).then(() => {
    fix.run(id, { state: 'finished' });
    finishedAt = performance.now();
  })]);
  assert.equal(run.snapshot.runs[id].state, 'finished');
  assert(runIdlePolls > 0, 'running state was not observed');
  return { board_idle_polls: boardIdlePolls, board_wakeup_latency_ms: round(boardLatency),
    run_idle_polls: runIdlePolls, run_wakeup_latency_ms: round(run.at - finishedAt) };
}
