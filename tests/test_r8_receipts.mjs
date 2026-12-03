import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { readHostFreshRatio, readRunReceiptSnapshot } from '../core/host-fresh.mjs';
import { saveRun } from '../core/run-journal.mjs';

const journalUrl = new URL('../core/run-journal.mjs', import.meta.url).href;
const freshUrl = new URL('../core/host-fresh.mjs', import.meta.url).href;
const run = (input, state = 'finished') => ({ host_conversation_id: 'host', model: 'gpt', state,
  result: { usage: { input_tokens: input, cached_input_tokens: 2, output_tokens: 3 }, text: 'answer'.repeat(10_000) } });

function fixture(t) {
  const sessions = fs.mkdtempSync(join(tmpdir(), 'gempt-r8-receipts-'));
  t.after(() => fs.rmSync(sessions, { recursive: true, force: true }));
  const runs = join(sessions, 'runs');
  const index = join(sessions, '.fresh-cursors', 'run-receipts-v1.jsonl');
  const file = id => join(runs, id, 'state.json');
  const direct = (id, record) => {
    fs.mkdirSync(dirname(file(id)), { recursive: true });
    fs.writeFileSync(file(id), JSON.stringify(record));
  };
  const snapshot = options => readRunReceiptSnapshot(sessions, options);
  const ratio = runSnapshot => readHostFreshRatio('host', { sessionsDir: sessions, brainDir: '', runSnapshot }).gpt_fresh_tokens;
  return { sessions, runs, index, file, direct, snapshot, ratio };
}

function observeChild(f) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    'import { readRunReceiptSnapshot } from ' + JSON.stringify(freshUrl) + ';' +
    'console.log(JSON.stringify(readRunReceiptSnapshot(process.argv[1])));', f.sessions], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('a shared snapshot uses incremental managed generations and validates legacy overwrites', t => {
  const f = fixture(t);
  const managed = f.file('managed');
  f.direct('legacy', run(8, 'running'));
  saveRun(managed, run(20, 'running'));
  const initial = f.snapshot();
  assert.deepEqual(initial.counts, { managed: 1, legacy: 1, pending: 0 });
  assert.equal(f.ratio(initial), 30);
  const clean = f.snapshot();
  assert.equal(clean.diagnostics.stateStats, 1);
  assert.equal(clean.diagnostics.stateReads, 0);
  assert.equal(clean.diagnostics.journalBytes, 0);
  const cold = observeChild(f);
  assert.deepEqual(cold.counts, clean.counts);
  assert.equal(cold.diagnostics.stateStats, process.platform === 'win32' ? 2 : 1);
  assert.equal(cold.diagnostics.stateReads, 1);
  assert.ok(cold.diagnostics.journalBytes < 2000);

  const originalInode = fs.statSync(f.file('legacy')).ino;
  f.direct('legacy', run(90));
  assert.equal(fs.statSync(f.file('legacy')).ino, originalInode);
  saveRun(managed, run(40));
  const updated = f.snapshot();
  assert.equal(updated.diagnostics.stateReads, 1);
  assert.ok(updated.diagnostics.journalBytes > 0 && updated.diagnostics.journalBytes < 1000);
  assert.equal(f.ratio(updated), 132);
  assert.equal(f.ratio(initial), 30);

  saveRun(f.file('legacy'), run(80));
  assert.deepEqual(f.snapshot().counts, updated.counts);
  f.direct('legacy', run(60));
  assert.equal(f.ratio(), 102);
  assert.equal(fs.readdirSync(f.runs).length, 2);
});

test('a stable legacy snapshot skips absent journal probes and discovers a new managed receipt', t => {
  const f = fixture(t);
  const file = f.file('new-run');
  fs.mkdirSync(dirname(file), { recursive: true });
  let probes = 0;
  const stat = fs.statSync;
  const patched = t.mock.method(fs, 'statSync', (path, ...args) => {
    if (path === f.index) probes++;
    return stat(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(f.ratio(f.snapshot()), 0);
    assert.equal(f.ratio(f.snapshot()), 0);
    assert.equal(probes, 1);
    saveRun(file, run(42));
    assert.equal(f.ratio(f.snapshot()), 43);
    assert.equal(f.snapshot().counts.managed, 1);
  } finally {
    patched.mock.restore();
    syncBuiltinESMExports();
  }
});

test('directory replacement forces managed candidates to revalidate and restores portable tie order', t => {
  const f = fixture(t);
  saveRun(f.file('reused'), run(20));
  assert.equal(f.ratio(f.snapshot()), 21);
  fs.rmSync(dirname(f.file('reused')), { recursive: true });
  f.direct('reused', run(32, 'failed'));
  for (let index = 0; index < 10; index++) f.direct('legacy-' + index, run(index + 2));
  const tie = 1_600_000_000;
  for (const name of fs.readdirSync(f.runs)) fs.utimesSync(f.file(name), tie, tie);
  const snapshot = f.snapshot();
  assert.equal(snapshot.counts.managed, 0);
  assert.equal(snapshot.counts.legacy, 11);
  assert.equal(snapshot.receipts.find(row => row.id === 'run/reused').gpt, 33);
  assert.deepEqual(snapshot.latest.map(row => row.id), fs.readdirSync(f.runs).slice(0, 10).map(name => 'run/' + name));
  assert.deepEqual(observeChild(f).counts, snapshot.counts);
});

test('one observation retains strict file errors and tolerant receipt totals', t => {
  const f = fixture(t);
  f.direct('intact', run(20));
  f.direct('error', run(40));
  f.direct('invalid', run(50));
  fs.writeFileSync(f.file('invalid'), '{');
  const denied = Object.assign(new Error('receipt metadata denied'), { code: 'EACCES' });
  const original = fs.statSync;
  const patched = t.mock.method(fs, 'statSync', (path, ...args) => {
    if (path === f.file('error')) throw denied;
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const snapshot = f.snapshot();
    assert.equal(snapshot.strictError, denied);
    assert.equal(snapshot.receipts.length, 2);
    assert.equal(snapshot.latest.find(row => row.id === 'run/invalid').invalid, true);
    assert.equal(f.ratio(snapshot), 21);
    assert.throws(() => f.snapshot({ strict: true }), error => error === denied);
  } finally {
    patched.mock.restore();
    syncBuiltinESMExports();
  }
});

test('failed clean publication leaves the acknowledged canonical write readable as pending', t => {
  const f = fixture(t);
  const file = f.file('run');
  saveRun(file, run(21));
  f.snapshot();
  const original = fs.appendFileSync;
  const patched = t.mock.method(fs, 'appendFileSync', (path, value, ...args) => {
    if (path === f.index && value.trim() && JSON.parse(value)[1] !== null) {
      original(path, value, ...args);
      throw Object.assign(new Error('failed publishing clean'), { code: 'ENOSPC' });
    }
    return original(path, value, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.doesNotThrow(() => saveRun(file, run(54, 'failed')));
  } finally {
    patched.mock.restore();
    syncBuiltinESMExports();
  }
  const pending = f.snapshot();
  assert.deepEqual(pending.counts, { managed: 0, legacy: 1, pending: 1 });
  assert.equal(pending.receipts[0].state, 'failed');
  assert.equal(f.ratio(pending), 55);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).result.usage.input_tokens, 54);
  saveRun(file, run(76));
  const recovered = f.snapshot();
  assert.deepEqual(recovered.counts, { managed: 1, legacy: 0, pending: 0 });
  assert.equal(f.ratio(recovered), 77);
});

function writer(t, file, record, beforeClean = '') {
  const childSource = 'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";' +
    'import { saveRun } from ' + JSON.stringify(journalUrl) + ';' +
    'const [file, record] = process.argv.slice(1);' + beforeClean +
    'saveRun(file, JSON.parse(record));';
  const processHandle = spawn(process.execPath, ['--input-type=module', '-e', childSource, file,
    JSON.stringify({ ...record, result: { ...record.result, text: '' } })],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const done = once(processHandle, 'exit');
  let error = '';
  processHandle.stderr.on('data', chunk => { error += chunk; });
  t.after(() => processHandle.kill());
  return { processHandle, done: done.then(([code, signal]) => [code, signal, error]) };
}

test('overlapping writers serialize dirty and clean publications for the same run', { timeout: 10_000 }, async t => {
  const f = fixture(t);
  const file = f.file('same');
  saveRun(file, run(20));
  const marker = join(f.sessions, 'continue-first-writer');
  const secondMarker = join(f.sessions, 'continue-second-writer');
  const latch = path => 'const target = ' + JSON.stringify(path) + ';' +
    'const append = fs.appendFileSync; const wait = new Int32Array(new SharedArrayBuffer(4));' +
    'fs.appendFileSync = (path, data, ...args) => {' +
    'if (data.trim() && JSON.parse(data)[1] !== null) {' +
    'fs.writeSync(1, ' + JSON.stringify('pending\n') + '); const until = Date.now() + 4000;' +
    'while (!fs.existsSync(target) && Date.now() < until) Atomics.wait(wait, 0, 0, 5); }' +
    'return append(path, data, ...args); }; syncBuiltinESMExports();';
  const first = writer(t, file, run(33), latch(marker));
  const awaitMessage = writer => Promise.race([once(writer.processHandle.stdout, 'data'),
    writer.done.then(result => assert.fail('writer exited before signaling: ' + JSON.stringify(result)))]);
  await awaitMessage(first);
  const second = writer(t, file, run(55, 'failed'), 'fs.writeSync(1, ' + JSON.stringify('starting\n') + ');' + latch(secondMarker));
  const messages = [];
  second.processHandle.stdout.on('data', bytes => messages.push(bytes.toString().trim()));
  await awaitMessage(second);
  const early = f.snapshot();
  assert.deepEqual(messages, ['starting']);
  assert.equal(early.counts.pending, 1);
  assert.equal(f.ratio(early), 34);
  const next = awaitMessage(second);
  fs.writeFileSync(marker, 'continue');
  await next;
  const interleaved = f.snapshot();
  assert.equal(interleaved.counts.pending, 1);
  assert.equal(f.ratio(interleaved), 56);
  fs.writeFileSync(secondMarker, 'continue');
  assert.deepEqual(await first.done, [0, null, '']);
  assert.deepEqual(await second.done, [0, null, '']);
  const final = f.snapshot();
  assert.equal(final.counts.managed, 1);
  assert.equal(final.receipts[0].state, 'failed');
  assert.equal(f.ratio(final), 56);
});
