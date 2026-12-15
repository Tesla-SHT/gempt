// Run from the repo root after npm run build:mcp-app. Requires Chrome and the Antigravity Sidecar SDK.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serveAppServerSocket, threadFixture } from './app-server-fixture.mjs';
import { handleTool } from '../core/mcp-server.mjs';
import { updateHostContext } from '../core/host-context.mjs';
import { publishNarratorView } from '../core/swarm-narrator.mjs';
import { readRun, runDirectory, saveRun, waitForRun } from '../core/runs.mjs';
import { resolvePath } from '../core/state.mjs';
import { ensureSwarm, postBoardMessage, setSwarmPlan, upsertWorker } from '../core/swarm-bus.mjs';
import { updateSettings } from '../magpie_plugin/lib/backend.mjs';
import { startServer } from '../magpie_plugin/lib/server.mjs';

const narrow = process.argv.includes('--narrow');
const output = process.env.GEMPT_VERIFY_DIR || join(tmpdir(), 'gempt-v0110-verify');
const root = mkdtempSync(join(tmpdir(), 'gempt-verify-'));
const configPath = join(root, 'settings', 'config.json');
const sessionsDir = join(root, 'sessions');
const magpieConfigDir = join(root, 'magpie');
const brainDir = join(root, 'brain');
const cwd = join(root, 'Web Console');
const host = 'phase3-console-fixture';
const runId = 'a'.repeat(32);
const sessionId = 'exec-console-verification';
const runPath = runDirectory(runId, sessionsDir);
const stamp = (minutes = 0) => new Date(Date.now() - minutes * 60_000).toISOString();
const model = 'codex/gpt-6.2-sol';
const requests = [];
let consoleServer, chrome, ws, sidecarChild, sidecarOrigin;
let gatewayDelay = 0;
let gatewayModelsAvailable = true;
const sidecarWorkspace = join(root, 'Sidecar workspace');
const sidecarRunId = 'b'.repeat(32);
const sidecarToken = 'browser-fixture-token';
const sidecarPrefix = '/sidecar/gempt/gempt_live';
const magpiePrefix = '/magpie/gempt';
const sidecarRequests = [];
const magpieRequests = [];
let preserveSidecarOrigin = false;
let authorizeSidecarAtGateway = false;
let sidecarFailure;
let blockedSidecarScript = false;
let omitSidecarSettingsKey = false;
const controlPackets = [];
const controlSockets = new Set();
const openThread = threadFixture();
const liveTurns = new Map();
let toolSerial = 0;
const codexToken = 'browser-codex-fixture';
const priorRunId = 'd'.repeat(32);
const swarmWorkerRunId = 'f'.repeat(32);
const swarmId = 'sw-verify-ui';
const appPath = join(root, 'app-server.json');
const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir,
  MAGPIE_CONFIG_DIR: magpieConfigDir, GEMPT_APP_SERVER_STATE: appPath, GEMPT_AGY_BRAIN_DIR: brainDir };
process.env.GEMPT_AGY_BRAIN_DIR = brainDir;

const backend = createServer(async (req, res) => {
  const incoming = new URL(req.url, 'http://' + req.headers.host);
  for (const [prefix, origin] of [
    [sidecarPrefix, sidecarOrigin],
    [magpiePrefix, consoleServer && `http://127.0.0.1:${consoleServer.port}`],
  ]) {
    if (!origin || (incoming.pathname !== prefix && !incoming.pathname.startsWith(prefix + '/'))) continue;
    const path = (incoming.pathname.slice(prefix.length) || '/') + incoming.search;
    const headers = { ...req.headers, host: new URL(origin).host };
    if (headers.origin === incoming.origin && !(prefix === sidecarPrefix && preserveSidecarOrigin)) headers.origin = origin;
    if (prefix === sidecarPrefix && /^\/(gempt-preload\.js|styles\.css|app\.js)$/.test(path.split('?')[0])) {
      if (blockedSidecarScript && path.startsWith('/app.js')) return res.writeHead(404).end('missing script');
      if (!authorizeSidecarAtGateway && incoming.searchParams.get('token') !== sidecarToken) {
        return res.writeHead(401).end('unauthorized');
      }
    }
    if (prefix === sidecarPrefix && path === '/api') {
      if (sidecarFailure) {
        return res.writeHead(sidecarFailure, { 'content-type': 'application/json' }).end('{}');
      }
      if (authorizeSidecarAtGateway) headers['x-sidecar-token'] = sidecarToken;
    }
    const proxy = request(origin + path, { method: req.method, headers }, (upstream) => {
      if (prefix === sidecarPrefix) {
        sidecarRequests.push({ publicPath: incoming.pathname, path, method: req.method, authenticated: headers['x-sidecar-token'] === sidecarToken,
          status: upstream.statusCode, browserHeaders: req.headers, upstreamHost: headers.host, upstreamOrigin: headers.origin });
      } else if (req.method === 'POST') {
        magpieRequests.push({ path, status: upstream.statusCode, browserHeaders: req.headers, upstreamHost: headers.host });
      }
      if (prefix === sidecarPrefix && omitSidecarSettingsKey && /^text\/html/.test(upstream.headers['content-type'])) {
        const chunks = [];
        upstream.on('data', (chunk) => chunks.push(chunk));
        upstream.on('end', () => {
          const headers = { ...upstream.headers };
          delete headers['content-length'];
          const html = Buffer.concat(chunks).toString('utf8').replace(/ data-settings-key="[\w-]+"/, '');
          res.writeHead(upstream.statusCode, headers).end(html);
        });
        return;
      }
      res.writeHead(upstream.statusCode, upstream.headers);
      upstream.pipe(res);
    });
    proxy.on('error', (error) => { res.writeHead(502).end(error.message); });
    return req.pipe(proxy);
  }
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/v1/models') {
    if (gatewayDelay) await sleep(gatewayDelay);
    const models = gatewayModelsAvailable ? [model, 'codex/gpt-6.2-astra', 'gemini/gemini-4-neon-high', 'openai/gpt-5.4'] : [];
    return res.end(JSON.stringify({ data: models.map(id => ({ id })) }));
  }
  if (incoming.pathname === '/magpie-host') {
    res.setHeader('Content-Type', 'text/html');
    return res.end(`<!doctype html><link rel="icon" href="data:,"><iframe src="${magpiePrefix}/" sandbox="allow-scripts" style="position:fixed;inset:0;border:0;width:100%;height:100%"></iframe>`);
  }
  if (incoming.pathname === '/native-host' && sidecarOrigin) {
    const bare = incoming.searchParams.has('bare');
    const opaque = incoming.searchParams.has('opaque');
    const noWorkspace = incoming.searchParams.has('no-workspace');
    const path = bare ? '' : incoming.searchParams.has('index') ? '/index.html' : '/';
    const light = incoming.searchParams.get('theme') === 'light';
    const src = sidecarPrefix + path + '?theme=' + (light ? 'light' : 'dark')
      + (incoming.searchParams.has('tokenless') ? '' : '&amp;token=' + sidecarToken)
      + (incoming.searchParams.has('tokenless') ? '' : '&amp;conversationId=' + host)
      + (bare ? '#live/' + runId : '');
    res.setHeader('Content-Type', 'text/html');
    return res.end(`<!doctype html><link rel="icon" href="data:,"><iframe id="sidecar" src="${src}" ${opaque ? 'sandbox="allow-scripts"' : ''} style="position:fixed;inset:0;border:0;width:100%;height:100%"></iframe>
      <script>
      const frame = document.getElementById('sidecar');
      window.addEventListener('message', (event) => {
        if (event.source === frame.contentWindow && event.data?.type === 'toggle-aux-pane') window.lastPreview = event.data.payload;
      });
      window.setWorkspace = (workspaceUris) => frame.contentWindow.postMessage({ type: 'workspace-change', payload: { workspaceUris } }, '*');
      frame.onload = () => {
        frame.contentWindow.postMessage({ type: 'theme-change', payload: { cssVariables: {
          '--background':'${light ? '#fdfdff' : '#17181b'}', '--foreground':'${light ? '#202633' : '#ebedf3'}',
          '--card':'${light ? '#ffffff' : '#202126'}', '--muted-foreground':'${light ? '#555e70' : '#adb3bf'}',
          '--border':'${light ? '#cdd3df' : '#353842'}', '--primary':'${light ? '#2057a8' : '#92b9fb'}'
        } } }, '*');
        ${noWorkspace ? '' : `setWorkspace([${JSON.stringify(pathToFileURL(cwd).href)}]);`}
      };
      </script>`);
  }
  res.writeHead(404).end('Not found');
});

backend.on('upgrade', (req, socket) => {
  assert.equal(req.url, '/codex');
  assert.equal(req.headers.authorization, 'Bearer ' + codexToken);
  controlSockets.add(socket);
  socket.on('close', () => controlSockets.delete(socket));
  const toolReplies = new Map();
  serveAppServerSocket(req, socket, ({ id, method, params, result }, send) => {
    if (!method && toolReplies.has(id)) {
      toolReplies.get(id)(result);
      toolReplies.delete(id);
      return;
    }
    if (method === 'initialized') return;
    if (method !== 'initialize') controlPackets.push({ method, params });
    if (['thread/start', 'thread/resume'].includes(method)) return send({ id, result: openThread(method, params) });
    if (method === 'turn/start') {
      const { threadId } = params;
      const turnId = 'live-' + threadId;
      const event = (method, params) => send({ method, params: { threadId, turnId, ...params } });
      const usage = { inputTokens: 3600, cachedInputTokens: 600, outputTokens: 200, totalTokens: 3800 };
      liveTurns.set(threadId, {
        finish() {
          event('item/completed', { item: { id: 'live-answer', type: 'agentMessage', text: 'Collaboration verified.' } });
          event('turn/completed', { turn: { id: turnId, status: 'completed' } });
          liveTurns.delete(threadId);
        },
        call(tool, args) {
          const callId = 'browser-tool-' + ++toolSerial;
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Codex Board tool did not reply: ' + tool)), 10_000);
            toolReplies.set(callId, (result) => { clearTimeout(timer); resolve(result); });
            send({ id: callId, method: 'item/tool/call', params: { threadId, turnId, callId, tool, arguments: args } });
          });
        },
      });
      event('turn/started', { turn: { id: turnId, status: 'inProgress' } });
      event('thread/tokenUsage/updated', { tokenUsage: { total: usage, last: usage } });
      return send({ id, result: { turn: { id: turnId } } });
    }
    send({ id, result: {} });
  });
});

function seed(url) {
  const brain = join(brainDir, host, '.system_generated', 'logs');
  for (const path of [dirname(configPath), sessionsDir, magpieConfigDir, cwd, brain, output]) mkdirSync(path, { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    version: 1, magpie: { base_url: url }, ui: { language: 'zh' },
    codex: { default_sandbox: 'workspace-write', timeout_sec: 3600 },
    routing_policy: { work_split: 'gpt_first', mcp_effort: 'high' },
    tiers: { sonnet: { consult_model: model, exec_model: model, reasoning_effort: 'medium' },
      opus: { consult_model: model, exec_model: model, reasoning_effort: 'high' } },
  }));
  writeFileSync(appPath, JSON.stringify({ status: 'running', pid: process.pid,
    ws_url: url.replace('http:', 'ws:') + '/codex', auth_header: 'Authorization', auth_token: codexToken, gateway_url: url }));
  const records = [];
  const titles = ['控制台路由回归检查', '分析会话统计的来源', '请求时间范围与分页', '核对模型配对', '修复任务列表焦点', '梳理重试与终态', '只读审查工作区'];
  for (const [i, title] of titles.entries()) {
    const id = i === 0 ? sessionId : `${i % 2 ? 'consult' : 'exec'}-console-${i}`;
    const timestamp = stamp(22 + i * 97);
    const usage = { input_tokens: 26_700 - i * 1700, output_tokens: 2900 - i * 160, cached_input_tokens: 9000 - i * 850 };
    writeFileSync(join(sessionsDir, id + '.json'), JSON.stringify({
      session_id: id, host_conversation_id: host, mode: id.startsWith('consult') ? 'consult' : 'exec',
      cwd, title, model, tier: i % 2 ? 'sonnet' : 'opus', agent: 'gemini-4-neon-high', created_at: timestamp, updated_at: timestamp,
      turns: [{ role: 'user', content: title }, { role: 'assistant', content: '已核对请求记录与会话统计。' }],
      turn_details: { 1: { timestamp, title, goal: title, model, elapsed_sec: 18 + i * 16, usage } },
    }));
    records.push(JSON.stringify({ req: model, served: model, provider: 'codex', account: 'Subscription',
      status: 200, t: timestamp, session: id, in: usage.input_tokens, out: usage.output_tokens, cache_read: usage.cached_input_tokens }));
  }
  writeFileSync(join(magpieConfigDir, 'usage.jsonl'), records.join('\n') + '\n');
  writeFileSync(join(brain, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE', created_at: stamp(8), model: 'gemini-4-neon-high',
    input_tokens: 55_000, output_tokens: 9000, tool_calls: [{ name: 'gpt_run' }],
  }) + '\n');

  const threadId = 'console-codex-thread';
  const turnId = 'verification-turn';
  const started = stamp(9);
  mkdirSync(join(cwd, 'worktree'));
  writeFileSync(join(cwd, 'worktree', 'note.md'), 'fixture note');
  const args = { question: '可以使用两个保留的旧会话重新验证迁移吗？', media_paths: ['note.md'],
    context: '共享控制台功能已接通，现有快照显示两条旧会话仍有待迁移的字段。' };
  saveRun(join(runPath, 'state.json'), {
    source: 'magpie_exec', run_id: runId, session_id: sessionId, title: '核对双端控制台与迁移',
    cwd: join(cwd, 'worktree'), worktree_path: join(cwd, 'worktree'), source_cwd: cwd,
    host_conversation_id: host, state: 'waiting_gemini', started_at: started,
    created_at: started, pid: process.pid, model, tier: 'opus', codex_thread_id: threadId, turn_id: turnId, turn_id: turnId, codex_thread_id: threadId,
    deadline: Date.now() / 1000 + 3060, execution_timeout_sec: 3600,
    goal: '核对共享控制台、活动查看与在 Live 中直接回复。',
    pending_tool_call: { call_id: 'ask_1', tool: 'ask_gemini', requested_at: stamp(1), arguments: args },
    progress: { phase: 'waiting_gemini', last_message: '概览、请求与会话三处数据已核对。',
      recent_commands: [{ command: 'node --test tests/test_core_node.mjs', exit_code: 0 }],
      token_usage: { input_tokens: 27610, output_tokens: 2219, cached_input_tokens: 11012 } },
  });
  const events = [
    ['item/completed', { item: { type: 'commandExecution', id: 'test', command: 'node --test tests/test_core_node.mjs', exitCode: 0,
      aggregatedOutput: 'PASS · 全部回归检查通过' } }],
    ['item/completed', { item: { type: 'agentMessage', id: 'summary', text: '共享控制台已通过首轮检查。接下来验证旧会话迁移和暂停恢复。' } }],
    ['item/tool/call', { tool: 'ask_gemini', callId: 'ask_1', arguments: args }],
  ];
  saveRun(join(sessionsDir, 'runs', priorRunId, 'state.json'), {
    source: 'magpie_exec', run_id: priorRunId, session_id: sessionId, title: '较早轮次',
    cwd, host_conversation_id: host, state: 'finished', started_at: stamp(33), finished_at: stamp(29),
    created_at: stamp(33), model, tier: 'sonnet', result: { text: '之前一轮已完成。' },
  });
  writeFileSync(join(runPath, 'events.jsonl'), events.map(([method, params]) =>
    JSON.stringify({ method, params: { threadId, turnId, ...params } })).join('\n') + '\n');
  saveRun(join(runDirectory(swarmWorkerRunId, sessionsDir), 'state.json'), {
    source: 'magpie_exec', run_id: swarmWorkerRunId, session_id: 'exec-swarm-designer', title: '核对暗黑主题对比度',
    cwd, host_conversation_id: host, state: narrow ? 'running' : 'waiting_gemini', started_at: stamp(5), created_at: stamp(5),
    pid: process.pid, model, tier: 'opus', codex_thread_id: threadId, turn_id: turnId,
    pending_tool_call: { call_id: 'ask_swarm_1', tool: 'ask_gemini', requested_at: stamp(1),
      arguments: { question: 'Swarm 面板在浅色和深色主题下的层级是否清晰？' } },
  });
}

async function seedSwarm(compact) {
  await ensureSwarm({ swarmId, hostConversationId: host, cwd, title: 'Swarm 工作台验收', sessionsDir });
  await upsertWorker(swarmId, {
    name: 'frontend', cli: 'codex', model, workspace: 'share',
    worktree_path: join(cwd, 'worktree'), source_cwd: cwd, state: compact ? 'working' : 'waiting_reply',
    run_id: swarmWorkerRunId, session_id: 'exec-swarm-designer', parked_on: compact ? null : 'ask_swarm_1',
    task_summary: '实现总览线程卡片、截图时间线与消息板发送器',
  }, { sessionsDir });
  if (compact) return;
  await upsertWorker(swarmId, {
    name: 'reviewer', cli: 'codex', model, workspace: 'inherit',
    source_cwd: cwd, state: 'waiting', run_id: priorRunId, session_id: sessionId,
    task_summary: '核对窄屏 Sidecar 响应式与无障碍属性',
  }, { sessionsDir });
  await setSwarmPlan(swarmId, {
    goal: { title: 'Phase 2 UI', line: '在 Sidecar 与 Magpie 控制台上线 Swarm 工作台' },
    threads: [
      { id: 'ui', title: '工作台界面', goal: '总览工位卡片 + 消息板互动', workers: ['frontend'], tasks: ['线程卡片', '消息板'] },
      { id: 'qa', title: '双端回归', goal: '窄屏 420px 与宽屏 1280px 校验', workers: ['reviewer'] },
    ],
  }, { sessionsDir });
  await postBoardMessage(swarmId, {
    from: 'coordinator', kind: 'brief',
    text: '@frontend 实现 Swarm 总览与消息板，@reviewer 核对窄屏布局。',
  }, { sessionsDir });
  const screenshot = join(cwd, 'worktree', 'swarm.png');
  writeFileSync(screenshot, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAs2p71EAAAAASUVORK5CYII=', 'base64'));
  await postBoardMessage(swarmId, {
    from: 'frontend', kind: 'question',
    text: `@coordinator 面板初版已完成，暗黑主题对比度是否满意？\nScreenshot: ${screenshot} | Swarm 面板草图`,
  }, { sessionsDir });
}

async function until(predicate, description) {
  for (let n = 0; n < 120; n++) {
    const found = await predicate();
    if (found) return found;
    await sleep(100);
  }
  throw new Error('Browser condition timed out: ' + description);
}

async function verify() {
  const serverEntry = fileURLToPath(new URL('../core/mcp-server.mjs', import.meta.url));
  const { result: { tools } } = JSON.parse(execFileSync(process.execPath, [serverEntry], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n', encoding: 'utf8', env,
  }));
  assert.deepEqual(tools.map(({ name }) => name).sort(), ['gpt_ask', 'gpt_board', 'gpt_ctl', 'gpt_media', 'gpt_run', 'gpt_swarm']);
  assert.deepEqual(tools.filter(({ _meta }) => _meta?.ui).map(({ name }) => name).sort(), ['gpt_run', 'gpt_swarm']);
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const url = 'http://127.0.0.1:' + backend.address().port;
  seed(url);
  await seedSwarm(narrow);
  await updateHostContext(host, [cwd], { configPath });
  consoleServer = await startServer({ port: 0, configPath, sessionsDir, magpieConfigDir,
    antigravityPluginDir: join(root, 'client plugins', 'gempt'), agyBinDir: join(root, 'commands with spaces'),
    manageAppServer: true, appServerOptions: { env, isPidAlive: (pid) => pid === process.pid, connect: async () => ({ close() {} }) } });
  const standaloneUrl = `http://127.0.0.1:${consoleServer.port}/?theme=dark`;
  consoleServer.server.on('request', (req) => requests.push(req.url));

  const sdk = join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk');
  assert.ok(existsSync(join(sdk, 'index.mjs')), 'The Antigravity Sidecar SDK is required for the native gateway regression');
  {
    const agentApi = join(root, 'agentapi-fixture');
    writeFileSync(agentApi, `#!/usr/bin/env node
const [subcommand, action, id] = process.argv.slice(2);
if (subcommand !== 'agentapi' || action !== 'get-conversation-metadata' || id !== ${JSON.stringify(host)}) process.exit(1);
console.log(JSON.stringify({ response: { conversationMetadata: { metadata: { projectId: 'browser-project' } } } }));
`, { mode: 0o755 });
    // Launch the source sidecar without --import to exercise its installed SDK lookup.
    const entry = fileURLToPath(new URL('../plugin/sidecars/gempt_live/main.mjs', import.meta.url));
    sidecarChild = spawn(process.execPath, [entry], { windowsHide: true, cwd: dirname(entry), env: { ...env,
      GEMPT_MAGPIE_PLUGIN_PORT: String(consoleServer.port),
      GEMPT_AGY_PLUGIN_DIR: join(root, 'client plugins', 'gempt'), GEMPT_BIN_DIR: join(root, 'commands with spaces'),
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:0', ANTIGRAVITY_CSRF_TOKEN: 'fixture',
      ANTIGRAVITY_PROJECT_ID: 'sidecar-gempt-live', ANTIGRAVITY_CONVERSATION_ID: process.argv.includes('--scope-profiles') ? '' : host,
      ANTIGRAVITY_AGENTAPI_EXE: agentApi,
      ANTIGRAVITY_SIDECAR_WEB_PORT: '0', ANTIGRAVITY_SIDECAR_UI_TOKEN: sidecarToken }, stdio: ['ignore', 'pipe', 'inherit'] });
    const [line] = await once(createInterface({ input: sidecarChild.stdout }), 'line', { signal: AbortSignal.timeout(5000) });
    sidecarOrigin = 'http://' + line.match(/listening on (127[.]0[.]0[.]1:[0-9]+)/)[1];
  }

  chrome = spawn(process.env.CHROME || (process.platform === 'win32' ? join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : 'google-chrome'), ['--headless=new', '--no-sandbox', '--disable-gpu',
    '--disable-site-isolation-trials', '--remote-debugging-port=0', '--user-data-dir=' + join(root, 'chrome'), 'about:blank'],
  { stdio: 'ignore', windowsHide: true });
  const port = await until(() => {
    try { return readFileSync(join(root, 'chrome', 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { return null; }
  }, 'Chrome DevTools port');
  const [tab] = await fetch('http://127.0.0.1:' + port + '/json/list').then(r => r.json());
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  await once(ws, 'open');

  const errors = [];
  const external = [];
  const notFound = [];
  const contexts = new Map();
  const responses = new Map();
  let num = 0;
  ws.addEventListener('message', ({ data }) => {
    const { id, method, params, result, error } = JSON.parse(data);
    if (method === 'Runtime.executionContextCreated' && params.context.auxData?.isDefault) {
      contexts.set(params.context.auxData.frameId, params.context.id);
    } else if (method === 'Runtime.executionContextsCleared') contexts.clear();
    else if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
    else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(params.args.map(arg => arg.value).join(' '));
    else if (method === 'Log.entryAdded' && params.entry.level === 'error') errors.push(params.entry.text);
    else if (method === 'Network.responseReceived' && params.response.status === 404) notFound.push(params.response.url);
    else if (method === 'Network.requestWillBeSent' && /^https?:/.test(params.request.url)
      && ![url, new URL(standaloneUrl).origin].includes(new URL(params.request.url).origin)) external.push(params.request.url);
    const pair = responses.get(id);
    if (pair) {
      responses.delete(id);
      if (error) pair.reject(new Error(error.message));
      else pair.resolve(result);
    }
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    responses.set(++num, { resolve, reject });
    ws.send(JSON.stringify({ id: num, method, params }));
  });
  await Promise.all(['Runtime.enable', 'Page.enable', 'Log.enable', 'Network.enable'].map(method => cdp(method)));
  const downloads = join(root, 'downloads');
  await cdp('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  let contextId;
  const evaluate = async (body, userGesture = false) => {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', {
      expression: `(() => { const $ = id => document.getElementById(id); ${body} })()`,
      contextId, returnByValue: true, userGesture,
    });
    if (exceptionDetails) throw new Error(result?.description || exceptionDetails.text);
    return result.value;
  };
  async function open(target, width, height, embedded) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await cdp('Page.navigate', { url: target });
    contextId = await until(async () => {
      const { frameTree } = await cdp('Page.getFrameTree');
      const frame = embedded ? frameTree.childFrames?.find(({ frame }) =>
        frame.url.startsWith(url + sidecarPrefix) || frame.url.startsWith(url + magpiePrefix))?.frame : frameTree.frame;
      return frame && contexts.get(frame.id);
    }, target);
  }
  async function assertGeometry(name) {
    const overflow = await evaluate(`return [document.documentElement, document.body, $('view-console'), $('live-panel'), $('swarm-panel')]
      .filter(el => el && !el.hidden).map(el => [el.id || el.tagName, el.scrollWidth, el.clientWidth]);`);
    const outside = overflow.some(([, scroll, client]) => scroll > client) ? await evaluate(
      "return [...document.body.querySelectorAll('*')].filter(el => el.getBoundingClientRect().right > innerWidth + 1).map(el => [el.id || el.className || el.tagName, Math.round(el.getBoundingClientRect().right)]).slice(0, 18);") : [];
    for (const [id, scroll, client] of overflow) assert.ok(scroll <= client, `${name} ${id} overflows ${scroll} > ${client} ${JSON.stringify(outside)}`);
  }
  async function assertTopbar(name) {
    const boxes = await evaluate(`return [...document.querySelectorAll('.app-topbar .app-brand, .app-topbar button, #magpie-status')]
      .map(el => [el.id || 'brand', el.getBoundingClientRect().toJSON()]);`);
    for (const [index, [id, box]] of boxes.entries()) {
      assert.ok(box.width > 0, name + ' hides ' + id);
      assert.ok(box.left >= 0 && box.right <= await evaluate('return innerWidth;'), name + ' clips ' + id);
      if (index) assert.ok(box.left >= boxes[index - 1][1].right, name + ' overlaps ' + id);
    }
  }
  async function shot(name) {
    await assertGeometry(name);
    const { data } = await cdp('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const png = Buffer.from(data, 'base64');
    const dimensions = await evaluate('return [innerWidth, innerHeight];');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], dimensions);
    writeFileSync(join(output, name + '.png'), png);
  }
  const click = (id) => evaluate(`$(${JSON.stringify(id)}).click();`, true);

  if (process.argv.includes('--work-split')) {
    const leadId = '1'.repeat(32);
    const helperId = '2'.repeat(32);
    const leadBoard = `lead-${leadId}`;
    await ensureSwarm({ swarmId: leadBoard, hostConversationId: host, cwd, title: '独立验收', sessionsDir });
    for (const [id, actor, inputTokens] of [[leadId, 'lead', 1300], [helperId, 'scout', 900]]) {
      const isLead = actor === 'lead';
      saveRun(join(runDirectory(id, sessionsDir), 'state.json'), {
        source: 'magpie_exec', run_id: id, title: isLead ? '独立验收' : '核对测试', cwd,
        host_conversation_id: host, state: 'running', created_at: stamp(isLead ? 2 : 1), pid: process.pid,
        swarm_id: leadBoard, swarm_agent: actor, actor, depth: isLead ? 0 : 1,
        gpt_lead: isLead, root_run_id: leadId, parent_run_id: isLead ? null : leadId,
        progress: { token_usage: { input_tokens: inputTokens, cached_input_tokens: 100, output_tokens: 250 } },
      });
      await upsertWorker(leadBoard, { name: actor, role: isLead ? 'lead' : 'worker', run_id: id, state: 'working',
        source_cwd: cwd, parent_run_id: isLead ? null : leadId, added_by: isLead ? 'coordinator' : 'lead' }, { sessionsDir });
    }
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await open(`${standaloneUrl}&conversationId=${host}`, width, height, false);
      await until(() => evaluate("return !$('token-ratio-card')?.hidden && $('work-options')?.children.length === 6 && parseFloat($('token-ratio-gpt-bar').style.width) > 0;"), 'fresh token ratio and six modes');
      assert.ok(await evaluate("return $('token-ratio-title').textContent.includes('当前会话') && !$('token-ratio-rolling').hidden && $('token-ratio-rolling').textContent.includes('24h');"));
      await evaluate("$('work-label').scrollIntoView({block:'start'});");
      assert.ok(await evaluate("return [$('work-options'), $('token-ratio-card')].every(el => { const box = el.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; });"));
      assert.deepEqual(await evaluate("return [...$('work-options').querySelectorAll('input')].map(input => input.value);"),
        ['gemini', 'assist', 'copilot', 'balanced', 'delegate', 'autopilot']);
      const original = await evaluate("return $('work-options').querySelector('input:checked').value;");
      await evaluate("$('work-options').querySelector('input[value=autopilot]').click();", true);
      await until(() => evaluate("return $('work-detail').textContent.includes('单点对接');"), 'autopilot topology shown');
      await shot(`ui-${width}`);
      await until(() => evaluate(`const lead = $('active-run-list').querySelector('[data-run-id="${leadId}"]');
        const helper = lead?.nextElementSibling;
        return helper?.dataset.runId === '${helperId}' && helper.dataset.helper === 'true'
          && parseFloat(getComputedStyle(helper).paddingInlineStart) > parseFloat(getComputedStyle(lead).paddingInlineStart)
          && lead.textContent.includes('2,500') && lead.textContent.includes('手下 1')
          && lead.textContent.includes('运行中 1');`), 'lead and indented helper with aggregated usage and status');
      await evaluate(`$('active-run-list').querySelector('[data-run-id="${leadId}"]').scrollIntoView({block:'center'});`);
      await shot(`lead-${width}`);
      await evaluate(`$('work-options').querySelector('input[value=${original}]').click();`, true);
      await until(() => evaluate(`return $('work-options').querySelector('input:checked').value === ${JSON.stringify(original)};`), 'original split restored');
    }
    await open(url + '/native-host', 540, 920, true);
    await click('tab-live');
    await until(() => evaluate(`const lead = document.querySelector('.session-card[data-run-id="${leadId}"]');
      const helper = lead?.parentElement.nextElementSibling;
      return helper?.dataset.helper === 'true' && helper.firstChild?.dataset.runId === '${helperId}'
        && lead.textContent.includes('2,500');`), 'native sidebar Live shows hierarchy and aggregate');
    await shot('lead-native-live');
    await open(`${standaloneUrl}&conversationId=${host}#swarm/${leadBoard}`, 1440, 900, false);
    await until(() => evaluate("return !$('swarm-panel').hidden && $('swarm-title').textContent === '独立验收';"), 'lead board selected');
    await click('swarm-subtab-members');
    await until(() => evaluate(`const lead = $('swarm-members').querySelector('[data-worker="lead"]');
      const helper = lead?.nextElementSibling;
      return helper?.dataset.worker === 'scout' && helper.dataset.helper === 'true'
        && lead.textContent.includes('2,500');`), 'Swarm Members shows hierarchy and aggregate');
    await shot('lead-swarm-members');
    return;
  }

  const fill = (id, value) => evaluate(`const field = $(${JSON.stringify(id)});
    field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input', { bubbles: true }));`);

  async function saveTimeout(seconds) {
    await evaluate("$('advanced-settings').open = true;");
    await fill('codex-timeout', String(seconds));
    assert.notEqual(JSON.parse(readFileSync(configPath)).codex.timeout_sec, seconds);
    await click('advanced-save');
    await until(() => JSON.parse(readFileSync(configPath)).codex.timeout_sec === seconds, 'advanced timeout save');
    assert.equal(JSON.parse(readFileSync(configPath)).codex.timeout_sec_customized, true);
  }

  if (process.argv.includes('--scope-profiles')) {
    const change = (id, value) => evaluate(`const field = $(${JSON.stringify(id)});
      if (field.disabled) throw new Error('Disabled: ' + field.id);
      field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('change', { bubbles: true }));`);
    const state = () => JSON.parse(readFileSync(configPath));
    const ui = query => until(() => evaluate('return ' + query), query);
    const setTier = async tier => {
      await ui("!$('default-tier').disabled");
      await change('default-tier', tier);
      await ui("$('default-tier').value === " + JSON.stringify(tier) + " && !$('default-tier').disabled");
    };
    // Delay an already-buffered response even if the caller aborts its request.
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      const realFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const response = await realFetch(input, init);
        if (!window.delayGlobal || !init?.body?.includes('./api/overview?scope=global')) return response;
        window.delayGlobal = false;
        const buffered = new Response(await response.text(), {status: response.status, headers: response.headers});
        await new Promise(resolve => { window.releaseGlobal = resolve; });
        return buffered;
      };` });
    await open(standaloneUrl + '&conversationId=' + host, 1440, 900, false);
    await click('tab-overview');
    await ui("!$('policy-scope').disabled && $('policy-scope').value === 'conversation'");
    await setTier('opus');
    await until(() => state().conversation_bindings?.[host]?.overrides?.routing_policy?.default_tier === 'opus', 'HTTP scoped tier');
    await change('policy-scope', 'global');
    await ui("!$('default-tier').disabled && $('default-tier').value === 'sonnet'");
    await change('policy-scope', 'conversation');
    await ui("!$('policy-reset').disabled && !$('policy-reset').hidden");
    await click('policy-reset');
    await until(() => !state().conversation_bindings?.[host], 'HTTP scoped reset');
    await open(url + sidecarPrefix + '/?token=' + sidecarToken + '#overview', 1440, 900, false);
    await ui("!$('default-tier').disabled && $('policy-scope').disabled && $('policy-scope').value === 'global'");
    for (const width of [390, 1440]) {
      await open(url + '/native-host?opaque', width, 900, true);
      await click('tab-overview');
      await ui("!$('policy-scope').disabled && $('policy-scope').value === 'conversation'");
      await setTier('opus');
      await until(() => state().conversation_bindings?.[host]?.overrides?.routing_policy?.default_tier === 'opus', 'scoped tier');
      await ui("!$('policy-reset').hidden");
      await click('profile-save');
      await fill('profile-name', 'Scoped profile');
      await click('profile-submit');
      await ui("!$('profile-apply').disabled && $('profile-editor').hidden");
      await click('profile-apply');
      await ui("$('policy-status').textContent === '使用预设' && !$('profile-rename').disabled");
      const id = state().conversation_bindings[host].profile;
      await click('profile-rename');
      await fill('profile-name', 'Scoped profile v2');
      await click('profile-submit');
      await ui("$('policy-profile').selectedOptions[0]?.textContent === 'Scoped profile v2' && $('profile-editor').hidden");
      assert.equal(state().profiles[id].label, 'Scoped profile v2');
      await evaluate("$('policy-scope').scrollIntoView({block: 'center'});");
      await shot('scope-profiles-' + width);
      await evaluate('window.delayGlobal = true;');
      await change('policy-scope', 'global');
      await ui("typeof window.releaseGlobal === 'function'");
      await change('policy-scope', 'conversation');
      await ui("!$('profile-apply').disabled && $('default-tier').value === 'opus'");
      await evaluate("window.releaseGlobal();");
      await sleep(100);
      assert.equal(await evaluate("return $('default-tier').value + '/' + $('policy-scope').value;"), 'opus/conversation');
      await change('policy-scope', 'global');
      await ui("!$('default-tier').disabled && $('default-tier').value === 'sonnet' && $('policy-status').hidden");
      await change('policy-scope', 'conversation');
      await ui("!$('profile-delete').disabled && $('default-tier').value === 'opus'");
      await setTier('fable');
      await ui("$('policy-status').textContent === '已自定义覆盖'");
      await click('profile-delete');
      await click('profile-submit');
      await ui("$('policy-profile').disabled && $('profile-editor').hidden");
      assert.equal(state().profiles[id], undefined);
      await click('policy-reset');
      await ui("$('policy-reset').hidden && $('policy-status').textContent === '跟随全局' && $('default-tier').value === 'sonnet'");
      assert.equal(state().conversation_bindings[host], undefined);
    }
    assert.deepEqual(errors, []);
    console.log('Chrome OK · profile lifecycle, out-of-order scope changes, 390px and 1440px');
    return;
  }

  if (process.argv.includes('--routing-settings')) {
    const pairing = 'document.querySelector(\'[name="pair-hydrogen"]\')';
    const ready = () => evaluate("return !$('view-console').hidden && !$('default-tier').disabled;");
    const change = (selector, value) => evaluate(`const select = ${selector};
      if (select.disabled) throw new Error('Setting is disabled');
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', { bubbles: true }));`);
    const policy = () => JSON.parse(readFileSync(configPath)).routing_policy;
    await open(url + '/magpie-host', 820, 900, true);
    assert.equal(await evaluate("return self.origin;"), 'null');
    await until(() => evaluate(`return ${pairing}?.querySelector('[value="codex/gpt-6.2-astra"]');`), 'Magpie iframe model list');
    await change(pairing, 'codex/gpt-6.2-astra');
    await until(() => policy().pairings?.hydrogen === 'codex/gpt-6.2-astra', 'model pairing saved');
    await click('eff-xhigh');
    await until(() => policy().mcp_effort === 'xhigh', 'MCP effort saved');
    await change("$('default-tier')", 'opus');
    await until(() => policy().default_tier === 'opus', 'default tier saved');
    for (const path of ['/api/settings', '/api/tier']) {
      const entry = magpieRequests.find((req) => req.path === path && req.status === 200);
      assert.equal(entry.browserHeaders.host, new URL(url).host);
      assert.equal(entry.upstreamHost, new URL(standaloneUrl).host);
      assert.equal(entry.browserHeaders.origin, 'null');
      assert.equal(entry.browserHeaders.referer, undefined);
      assert.ok(entry.browserHeaders['x-gempt-key']);
      assert.equal(entry.browserHeaders['sec-fetch-site'], 'cross-site');
      assert.equal(entry.browserHeaders['sec-fetch-mode'], 'cors');
      assert.equal(entry.browserHeaders['sec-fetch-dest'], 'empty');
    }

    gatewayModelsAvailable = false;
    await click('refresh-btn');
    await until(() => evaluate(`return ${pairing}.options.length === 2 && !${pairing}.disabled;`), 'saved pairing available without gateway models');
    await change(pairing, 'default');
    await until(() => policy().pairings?.hydrogen === 'default', 'saved pairing reset');
    await until(() => evaluate(`return ${pairing}.disabled && ${pairing}.value === 'default';`), 'pairing with no alternatives disabled');

    await open(url + '/native-host?opaque', 540, 920, true);
    await click('tab-overview');
    await until(ready, 'opaque sidebar routing controls');
    assert.equal(await evaluate('return self.origin;'), 'null');
    assert.equal(await evaluate("return $('settings-read-only').hidden;"), true);
    let sidecarWriteStart = sidecarRequests.length;
    await change("$('default-tier')", 'sonnet');
    await until(() => JSON.parse(readFileSync(configPath)).conversation_bindings?.[host]?.overrides?.routing_policy?.default_tier === 'sonnet', 'opaque sidebar tier saved');
    await click('eff-high');
    await until(() => JSON.parse(readFileSync(configPath)).conversation_bindings?.[host]?.overrides?.routing_policy?.mcp_effort === 'high', 'opaque sidebar effort saved');
    const opaquePosts = sidecarRequests.slice(sidecarWriteStart).filter(({ path, status }) => path.startsWith('/api?') && status === 200);
    assert.ok(opaquePosts.length >= 2);
    for (const { browserHeaders, upstreamHost } of opaquePosts) {
      assert.equal(browserHeaders.host, new URL(url).host);
      assert.equal(upstreamHost, new URL(sidecarOrigin).host);
      assert.equal(browserHeaders.origin, 'null');
      assert.equal(browserHeaders.referer, undefined);
      assert.equal(browserHeaders['sec-fetch-site'], 'cross-site');
      assert.equal(browserHeaders['sec-fetch-mode'], 'cors');
      assert.equal(browserHeaders['sec-fetch-dest'], 'empty');
    }

    preserveSidecarOrigin = true;
    await open(url + '/native-host', 540, 920, true);
    await click('tab-overview');
    await until(ready, 'proxied sidebar routing controls');
    sidecarWriteStart = sidecarRequests.length;
    await change("$('default-tier')", 'opus');
    await until(() => JSON.parse(readFileSync(configPath)).conversation_bindings?.[host]?.overrides?.routing_policy?.default_tier === undefined, 'sidebar inherits the global tier through a gateway that preserves Origin');
    const bridged = sidecarRequests.slice(sidecarWriteStart).find(({ path, status }) => path === '/api' && status === 200);
    assert.equal(bridged.authenticated, true);
    assert.equal(bridged.upstreamOrigin, url);
    assert.equal(bridged.upstreamHost, new URL(sidecarOrigin).host);
    assert.equal(bridged.browserHeaders.referer, undefined);
    assert.equal(bridged.browserHeaders['sec-fetch-site'], 'same-origin');
    assert.deepEqual(notFound, []);
    assert.deepEqual(errors, []);
    console.log('Chrome OK · Routing settings in the Magpie iframe and Sidecar');
    return;
  }

  if (process.argv.includes('--sidecar-origin')) {
    publishNarratorView(sessionsDir, swarmId, { view: { headline: 'narrator ready' },
      html: '<script>parent.postMessage({ smokeHeadline: window.narrator.data.headline }, "*");</script>' });
    for (const opaque of [false, true]) {
      await open(url + '/native-host' + (opaque ? '?opaque&no-workspace' : ''), 540, 920, true);
      await until(() => evaluate("return window.sidecar && $('language-toggle') && !$('language-toggle').disabled;"),
        'Sidecar bootstrap, assets and authenticated reads').catch((error) => { throw new Error(error.message + ' ' + errors.join('\n')); });
      assert.equal(await evaluate("return self.origin === 'null';"), opaque);
      assert.ok(await evaluate("return [...document.styleSheets].some(sheet => sheet.href?.includes('styles.css'));"));
      if (!opaque) {
        await click('tab-swarm');
        await until(() => evaluate("return !$('swarm-narrator-mode').hidden;"), 'custom narrator view');
        await evaluate(`addEventListener('message', (event) => {
          if (event.source === document.querySelector('#swarm-narrator-body iframe')?.contentWindow)
            window.smokeHeadline ||= event.data?.smokeHeadline;
        });`);
        await click('swarm-narrator-mode');
        assert.equal(await until(() => evaluate('return window.smokeHeadline;'), 'sandboxed narrator rendered'), 'narrator ready');
      }
      await evaluate(`fetch('./api?token=' + new URLSearchParams(location.search).get('token'), {
        method: 'POST', body: JSON.stringify({ path: './api/settings', body: { codex_timeout_sec: 901 } })
      }).then(async response => window.originTest = { status: response.status, body: await response.json() });`);
      assert.deepEqual(await until(() => evaluate('return window.originTest;'), 'keyless Sidecar write'),
        { status: 403, body: { error: 'invalid origin' } });
    }

    const selectLive = async () => {
      const card = `document.querySelector('.session-card[data-run-id="${runId}"]')`;
      await until(() => evaluate(`return Boolean(${card});`), 'Sidecar Live run');
      await evaluate(`${card}.click();`, true);
      await until(() => evaluate("return !$('controls').hidden && !$('ask').hidden;"), 'Sidecar run controls');
    };
    await selectLive();
    await fill('steer', 'Opaque Sidecar steer.');
    assert.equal(await evaluate("return $('send-steer').disabled;"), false);
    await click('send-steer');
    await until(() => controlPackets.some(({ method }) => method === 'turn/steer'), 'opaque Sidecar steer');
    await fill('reply-message', 'Opaque Sidecar reply.');
    await click('send-reply');
    const replyPath = join(runPath, 'tool_replies', 'ask_1.json');
    await until(() => existsSync(replyPath) && JSON.parse(readFileSync(replyPath)).answer === 'Opaque Sidecar reply.', 'opaque Sidecar reply');
    await click('interrupt');
    await click('interrupt');
    await until(() => controlPackets.some(({ method }) => method === 'turn/interrupt'), 'opaque Sidecar interrupt');

    await click('tab-swarm');
    await until(() => evaluate("return !$('swarm-subtabs').hidden && !$('swarm-edit-title').hidden;"), 'writable opaque Swarm');
    assert.equal(await evaluate("return $('swarm-opaque-banner').hidden;"), true);
    await click('swarm-edit-title');
    await fill('swarm-title-input', 'Opaque Swarm');
    await click('swarm-title-save');
    await until(() => evaluate("return $('swarm-title').textContent === 'Opaque Swarm';"), 'opaque Swarm rename');
    await click('swarm-subtab-board');
    await fill('swarm-composer-input', 'Opaque Swarm post.');
    await click('swarm-composer-send');
    await until(() => evaluate("return $('swarm-board-feed').textContent.includes('Opaque Swarm post.');"), 'opaque Swarm post');
    await evaluate("$('swarm-channel-actions').open = true; $('swarm-channel-name').value = 'origin-check'; $('swarm-channel-form').querySelector('button[type=submit]').click();");
    await until(() => evaluate("return $('swarm-channel-filter').value === 'origin-check';"), 'opaque Swarm channel creation');
    await click('swarm-subtab-members');
    const workerControl = `document.querySelector('[data-worker-action="interrupt"]')`;
    await until(() => evaluate(`return ${workerControl} && !${workerControl}.disabled;`), 'opaque Swarm worker control');
    await evaluate(`${workerControl}.click();`);
    const interruptCount = controlPackets.filter(({ method }) => method === 'turn/interrupt').length;
    await evaluate(`document.querySelector('[data-worker-action="interrupt"][data-confirm="true"]').click();`);
    await until(() => controlPackets.filter(({ method }) => method === 'turn/interrupt').length > interruptCount, 'opaque Swarm worker interrupt');

    await click('tab-overview');
    await until(() => evaluate("return $('gateway-url').value && !$('chip-app-server').disabled;"), 'opaque Overview controls');
    const restartCheck = sidecarRequests.length;
    await click('chip-app-server');
    await until(() => sidecarRequests.slice(restartCheck).some(({ status }) => status === 409), 'restart reaches observer safety check');
    await until(() => evaluate("return $('toast-message').textContent.includes('No verified Codex app-server');"), 'observer restart refusal');
    await evaluate("$('advanced-settings').open = true;");
    await click('gateway-test');
    await until(() => evaluate("return $('gateway-result').dataset.state === 'ok';"), 'opaque gateway probe');
    await fill('utility-model', model);
    await saveTimeout(1901);
    await until(() => evaluate("return !$('advanced-init').disabled;"), 'advanced save completes');
    await click('advanced-init');
    await until(() => evaluate("return !$('advanced-init').disabled && $('toast-message').textContent.includes('已启用全客户端共享配置');"), 'opaque init');
    await click('advanced-reset');
    await click('reset-apply');
    await until(async () => JSON.parse(readFileSync(configPath)).codex.timeout_sec !== 1901
      && await evaluate("return $('reset-confirm').hidden;"), 'opaque reset');
    assert.equal(JSON.parse(readFileSync(configPath)).magpie.base_url, url);

    omitSidecarSettingsKey = true;
    await open(url + '/native-host?opaque&no-workspace&read-only', 540, 920, true);
    await selectLive();
    assert.equal(await evaluate("return $('steer').disabled && $('interrupt').disabled && $('reply-message').disabled && !$('control-status').hidden;"), true);
    await click('tab-swarm');
    await until(() => evaluate("return !$('swarm-subtab-board').hidden && !$('swarm-opaque-banner').hidden;"), 'read-only Swarm banner');
    await click('swarm-subtab-board');
    await until(() => evaluate("return !$('swarm-view-board').hidden && $('swarm-edit-title').hidden && $('swarm-composer-input').disabled && $('swarm-channel-actions').hidden;"), 'read-only Swarm board');
    await click('tab-overview');
    await until(() => evaluate("return $('gateway-url').value && !$('settings-read-only').hidden;"), 'read-only Overview banner');
    assert.equal(await evaluate("return ['default-tier', 'chip-app-server', 'advanced-init', 'gateway-test', 'advanced-reset'].every(id => $(id).disabled);"), true);
    assert.deepEqual(notFound, []);
    assert.deepEqual(errors.filter((error) => !/status of (403|409)\b/.test(error)), []);
    console.log('Chrome OK · Sidecar Live, Swarm and Overview writes from Origin: null, with keyless requests and controls blocked');
    return;
  }

  if (narrow) {
    await open(url + '/native-host', 540, 920, true);
    await until(() => evaluate("return !$('language-toggle')?.disabled;"), 'Sidecar header');
    await click('tab-overview');
    await until(() => evaluate("return !$('weekly-activity').hidden && parseFloat($('token-ratio-gpt-bar').style.width) > 0;"), 'weekly telemetry');
    for (const language of ['zh', 'en']) {
      if (language === 'en') {
        await click('language-toggle');
        await until(() => evaluate("return document.documentElement.lang === 'en';"), 'English header');
      }
      await assertTopbar(language + ' Overview');
      await evaluate("$('token-ratio-card').scrollIntoView({block:'center'});");
      await until(() => evaluate("return $('toast').hidden;"), 'language feedback cleared');
      await shot('overview-540-' + language);
    }
    await click('tab-swarm');
    await until(() => evaluate("return !$('swarm-subtabs').hidden && $('swarm-threads').querySelector('.sw-thread-member')?.textContent.includes('frontend');"), 'single-worker overview');
    await assertTopbar('single-worker overview');
    assert.equal(await evaluate("return !$('swarm-edit-title').hidden && !$('swarm-subtab-members').hidden;"), true);
    await shot('swarm-540-en');
    await seedSwarm(false);
    await click('refresh-btn');
    await until(() => evaluate("return !$('swarm-subtabs').hidden && $('swarm-threads').children.length === 2;"), 'expanded Swarm');
    assert.deepEqual(await evaluate("return [...$('swarm-subtabs').children].map(b => b.id);"),
      ['swarm-subtab-overview', 'swarm-subtab-board', 'swarm-subtab-members', 'swarm-subtab-graph', 'swarm-subtab-raw']);
    await shot('swarm-540-overview');
    await click('swarm-subtab-board');
    await shot('swarm-540-board');
    await evaluate("$('swarm-channel-actions').open = true; $('swarm-channel-name').value = 'build'; $('swarm-channel-form').requestSubmit();");
    await until(() => evaluate("return $('swarm-channel-filter').value === 'build';"), 'new channel selected');
    assert.equal(await evaluate("return $('swarm-target-label').hidden;"), true);
    await fill('swarm-composer-input', 'Build verified');
    await click('swarm-composer-send');
    await until(() => evaluate("return $('swarm-board-feed').textContent.includes('Build verified');"), 'post delivered in filtered channel');
    await evaluate("$('swarm-channel-filter').value = '*'; $('swarm-channel-filter').dispatchEvent(new Event('change'));");
    assert.equal(await evaluate("return $('swarm-target-label').hidden;"), false);
    await click('swarm-subtab-graph');
    await until(() => evaluate("return !!document.querySelector('.sw-hive-map [data-cell]');"), 'Hive rendered');
    assert.equal(await evaluate("return $('swarm-export').hidden;"), true);
    assert.match(await evaluate("return $('swarm-hive-view').textContent;"), /Needs you/);
    await shot('swarm-540-graph');
    // Retired workers must never contribute to completed work, even after the coordinator finishes.
    await upsertWorker(swarmId, { name: 'reviewer', state: 'killed' }, { sessionsDir });
    await postBoardMessage(swarmId, { from: 'coordinator', text: '[done]' }, { sessionsDir });
    await click('refresh-btn');
    await until(() => evaluate("return document.querySelector('[data-cell=hub] .sw-hex-meta')?.textContent === '1/2 done';"), 'killed worker excluded from completion');
    await evaluate("document.querySelector('[data-graph-mode=mentions]').click();");
    assert.equal(await evaluate("return !$('swarm-export').hidden && $('swarm-export').textContent;"), 'Export Mentions GIF');
    assert.deepEqual(errors, []);
    assert.deepEqual(notFound, []);
    console.log('Chrome OK · 540px native Sidecar, bilingual Overview, single-worker and expanded Swarm, channel posting, Hive and Mentions');
    return;
  }
  gatewayDelay = 400;
  await open(standaloneUrl, 1440, 900, false);
  await until(() => evaluate("return $('magpie-status')?.dataset.state === 'online' && !$('token-ratio-card')?.hidden;"), 'authenticated Magpie Overview')
    .catch((error) => { throw new Error(`${error.message} · ${JSON.stringify({ requests, errors })}`); });
  gatewayDelay = 0;
  assert.equal(requests.filter(path => path === '/api/overview').length, 1, 'gateway status patches the existing overview');
  assert.equal(requests.filter(path => path === '/api/magpie-status').length, 1, 'the status poll waits for the first probe');
  await shot('magpie-standalone-dark');
  const installText = () => evaluate("return $('agy-install')?.textContent;");
  assert.equal(await installText(), '一键安装 Antigravity 插件');
  assert.equal(await evaluate("return $('agy-install').checkVisibility() && $('agy-install').getBoundingClientRect().bottom <= innerHeight;"), true);
  await click('chip-agy');
  assert.equal(await evaluate('return document.activeElement.id;'), 'agy-install');
  assert.equal(await evaluate("return $('agy-target').textContent;"), resolvePath(join(root, 'client plugins', 'gempt')));
  assert.equal(await evaluate("return $('agy-bin').textContent;"), resolvePath(join(root, 'commands with spaces')));
  await shot('magpie-enable-antigravity');
  await click('agy-install');
  const repairReady = () => evaluate("return $('agy-install')?.checkVisibility() && !$('agy-install').disabled && $('agy-install').textContent === '重新安装 / 修复';");
  await until(repairReady, 'bundled integration ready for repair');
  const pluginDir = join(root, 'client plugins', 'gempt');
  const manifestPath = join(pluginDir, 'plugin.json');
  const manifest = JSON.parse(readFileSync(manifestPath));
  assert.equal(manifest.name, 'gempt');
  const pluginRules = join(pluginDir, 'rules', 'AGENTS.md');
  rmSync(pluginRules);
  await click('agy-install');
  await until(async () => existsSync(pluginRules) && await repairReady(), 'same-version repair restores missing rules');
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: '0.0.1' }));
  await open(standaloneUrl.replace('dark', 'light'), 390, 844, false);
  await until(async () => await installText() === '一键更新到 v' + manifest.version, 'older installation offers update');
  await assertGeometry('390px update card');
  await shot('magpie-update-light-390');
  await click('agy-install');
  await until(repairReady, 'update returns to repair action');
  assert.equal(JSON.parse(readFileSync(manifestPath)).version, manifest.version);
  await open(standaloneUrl, 1440, 900, false);
  await until(repairReady, 'ready card on fresh Overview');
  await shot('gempt-agy-btn-qa');
  assert.equal(requests.some(path => /^\/api\/(sessions|requests)/.test(path)), false);
  await saveTimeout(7200);
  assert.ok(requests.some(path => path === '/api/settings'));
  await evaluate(`document.querySelector('#active-run-list [data-run-id="${runId}"] [data-run-action="detail"]').click();`);
  await until(() => evaluate("return !$('ask').hidden && $('turn-strip').children.length === 2;"), 'Magpie Overview to Live');
  await shot('magpie-live-dark-wide');
  await click(`turn-${priorRunId}`);
  await until(() => evaluate("return $('detail-title').textContent === '较早轮次';"), 'Magpie turn switching');
  await click('info-toggle');
  await click('open-run-requests');
  await until(() => evaluate("return !!document.querySelector('#requests-detail .activity-detail-head');"), 'Magpie Live to exact Request');
  assert.equal(await evaluate('return location.hash;'), '#requests/run-' + priorRunId);
  await evaluate("history.back();");
  await until(() => evaluate("return !$('live-panel').hidden && $('detail-title').textContent === '较早轮次';"), 'Magpie back to prior run');
  await click('tab-overview');
  await until(() => evaluate("return !!document.querySelector('#activity-list button.recent-text');"), 'linked recent activity');
  await evaluate("document.querySelector('#activity-list button.recent-text').click();");
  await until(() => evaluate("return !$('live-panel').hidden && !$('detail-bar').hidden;"), 'Magpie recent activity to Live');
  await click('tab-sessions');
  await until(() => evaluate("return !!document.querySelector('#sessions [data-activity-id]');"), 'Magpie session ledger');
  await evaluate(`document.querySelector('#sessions [data-activity-id="${sessionId}"]').parentElement.querySelector('.activity-link').click();`);
  await until(() => evaluate("return !$('live-panel').hidden && !$('detail-bar').hidden;"), 'Magpie session list to Live');
  await click('tab-swarm');
  await until(() => evaluate("return !$('swarm-panel').hidden && $('swarm-title').textContent === 'Swarm 工作台验收' && document.querySelectorAll('#swarm-threads .swarm-card').length === 2;"), 'Magpie Swarm Workbench overview');
  assert.equal(await evaluate("return !$('swarm-tab-badge').hidden && $('swarm-tab-badge').textContent;"), '1');
  assert.equal(await evaluate("return document.querySelectorAll('#swarm-screenshots-list .swarm-shot-item').length;"), 1);
  await shot('magpie-swarm-overview-dark');
  await click('swarm-subtab-board');
  await until(() => evaluate("return !$('swarm-view-board').hidden && document.querySelectorAll('#swarm-board-feed .swarm-msg').length === 2;"), 'Magpie Swarm board feed');
  assert.ok(await evaluate("return document.querySelectorAll('#swarm-board-feed .swarm-mention').length >= 3;"));
  await evaluate(`document.querySelector('#swarm-board-feed [data-from="frontend"] .swarm-reply-btn').click();`);
  assert.equal(await evaluate("return $('swarm-composer-input').value;"), '@frontend ');
  await evaluate("$('swarm-composer-input').value = '@frontend 对比度很清晰，继续！'; $('swarm-composer-input').dispatchEvent(new Event('input')); $('swarm-composer-send').click();");
  await until(() => evaluate("return document.querySelectorAll('#swarm-board-feed .swarm-msg').length === 3 && $('swarm-composer-status').textContent.includes('已发送 #3');"), 'Magpie Swarm human post routes reply');
  assert.match(JSON.parse(readFileSync(join(runDirectory(swarmWorkerRunId, sessionsDir), 'tool_replies', 'ask_swarm_1.json'), 'utf8')).answer, /对比度很清晰/);
  await shot('magpie-swarm-board-dark');
  await click('swarm-subtab-members');
  await until(() => evaluate("return !!document.querySelector('[data-worker=\"reviewer\"] .sw-member-link')?.checkVisibility();"), 'Swarm worker stream button');
  await evaluate("document.querySelector('[data-worker=\"reviewer\"] .sw-member-link').click();");
  await until(() => evaluate("return !$('live-panel').hidden && $('detail-title').textContent === '较早轮次';"), 'Swarm worker jumps to Live stream');
  rmSync(join(runPath, 'tool_replies', 'ask_1.json'), { force: true });
  await open(standaloneUrl + '#live/' + runId, 360, 820, false);
  await until(() => evaluate("return !$('ask').hidden;"), 'Magpie hash restores Live detail');
  assert.equal(await evaluate("return getComputedStyle($('toast')).bottom;"), '65px');
  await shot('magpie-live-dark-360');
  await evaluate("$('reply-message').value = 'HTTP 可以继续。'; $('reply-message').dispatchEvent(new Event('input')); $('send-reply').click();");
  await until(() => evaluate("return $('reply-status').textContent === '已发送回复。';"), 'Magpie Live reply over HTTP');
  assert.equal(JSON.parse(readFileSync(join(runPath, 'tool_replies', 'ask_1.json'))).answer, 'HTTP 可以继续。');
  assert.ok(requests.some(path => path.startsWith('/api/sessions?')));
  {
    mkdirSync(sidecarWorkspace);
    saveRun(join(runDirectory(sidecarRunId, sessionsDir), 'state.json'), {
      run_id: sidecarRunId, session_id: 'exec-other-workspace', title: '另一个工作区',
      state: 'finished', cwd: sidecarWorkspace, host_conversation_id: host, created_at: stamp(),
    });
    await open(url + '/native-host', 460, 820, true);
    await until(() => evaluate(`return !!document.querySelector('.session-card[data-run-id="${runId}"]');`), 'native Live starts in the active conversation and project');
    assert.equal(await evaluate("return $('tab-live').getAttribute('aria-selected');"), 'true');
    assert.equal(await evaluate('return window.sidecar.conversationId;'), host);
    assert.equal(await evaluate("return getComputedStyle(document.body).backgroundColor;"), 'rgb(23, 24, 27)');
    assert.equal(await evaluate(`return !!document.querySelector('.session-card[data-run-id="${sidecarRunId}"]');`), false);
    await shot('agy-native-live-dark');
    const { frameTree } = await cdp('Page.getFrameTree');
    const hostContextId = contexts.get(frameTree.frame.id);
    await evaluate(`document.querySelector('.session-card[data-run-id="${runId}"]').click();`);
    await until(() => evaluate("return !!document.querySelector('#ask-media button.file-chip');"), 'native workspace file chip');
    await evaluate("document.querySelector('#ask-media button.file-chip').click();");
    const preview = async () => (await cdp('Runtime.evaluate', { contextId: hostContextId,
      expression: 'window.lastPreview', returnByValue: true })).result.value;
    const expectedPreview = { tabType: 'fileView', uri: pathToFileURL(join(cwd, 'worktree', 'note.md')).href };
    await until(async () => (await preview())?.uri === expectedPreview.uri, 'native file preview event').catch(async (error) => {
      const state = await evaluate("return { toast: $('toast-message').textContent, chip: document.querySelector('#ask-media .file-chip').outerHTML };");
      throw new Error(`${error.message} · ${JSON.stringify({ expectedPreview, preview: await preview(), state })}`);
    });
    await evaluate("$('steer').value = 'Continue with the gateway check.'; $('steer').dispatchEvent(new Event('input')); $('send-steer').click();");
    await until(() => evaluate("return $('control-status').textContent === '已发送纠偏指令';"), 'native authenticated steer');
    await click('interrupt');
    assert.equal(await evaluate("return $('interrupt').textContent;"), '确认中止');
    await click('interrupt');
    await until(() => evaluate("return $('control-status').textContent === '已请求中止当前回合';"), 'native authenticated interrupt');
    assert.deepEqual(controlPackets, [
      { method: 'turn/steer', params: { threadId: 'console-codex-thread', expectedTurnId: 'verification-turn',
        input: [{ type: 'text', text: 'Continue with the gateway check.' }] } },
      { method: 'turn/interrupt', params: { threadId: 'console-codex-thread', turnId: 'verification-turn' } },
    ]);
    rmSync(join(runPath, 'tool_replies', 'ask_1.json'), { force: true });
    await evaluate("$('reply-message').value = '可以通过侧栏继续。'; $('reply-message').dispatchEvent(new Event('input')); $('send-reply').click();");
    await until(() => evaluate("return $('reply-status').textContent === '已发送回复。';"), 'native authenticated reply');
    assert.equal(JSON.parse(readFileSync(join(runPath, 'tool_replies', 'ask_1.json'))).answer, '可以通过侧栏继续。');
    await click('tab-overview');
    await until(() => evaluate(`return $('view-console').classList.contains('gp-ready') && !$('token-ratio-card').hidden
      && $('magpie-status').dataset.state === 'online' && Number.parseFloat($('token-ratio-gpt-bar').style.width) > 0;`), 'native Console and token data');
    await click('chip-agy');
    assert.equal(await evaluate("return document.activeElement.id;"), 'agy-install-link');
    assert.equal(await evaluate("return $('agy-install-link').href;"), new URL(standaloneUrl).origin + '/');
    await evaluate("document.querySelector('[data-ratio-range=\"7d\"]').click();");
    await until(() => evaluate("return $('token-ratio-rolling').textContent.includes('7 天') && !$('token-ratio-rolling').hidden;"), 'native rolling token range change');
    await saveTimeout(1800);
    await shot('agy-native-console-dark');
    for (const tab of ['requests', 'sessions']) {
      await click('tab-' + tab);
      await until(() => evaluate(`return !!document.querySelector('#${tab} [data-activity-id]');`), 'native ' + tab);
      await evaluate(`document.querySelector('#${tab} [data-activity-id]').click();`);
      await until(() => evaluate(`return !!document.querySelector('#${tab}-detail .activity-detail-head');`), 'native ' + tab + ' detail');
    }
    await cdp('Runtime.evaluate', { contextId: hostContextId,
      expression: `setWorkspace([${JSON.stringify(pathToFileURL(sidecarWorkspace).href)}])` });
    await click('tab-live');
    await until(() => evaluate(`return !!document.querySelector('.session-card[data-run-id="${sidecarRunId}"]');`), 'native workspace-change refresh');
    assert.equal(await evaluate(`return !!document.querySelector('.session-card[data-run-id="${runId}"]');`), false);


    const resize = (width, height) => cdp('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
    await open(url + '/native-host', 460, 1170, true);
    await click('tab-overview');
    await until(() => evaluate("return $('view-console').classList.contains('gp-ready') && $('gateway-url').value;"), 'settings initialized');
    assert.equal(await evaluate("return $('advanced-settings').open;"), false);
    await evaluate("document.querySelector('#advanced-settings summary').click();");
    assert.equal(await evaluate("return $('advanced-settings').open && $('tab-overview').textContent;"), '概览');

    await fill('gateway-url', url + '/');
    await fill('gateway-key', 'sidecar-draft-key-1234');
    await fill('gateway-key-env', 'GEMPT_BROWSER_TOKEN');
    await click('gateway-test');
    await until(() => evaluate("return $('gateway-result').textContent.includes('4 个模型');"), 'native unsaved gateway draft probe');
    assert.equal(JSON.parse(readFileSync(configPath)).magpie.api_key, undefined);
    await fill('utility-model', 'vendor/chore:fast');
    await fill('utility-effort', 'high');
    await fill('excluded-models', ' vendor/ignore, vendor/experimental ');
    await fill('consult-timeout', '240');
    await fill('codex-extra-args', '--strict-config --analytics-default-enabled');
    await click('advanced-save');
    await until(() => evaluate("return $('gateway-key').placeholder === '••••1234' && !$('gateway-key').value && $('advanced-save').disabled;"), 'native settings saved and key masked');
    const settings = JSON.parse(readFileSync(configPath));
    assert.equal(settings.magpie.base_url, url);
    assert.equal(settings.magpie.api_key, 'sidecar-draft-key-1234');
    assert.equal(settings.magpie.api_key_env, 'GEMPT_BROWSER_TOKEN');
    assert.deepEqual(settings.routing_policy.excluded_models, ['vendor/ignore', 'vendor/experimental']);
    assert.equal(settings.utility.model, 'vendor/chore:fast');
    assert.equal(settings.utility.reasoning_effort, 'high');
    assert.equal(settings.limits.consult_timeout_sec, 240);
    assert.deepEqual(settings.codex.extra_args, ['--strict-config', '--analytics-default-enabled']);

    await click('advanced-reset');
    assert.equal(await evaluate("return !$('reset-confirm').hidden && $('reset-keep-gateway').checked;"), true);
    await click('reset-cancel');

    await click('gateway-test');
    await until(() => evaluate("return $('gateway-result').dataset.state === 'ok';"), 'native saved gateway probe');
    for (const language of ['zh', 'en']) {
      if (language === 'en') {
        await fill('utility-model', 'vendor/chore:draft');
        await click('language-toggle');
        await until(() => evaluate("return document.documentElement.lang === 'en' && !$('language-toggle').disabled;"), 'language switch persisted');
        assert.equal(await evaluate("return $('utility-model').value;"), 'vendor/chore:draft');
        await click('advanced-save');
        await until(async () => JSON.parse(readFileSync(configPath)).utility.model === 'vendor/chore:draft'
          && await evaluate("return !$('gateway-test').disabled;"), 'English settings save');
        await click('gateway-test');
        await until(() => evaluate("return $('gateway-result').textContent.includes('4 models');"), 'English probe result');
        assert.equal(await evaluate("return [...document.querySelectorAll('.app-tabs button')].map(x => (x.querySelector('.tab-label') || x).textContent).join('|');"), 'Live|Swarm|Overview|Requests|Sessions');
        assert.equal(await evaluate("return document.querySelector('#advanced-settings summary').textContent;"), 'Connection & Advanced Settings');
        assert.equal(await evaluate("return $('work-options').querySelector('input:checked').value;"), 'delegate');
        assert.match(await evaluate("return $('work-detail').textContent;"), /GPT handles workspace discovery, writes, commands and worker handoffs/);
      }
      assert.equal(await evaluate("return $('agy-install-link').textContent;"),
        language === 'zh' ? '重新安装 / 修复（独立控制台）' : 'Reinstall / repair (standalone console)');
      for (const width of [390, 420, 460]) {
        await resize(width, 1170);
        await assertGeometry(language + ' ' + width);
        await assertTopbar(language + ' ' + width);
      }
      await click('toast-dismiss');
      await evaluate("document.querySelector('#advanced-settings summary').scrollIntoView({ block: 'start' });");
      await shot('sidecar-' + language + '-overview-dark');
    }
    assert.equal(JSON.parse(readFileSync(configPath)).ui.language, 'en');
    await click('tab-requests');
    await until(() => evaluate("return !!document.querySelector('#requests [data-activity-id]');"), 'English native Requests');
    await click('tab-sessions');
    await until(() => evaluate("return !!document.querySelector('#sessions [data-activity-id]');"), 'English native Sessions');
    await click('tab-swarm');
    await until(() => evaluate("return !$('swarm-panel').hidden && document.querySelectorAll('#swarm-threads .swarm-card').length === 2;"), 'English native Swarm overview');
    await shot('sidecar-en-swarm-overview-dark');
    await click('swarm-subtab-board');
    await until(() => evaluate("return !$('swarm-view-board').hidden && document.querySelectorAll('#swarm-board-feed .swarm-msg').length === 3;"), 'English native Swarm board');
    await shot('sidecar-en-swarm-board-dark');
    await open(url + '/native-host?theme=light', 460, 820, true);
    await until(() => evaluate("return document.documentElement.lang === 'en' && !!document.querySelector('.session-card');"), 'native English Live applies saved language');
    assert.equal(await evaluate("return document.documentElement.dataset.theme;"), 'light');
    await assertTopbar('English native Live light');
    await shot('sidecar-en-live-light');
    // Restore the fixture before the remaining lifecycle and authentication checks.
    const restored = await updateSettings({ ui: { language: 'zh' },
      magpie: { api_key: '', api_key_env: '' }, codex: { extra_args: [] } }, { configPath });
    assert.equal(restored.ok, true);

    await open(url + '/native-host?bare', 460, 820, true);
    await until(() => evaluate("return $('detail-title').textContent === '核对双端控制台与迁移';"), 'native slashless entry and deep-linked run');
    assert.equal(await evaluate('return location.pathname + location.search + location.hash;'),
      sidecarPrefix + '/?theme=dark&token=' + sidecarToken + '&conversationId=' + host + '#live/' + runId);
    assert.ok(sidecarRequests.some(({ publicPath, status }) => publicPath === sidecarPrefix && status === 200),
      'gateway served the slashless HTML directly');
    for (const asset of ['gempt-preload.js', 'styles.css', 'app.js']) {
      assert.ok(sidecarRequests.some(({ path, method, status }) =>
        path === '/' + asset + '?token=' + sidecarToken && method === 'GET' && status === 200), asset);
    }
    const apiRequests = sidecarRequests.filter(({ path }) => path === '/api');
    assert.ok(apiRequests.length > 0 && apiRequests.every(({ method, authenticated, status }) =>
      method === 'POST' && authenticated && status === 200), 'native reads and mutations use authenticated POSTs');
    await open(url + '/native-host?no-workspace&index', 460, 820, true);
    await until(() => evaluate(`return $('list-loading').hidden && !$('language-toggle').disabled
      && !!document.querySelector('.session-card[data-run-id="${runId}"]');`), 'native startup without workspace metadata');
    assert.equal(await evaluate('return location.pathname;'), sidecarPrefix + '/index.html');
    const noWorkspaceFrame = (await cdp('Page.getFrameTree')).frameTree.frame;
    await cdp('Runtime.evaluate', { contextId: contexts.get(noWorkspaceFrame.id),
      expression: `setWorkspace([${JSON.stringify(pathToFileURL(sidecarWorkspace).href)}])` });
    await until(() => evaluate(`return !!document.querySelector('.session-card[data-run-id="${sidecarRunId}"]')
      && !document.querySelector('.session-card[data-run-id="${runId}"]');`), 'late first workspace narrows the run list');

    await open(url + '/native-host?opaque&no-workspace', 460, 820, true);
    await until(() => evaluate(`return self.origin === 'null' && !!window.sidecar && !$('language-toggle').disabled
      && !!document.querySelector('.session-card[data-run-id="${runId}"]');`), 'opaque native iframe starts with authenticated data');
    assert.ok(sidecarRequests.some(({ path, method, authenticated, status }) =>
      path === '/api?token=' + sidecarToken && method === 'POST' && !authenticated && status === 200));

    authorizeSidecarAtGateway = true;
    await open(url + '/native-host?tokenless&no-workspace', 460, 820, true);
    await until(() => evaluate(`return !$('language-toggle').disabled
      && !!document.querySelector('.session-card[data-run-id="${runId}"]');`), 'gateway-authenticated native iframe without a query token');
    authorizeSidecarAtGateway = false;
    assert.ok(!sidecarRequests.some(({ path }) => path === '/_sidecar/get-conversation-metadata'),
      'startup never invokes the SDK metadata subprocess');
  }

  await open(url + magpiePrefix + '/?theme=dark', 900, 820, false);
  await until(() => evaluate("return $('magpie-status')?.dataset.state === 'online' && !$('token-ratio-card')?.hidden;"), 'Magpie Console through a prefix');
  await saveTimeout(3600);

  await open(url + '/native-host', 460, 820, true);
  await click('tab-swarm');
  await until(() => evaluate("return !$('swarm-panel').hidden && $('swarm-title').textContent === 'Swarm 工作台验收';"), 'existing native Swarm before dispatch');
  const runnerEnv = { ...env, GEMPT_APP_SERVER_STATE: join(root, 'browser-dispatch-app-server.json') };
  writeFileSync(runnerEnv.GEMPT_APP_SERVER_STATE, JSON.stringify({ status: 'running', pid: process.pid,
    ws_url: url.replace('http:', 'ws:') + '/codex', auth_header: 'Authorization', auth_token: codexToken, gateway_url: url }));
  for (const id of [runId, swarmWorkerRunId]) {
    const record = readRun(id, sessionsDir, { readonly: true });
    saveRun(join(runDirectory(id, sessionsDir), 'state.json'), { ...record, state: 'finished',
      pending_tool_call: null, finished_at: new Date().toISOString() });
  }
  const mode = work_split => updateSettings({ work_split }, { configPath, scope: 'conversation', conversationId: host });
  assert.equal((await mode('delegate')).ok, true);
  const dispatch = async (goal, title) => JSON.parse((await handleTool('gpt_run', { goal, title, cwd, cli: 'codex',
    access: 'inspect', host_conversation_id: host }, runnerEnv, { configPath, sessionsDir })).content[0].text);
  const running = async receipt => {
    let run;
    try {
      return await until(() => {
        run = readRun(receipt.run_id, sessionsDir);
        assert.equal(['queued', 'running'].includes(run.state), true, run.error || run.state);
        const threadId = run.runner_session_id || run.codex_thread_id || run.progress?.thread_id;
        return run.turn_id && liveTurns.has(threadId) && { ...run, runner_session_id: threadId };
      }, 'Codex turn ' + receipt.run_id);
    } catch (error) {
      throw new Error(error.message + ' · ' + JSON.stringify({ state: run?.state, turn: run?.turn_id,
        thread: run?.runner_session_id, transport: run?.transport, phase: run?.progress?.phase,
        fixtureThreads: [...liveTurns.keys()], packets: controlPackets.slice(-8).map(({ method }) => method) }), { cause: error });
    }
  };
  const delegated = await dispatch('Exercise the delegate route', 'Delegate before switch');
  assert.equal(delegated.work_split, 'delegate');
  const delegateThread = (await running(delegated)).runner_session_id;
  liveTurns.get(delegateThread).finish();
  assert.equal((await waitForRun(delegated.run_id, { configPath, sessionsDir, env, timeoutSec: 10 })).state, 'finished');
  assert.equal((await mode('autopilot')).ok, true);
  const lead = await dispatch('Coordinate a browser verification', 'Live GPT collaboration');
  assert.equal(lead.work_split, 'autopilot');
  const parent = await running(lead);
  assert.equal(parent.session_id, delegated.session_id);
  assert.notEqual(parent.runner_session_id, delegateThread);
  assert.equal(parent.board_tool_mode, 'dynamic');
  await until(() => evaluate("return $('swarm-title').textContent === 'Live GPT collaboration';"), 'native panel follows newly started lead');
  const board = async (run, name, args) => {
    const result = await liveTurns.get(run.runner_session_id).call(name, args);
    assert.equal(result?.success, true, result?.contentItems?.[0]?.text);
    return JSON.parse(result.contentItems[0].text);
  };
  const added = await board(parent, 'board_swarm', { action: 'add', name: 'browser-scout', brief: 'Verify the sidebar rendering', access: 'inspect' });
  const helper = await running(added.workers[0]);
  const verifyRows = () => evaluate(`const lead = document.querySelector('#swarm-threads [data-run-id="${parent.run_id}"]');
    const child = lead?.nextElementSibling;
    return lead?.checkVisibility() && child?.checkVisibility() && child.dataset.runId === '${helper.run_id}'
      && child.dataset.parentRunId === '${parent.run_id}' && child.dataset.helper === 'true'
      && child.getBoundingClientRect().left > lead.getBoundingClientRect().left
      && [lead, child].every(row => row.querySelector('.swarm-dot').dataset.state === 'working')
      && lead.textContent.includes('6,400') && child.textContent.includes('16');`);
  await until(verifyRows, 'native 460px GPT lead and helper appear during polling with usage and status').catch(async (error) => {
    await shot('autopilot-native-460-failure');
    const rows = await evaluate(`return [...document.querySelectorAll('#swarm-threads .sw-thread-member')].map(row => ({
      run: row.dataset.runId, parent: row.dataset.parentRunId, text: row.textContent, state: row.querySelector('.swarm-dot')?.dataset.state,
      left: row.getBoundingClientRect().left, visible: row.checkVisibility(),
    }));`);
    throw new Error(error.message + ' · ' + JSON.stringify(rows), { cause: error });
  });
  await shot('autopilot-native-460');
  await click('swarm-subtab-board');
  await board(helper, 'board_post', { text: '@lead Native live board verified' });
  await until(() => evaluate("return $('swarm-board-feed').textContent.includes('Native live board verified');"), 'native Board message appears during polling');
  await open(standaloneUrl, 1440, 900, false);
  await click('tab-swarm');
  await until(verifyRows, 'Magpie 1440px GPT lead and helper with usage and status');
  await shot('autopilot-magpie-1440');
  await click('swarm-subtab-board');
  await board(helper, 'board_post', { text: '@lead Magpie live board verified' });
  await until(() => evaluate("return $('swarm-board-feed').textContent.includes('Magpie live board verified');"), 'Magpie Board message appears during polling');
  await shot('autopilot-magpie-board');
  for (const run of [helper, parent]) {
    liveTurns.get(run.runner_session_id).finish();
    assert.equal((await waitForRun(run.run_id, { configPath, sessionsDir, env, timeoutSec: 10 })).state, 'finished');
  }
  console.log('Chrome OK · live delegate → autopilot dispatch, Board helper, nested rows and messages · native 460px and Magpie 1440px');

  assert.deepEqual(notFound, [], 'Chrome received no 404 responses');
  assert.deepEqual(errors, [], 'Chrome console and uncaught errors');
  assert.deepEqual(external, [], 'No external asset or network requests');
  console.log('Chrome OK · Magpie HTTP and native Sidecar · prefixed, slashless, index, opaque, gateway-authenticated and late-workspace startup · five tabs, details, token ratio, settings and controls · 0 HTTP 404s, 0 console errors');
  for (const status of [401, 404, 500]) {
    sidecarFailure = status;
    await open(url + '/native-host?no-workspace', 460, 820, true);
    await until(() => evaluate(`return $('list-loading').hidden && !$('list-error').hidden
      && $('list-error').textContent === 'HTTP ${status}';`), 'native error banner for HTTP ' + status);
  }
  sidecarFailure = undefined;
  blockedSidecarScript = true;
  await open(url + '/native-host', 460, 820, true);
  await until(() => evaluate(`return $('list-loading').hidden && !$('list-error').hidden
    && $('list-error').textContent.includes('脚本加载失败');`), 'native startup banner for missing script');
  console.log('Chrome OK · native HTTP 401, 404, 500 and a missing script replace skeletons with an error');
}

try {
  await verify();
} finally {
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    if (ws?.readyState === WebSocket.OPEN) {
      const exited = once(chrome, 'exit', { signal: AbortSignal.timeout(3000) });
      ws.send(JSON.stringify({ id: -1, method: 'Browser.close' }));
      await exited.catch(() => {});
    }
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const exited = once(chrome, 'exit');
      chrome.kill();
      await exited.catch(() => {});
    }
  }
  ws?.close();
  if (sidecarChild && sidecarChild.exitCode === null && sidecarChild.signalCode === null) {
    const exited = once(sidecarChild, 'exit');
    sidecarChild.kill();
    await exited;
  }
  await consoleServer?.close();
  for (const socket of controlSockets) socket.destroy();
  backend.closeAllConnections();
  await new Promise(resolve => backend.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
