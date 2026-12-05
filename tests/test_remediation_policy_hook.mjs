import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePolicyConversation } from '../plugin/sidecars/gempt_live/policy-conversation.mjs';

const hookPath = fileURLToPath(new URL('../plugin/work_split_hook.mjs', import.meta.url));

function fixture(t, config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-policy-hook-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify(config));
  const appServerState = join(root, 'app-server.json');
  writeFileSync(appServerState, JSON.stringify({ status: 'running', healthy: true, ws_url: 'ws://127.0.0.1:1', pid: process.pid }));
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: join(root, 'sessions'),
    MAGPIE_CONFIG_DIR: join(root, 'magpie'), GEMPT_WORKSPACE_ROOT: cwd, GEMPT_DISABLE_CIM: '1', GEMPT_APP_SERVER_STATE: appServerState,
    GEMPT_WORKER_CONTEXT: '', GEMPT_RUN_ID: '', GEMPT_AGENT_NAME: '', GEMPT_SWARM_ID: '' };
  return { root, cwd, configPath, env };
}

function hook(f, payload) {
  return JSON.parse(execFileSync(process.execPath, [hookPath], { env: f.env, encoding: 'utf8', timeout: 15_000,
    input: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'conversation-a', cwd: f.cwd,
      workspacePaths: [f.cwd], lastUserInput: 'Inspect the generated failure', ...payload }) }));
}

test('policy conversation failures have distinct codes and compatible status', () => {
  const app = { config: {}, getConversationMetadata(id) {
    if (id === 'unknown') throw new Error('missing');
    if (id === 'empty') return { response: { conversationMetadata: { metadata: {} } } };
    if (id === 'lookup') return { error: 'offline' };
    return { response: { conversationMetadata: { metadata: { projectId: 'project' } } } };
  } };
  const code = (id, expected) => assert.throws(() => resolvePolicyConversation(app, id),
    { status: 409, code: expected });
  code('bad/id', 'invalid_conversation_id');
  code('unknown', 'conversation_not_found');
  code('empty', 'conversation_metadata_empty');
  code('lookup', 'conversation_lookup_failed');
  assert.equal(resolvePolicyConversation(app, 'known'), 'known');
  app.config.conversationId = 'other';
  code('known', 'conversation_binding_mismatch');
});

test('scoped banners report effective work split provenance without changing quotas', t => {
  const f = fixture(t, { routing_policy: { work_split: 'assist' }, profiles: {
    focused: { routing_policy: { work_split: 'balanced' } } }, conversation_bindings: {
    'conversation-a': { profile: 'focused', overrides: { routing_policy: { work_split: 'delegate' } } },
  } });
  const banner = hook(f, { hookEventName: 'SessionStart', toolCall: undefined }).injectSteps[0].systemMessage.systemMessage;
  assert.match(banner, /active: delegate/);
  assert.match(banner, /scope=conversation; work_split_source=conversation/);
  assert.match(banner, /0 workspace reads, writes/);
});

test('ByteOffset accepts explicit bounded byte reads and bounded tails', t => {
  const f = fixture(t, { routing_policy: { work_split: 'delegate' } });
  const path = join(f.cwd, '.gemini', 'antigravity', 'brain', 'fixture', '.system_generated', 'steps', '1', 'output.txt');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'x'.repeat(20_000));
  assert.equal(hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 100, ByteLength: 8192 } } }).decision, 'allow');
  assert.equal(hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 100, ByteLength: 8193 } } }).decision, 'deny');
  assert.equal(hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 19_000 } } }).decision, 'allow');
  const denied = hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 0 } } });
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /ByteOffset.*ByteLength/);
  assert.doesNotMatch(denied.reason, /StartByte|EndByte/);
});

test('balanced byte ranges retain the 32 KiB direct-read limit', t => {
  const f = fixture(t, { routing_policy: { work_split: 'balanced' } });
  const path = join(f.cwd, 'large.txt');
  writeFileSync(path, 'x'.repeat(40_000));
  assert.equal(hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 0, ByteLength: 8192 } } }).decision, 'allow');
  assert.equal(hook(f, { toolCall: { name: 'read_file', args: { Path: path, ByteOffset: 0, ByteLength: 32769 } } }).decision, 'deny');
});
