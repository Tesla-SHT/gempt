import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeRunner } from '../core/runners/claude.mjs';
import {
  closeOpenCodePool,
  decideOpenCodePermission,
  opencodeRunner,
  permissionRules,
  permissionsForTurn,
  v2PermissionRules,
} from '../core/runners/opencode.mjs';
import { geminiRunner } from '../core/runners/gemini.mjs';
import { piRunner } from '../core/runners/pi.mjs';

function makeTmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    const poolDir = join(dir, 'pool');
    if (existsSync(poolDir)) {
      try { await closeOpenCodePool({ all: true, env: { ...process.env, GEMPT_OPENCODE_POOL_DIR: poolDir } }); } catch { /* ignore */ }
    }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function makeMockCli(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function createRunFile(dir) {
  const runDir = join(dir, `run-${crypto.randomUUID()}`);
  mkdirSync(runDir, { recursive: true });
  const runFile = join(runDir, 'state.json');
  writeFileSync(runFile, JSON.stringify({ run_id: runDir.split('/').at(-1), state: 'running' }));
  return { runDir, runFile };
}

test('Claude streams partial text deltas without duplicating final assistant text or leaking tool JSON', async (t) => {
  const dir = makeTmpDir(t, 'gempt-claude-stream-');
  const argsCapture = join(dir, 'args.json');
  const cliPath = makeMockCli(dir, 'claude', `
    import { writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    if (process.argv.includes('--help')) {
      console.log('--input-format --output-format --include-partial-messages --strict-mcp-config --effort --resume --fork-session');
      process.exit(0);
    }
    writeFileSync(${JSON.stringify(argsCapture)}, JSON.stringify(process.argv.slice(2)));
    const rl = createInterface({ input: process.stdin });
    for await (const _line of rl) {
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-partial-1' }));
      console.log(JSON.stringify({ type: 'stream_event', session_id: 'claude-partial-1', event: { type: 'message_start', message: { id: 'msg_live_1' } } }));
      console.log(JSON.stringify({ type: 'stream_event', session_id: 'claude-partial-1', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }));
      console.log(JSON.stringify({ type: 'stream_event', session_id: 'claude-partial-1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } } }));
      console.log(JSON.stringify({ type: 'stream_event', session_id: 'claude-partial-1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'stream!' } } }));
      console.log(JSON.stringify({ type: 'stream_event', session_id: 'claude-partial-1', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'Bash' } } }));
      console.log(JSON.stringify({ type: 'stream_event', session_id: 'claude-partial-1', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"echo secret_json"}' } } }));
      console.log(JSON.stringify({ type: 'assistant', session_id: 'claude-partial-1', message: { id: 'msg_live_1', content: [{ type: 'text', text: 'Hello stream!' }, { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'echo ok' } }] } }));
      console.log(JSON.stringify({ type: 'result', session_id: 'claude-partial-1', result: 'Hello stream!', is_error: false }));
      break;
    }
  `);

  const { runDir, runFile } = createRunFile(dir);
  const res = await claudeRunner.runTurn({
    cliPath,
    cwd: dir,
    runFile,
    prompt: 'Stream test',
    timeoutSec: 5,
    env: { ...process.env },
  });

  assert.equal(res.text, 'Hello stream!');
  assert.equal(res.runtimeCapabilities.partialMessages, true);
  assert.equal(res.runtimeCapabilities.strictMcp, true);

  const args = JSON.parse(readFileSync(argsCapture, 'utf8'));
  assert.ok(args.includes('--include-partial-messages'), 'should pass --include-partial-messages');
  assert.ok(args.includes('--strict-mcp-config'), 'should isolate unrelated user MCPs by default');
  const mcpIdx = args.indexOf('--mcp-config');
  assert.ok(mcpIdx >= 0 && args[mcpIdx + 1] === '{"mcpServers":{}}');

  const events = readFileSync(join(runDir, 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const deltas = events.filter((e) => e.method === 'item/agentMessage/delta').map((e) => e.params.delta);
  assert.deepEqual(deltas, ['Hello ', 'stream!']);
  assert.doesNotMatch(res.text, /secret_json/);

  // Verify GEMPT_CLAUDE_INHERIT_MCP=1 skips --strict-mcp-config
  const { runFile: runFile2 } = createRunFile(dir);
  const res2 = await claudeRunner.runTurn({
    cliPath,
    cwd: dir,
    runFile: runFile2,
    prompt: 'Inherit MCP test',
    timeoutSec: 5,
    env: { ...process.env, GEMPT_CLAUDE_INHERIT_MCP: '1' },
  });
  const args2 = JSON.parse(readFileSync(argsCapture, 'utf8'));
  assert.ok(!args2.includes('--strict-mcp-config'), 'GEMPT_CLAUDE_INHERIT_MCP=1 should allow inheriting user MCPs');
  assert.equal(res2.text, 'Hello stream!');
});

test('OpenCode handles permission.asked and question.asked without deadlocking across sandboxes', async (t) => {
  assert.equal(permissionsForTurn('workspace-write', false).bash, 'allow');
  assert.equal(permissionsForTurn('read-only', false).bash, 'deny');
  const rules = permissionRules(permissionsForTurn('workspace-write', false));
  assert.ok(rules.every((r) => typeof r.permission === 'string' && typeof r.pattern === 'string' && typeof r.action === 'string'));
  assert.ok(rules.some((r) => r.permission === 'skill' && r.pattern === '*' && r.action === 'deny'));
  assert.equal(decideOpenCodePermission({ permission: 'bash' }, 'workspace-write', false).reply, 'once');
  assert.equal(decideOpenCodePermission({ permission: 'bash' }, 'read-only', false).reply, 'reject');
  assert.equal(decideOpenCodePermission({ permission: 'webfetch' }, 'workspace-write', true).reply, 'once');

  const dir = makeTmpDir(t, 'gempt-oc-perm-');
  const poolDir = join(dir, 'pool');
  const logFile = join(dir, 'perm.jsonl');
  const env = { ...process.env, GEMPT_OPENCODE_POOL_DIR: poolDir };
  t.after(() => closeOpenCodePool({ all: true, env }));

  const cliPath = makeMockCli(dir, 'mock-opencode', `
    import { appendFileSync } from 'node:fs';
    import { createServer } from 'node:http';
    const args = process.argv.slice(2);
    const log = (entry) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
    if (args[0] === 'serve') {
      if (args.includes('--help')) process.exit(0);
      const port = Number(args[args.indexOf('--port') + 1]);
      const sseClients = new Set();
      let permReplied = null;
      let questionRejected = false;
      const broadcast = (payload) => {
        const chunk = 'data: ' + JSON.stringify({ payload }) + '\\n\\n';
        for (const client of sseClients) client.write(chunk);
      };
      const server = createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1:' + port);
        if (url.pathname === '/global/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ healthy: true }));
        }
        if (url.pathname === '/event') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.flushHeaders();
          sseClients.add(res);
          req.on('close', () => sseClients.delete(res));
          return;
        }
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (req.method === 'POST' && url.pathname === '/session') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ id: 'oc-perm-1' }));
        }
        if (req.method === 'POST' && url.pathname === '/permission/perm-1') {
          permReplied = body;
          log({ action: 'permission_reply', body });
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end('{"ok":true}');
        }
        if (req.method === 'POST' && url.pathname === '/question/q-1/reject') {
          questionRejected = true;
          log({ action: 'question_reject', body });
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end('{"ok":true}');
        }
        if (req.method === 'POST' && url.pathname === '/session/oc-perm-1/message') {
          while (!sseClients.size) await new Promise((r) => setTimeout(r, 10));
          permReplied = null;
          questionRejected = false;
          broadcast({
            type: 'permission.asked',
            properties: {
              id: 'perm-1',
              sessionID: 'oc-perm-1',
              permission: 'bash',
              metadata: { command: 'ls -la' },
            },
          });
          broadcast({
            type: 'question.asked',
            properties: {
              id: 'q-1',
              sessionID: 'oc-perm-1',
              questions: [{ question: 'Proceed?' }],
            },
          });
          const deadline = Date.now() + 3000;
          while ((!permReplied || !questionRejected) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 20));
          }
          if (!permReplied || !questionRejected) {
            res.writeHead(504).end('permission deadlock');
            return;
          }
          broadcast({ type: 'message.part.updated', properties: { sessionID: 'oc-perm-1', part: { id: 'p1', type: 'text', text: 'Resolved ' + permReplied.reply } } });
          broadcast({ type: 'session.idle', properties: { sessionID: 'oc-perm-1' } });
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ info: { id: 'm1' }, parts: [{ type: 'text', text: 'Resolved ' + permReplied.reply }] }));
        }
        res.writeHead(404).end();
      });
      server.listen(port, '127.0.0.1');
    }
  `);

  // workspace-write allows bash permission and rejects interactive question
  const { runFile: rwFile } = createRunFile(dir);
  const rw = await opencodeRunner.runTurn({
    cliPath, cwd: dir, runFile: rwFile, prompt: 'run bash', sandbox: 'workspace-write', timeoutSec: 5, env,
  });
  assert.equal(rw.text, 'Resolved once');

  // read-only denies bash permission without deadlocking
  const { runFile: roFile } = createRunFile(dir);
  const ro = await opencodeRunner.runTurn({
    cliPath, cwd: dir, runFile: roFile, prompt: 'run bash read-only', sandbox: 'read-only', timeoutSec: 5, env,
  });
  assert.equal(ro.text, 'Resolved reject');

  const log = readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log.filter((e) => e.action === 'question_reject').length, 2);
  assert.deepEqual(log.filter((e) => e.action === 'permission_reply').map((e) => e.body.reply), ['once', 'reject']);
});

test('OpenCode shared server pool reuses warm server across turns and isolates different sandboxes', async (t) => {
  const dir = makeTmpDir(t, 'gempt-oc-pool-');
  const poolDir = join(dir, 'pool');
  const spawnLog = join(dir, 'spawns.jsonl');
  const env = { ...process.env, GEMPT_OPENCODE_POOL_DIR: poolDir };
  t.after(() => closeOpenCodePool({ all: true, env }));

  const cliPath = makeMockCli(dir, 'mock-opencode', `
    import { appendFileSync } from 'node:fs';
    import { createServer } from 'node:http';
    const args = process.argv.slice(2);
    if (args[0] === 'serve') {
      if (args.includes('--help')) process.exit(0);
      const port = Number(args[args.indexOf('--port') + 1]);
      appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ pid: process.pid, port }) + '\\n');
      const sseClients = new Set();
      const broadcast = (payload) => {
        const chunk = 'data: ' + JSON.stringify({ payload }) + '\\n\\n';
        for (const client of sseClients) client.write(chunk);
      };
      const server = createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1:' + port);
        if (url.pathname === '/global/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ healthy: true }));
        }
        if (url.pathname === '/event') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.flushHeaders();
          sseClients.add(res);
          req.on('close', () => sseClients.delete(res));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/session') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ id: 'oc-pool-s1' }));
        }
        if (req.method === 'GET' && url.pathname === '/session/oc-pool-s1') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end('{}');
        }
        if (req.method === 'POST' && url.pathname === '/session/oc-pool-s1/message') {
          broadcast({ type: 'message.part.updated', properties: { sessionID: 'oc-pool-s1', part: { id: 'p1', type: 'text', text: 'pid=' + process.pid } } });
          broadcast({ type: 'session.idle', properties: { sessionID: 'oc-pool-s1' } });
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ info: { id: 'm1' }, parts: [{ type: 'text', text: 'pid=' + process.pid }] }));
        }
        res.writeHead(404).end();
      });
      server.listen(port, '127.0.0.1');
    }
  `);

  const turn1 = await opencodeRunner.runTurn({
    cliPath, cwd: dir, runFile: createRunFile(dir).runFile, prompt: 'first', sandbox: 'workspace-write', timeoutSec: 5, env,
  });
  assert.equal(turn1.serverPoolReused, false);
  assert.ok(turn1.serverPoolPid > 0);

  const turn2 = await opencodeRunner.runTurn({
    cliPath, cwd: dir, runFile: createRunFile(dir).runFile, prompt: 'second', sandbox: 'workspace-write', timeoutSec: 5, env,
  });
  assert.equal(turn2.serverPoolReused, true);
  assert.equal(turn2.serverPoolPid, turn1.serverPoolPid);
  assert.equal(turn2.text, turn1.text);

  // Different sandbox must get an isolated server in the pool.
  const turn3 = await opencodeRunner.runTurn({
    cliPath, cwd: dir, runFile: createRunFile(dir).runFile, prompt: 'third', sandbox: 'read-only', timeoutSec: 5, env,
  });
  assert.equal(turn3.serverPoolReused, false);
  assert.notEqual(turn3.serverPoolPid, turn1.serverPoolPid);

  const spawns = readFileSync(spawnLog, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(spawns.length, 2, 'should spawn exactly 2 servers (reusing turn1 for turn2, isolating turn3)');
});

test('OpenCode CLI fallback surfaces structured JSON errors even when stderr is empty', async (t) => {
  const dir = makeTmpDir(t, 'gempt-oc-err-');
  const cliPath = makeMockCli(dir, 'mock-opencode', `
    const args = process.argv.slice(2);
    if (args[0] === 'run' && args.includes('--help')) {
      console.log('--format --model --session --variant --agent --fork');
      process.exit(0);
    }
    if (args[0] === 'run') {
      for await (const _c of process.stdin) {}
      console.log(JSON.stringify({
        type: 'error',
        error: { name: 'ModelNotFoundError', data: { message: 'Provider model bad/model does not exist' } },
      }));
      process.exit(1);
    }
    process.exit(18);
  `);

  const { runFile } = createRunFile(dir);
  await assert.rejects(
    opencodeRunner.runTurn({
      cliPath,
      cwd: dir,
      runFile,
      prompt: 'trigger error',
      timeoutSec: 5,
      env: { ...process.env, GEMPT_OPENCODE_FORCE_RUN: '1' },
    }),
    /ModelNotFoundError: Provider model bad\/model does not exist/,
  );
});

test('OpenCode v2 API protocol auto-detects /api routes, Basic Auth, v2 SSE events and v2 permission replies', async (t) => {
  const v2Rules = v2PermissionRules(permissionsForTurn('workspace-write', false));
  assert.ok(v2Rules.every((r) => typeof r.action === 'string' && typeof r.resource === 'string' && typeof r.effect === 'string'));
  assert.ok(v2Rules.some((r) => r.action === 'skill' && r.resource === '*' && r.effect === 'deny'));

  const dir = makeTmpDir(t, 'gempt-oc-v2-');
  const poolDir = join(dir, 'pool');
  const logFile = join(dir, 'v2.jsonl');
  const env = { ...process.env, GEMPT_OPENCODE_POOL_DIR: poolDir };
  t.after(() => closeOpenCodePool({ all: true, env }));

  const cliPath = makeMockCli(dir, 'mock-opencode-v2', `
    import { appendFileSync } from 'node:fs';
    import { createServer } from 'node:http';
    const args = process.argv.slice(2);
    if (args.includes('--help')) { console.log('--hostname --port'); process.exit(0); }
    const log = (entry) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
    if (args[0] === 'serve') {
      const port = Number(args[args.indexOf('--port') + 1]);
      const expectedAuth = 'Basic ' + Buffer.from('opencode:' + (process.env.OPENCODE_SERVER_PASSWORD || '')).toString('base64');
      const sseClients = new Set();
      let permReplied = null;
      const broadcast = (obj) => {
        const chunk = 'data: ' + JSON.stringify(obj) + '\\n\\n';
        for (const c of sseClients) c.write(chunk);
      };
      const server = createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1:' + port);
        if (url.pathname === '/global/health' || url.pathname === '/session') {
          // Simulate OpenCode v2.4.5 SPA HTML fallback on root routes!
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          return res.end('<!doctype html><html><body>SPA</body></html>');
        }
        if (req.headers.authorization !== expectedAuth) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ _tag: 'UnauthorizedError' }));
        }
        if (url.pathname === '/openapi.json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ openapi: '3.1.0', info: { title: 'opencode HttpApi' } }));
        }
        if (url.pathname === '/api/session' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ data: [] }));
        }
        if (url.pathname === '/api/event') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.flushHeaders();
          sseClients.add(res);
          req.on('close', () => sseClients.delete(res));
          return;
        }
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (url.pathname === '/api/session' && req.method === 'POST') {
          log({ action: 'v2_create', body });
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ data: { id: 'ses_v2_1' } }));
        }
        if (url.pathname === '/api/session/ses_v2_1/permission/perm_v2/reply' && req.method === 'POST') {
          permReplied = body;
          log({ action: 'v2_perm', body });
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
          return;
        }
        if (url.pathname === '/api/session/ses_v2_1/prompt' && req.method === 'POST') {
          log({ action: 'v2_prompt', body });
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { id: body.id } }));
          while (!sseClients.size) await new Promise((r) => setTimeout(r, 10));
          broadcast({ type: 'permission.asked', data: { id: 'perm_v2', sessionID: 'ses_v2_1', permission: 'bash' } });
          const deadline = Date.now() + 2000;
          while (!permReplied && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
          broadcast({ type: 'session.text.delta', data: { sessionID: 'ses_v2_1', assistantMessageID: 'm_v2', ordinal: 0, delta: 'V2_' } });
          broadcast({ type: 'session.text.delta', data: { sessionID: 'ses_v2_1', assistantMessageID: 'm_v2', ordinal: 0, delta: 'OK' } });
          broadcast({ type: 'session.text.ended', data: { sessionID: 'ses_v2_1', assistantMessageID: 'm_v2', ordinal: 0, text: 'V2_OK' } });
          broadcast({ type: 'session.usage.updated', data: { sessionID: 'ses_v2_1', tokens: { input: 10, output: 4, cache: { read: 2, write: 0 } } } });
          broadcast({ type: 'session.execution.succeeded', data: { sessionID: 'ses_v2_1' } });
          return;
        }
        res.writeHead(404).end();
      });
      server.listen(port, '127.0.0.1');
    }
  `);

  const { runFile } = createRunFile(dir);
  const res = await opencodeRunner.runTurn({
    cliPath, cwd: dir, runFile, prompt: 'hello v2', model: 'gpt-5', sandbox: 'workspace-write', timeoutSec: 5, env,
  });
  assert.equal(res.text, 'V2_OK');
  assert.equal(res.runnerSessionId, 'ses_v2_1');
  assert.equal(res.usage.output_tokens, 4);
  const events = readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.find((e) => e.action === 'v2_perm')?.body?.decision, 'once');
  assert.equal(events.find((e) => e.action === 'v2_prompt')?.body?.delivery, 'steer');
});

test('Claude latest flags enable permission-prompts none, dynamic prompt exclusion, subagent forwarding, and bypassPermissions in full-access', async (t) => {
  const dir = makeTmpDir(t, 'gempt-claude-latest-');
  const argsCapture = join(dir, 'args.json');
  const cliPath = makeMockCli(dir, 'claude', `
    import { writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    if (process.argv.includes('--help')) {
      console.log('--input-format --output-format --include-partial-messages --strict-mcp-config --permission-prompts --exclude-dynamic-system-prompt-sections --forward-subagent-text --no-chrome bypassPermissions');
      process.exit(0);
    }
    writeFileSync(${JSON.stringify(argsCapture)}, JSON.stringify(process.argv.slice(2)));
    const rl = createInterface({ input: process.stdin });
    for await (const _line of rl) {
      console.log(JSON.stringify({ type: 'assistant', session_id: 'cs-1', message: { id: 'm1', content: [{ type: 'text', text: 'OK' }] } }));
      console.log(JSON.stringify({ type: 'result', session_id: 'cs-1', result: 'OK', is_error: false }));
      break;
    }
  `);
  const { runFile } = createRunFile(dir);
  const res = await claudeRunner.runTurn({
    cliPath, cwd: dir, runFile, prompt: 'test latest flags', sandbox: 'danger-full-access', timeoutSec: 5, env: { ...process.env },
  });
  assert.equal(res.text, 'OK');
  const args = JSON.parse(readFileSync(argsCapture, 'utf8'));
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  assert.equal(args[args.indexOf('--permission-mode') + 1], isRoot ? 'acceptEdits' : 'bypassPermissions');
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
  assert.ok(args.includes('--exclude-dynamic-system-prompt-sections'));
  assert.ok(args.includes('--forward-subagent-text'));
  assert.ok(args.includes('--no-chrome'));
});

test('Gemini sets GEMINI_CLI_TRUST_WORKSPACE=true by default and Pi RPC deduplicates id-less message_update frames', async (t) => {
  const dir = makeTmpDir(t, 'gempt-gem-pi-');
  const gemCli = makeMockCli(dir, 'gemini', `
    for await (const _c of process.stdin) {}
    console.log(JSON.stringify({ type: 'message', role: 'assistant', content: 'TRUST=' + process.env.GEMINI_CLI_TRUST_WORKSPACE }));
  `);
  const gemRes = await geminiRunner.runTurn({
    cliPath: gemCli, cwd: dir, runFile: createRunFile(dir).runFile, prompt: 'hi', timeoutSec: 5, env: { ...process.env },
  });
  assert.equal(gemRes.text, 'TRUST=true');

  const piCli = makeMockCli(dir, 'pi', `
    import { createInterface } from 'node:readline';
    if (process.argv.includes('--help')) { console.log('--mode rpc'); process.exit(0); }
    const rl = createInterface({ input: process.stdin });
    for await (const line of rl) {
      const msg = JSON.parse(line);
      if (msg.type === 'get_state') {
        console.log(JSON.stringify({ id: msg.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-s1' } }));
      } else if (msg.type === 'prompt') {
        console.log(JSON.stringify({ id: msg.id, type: 'response', command: 'prompt', success: true, data: {} }));
        console.log(JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [] } }));
        console.log(JSON.stringify({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'DEDUP' }] } }));
        console.log(JSON.stringify({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'DEDUP_OK' }] } }));
        console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'DEDUP_OK' }] } }));
        console.log(JSON.stringify({ type: 'turn_end', toolResults: [], message: { role: 'assistant', content: [{ type: 'text', text: 'DEDUP_OK' }] } }));
        console.log(JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'DEDUP_OK' }] }] }));
      }
    }
  `);
  const piRes = await piRunner.runTurn({
    cliPath: piCli, cwd: dir, runFile: createRunFile(dir).runFile, prompt: 'hi', timeoutSec: 5, env: { ...process.env },
  });
  assert.equal(piRes.text, 'DEDUP_OK');
});
