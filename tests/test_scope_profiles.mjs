import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { changeProfile, hasRuntimeConfig, hookStatePath, policySnapshot, resolveEffectiveConfig, sessionPolicyHost } from '../core/config.mjs';
import { bindToolCwd, contextPath, updateHostContext } from '../core/host-context.mjs';
import { dispatchRun, waitForRun } from '../core/runs.mjs';
import { createScopeSelection } from '../magpie_plugin/ui/form.js';
import { createHttpTransport } from '../magpie_plugin/ui/http.js';
import { workSplitStatus } from '../magpie_plugin/ui/modules/console-policy.js';
import { tr } from '../magpie_plugin/ui/i18n.js';
import { resolvePolicyConversation } from '../plugin/sidecars/gempt_live/policy-conversation.mjs';
import { handleTool } from '../core/mcp-server.mjs';
import { handleSwarmAction } from '../core/swarm-engine.mjs';
import { ensureSwarm } from '../core/swarm-bus.mjs';
import { initSubscriptionConfig, readRoutingSummary, resetSettings, updateSettings } from '../magpie_plugin/lib/backend.mjs';
import { dispatchPageApi } from '../magpie_plugin/lib/page-api.mjs';
import { createExecutionTools } from '../magpie_plugin/lib/tools.mjs';

const a = 'same-prefix-'.repeat(9) + 'a';
const b = 'same-prefix-'.repeat(9) + 'b';

function fixture(t, data = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-profiles-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  const cwd = join(root, 'workspace');
  const settings = join(root, 'settings');
  mkdirSync(cwd);
  mkdirSync(settings);
  const configPath = join(settings, 'config.json');
  const sessionsDir = join(root, 'sessions');
  const magpieConfigDir = join(root, 'magpie');
  writeFileSync(configPath, JSON.stringify(data));
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, MAGPIE_CONFIG_DIR: magpieConfigDir };
  return { configPath, sessionsDir, magpieConfigDir, cwd, env, read: () => JSON.parse(readFileSync(configPath)) };
}

function dispatchHook(f, name, args, fields = {}) {
  const hook = fileURLToPath(new URL('../plugin/work_split_hook.mjs', import.meta.url));
  return JSON.parse(execFileSync(process.execPath, [hook], { env: f.env,
    input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name, args }, ...fields }) }));
}

async function gateway(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') {
      return res.end(JSON.stringify({ data: ['codex/gpt-6.2-sol', 'codex/gpt-6.2-astra'].map(id => ({ id })) }));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    res.end(JSON.stringify({ id: 'resp-test', status: 'completed', model: body.model, output_text: 'ok' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { url: 'http://127.0.0.1:' + server.address().port, requests };
}

test('effective policy merges only approved leaves, keeps full conversation IDs and tracks each source', () => {
  const raw = {
    magpie: { api_key: 'global' }, codex: { default_sandbox: 'read-only' }, ui: { language: 'en' },
    execution: { default_cli: 'codex', cli_paths: { codex: '/trusted' } },
    routing_policy: { failover_mode: 'paired', default_tier: 'opus', pairings: { carbon: 'group/global' } },
    tiers: { sonnet: { consult_model: 'group/global' } },
    profiles: { fast: { label: 'Fast', routing_policy: { concurrency: 'solo', work_split: 'assist', pairings: { neon: 'group/preset' } },
      tiers: { sonnet: { consult_model: 'ignored', reasoning_effort: 'low' } }, execution: { default_cli: 'gemini', cli_paths: { codex: '/other' } } } },
    conversation_bindings: {
      [a]: { profile: 'fast', overrides: { routing_policy: { failover_mode: 'ignored', concurrency: 'parallel', mcp_effort: 'high' },
        magpie: { api_key: 'ignored' }, codex: { default_sandbox: 'ignored' }, ui: { language: 'ignored' } } },
      [b]: { profile: 'missing', overrides: { execution: { default_cli: 'bogus' }, routing_policy: { mcp_effort: 'ultra' } } },
    },
  };
  const copy = structuredClone(raw);
  const cfg = resolveEffectiveConfig(raw, a);
  assert.deepEqual(raw, copy);
  assert.deepEqual(cfg.routing_policy, { ...raw.routing_policy, pairings: { carbon: 'group/global', neon: 'group/preset' },
    work_split: 'assist', concurrency: 'parallel', mcp_effort: 'high' });
  assert.deepEqual(cfg.execution, { ...raw.execution, default_cli: 'gemini' });
  assert.deepEqual(cfg.tiers.sonnet, { consult_model: 'group/global', reasoning_effort: 'low' });
  for (const key of ['magpie', 'codex', 'ui']) assert.deepEqual(cfg[key], raw[key]);
  assert.equal(cfg.scope_meta.profile, 'fast');
  assert.equal(cfg.scope_meta.has_overrides, true);
  assert.equal(cfg.scope_meta.sources['routing_policy.concurrency'], 'conversation');
  assert.equal(cfg.scope_meta.sources['routing_policy.pairings.neon'], 'profile');
  assert.equal(cfg.scope_meta.sources['routing_policy.pairings.carbon'], 'global');
  assert.equal(Object.keys(cfg.scope_meta.sources).length, 12);
  for (const host of [null, '', b, '__proto__', 'constructor']) {
    const plain = resolveEffectiveConfig(raw, host);
    assert.deepEqual(plain.execution, raw.execution);
    assert.deepEqual(plain.scope_meta.profile, null);
    assert.equal(plain.scope_meta.has_overrides, false);
  }
  assert.equal(hasRuntimeConfig({ ui: raw.ui, profiles: raw.profiles, conversation_bindings: raw.conversation_bindings }), false);
  assert.equal(sessionPolicyHost({}, { host_conversation_id: a, policy_conversation_id: null }), null);
  assert.equal(sessionPolicyHost({}, { host_conversation_id: a }), a);
  assert.equal(sessionPolicyHost({ host_conversation_id: b }, { host_conversation_id: a }), b);
});

test('concurrent writers in separate processes preserve disjoint leaves and independent conversations', async t => {
  const f = fixture(t);
  const writer = `import { updateSettings } from ${JSON.stringify(new URL('../magpie_plugin/lib/backend.mjs', import.meta.url).href)};
    const [configPath, conversationId, json] = process.argv.slice(1);
    const result = await updateSettings(JSON.parse(json), { configPath, conversationId });
    if (!result.ok) throw Error(result.error);`;
  const policies = [
    [a, { work_split: 'assist', concurrency: 'solo', pairing: { family: 'neon', model: 'group/a' } }],
    [b, { work_split: 'delegate', concurrency: 'parallel', pairing: { family: 'neon', model: 'group/b' } }],
    [a, { tier: 'sonnet', tier_effort: 'low', default_cli: 'codex' }],
    [b, { tier: 'sonnet', tier_effort: 'high', default_cli: 'gemini' }],
    ['__proto__', { concurrency: 'solo' }],
  ];
  await Promise.all(policies.map(([id, changes]) => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', writer, f.configPath, id, JSON.stringify(changes)])));
  for (const [host, values] of [[a, ['assist', 'solo', 'group/a', 'low', 'codex']], [b, ['delegate', 'parallel', 'group/b', 'high', 'gemini']]]) {
    const cfg = resolveEffectiveConfig(f.read(), host);
    assert.deepEqual([cfg.routing_policy.work_split, cfg.routing_policy.concurrency, cfg.routing_policy.pairings.neon,
      cfg.tiers.sonnet.reasoning_effort, cfg.execution.default_cli], values);
  }
  assert.equal(f.read().conversation_bindings.__proto__.overrides.routing_policy.concurrency, 'solo');
  assert.equal(hasRuntimeConfig(f.read()), false);
  assert.equal(readRoutingSummary(f).routing.concurrency, 'auto');
});

test('preset lifecycle, reset and gateway initialization preserve unrelated bindings and global-only keys', async t => {
  const gw = await gateway(t);
  const f = fixture(t, { version: 1, magpie: { base_url: gw.url, api_key: 'local' } });
  const options = { ...f, conversationId: a, scope: 'conversation' };
  assert.equal((await updateSettings({ work_split: 'delegate', default_cli: 'codex' }, options)).ok, true);
  const saved = changeProfile({ action: 'save', label: 'Fast' }, options);
  const action = (name, opts, extra) => changeProfile({ action: name, id: saved.id, ...extra }, opts);
  assert.deepEqual(Object.keys(f.read().profiles[saved.id]).sort(), ['execution', 'label', 'routing_policy', 'tiers']);
  for (const host of [a, b]) assert.equal(action('apply', { ...options, conversationId: host }).ok, true);
  assert.equal((await updateSettings({ concurrency: 'solo' }, options)).ok, true);
  assert.equal((await updateSettings({ concurrency: 'auto' }, options)).ok, true);
  assert.equal(resolveEffectiveConfig(f.read(), a).scope_meta.has_overrides, false);
  assert.equal((await updateSettings({ mcp_effort: 'high' }, options)).ok, true);
  assert.equal(action('rename', options, { label: 'New label' }).ok, true);
  assert.equal(f.read().conversation_bindings[a].profile, saved.id);
  assert.equal(f.read().profiles[saved.id].label, 'New label');
  assert.equal(action('apply', { ...f, scope: 'global' }).ok, true);
  assert.equal(f.read().routing_policy.work_split, 'delegate');
  assert.equal(f.read().magpie.api_key, 'local');
  assert.equal((await initSubscriptionConfig(f)).ok, true);
  assert.equal(resetSettings({}, f).ok, true);
  assert.equal(f.read().conversation_bindings[b].profile, saved.id);
  assert.equal(action('delete', options).ok, true);
  assert.equal(Object.hasOwn(f.read().conversation_bindings, b), false);
  assert.deepEqual(f.read().conversation_bindings[a].overrides.routing_policy, { auto_effort: false, mcp_effort: 'high' });
  assert.equal(action('apply', options).status, 400);
  assert.equal(action('reset', options).ok, true);
  assert.deepEqual(policySnapshot(resolveEffectiveConfig(f.read(), a)), policySnapshot(f.read()));
});

test('shared sidecars cache verified host conversations independently of the synthetic project', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const app = { config: { projectId: 'sidecar-gempt-live' }, getConversationMetadata(id) {
    calls.push(id);
    if (id === b) return { response: { conversation_metadata: { metadata: { project_id: 'workspace-b' } } } };
    return { response: { conversationMetadata: { metadata: { projectId: 'workspace-a' } } } };
  } };
  assert.equal(resolvePolicyConversation(app), null);
  for (const id of [a, b, a, b]) assert.equal(resolvePolicyConversation(app, id), id);
  assert.deepEqual(calls, [a, b]);
  now += 5 * 60_000;
  assert.equal(resolvePolicyConversation(app, a), a);
  assert.deepEqual(calls, [a, b, a]);
  for (let index = 0; index < 128; index++) resolvePolicyConversation(app, 'other-' + index);
  resolvePolicyConversation(app, a);
  assert.equal(calls.filter(id => id === a).length, 3);
  const callsBeforePin = calls.length;
  app.config.conversationId = b;
  assert.equal(resolvePolicyConversation(app), b);
  assert.equal(resolvePolicyConversation(app, b), b);
  assert.throws(() => resolvePolicyConversation(app, a), { status: 409 });
  assert.equal(calls.length, callsBeforePin);
});

test('malformed IDs, failed host lookups and missing metadata cannot bind a shared sidecar', () => {
  let calls = 0;
  const app = { config: {}, getConversationMetadata(id) {
    calls++;
    if (id === 'unknown') throw new Error('not found');
    if (id === 'missing') return { response: { conversationMetadata: {} } };
    const metadata = { empty: {}, array: [], string: 'bad', error: { projectId: 'workspace' } }[id];
    return { error: id === 'error' ? 'lookup failed' : undefined, response: { conversationMetadata: { metadata } } };
  } };
  for (const id of [null, '', '   ', '-option', ' --option', 'line\nbreak', 1]) {
    assert.throws(() => resolvePolicyConversation(app, id), { status: 409 });
  }
  assert.equal(calls, 0);
  for (const id of ['unknown', 'unknown', 'missing', 'empty', 'array', 'string', 'error']) {
    assert.throws(() => resolvePolicyConversation(app, id), { status: 409 });
  }
  assert.equal(calls, 7);
});

test('the HTTP console binds policy reads and writes to the explicit page conversation', async t => {
  const gw = await gateway(t);
  const f = fixture(t, { version: 1, magpie: { base_url: gw.url } });
  const transport = createHttpTransport(null, async (path, { method = 'GET', body }) => {
    const result = await dispatchPageApi({ method, url: new URL(path, 'http://localhost'), readBody: () => JSON.parse(body) }, f);
    return Response.json(result.body, { status: result.status });
  }, () => a);
  await transport.saveSettings({ work_split: 'assist', scope: 'conversation' });
  await transport.runAction('tier', { tier: 'fable', scope: 'conversation' });
  const preset = await transport.changeProfile({ action: 'save', label: 'Scoped', scope: 'conversation' });
  for (const state of [await transport.getState(), await transport.getSummary(), await transport.getRatio('24h')]) {
    assert.equal(state.settings_scope ?? state.scope, 'conversation');
    assert.equal(state.effective_policy.routing_policy.work_split, 'assist');
    assert.equal(state.effective_policy.routing_policy.default_tier, 'fable');
  }
  const global = await transport.getSummary({ scope: 'global' });
  assert.equal(global.can_scope_conversation, true);
  assert.equal(global.effective_policy.routing_policy.work_split, 'balanced');
  assert.deepEqual(global.work_split_scope, { effective: 'assist', source: 'conversation', global: 'balanced' });
  const status = workSplitStatus(global);
  assert.ok(status.active.includes('assist'));
  assert.ok(status.global.includes('balanced'));
  assert.equal(status.source, tr('对话覆盖'));
  const follow = () => transport.changeProfile({ action: 'reset', field: 'work_split', scope: 'conversation' });
  await follow();
  assert.deepEqual(f.read().conversation_bindings[a].overrides.routing_policy, { default_tier: 'fable' });
  await transport.changeProfile({ action: 'apply', id: preset.id, scope: 'conversation' });
  const fromProfile = await transport.getSummary({ scope: 'global' });
  assert.equal(fromProfile.work_split_scope.source, 'profile');
  assert.equal(workSplitStatus(fromProfile).source, tr('预设'));
  await transport.saveSettings({ work_split: 'copilot', scope: 'conversation' });
  await follow();
  await transport.saveSettings({ concurrency: 'solo', scope: 'conversation' });
  await transport.saveSettings({ work_split: 'delegate', scope: 'global' });
  const updated = await transport.getState();
  assert.deepEqual(updated.work_split_scope, { effective: 'delegate', source: 'global', global: 'delegate' });
  assert.equal(updated.scope_meta.profile, preset.id);
  assert.equal(updated.effective_policy.routing_policy.default_tier, 'fable');
  assert.equal(updated.effective_policy.routing_policy.concurrency, 'solo');
  assert.equal(f.read().profiles[preset.id].routing_policy.work_split, 'assist');
});

test('page endpoints and the sidecar API expose scoped summaries without leaking global credentials', async t => {
  const gw = await gateway(t);
  const f = fixture(t, { version: 1, magpie: { base_url: gw.url, api_key: 'local' } });
  const api = (path, body, options = {}) => dispatchPageApi({ method: body ? 'POST' : 'GET',
    url: new URL(path, 'http://localhost'), readBody: () => body, sidecarWriteAuthorized: true }, { ...f, ...options });
  const bound = { conversationId: a, sidecarJson: true };
  assert.equal((await api('/api/settings', { work_split: 'assist', mcp_effort: 'low' }, bound)).status, 200);
  assert.equal((await api('/api/tier', { tier: 'fable' }, bound)).status, 200);
  assert.equal((await api('/api/settings', { codex: { default_sandbox: 'read-only' } }, bound)).status, 400);
  assert.equal((await api('/api/settings', { conversationId: b, scope: 'conversation', concurrency: 'parallel' }, bound)).status, 400);
  assert.equal((await api('/api/profiles', { scope: 'conversation', action: 'save', label: 'X' }, { sidecarJson: true })).status, 400);
  assert.equal((await api('/api/settings', { routing_policy: { pairings: { carbon: 'group/review' } },
    tiers: { sonnet: { reasoning_effort: 'medium' } }, execution: { default_cli: 'gemini' } }, bound)).status, 200);
  assert.equal((await api('/api/settings', { routing_policy: { work_split: 'delegate', excluded_models: [] } }, bound)).status, 400);
  assert.equal((await api('/api/settings', { execution: { cli_paths: {} } }, bound)).status, 400);
  const save = await api('/api/profiles', { action: 'save', label: 'Advisor' }, bound);
  assert.ok(save.body.id);
  for (const endpoint of ['state', 'overview', 'token-ratio', 'summary']) {
    const { body } = await api('/api/' + endpoint, null, bound);
    assert.equal(body.effective_policy.routing_policy.work_split, 'assist');
    assert.equal(body.effective_policy.routing_policy.default_tier, 'fable');
    assert.equal(body.scope_meta.sources['routing_policy.mcp_effort'], 'conversation');
    assert.equal(body.can_scope_conversation, true);
    assert.deepEqual(body.profiles, [{ label: 'Advisor', id: save.body.id }]);
    assert.equal(body.effective_policy.magpie, undefined);
    const global = await api('/api/' + endpoint + '?scope=global', null, bound);
    assert.equal(global.body.effective_policy.routing_policy.work_split, 'balanced');
  }
  assert.equal((await api('/api/summary?conversationId=' + a)).body.scope, 'conversation');
  assert.equal((await api('/api/summary')).body.can_scope_conversation, false);
  assert.equal((await api('/api/summary?scope=conversation')).status, 400);
  assert.equal((await api('/api/summary?conversationId=' + a, null, { sidecarJson: true })).body.can_scope_conversation, false);
});

test('hook banners, MCP gates and persisted Swarm owners consume the same scoped limits and runner', async t => {
  const f = fixture(t, { routing_policy: { work_split: 'assist' }, conversation_bindings: {
    [a]: { overrides: { routing_policy: { work_split: 'delegate', concurrency: 'solo' }, execution: { default_cli: 'gemini' } } },
    [b]: { overrides: { routing_policy: { work_split: 'balanced', concurrency: 'parallel' } } },
  } });
  const hook = fileURLToPath(new URL('../plugin/work_split_hook.mjs', import.meta.url));
  for (const [conversationId, pattern] of [[a, /active: delegate \(concurrency=solo/], [b, /active: balanced \(concurrency=parallel/]]) {
    const output = execFileSync(process.execPath, [hook], { env: f.env, input: JSON.stringify({
      conversationId, workspacePaths: [f.cwd], hookEventName: 'SessionStart' }), encoding: 'utf8' });
    const banner = JSON.parse(output).injectSteps[0].systemMessage.systemMessage;
    assert.match(banner, pattern);
    assert.ok(banner.includes('host_conversation_id=' + JSON.stringify(conversationId)));
  }
  await assert.rejects(handleTool('gpt_run', { goal: 'no reliable host', cwd: f.cwd }, f.env), /GemPT Assist/);
  const ctl = await handleTool('gpt_ctl', { action: 'status', host_conversation_id: b }, f.env);
  assert.equal(JSON.parse(ctl.content[0].text).concurrency, 'parallel');
  const spawned = [];
  const options = { ...f, dispatchRunImpl: async args => { spawned.push(args); return { run_id: args.run_id }; } };
  const add = (id, name, host) => handleSwarmAction({ action: 'add', swarm_id: id, host_conversation_id: host, cwd: f.cwd, name, brief: name }, options);
  await add('one', 'first', a);
  assert.equal(spawned[0].cli, 'gemini');
  await assert.rejects(add('one', 'second', b), /concurrency=solo/);
  assert.equal((await handleSwarmAction({ action: 'models', swarm_id: 'one' }, options)).default_cli, 'gemini');
  await add('two', 'first', b);
  await add('two', 'second', b);
  assert.equal(spawned.at(-1).cli, 'auto');
});

test('delegate budgets generated tool output by actual requested bytes', async t => {
  const { configPath, cwd, env } = fixture(t, { routing_policy: { work_split: 'delegate' } });
  const hookPath = fileURLToPath(new URL('../plugin/work_split_hook.mjs', import.meta.url));
  const agy = join(cwd, '.gemini', 'antigravity');
  const mode = work_split => writeFileSync(configPath, JSON.stringify({ routing_policy: { work_split } }));
  const output = (path, content) => {
    mkdirSync(dirname(path), { recursive: true });
    const line = 'error: test fixture'.padEnd(63) + '\n';
    writeFileSync(path, typeof content === 'number' ? line.repeat(Math.ceil(content / line.length)).slice(0, content) : content);
    return path;
  };
  const hook = (name, args, lastUserInput = 'Check the test error') => JSON.parse(execFileSync(process.execPath, [hookPath], {
    env: { ...env, GEMPT_DISABLE_CIM: '1', GEMPT_WORKSPACE_ROOT: cwd }, encoding: 'utf8', timeout: 15_000,
    input: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'output-budget', cwd, workspacePaths: [cwd],
      lastUserInput, toolCall: { name, args } }),
  }));

  for (const [conversation, step, size] of [['49a77601', '10', 87_679], ['93888a21', '11', 56_845]]) {
    await t.test(`${conversation} · ${size} bytes`, () => {
      const Path = output(join(agy, 'brain', conversation, '.system_generated', 'steps', step, 'output.txt'), size);
      for (const range of [{}, { StartLine: 1, EndLine: 300 }, { ByteOffset: 46_080 }, { StartLine: 1 }]) {
        const denied = hook('read_file', { Path, ...range });
        assert.equal(denied.decision, 'deny');
        assert.match(denied.reason, /8 KiB.*StartLine\/EndLine.*gpt_run/);
      }
      assert.equal(hook('read_file', { Path, ByteOffset: 0, StartLine: 1, EndLine: 10 }).decision, 'allow');
      assert.equal(hook('view_file', { AbsolutePath: Path, StartLine: 301, EndLine: 428 }).decision, 'allow');
      assert.equal(hook('view_file', { AbsolutePath: Path, StartLine: 301, EndLine: 429 }).decision, 'deny');
      assert.equal(hook('Read', { file_path: relative(cwd, Path), byte_offset: 20_000, byte_limit: 8192 }).decision, 'allow');
      assert.equal(hook('Read', { file_path: relative(cwd, Path), byte_offset: 20_000, byte_limit: 8193 }).decision, 'deny');
    });
  }

  const brain = join(agy, 'brain', 'other');
  const small = output(join(brain, '.system_generated', 'steps', '1', 'output.txt'), 8192);
  assert.equal(hook('read_file', { Path: small }).decision, 'allow');
  const log = output(join(brain, '.system_generated', 'tasks', 'check.log'), 8193);
  assert.equal(hook('view_file', { AbsolutePath: log }).decision, 'deny');
  assert.equal(hook('view_file', { AbsolutePath: log, StartLine: 1, EndLine: 10 }).decision, 'allow');
  const json = JSON.stringify({ output: '界'.repeat(47_000) });
  const longLine = output(join(brain, '.system_generated', 'steps', '6', 'output.txt'),
    'short\r\n'.repeat(5) + json + '\n' + 'short\n'.repeat(1500));
  assert.equal(hook('read_file', { Path: longLine, StartLine: 1, EndLine: 10 }).decision, 'deny');
  assert.equal(hook('view_file', { AbsolutePath: longLine, start_line: 6, end_line: 6 }).decision, 'deny');
  assert.equal(hook('read_file', { Path: longLine, StartLine: 1, EndLine: 5 }).decision, 'allow');
  assert.equal(hook('read_file', { Path: longLine, StartLine: 7, EndLine: 306 }).decision, 'allow');
  for (const artifact of ['implementation_plan.md', 'walkthrough.md', '.system_generated/steps/1/notes.md']) {
    assert.equal(hook('read_file', { Path: output(join(brain, artifact), 56_845) }).decision, 'allow');
  }
  assert.equal(hook('read_file', { Path: output(join(cwd, 'SKILL.md'), 56_845) }).decision, 'allow');
  assert.equal(hook('read_file', { Path: output(join(agy, 'mcp', 'schema.json'), 56_845) }).decision, 'allow');
  assert.equal(hook('read_file', { Path: log }, 'skip GemPT').decision, 'allow');
  assert.equal(hook('gpt_run', { access: 'inspect', workspace: 'inherit' }).decision, 'allow');

  for (const profile of ['balanced', 'assist', 'gemini']) {
    mode(profile);
    assert.equal(hook('read_file', { Path: log }).decision, 'allow', profile);
  }
});

test('native and MCP consult use explicit or persisted conversation, sharing cwd never selects another policy', async t => {
  const gw = await gateway(t);
  const f = fixture(t, { version: 1, magpie: { base_url: gw.url },
    routing_policy: { pairings: { neon: 'group/global' }, mcp_effort: 'medium' },
    conversation_bindings: {
      [a]: { overrides: { routing_policy: { pairings: { neon: 'group/first' }, mcp_effort: 'high' } } },
      [b]: { overrides: { routing_policy: { pairings: { neon: 'group/second' }, mcp_effort: 'low' } } },
    } });
  await updateHostContext(b, [f.cwd], { configPath: f.configPath, geminiFamily: 'neon' });
  const native = createExecutionTools(f).consult;
  const args = { goal: 'review', gemini_family: 'neon', cwd: f.cwd };
  const [first, second] = await Promise.all([a, b].map(host => native.execute({ ...args, host_conversation_id: host })));
  assert.equal(first.served_model, 'group/first');
  assert.equal(second.served_model, 'group/second');
  assert.equal((await native.execute(args)).served_model, 'group/global');
  const ask = async extra => JSON.parse((await handleTool('gpt_ask', { ...args, ...extra }, f.env)).content[0].text);
  assert.equal((await ask({ session_id: first.session_id })).model, 'group/first');
  const unbound = await ask({});
  assert.equal(unbound.model, 'group/global');
  assert.equal((await ask({ session_id: unbound.session_id })).model, 'group/global');
  assert.equal((await ask({ host_conversation_id: b })).model, 'group/second');
  assert.deepEqual(new Set(gw.requests.map(req => req.model + '/' + req.reasoning.effort)),
    new Set(['group/first/high', 'group/second/low', 'group/global/medium']));
});

test('hook, run and consult prefer a fresh tool cwd binding and persist the same policy host', async t => {
  const gw = await gateway(t);
  const f = fixture(t, { version: 1, magpie: { base_url: gw.url }, routing_policy: { work_split: 'balanced' },
    conversation_bindings: { [a]: { overrides: { routing_policy: { work_split: 'assist', pairings: { neon: 'group/first' } } } } } });
  await updateHostContext(b, [f.cwd], f);
  const args = { goal: 'review', cwd: f.cwd, gemini_family: 'neon' };
  const hook = (name, conversationId = a) => dispatchHook(f, name, args, { conversationId });
  assert.match(hook('gpt_run').reason, /GemPT Assist/);
  assert.equal(hook('gpt_ask').decision, 'allow');
  assert.match(hook('gpt_run', '').reason, /GemPT Assist/);
  await assert.rejects(handleTool('gpt_run', args, f.env), /GemPT Assist/);
  await assert.rejects(dispatchRun(args, f), /GemPT Assist/);
  const ask = async extra => JSON.parse((await handleTool('gpt_ask', { ...args, ...extra }, f.env)).content[0].text);
  const result = await ask({});
  const native = await createExecutionTools(f).consult.execute(args);
  assert.equal(result.model, 'group/first');
  assert.equal(native.served_model, 'group/first');
  const session = id => JSON.parse(readFileSync(join(f.sessionsDir, `${id}.json`)));
  for (const id of [result.session_id, native.session_id]) {
    assert.equal(session(id).host_conversation_id, a);
    assert.equal(session(id).policy_conversation_id, a);
    assert.equal(session(id).work_split, 'assist');
  }
  const key = session(result.session_id).prompt_cache_key;
  assert.ok(key);
  for (const work_split of ['copilot', 'balanced']) {
    await updateSettings({ work_split }, { ...f, scope: 'conversation', conversationId: a });
    await ask({ session_id: result.session_id });
    assert.equal(session(result.session_id).prompt_cache_key, key);
    assert.equal(gw.requests.at(-1).prompt_cache_key, key);
  }
  await updateSettings({ work_split: 'gemini' }, { ...f, scope: 'conversation', conversationId: a });
  assert.match(hook('gpt_ask').reason, /GemPT OFF/);
  await assert.rejects(ask({}), /GemPT OFF/);
  await assert.rejects(handleTool('gpt_run', args, f.env), /GemPT OFF/);
});

test('expired tool and workspace ownership cannot override global policy or be refreshed by an unbound hook', async t => {
  const gw = await gateway(t);
  const f = fixture(t, { version: 1, magpie: { base_url: gw.url }, routing_policy: { work_split: 'assist' },
    conversation_bindings: { [a]: { overrides: { routing_policy: { work_split: 'delegate' } } } } });
  await updateHostContext(a, [f.cwd], f);
  await bindToolCwd(a, f.cwd, f);
  const path = contextPath(f.configPath);
  const data = JSON.parse(readFileSync(path));
  const expired = Date.now() - 61_000;
  data.updated_at = expired / 1000;
  for (const context of Object.values(data.by_workspace)) context.updated_at = expired / 1000;
  for (const context of Object.values(data.by_tool_cwd)) context.recorded_at_ms = expired;
  writeFileSync(path, JSON.stringify(data));
  const args = { goal: 'review', cwd: f.cwd, access: 'change' };
  const fields = { workspacePaths: [f.cwd] };
  assert.match(dispatchHook(f, 'gpt_run', args, fields).reason, /GemPT Assist/);
  assert.equal(dispatchHook(f, 'gpt_ask', args, fields).decision, 'allow');
  assert.deepEqual(JSON.parse(readFileSync(path)), data);
  await assert.rejects(handleTool('gpt_run', args, f.env), /GemPT Assist/);
  await assert.rejects(dispatchRun(args, f), /GemPT Assist/);
  await assert.rejects(handleTool('gpt_swarm', { ...args, action: 'tasks', op: 'create', title: 'expired' }, f.env), /GemPT Assist/);
  await assert.rejects(handleTool('gpt_swarm', { ...args, action: 'workflow', script: 'return 1;' }, f.env), /GemPT Assist/);
  await assert.rejects(handleSwarmAction({ ...args, action: 'add', name: 'builder', brief: 'review' },
    { ...f, dispatchRunImpl: () => assert.fail('expired host allowed dispatch') }), /GemPT Assist/);
  const result = JSON.parse((await handleTool('gpt_ask', args, f.env)).content[0].text);
  const session = JSON.parse(readFileSync(join(f.sessionsDir, `${result.session_id}.json`)));
  assert.equal(session.work_split, 'assist');
  assert.equal(session.host_conversation_id, null);
  assert.equal(session.policy_conversation_id, null);
});

test('persisted session owner and explicit global policy both outrank a fresh binding on resume', async t => {
  const gw = await gateway(t);
  const f = fixture(t, { version: 1, magpie: { base_url: gw.url }, routing_policy: { work_split: 'assist' },
    conversation_bindings: {
      [a]: { overrides: { routing_policy: { work_split: 'gemini' } } },
      [b]: { overrides: { routing_policy: { work_split: 'delegate' } } },
    } });
  await bindToolCwd(b, f.cwd, f);
  mkdirSync(f.sessionsDir, { recursive: true });
  const args = { goal: 'review', cwd: f.cwd, session_id: 'saved-host' };
  const file = join(f.sessionsDir, `${args.session_id}.json`);
  const saved = { session_id: args.session_id, cwd: f.cwd, mode: 'consult', host_conversation_id: a, turns: [] };
  writeFileSync(file, JSON.stringify(saved));
  const before = readFileSync(contextPath(f.configPath), 'utf8');
  for (const name of ['gpt_run', 'gpt_ask']) {
    assert.match(dispatchHook(f, name, args).reason, /GemPT OFF/);
    await assert.rejects(handleTool(name, args, f.env), /GemPT OFF/);
  }
  writeFileSync(file, JSON.stringify({ ...saved, policy_conversation_id: null }));
  assert.match(dispatchHook(f, 'gpt_run', args).reason, /GemPT Assist/);
  await assert.rejects(handleTool('gpt_run', args, f.env), /GemPT Assist/);
  assert.equal(dispatchHook(f, 'gpt_ask', args).decision, 'allow');
  await handleTool('gpt_ask', args, f.env);
  const resumed = JSON.parse(readFileSync(file));
  assert.equal(resumed.host_conversation_id, a);
  assert.equal(resumed.policy_conversation_id, null);
  assert.equal(resumed.work_split, 'assist');
  assert.equal(readFileSync(contextPath(f.configPath), 'utf8'), before);
});

test('Swarm task creation and worker dispatch reject a stale copilot bypass after switching to autopilot', async t => {
  const f = fixture(t, { routing_policy: { work_split: 'copilot' } });
  const args = { cwd: f.cwd, host_conversation_id: a, swarm_id: 'switch-swarm' };
  await ensureSwarm({ swarmId: args.swarm_id, hostConversationId: a, cwd: f.cwd, sessionsDir: f.sessionsDir });
  dispatchHook(f, 'gpt_ask', args, { conversationId: a, lastUserInput: '直接查' });
  const saved = JSON.parse(readFileSync(hookStatePath(f.configPath, a)));
  assert.equal(saved.active_work_split, 'copilot');
  assert.ok(saved.turn_key && saved.turn_key === saved.fresh_bypass_turn);
  await updateSettings({ work_split: 'autopilot' }, { ...f, scope: 'conversation', conversationId: a });
  const task = { ...args, action: 'tasks', op: 'create', title: 'must be gated' };
  await assert.rejects(handleTool('gpt_swarm', task, f.env), /GemPT Autopilot/);
  await assert.rejects(handleTool('gpt_swarm', { ...task, host_conversation_id: undefined }, f.env), /GemPT Autopilot/);
  await assert.rejects(handleSwarmAction({ ...args, action: 'add', name: 'builder', brief: 'review' },
    { ...f, dispatchRunImpl: () => assert.fail('dispatch should be gated') }), /GemPT Autopilot/);
  const list = JSON.parse((await handleTool('gpt_swarm', { ...task, op: 'list' }, f.env)).content[0].text);
  assert.deepEqual(list.tasks, []);
});

test('implicit and explicit Swarm actions enforce the active board owner over global Balanced', async t => {
  const f = fixture(t, { routing_policy: { work_split: 'balanced' }, conversation_bindings: {
    [a]: { overrides: { routing_policy: { work_split: 'autopilot' } } },
  } });
  const swarmId = 'active-board';
  await ensureSwarm({ swarmId, hostConversationId: a, cwd: f.cwd, sessionsDir: f.sessionsDir });
  const options = { ...f, dispatchRunImpl: () => assert.fail('worker dispatch reached') };
  for (const args of [{ cwd: f.cwd }, { cwd: f.cwd, swarm_id: swarmId }]) {
    await assert.rejects(handleTool('gpt_swarm', { ...args, action: 'tasks', op: 'create', title: 'blocked' }, f.env), /GemPT Autopilot/);
    await assert.rejects(handleSwarmAction({ ...args, action: 'add', name: 'builder', brief: 'review' }, options), /GemPT Autopilot/);
  }
  const list = await handleTool('gpt_swarm', { cwd: f.cwd, action: 'tasks', op: 'list' }, f.env);
  assert.deepEqual(JSON.parse(list.content[0].text).tasks, []);
});

test('old polls cannot restore previous scope or a different conversation in the same scope', async () => {
  let host = a;
  const selection = createScopeSelection(() => host);
  let rendered;
  const render = async promise => {
    const rev = selection.revision;
    const next = await promise;
    if (selection.isCurrent(rev)) {
      selection.accept(next.scope);
      rendered = next.value;
    }
  };
  const old = Promise.withResolvers();
  const pending = render(old.promise);
  selection.select('global');
  await render(Promise.resolve({ scope: 'global', value: 'global settings' }));
  old.resolve({ scope: 'conversation', value: 'first thread' });
  await pending;
  assert.equal(selection.value, 'global');
  assert.equal(rendered, 'global settings');
  const revision = selection.revision;
  host = b;
  assert.equal(selection.isCurrent(revision), false);
  assert.equal(selection.syncConversation(), true);
  assert.equal(selection.value, undefined);
  await render(Promise.resolve({ scope: 'conversation', value: 'second thread' }));
  assert.equal(selection.syncConversation(), false);
  assert.equal(rendered, 'second thread');
});

test('detached worker keeps dispatch-time policy and the legacy native entry enforces scoped work split', async t => {
  const f = fixture(t);
  const cli = join(f.cwd, 'fixture.mjs');
  writeFileSync(cli, `#!/usr/bin/env node
    const model = process.argv[process.argv.indexOf('--model') + 1];
    console.log(JSON.stringify({type: 'init', session_id: 'fixture-session'}));
    console.log(JSON.stringify({type: 'result', status: 'success', response: 'selected model ' + model}));
  `, { mode: 0o755 });
  writeFileSync(f.configPath, JSON.stringify({ version: 1, execution: { default_cli: 'codex', cli_paths: { gemini: cli } },
    routing_policy: { work_split: 'assist', pairings: { neon: 'group/global' } },
    conversation_bindings: {
      [a]: { overrides: { execution: { default_cli: 'gemini' }, routing_policy: {
        work_split: 'balanced', pairings: { neon: 'group/scoped' }, mcp_effort: 'high' } } },
      [b]: { overrides: { routing_policy: { work_split: 'gemini' } } },
    },
  }));
  const native = createExecutionTools({ ...f, options: { exec: true } });
  await assert.rejects(native.exec.execute({ goal: 'blocked', cwd: f.cwd, host_conversation_id: b }), /GemPT OFF/);
  await assert.rejects(native.consult.execute({ goal: 'blocked', host_conversation_id: b }), /GemPT OFF/);
  const run = await dispatchRun({ goal: 'show route', cwd: f.cwd, access: 'inspect', background: true,
    host_conversation_id: a, gemini_family: 'neon' }, f);
  assert.ok((await updateSettings({ default_cli: 'codex', mcp_effort: 'low', pairing: { family: 'neon', model: 'group/later' } },
    { ...f, conversationId: a })).ok);
  const done = await waitForRun(run.run_id, { ...f, timeoutSec: 15 });
  assert.equal(done.state, 'finished', done.error);
  assert.equal(done.result.cli, 'gemini');
  assert.equal(done.result.model, 'group/scoped');
  assert.equal(done.result.reasoning_effort, 'high');
  assert.match(done.result.text, /selected model group\/scoped/);
});
