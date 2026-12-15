import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  CACHE_LOGIC_FINGERPRINT, CACHE_SCHEMA_VERSION, readHostFreshRatio, readHostFreshRatioAsync,
} from '../core/host-fresh.mjs';
import { saveRun } from '../core/run-journal.mjs';
import { readRatio } from '../magpie_plugin/lib/backend.mjs';
import { readTokenRatio, resolveBudget } from '../magpie_plugin/lib/token-ratio.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(join(process.cwd(), '.test-ratio-windowed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeJson(path, value) {
  fs.mkdirSync(join(path, '..'), { recursive: true });
  fs.writeFileSync(path, JSON.stringify(value));
}

function transcriptRow(created_at, model, input_tokens) {
  return JSON.stringify({ type: 'PLANNER_RESPONSE', created_at, model, input_tokens, output_tokens: 0 }) + '\n';
}

function runReceipt(sessionsDir, id, host, finished_at, input_tokens) {
  const path = join(sessionsDir, 'runs', id, 'state.json');
  writeJson(path, { host_conversation_id: host, model: 'gpt', state: 'finished', finished_at,
    result: { usage: { input_tokens, output_tokens: 0 } } });
}

test('host conversation ratio filters transcript turns and run/consult receipts by range', t => {
  const root = fixture(t);
  const sessionsDir = join(root, 'sessions');
  const transcriptPath = join(root, 'transcript.jsonl');
  const now = new Date(2026, 5, 15, 12).getTime();
  const at = ms => new Date(ms).toISOString();
  fs.mkdirSync(sessionsDir);
  fs.writeFileSync(transcriptPath, transcriptRow(at(now - 30 * 60_000), 'gemini', 100) +
    transcriptRow(at(now - 2 * 3_600_000), 'gemini', 1_000));
  runReceipt(sessionsDir, 'recent', 'host', at(now - 20 * 60_000), 200);
  runReceipt(sessionsDir, 'old', 'host', at(now - 3 * 3_600_000), 2_000);
  writeJson(join(sessionsDir, 'consult-host.json'), {
    mode: 'consult', host_conversation_id: 'host', model: 'gpt', turn_details: {
      1: { created_at: at(now - 10 * 60_000), usage: { input_tokens: 300, output_tokens: 0 } },
      2: { created_at: at(now - 4 * 3_600_000), usage: { input_tokens: 3_000, output_tokens: 0 } },
    },
  });
  const options = { sessionsDir, brainDir: '', transcriptPath, profile: 'balanced', nowMs: now };
  const recent = readHostFreshRatio('host', { ...options, range: '1h' });
  assert.deepEqual([recent.gpt_fresh_tokens, recent.gemini_fresh_tokens, recent.combined_fresh], [500, 100, 600]);
  assert.equal(fs.readdirSync(join(sessionsDir, '.fresh-cursors')).some(name => /\.(transcript|receipts-v2)\.json$/.test(name)), false);
  const day = readHostFreshRatio('host', { ...options, range: '24h' });
  assert.deepEqual([day.gpt_fresh_tokens, day.gemini_fresh_tokens], [5_500, 1_100]);
  const all = readHostFreshRatio('host', options);
  assert.deepEqual([all.gpt_fresh_tokens, all.gemini_fresh_tokens], [5_500, 1_100]);
});

test('global scope keeps the global primary view while conversation scope uses the windowed session', async t => {
  const root = fixture(t);
  const sessionsDir = join(root, 'sessions');
  const magpieDir = join(root, 'magpie');
  const brainDir = join(root, 'brain');
  const transcriptPath = join(root, 'transcript.jsonl');
  fs.mkdirSync(sessionsDir);
  fs.mkdirSync(magpieDir);
  const now = new Date(2026, 5, 15, 12).getTime();
  fs.writeFileSync(transcriptPath, transcriptRow(new Date(now - 5 * 60_000).toISOString(), 'gemini', 400));
  fs.writeFileSync(join(magpieDir, 'usage.jsonl'), JSON.stringify({ t: now, model: 'gpt', in: 1_000, out: 0 }) + '\n');
  const options = { sessionsDir, magpieConfigDir: magpieDir, brainDir: '', transcriptPath,
    range: '1h', nowMs: now, cacheTtlMs: 0, conversationId: 'host' };
  const global = resolveBudget('balanced', { ...options, scope: 'global' });
  assert.equal(global.session, null);
  assert.equal(global.primary.scope, 'all_sessions');
  assert.equal(global.primary.gpt_fresh_tokens, 1_000);
  const conversation = resolveBudget('balanced', { ...options, scope: 'conversation' });
  assert.equal(conversation.primary.scope, 'host_conversation');
  assert.equal(conversation.primary.gemini_fresh_tokens, 400);
  assert.equal(conversation.gpt_fresh_tokens, 1_000);

  const actual = Date.now();
  const logs = join(brainDir, 'host', '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(join(logs, 'transcript.jsonl'), transcriptRow(new Date(actual - 60_000).toISOString(), 'gemini', 400));
  const backendMagpie = join(root, 'backend-magpie');
  fs.mkdirSync(backendMagpie);
  fs.writeFileSync(join(backendMagpie, 'usage.jsonl'), JSON.stringify({ t: actual, model: 'gpt', in: 1_000, out: 0 }) + '\n');
  const configPath = join(root, 'config.json');
  writeJson(configPath, { version: 2, magpie: { base_url: 'http://127.0.0.1:1' }, routing_policy: { work_split: 'balanced' } });
  const backendOptions = { configPath, sessionsDir, magpieConfigDir: backendMagpie, conversationId: 'host', range: '1h',
    env: { GEMPT_AGY_BRAIN_DIR: brainDir, GEMPT_SESSIONS_DIR: sessionsDir, MAGPIE_CONFIG_DIR: backendMagpie } };
  const backendGlobal = await readRatio({ ...backendOptions, scope: 'global' });
  assert.equal(backendGlobal.settings_scope, 'global');
  assert.equal(backendGlobal.session, null);
  assert.notEqual(backendGlobal.primary.scope, 'host_conversation');
  const backendConversation = await readRatio({ ...backendOptions, scope: 'conversation' });
  assert.equal(backendConversation.settings_scope, 'conversation');
  assert.equal(backendConversation.primary.scope, 'host_conversation');
  assert.equal(backendConversation.primary.gemini_fresh_tokens, 400);
});

test('fresh cursor caches embed their logic fingerprint and reject stale projections', async t => {
  const root = fixture(t);
  const sessionsDir = join(root, 'sessions');
  const transcriptPath = join(root, 'transcript.jsonl');
  const now = Date.now();
  fs.mkdirSync(sessionsDir);
  fs.writeFileSync(transcriptPath, transcriptRow(new Date(now - 60_000).toISOString(), 'gemini', 30));
  runReceipt(sessionsDir, 'run', 'host', new Date(now - 30_000).toISOString(), 70);
  writeJson(join(sessionsDir, 'consult-host.json'), { mode: 'consult', host_conversation_id: 'host', model: 'gpt',
    turn_details: { 1: { created_at: new Date(now - 10_000).toISOString(), usage: { input_tokens: 5, output_tokens: 0 } } } });
  const options = { sessionsDir, brainDir: '', transcriptPath };
  assert.deepEqual(readHostFreshRatio('host', options), readHostFreshRatio('host', options));
  const cacheDir = join(sessionsDir, '.fresh-cursors');
  const cacheFiles = fs.readdirSync(cacheDir).filter(name => name.endsWith('.json'));
  assert.ok(cacheFiles.length >= 3);
  for (const name of cacheFiles) {
    const cache = JSON.parse(fs.readFileSync(join(cacheDir, name), 'utf8'));
    assert.equal(cache.schema, CACHE_SCHEMA_VERSION, name);
    assert.equal(typeof cache.fingerprint, 'string', name);
    assert.ok(cache.fingerprint.length >= 16, name);
  }
  const transcriptCache = cacheFiles.map(name => join(cacheDir, name)).find(name => name.endsWith('.transcript.json'));
  const stale = JSON.parse(fs.readFileSync(transcriptCache, 'utf8'));
  stale.fingerprint = 'stale-logic';
  stale.data.gemini = 999_999;
  fs.writeFileSync(transcriptCache, JSON.stringify(stale));
  assert.equal((await readHostFreshRatioAsync('host', { ...options, range: '1h' })).gemini_fresh_tokens, 30);
  assert.deepEqual(JSON.parse(fs.readFileSync(transcriptCache, 'utf8')), stale);
  readHostFreshRatio('other', { sessionsDir, brainDir: '' });
  const reloaded = readHostFreshRatio('host', options);
  assert.deepEqual([reloaded.gpt_fresh_tokens, reloaded.gemini_fresh_tokens], [75, 30]);

  saveRun(join(sessionsDir, 'runs', 'managed', 'state.json'), { host_conversation_id: 'host', model: 'gpt', state: 'finished',
    result: { usage: { input_tokens: 11, output_tokens: 0 } } });
  const checkpoint = JSON.parse(fs.readFileSync(join(cacheDir, 'run-receipts-v2.jsonl'), 'utf8').split('\n')[0]);
  assert.equal(checkpoint.schema, CACHE_SCHEMA_VERSION);
  assert.equal(checkpoint.fingerprint, CACHE_LOGIC_FINGERPRINT);
});

test('warm host and global window switches stay below the latency budget', t => {
  const root = fixture(t);
  const sessionsDir = join(root, 'sessions');
  const brainDir = join(root, 'brain');
  const magpieDir = join(root, 'magpie');
  const transcriptPath = join(brainDir, 'host', '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(join(sessionsDir, 'runs'), { recursive: true });
  fs.mkdirSync(magpieDir);
  const now = new Date(2026, 5, 15, 12).getTime();
  const transcript = [], usage = [];
  for (let index = 0; index < 4_000; index++) {
    const timestamp = now - index * 60_000;
    transcript.push(transcriptRow(new Date(timestamp).toISOString(), index % 2 ? 'gemini' : 'gpt', 10).trimEnd());
    usage.push(JSON.stringify({ t: timestamp, model: index % 2 ? 'gemini' : 'gpt', in: 10, out: 0 }));
  }
  fs.mkdirSync(join(transcriptPath, '..'), { recursive: true });
  fs.writeFileSync(transcriptPath, transcript.join('\n') + '\n');
  fs.writeFileSync(join(magpieDir, 'usage.jsonl'), usage.join('\n') + '\n');
  const ranges = ['1h', '6h', 'today', '24h', '7d'];
  const hostOptions = { sessionsDir, brainDir: '', transcriptPath, profile: 'balanced', nowMs: now };
  const globalOptions = { sessionsDir, brainDir, magpieConfigDir: magpieDir, nowMs: now, cacheTtlMs: 0 };
  for (const range of ranges) {
    readHostFreshRatio('host', { ...hostOptions, range });
    readTokenRatio({ ...globalOptions, range });
  }
  const iterations = 50;
  let hostElapsed = 0, globalElapsed = 0;
  for (let index = 0; index < iterations; index++) {
    const range = ranges[index % ranges.length];
    let started = performance.now();
    readHostFreshRatio('host', { ...hostOptions, range });
    hostElapsed += performance.now() - started;
    started = performance.now();
    readTokenRatio({ ...globalOptions, range });
    globalElapsed += performance.now() - started;
  }
  assert.ok(hostElapsed / iterations < 25, `host warm switch averaged ${(hostElapsed / iterations).toFixed(2)}ms`);
  assert.ok(globalElapsed / iterations < 25, `global warm switch averaged ${(globalElapsed / iterations).toFixed(2)}ms`);
});

test('UI renders the explicit primary view and keeps global scope primary', () => {
  const script = fs.readFileSync(new URL('../magpie_plugin/ui/app.js', import.meta.url), 'utf8');
  const renderSource = script.match(/  function renderTokenRatio\([\s\S]+?\r?\n  }/)?.[0];
  const constants = ['RATIO_RANGE_TITLES', 'RATIO_STATUS'].map((name) =>
    script.match(new RegExp(`  const ${name} = \\{[\\s\\S]+?\\r?\\n  \\};`))?.[0]);
  assert.ok(renderSource && constants.every(Boolean));
  const elements = {
    'token-ratio-card': {}, 'token-ratio-title': {}, 'token-ratio-badge': { dataset: {} },
    'token-ratio-target-tick': { style: {} }, 'token-ratio-meta': {}, 'token-ratio-rolling': {},
    'token-ratio-gpt-bar': { style: {} },
  };
  const render = runInNewContext(`${constants.join('\n')}\n${renderSource}\nrenderTokenRatio`, {
    $: id => elements[id], latestRatio: undefined, tr: (text, ...args) =>
      args.length ? text.replace(/\{(\d+)\}/g, (_, index) => args[index]) : text,
  });
  render({ range: '24h', actual_gpt_share: 90, session: null, primary: { scope: 'all_sessions',
    status: 'on_target', target_gpt_share: 50, combined_fresh: 30_000, actual_gpt_share: 48 } });
  assert.equal(elements['token-ratio-title'].textContent, '全局 · 近 24h 未缓存 Token 占比');
  assert.equal(elements['token-ratio-rolling'].hidden, true);
  render({ range: '24h', actual_gpt_share: 90, primary: { scope: 'host_conversation',
    status: 'on_target', target_gpt_share: 15, combined_fresh: 20_000, actual_gpt_share: 10 } });
  assert.equal(elements['token-ratio-title'].textContent, '当前会话未缓存 Token 占比');
  assert.equal(elements['token-ratio-rolling'].hidden, false);
});
