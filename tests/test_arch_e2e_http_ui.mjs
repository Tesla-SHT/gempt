import assert from 'node:assert/strict';
import { createServer, get as httpGet } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ensureSwarm, postBoardMessage, upsertWorker } from '../core/swarm-bus.mjs';
import { dispatchPageApi } from '../magpie_plugin/lib/page-api.mjs';
import { startServer } from '../magpie_plugin/lib/server.mjs';

function makeFixture(t) {
  const tempRoot = join(homedir(), '.cache', 'gempt-test-tmp');
  mkdirSync(tempRoot, { recursive: true });
  const root = mkdtempSync(join(tempRoot, 'gempt-http-e2e-'));
  const configDir = join(root, 'config');
  const sessionsDir = join(root, 'sessions');
  const magpieDir = join(root, 'magpie');
  const workspace = join(root, 'workspace');
  for (const dir of [configDir, sessionsDir, magpieDir, workspace]) mkdirSync(dir, { recursive: true });
  const configPath = join(configDir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    routing_policy: { work_split: 'balanced' },
    magpie: { base_url: 'http://127.0.0.1:1' },
  }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GEMPT_') && key !== 'MAGPIE_CONFIG_DIR'));
  Object.assign(env, {
    HOME: join(root, 'home'),
    GEMPT_CONFIG: configPath,
    GEMPT_SESSIONS_DIR: sessionsDir,
    MAGPIE_CONFIG_DIR: magpieDir,
    GEMPT_AGY_BRAIN_DIR: join(root, 'brain'),
  });
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  return { root, configDir, configPath, sessionsDir, magpieDir, workspace, env };
}

async function getJson(base, path, headers = {}) {
  const response = await fetch(base + path, { headers });
  assert.equal(response.status, 200, `${path} returned ${response.status}`);
  return response.json();
}

function getText(url, headers = {}) {
  return new Promise((resolve, reject) => {
    httpGet(url, { headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
      response.on('error', reject);
    }).on('error', reject);
  });
}

async function startSidecarBridge(options) {
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url || '/', `http://127.0.0.1:${server.address()?.port || 0}`);
      const result = await dispatchPageApi({
        method: request.method,
        url,
        rawPath: url.pathname,
        readBody: async () => ({}),
        opaqueOrigin: true,
        sidecarWriteAuthorized: true,
      }, { ...options, sidecarJson: true });
      response.writeHead(result.status, { 'content-type': result.type });
      response.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body));
    } catch (error) {
      response.writeHead(error.status || 500, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}

test('live HTTP UI and Sidecar APIs serve assets, state, ratios, and Swarm snapshots', async (t) => {
  const fixture = makeFixture(t);
  const conversationId = 'conv-http-e2e';
  const swarmId = 'sw-http-e2e';
  writeFileSync(join(fixture.configDir, 'host-context.json'), JSON.stringify({
    conversation_id: conversationId,
    workspace_paths: [fixture.workspace],
  }));
  await ensureSwarm({ swarmId, hostConversationId: conversationId, cwd: fixture.workspace, title: 'HTTP E2E Swarm', sessionsDir: fixture.sessionsDir });
  await upsertWorker(swarmId, {
    name: 'builder', state: 'waiting', source_cwd: fixture.workspace, task_summary: 'Verify live HTTP contracts',
  }, { sessionsDir: fixture.sessionsDir });
  await postBoardMessage(swarmId, { from: 'builder', text: '@coordinator [progress] HTTP E2E ready' }, { sessionsDir: fixture.sessionsDir });

  let service;
  let sidecar;
  t.after(async () => {
    await sidecar?.close();
    await service?.close();
  });

  service = await startServer({
    port: 0,
    configPath: fixture.configPath,
    sessionsDir: fixture.sessionsDir,
    magpieConfigDir: fixture.magpieDir,
    manageAppServer: false,
    appServerOptions: { env: fixture.env },
  });
  assert.equal(service.listening, true);
  assert.ok(Number.isInteger(service.port) && service.port > 0);
  const base = `http://127.0.0.1:${service.port}`;

  const page = await getText(base + '/', { 'sec-fetch-mode': 'navigate' });
  assert.equal(page.status, 200, page.text);
  assert.match(page.headers['content-type'] || '', /text\/html/);
  const html = page.text;
  assert.ok(html.length > 1000);
  assert.match(html, /<html\b/i);
  const key = html.match(/name="gempt-key" content="([^"]+)"/)?.[1];
  assert.ok(key, 'index HTML should expose the per-process page key');

  const script = await fetch(base + '/app.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type') || '', /javascript/);
  const javascript = await script.text();
  assert.ok(javascript.length > 1000);
  assert.doesNotMatch(javascript, /<meta name="gempt-key"/);

  const auth = { 'x-gempt-key': key };
  const state = await getJson(base, '/api/state', auth);
  assert.equal(state.configured, true);
  assert.equal(state.work_split, 'balanced');
  assert.ok(Array.isArray(state.active_runs));
  assert.equal(state.token_ratio.range, '24h');
  assert.equal(typeof state.tools.enabled, 'boolean');

  const globalRatio = await getJson(base, '/api/token-ratio?range=24h&scope=global', auth);
  assert.equal(globalRatio.range, '24h');
  assert.equal(globalRatio.settings_scope, 'global');
  assert.ok(['global', 'all_sessions', 'gempt_active_sessions'].includes(globalRatio.scope));
  assert.equal(typeof globalRatio.gpt_tokens, 'number');
  assert.equal(typeof globalRatio.gemini_tokens, 'number');
  assert.equal(typeof globalRatio.combined_total, 'number');
  assert.ok(globalRatio.primary && typeof globalRatio.primary === 'object');

  const snapshot = await getJson(base, '/api/swarm', auth);
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.empty, false);
  assert.equal(snapshot.swarm_id, swarmId);
  assert.ok(Array.isArray(snapshot.members));
  assert.ok(Array.isArray(snapshot.messages));
  assert.ok(snapshot.members.some((member) => member.name === 'builder'));

  sidecar = await startSidecarBridge({
    configPath: fixture.configPath,
    sessionsDir: fixture.sessionsDir,
    magpieConfigDir: fixture.magpieDir,
    conversationId,
    env: fixture.env,
  });
  const sidecarBase = `http://127.0.0.1:${sidecar.port}`;
  const conversationRatio = await getJson(sidecarBase, '/api/token-ratio?range=1h&scope=conversation');
  assert.equal(conversationRatio.range, '1h');
  assert.equal(conversationRatio.settings_scope, 'conversation');
  assert.ok(['global', 'all_sessions', 'gempt_active_sessions'].includes(conversationRatio.scope));
  assert.ok(conversationRatio.primary && typeof conversationRatio.primary === 'object');

  const closedService = service;
  await service.close();
  service = undefined;
  assert.equal(closedService.listening, false);
  await sidecar.close();
  sidecar = undefined;
  assert.deepEqual(readdirSync(fixture.configDir).filter((name) => /^page-server-\d+\.(?:json|ipc)$/.test(name)), []);
});
