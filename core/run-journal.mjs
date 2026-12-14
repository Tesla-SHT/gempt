import { appendFileSync, closeSync, fstatSync, fsyncSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { codexRequestContextTokens, normalizeUsage } from './token-usage.mjs';

import { compactCommandsForPersistence } from './command-output.mjs';
import { runStoreEnabled } from './run-store.mjs';
import { atomicJson, withLockSync } from './state.mjs';

const TERMINAL_STATES = new Set(['finished', 'failed', 'interrupted', 'cancelled', 'outcome_unknown', 'stopped']);
const RUN_ID_RE = /^[a-f0-9]{32}$/;
const writeRetry = new Int32Array(new SharedArrayBuffer(4));
const receiptJournals = new Map();
const receiptIndexPath = runs => join(dirname(runs), '.fresh-cursors', 'run-receipts-v2.jsonl');

function isDurableSave(record, options) {
  if (typeof options?.flush === 'boolean') return options.flush;
  if (typeof options?.durable === 'boolean') return options.durable;
  return TERMINAL_STATES.has(record?.state);
}

function writeJson(path, record, flush) {
  for (let attempt = 0; ; attempt++) {
    try {
      atomicJson(path, record, { flush });
      return;
    } catch (error) {
      if (attempt === 4 || process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      Atomics.wait(writeRetry, 0, 0, 20);
    }
  }
}

export function classifyRatioModel(model, provider = '') {
  const name = String(model || '').trim().toLowerCase();
  const source = String(provider || '').trim().toLowerCase();
  if (name.includes('gpt') || name.startsWith('codex/') || name.startsWith('openai/') || ['codex', 'openai'].includes(source)) return 'gpt';
  if (name.includes('gemini') || ['gemini', 'google', 'vertex', 'antigravity'].includes(source)) return 'gemini';
  return name || source ? 'gpt' : 'other';
}

export function addReceipt(tokens, model, provider, raw, { defaultFamily } = /** @type {Record<string, any>} */ ({})) {
  const classified = classifyRatioModel(model, model ? '' : provider);
  const family = classified === 'other' ? defaultFamily : classified;
  if (!['gpt', 'gemini'].includes(family) || !raw) return;
  const usage = normalizeUsage(raw);
  tokens[family] += Math.max(0, (usage.input_tokens ?? 0) - (usage.cached_input_tokens ?? 0)) + (usage.output_tokens ?? 0);
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return Math.abs(ms) <= 8.64e15 ? ms : null;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function receiptTimestampMs(run, stat) {
  return parseTimestampMs(run.finished_at) ?? parseTimestampMs(run.updated_at) ??
    parseTimestampMs(run.progress?.updated_at) ?? parseTimestampMs(run.started_at) ??
    parseTimestampMs(run.created_at) ?? stat.mtimeMs;
}

const INFRA_FAILURE_RE = /(?:usage limit|quota|cooldown|rate.?limit|too many requests|\b429\b|ECONNREFUSED|ECONNRESET|ETIMEDOUT|unreachable|gateway.*offline)/i;

export function summarizeRunReceipt(run, stat) {
  const { dev, ino, size, mtimeMs, ctimeMs } = stat;
  const { host_conversation_id, parent_run_id, state, finished_at, pid, result } = run;
  const infraFailure = typeof run?.error === 'string' && INFRA_FAILURE_RE.test(run.error);
  const receipt = { dev, ino, size, mtimeMs, ctimeMs, host_conversation_id, parent_run_id, state, finished_at, pid,
    ...(infraFailure ? { infra_failure: true } : {}),
    timestamp_ms: receiptTimestampMs(run, stat), gpt: 0, gemini: 0 };
  const usage = [result?.usage, run.progress?.token_usage, run.usage].find(value => value && Object.keys(value).length);
  addReceipt(receipt, result?.served_model || result?.model || run.model, run.cli, usage, { defaultFamily: 'gpt' });
  return receipt;
}

export const CACHE_SCHEMA_VERSION = 3;
export const CACHE_LOGIC_FINGERPRINT = createHash('sha256')
  .update([classifyRatioModel, addReceipt, summarizeRunReceipt, parseTimestampMs, receiptTimestampMs].map(fn => fn.toString()).join('\n'))
  .digest('hex').slice(0, 20);
const checkpointRecord = checkpoint => ({ schema: CACHE_SCHEMA_VERSION, fingerprint: CACHE_LOGIC_FINGERPRINT, checkpoint });

function syncDirectory(path) {
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

const journalStat = path => statSync(path, { bigint: true, throwIfNoEntry: false });
const sameJournalFile = (left, right) => left?.ino === right.ino && left?.dev === right.dev;
const sameJournalVersion = (left, right) => sameJournalFile(left, right) && left.size === right.size &&
  left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

function validEvent(event) {
  if (!Array.isArray(event) || event.length !== 2 || typeof event[0] !== 'string') return false;
  const receipt = event[1];
  return receipt === null || (receipt && ['mtimeMs', 'ctimeMs', 'ino', 'dev', 'size', 'gpt', 'gemini']
    .every(key => Number.isFinite(receipt[key])));
}

export function readRunReceiptJournal(runs) {
  const path = receiptIndexPath(runs);
  const prior = receiptJournals.get(path);
  const current = journalStat(path);
  if (!current) {
    receiptJournals.delete(path);
    return null;
  }
  if (sameJournalVersion(prior?.version, current)) return { ...prior, bytesRead: 0 };
  const fd = openSync(path, 'r');
  try {
    const version = fstatSync(fd, { bigint: true });
    const append = sameJournalFile(prior?.version, version) && version.size > prior.version.size;
    const start = append ? prior.offset : 0;
    const bytes = Buffer.allocUnsafe(Number(version.size) - start);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, start + count);
      if (!read) throw new Error('Incomplete run receipt journal read');
      count += read;
    }
    const end = bytes.lastIndexOf(10) + 1;
    let entries = append ? prior.entries : new Map();
    const events = [];
    for (const line of bytes.toString('utf8', 0, end).split('\n')) {
      if (!line) continue;
      const value = JSON.parse(line);
      if (value?.checkpoint !== undefined && start === 0 && events.length === 0) {
        if (value.schema !== CACHE_SCHEMA_VERSION || value.fingerprint !== CACHE_LOGIC_FINGERPRINT ||
            !Array.isArray(value.checkpoint) || !value.checkpoint.every(validEvent)) {
          throw new SyntaxError('Stale run receipt checkpoint');
        }
        entries = new Map(value.checkpoint);
        continue;
      }
      if (!validEvent(value)) throw new SyntaxError('Invalid run receipt journal event');
      events.push(value);
    }
    for (const [id, receipt] of events) entries.set(id, receipt);
    const journal = { path, version, entries, offset: start + end, bytesRead: count };
    if (!prior && receiptJournals.size >= 8) receiptJournals.delete(receiptJournals.keys().next().value);
    receiptJournals.set(path, journal);
    return journal;
  } finally {
    closeSync(fd);
  }
}

export function runReceiptJournalCurrent(journal) {
  const current = journalStat(journal.path);
  return Boolean(current && sameJournalVersion(journal.version, current));
}

function appendReceiptGeneration(path, id, receipt, flush = false) {
  const line = '\n' + JSON.stringify([id, receipt]);
  if (receipt === null) appendFileSync(path, line + '\n', { mode: 0o600, flush: false });
  else {
    appendFileSync(path, line, { mode: 0o600 });
    appendFileSync(path, '\n', { mode: 0o600, flush: Boolean(flush) });
  }
}

// Writers of managed state.json files must all use saveRun.
// When the SQLite run index is enabled for standard 32-hex runs, runs.sqlite WAL
// is the fast source of truth: skip the global receipt-journal lock entirely and
// fsync state.json only on terminal state transitions (or explicit durable saves).
// Legacy/non-indexed runs retain the pending/clean receipt-journal protocol without
// per-tick fsync storms.
export function saveRun(file, record, options = /** @type {Record<string, any>} */ ({})) {
  const directory = dirname(file);
  compactCommandsForPersistence(record, directory);
  const durable = isDurableSave(record, options);
  const runs = dirname(directory);
  if (basename(file) !== 'state.json' || basename(runs) !== 'runs') return writeJson(file, record, durable);
  const id = basename(directory);
  if (RUN_ID_RE.test(id) && runStoreEnabled() && options?.useReceiptJournal !== true) {
    return writeJson(file, record, durable);
  }
  const path = receiptIndexPath(runs);
  const index = dirname(path);
  withLockSync(path + '.lock', () => {
    let journal;
    try { journal = readRunReceiptJournal(runs); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      writeJson(path, checkpointRecord([]), durable);
      if (durable) syncDirectory(index);
    }
    if (!journal?.entries.has(id) && statSync(file, { throwIfNoEntry: false })) return writeJson(file, record, durable);
    if (!journal || BigInt(journal.offset) < journal.version.size ||
        journal.version.size > BigInt(Math.max(262_144, journal.entries.size * 2048))) {
      const directories = journal && new Set(readdirSync(runs, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name));
      const checkpoint = journal ? [...journal.entries].filter(([name]) => directories.has(name)) : [];
      writeJson(path, checkpointRecord(checkpoint), durable);
      if (durable) {
        syncDirectory(index);
        if (!journal) syncDirectory(dirname(runs));
      }
    }
    appendReceiptGeneration(path, id, null, false);
    writeJson(file, record, durable);
    try {
      if (durable) {
        syncDirectory(directory);
        syncDirectory(runs);
      }
      const receipt = summarizeRunReceipt(record, statSync(file));
      appendReceiptGeneration(path, id, receipt, durable);
    } catch { /* The canonical receipt is already published. Leave its generation pending. */ }
  });
}

export function visitJournal(fd, size, offset, visit) {
  let position = offset;
  const chunk = Buffer.alloc(64 * 1024);
  let parts = [];
  let skipping = false;
  // GemPT writes method first. Check the short JSON prefix before allocating
  // or decoding a full diff from older, potentially large journals.
  const isDiff = (value) => /^\s*\{\s*"method"\s*:\s*"turn\/diff\/updated"/.test(value.toString('utf8', 0, 128));
  while (position < size) {
    const count = readSync(fd, chunk, 0, Math.min(chunk.length, size - position), position);
    if (!count) break;
    let start = 0;
    for (let end = chunk.indexOf(10, start); end >= 0 && end < count; end = chunk.indexOf(10, start)) {
      const last = chunk.subarray(start, end);
      if (!skipping && (parts.length || !isDiff(last))) {
        try {
          const raw = JSON.parse((parts.length ? Buffer.concat([...parts, last]) : last).toString('utf8'));
          if (raw && raw.method !== 'turn/diff/updated') visit(raw);
        } catch { /* Incomplete or invalid JSON. */ }
      }
      offset = position + end + 1;
      start = end + 1;
      parts = [];
      skipping = false;
    }
    if (start < count && !skipping) {
      const tail = chunk.subarray(start, count);
      skipping = !parts.length && isDiff(tail);
      if (!skipping) parts.push(Buffer.from(tail));
    }
    position += count;
  }
  return offset;
}

export function turnEvidence(file, threadId, turnId) {
  const messages = new Map();
  let terminal;
  let usage;
  let contextTokens;
  let fd;
  try {
    fd = openSync(file, 'r');
    visitJournal(fd, fstatSync(fd).size, 0, ({ method, params, runUsage }) => {
      if ((threadId && params?.threadId !== threadId) || (params?.turnId ?? params?.turn?.id) !== turnId) return;
      if (method === 'turn/completed' && params.turn?.id === turnId) terminal = params.turn;
      if (method === 'thread/tokenUsage/updated') {
        const last = params?.tokenUsage?.last;
        const lastUsage = normalizeUsage(last || {});
        contextTokens = codexRequestContextTokens(lastUsage);
        const tokens = runUsage || (last ? lastUsage : normalizeUsage(params?.tokenUsage?.total || {}));
        if (Object.keys(tokens).length) usage = tokens;
      }
      if (method === 'item/completed' && params.item?.type === 'agentMessage') {
        messages.set(params.item.id, params.item.text);
      } else if (method === 'item/agentMessage/delta') {
        messages.set(params.itemId, (messages.get(params.itemId) || '') + params.delta);
      }
    });
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return { terminal, text: [...messages.values()].filter(Boolean).join('\n\n'), usage, contextTokens };
}
