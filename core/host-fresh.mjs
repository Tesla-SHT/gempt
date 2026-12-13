import { promises as fs, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { hash as digest } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { WORKLOAD } from './assets.mjs';
import { DEFAULT_WORK_SPLIT, hookStatePath, normalizeWorkSplit, readJsonSafe, resolveSessionsDir } from './config.mjs';
import { addReceipt, CACHE_LOGIC_FINGERPRINT, CACHE_SCHEMA_VERSION, readRunReceiptJournal, runReceiptJournalCurrent, summarizeRunReceipt } from './run-journal.mjs';
import { indexedRunEntriesCurrent, listIndexedRunEntries, resolveRunDbPath, runStoreEnabled, syncRunIndexWithDisk } from './run-store.mjs';
import { atomicJson, isValidSessionId } from './state.mjs';

export { classifyRatioModel, CACHE_LOGIC_FINGERPRINT, CACHE_SCHEMA_VERSION } from './run-journal.mjs';

export function freshShares(gpt, gemini) {
  const combined = gpt + gemini;
  const share = combined ? Math.round(gpt / combined * 1000) / 10 : null;
  return {
    metric: 'uncached_fresh_in_plus_out', combined_fresh: combined,
    gpt_fresh_tokens: gpt, gemini_fresh_tokens: gemini,
    actual_gpt_share: share, actual_gpt_fresh_share: share,
    actual_gemini_share: share === null ? null : Math.round((100 - share) * 10) / 10,
  };
}

export function freshTarget(profile, { combined_fresh: total, gpt_fresh_tokens: gpt }) {
  const mode = normalizeWorkSplit(profile) ?? DEFAULT_WORK_SPLIT;
  const { target_gpt_share, target_band } = WORKLOAD.profiles[mode];
  const [low, high] = target_band;
  const status = mode === 'gemini' ? 'off' : !total ? 'no_data' : total < 20_000 ? 'warming_up'
    : gpt * 100 < low * total ? 'under_target' : gpt * 100 > high * total ? 'over_target' : 'on_target';
  return { profile: mode, target_gpt_share, target_band: [...target_band], status };
}

function entries(path) {
  try { return readdirSync(path, { withFileTypes: true }); } catch { return []; }
}

async function entriesAsync(path) {
  try { return await fs.readdir(path, { withFileTypes: true }); } catch { return []; }
}

function addLines(tokens, data) {
  for (const line of data.split('\n')) {
    if (!line.includes('PLANNER_RESPONSE')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.type === 'PLANNER_RESPONSE') addReceipt(tokens, row.model, 'antigravity', {
      input_tokens: row.input_tokens, output_tokens: row.output_tokens, cache_read_tokens: row.cache_read_tokens,
    });
  }
}

const boundaryBytes = 256;

function hash(bytes) {
  return digest('sha256', bytes);
}

const RANGE_HOURS = { '1h': 1, '6h': 6, '24h': 24, '7d': 168 };
const HOUR_MS = 3_600_000;

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return Math.abs(ms) <= 8.64e15 ? ms : null;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

export function hostFreshSinceMs({ sinceMs, range, nowMs } = /** @type {Record<string, any>} */ ({})) {
  if (Number.isFinite(sinceMs)) return sinceMs;
  if (!RANGE_HOURS[range] && range !== 'today') return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (range === 'today') return new Date(now).setHours(0, 0, 0, 0);
  return now - RANGE_HOURS[range] * HOUR_MS;
}

function inWindow(timestamp, sinceMs, nowMs) {
  return Number.isFinite(timestamp) && timestamp >= sinceMs && (!Number.isFinite(nowMs) || timestamp <= nowMs);
}

function fileSignature(stat) {
  return [stat.dev, stat.ino, stat.mtimeMs, stat.size, stat.ctimeMs].join(':');
}

const transcriptSummaries = new Map();
const sessionReceiptSummaries = new Map();

function cachedSummary(cache, key, signature, parse, limit = 64) {
  const saved = cache.get(key);
  if (saved?.signature === signature) {
    cache.delete(key);
    cache.set(key, saved);
    return saved.value;
  }
  const value = parse();
  if (value !== null) {
    cache.delete(key);
    if (cache.size >= limit) cache.delete(cache.keys().next().value);
    cache.set(key, { signature, value });
  }
  return value;
}

async function cachedSummaryAsync(cache, key, signature, parse, limit = 64) {
  const saved = cache.get(key);
  if (saved?.signature === signature) {
    cache.delete(key);
    cache.set(key, saved);
    return saved.value;
  }
  const value = await parse();
  if (value !== null) {
    cache.delete(key);
    if (cache.size >= limit) cache.delete(cache.keys().next().value);
    cache.set(key, { signature, value });
  }
  return value;
}

const HOST_CACHE_LOGIC_FINGERPRINT = digest('sha256', [CACHE_LOGIC_FINGERPRINT, parseTimestampMs.toString(),
  hostFreshSinceMs.toString(), parseTranscriptSummary.toString(), consultSummary.toString()].join('\n'))
  .slice(0, 20);

function cacheRecord(data) {
  return { schema: CACHE_SCHEMA_VERSION, fingerprint: HOST_CACHE_LOGIC_FINGERPRINT, data };
}

function readCache(path) {
  const value = readJsonSafe(path);
  return value?.schema === CACHE_SCHEMA_VERSION && value.fingerprint === HOST_CACHE_LOGIC_FINGERPRINT ? value.data : null;
}

async function readCacheAsync(path) {
  try {
    const value = JSON.parse(await fs.readFile(path, 'utf8'));
    return value?.schema === CACHE_SCHEMA_VERSION && value.fingerprint === HOST_CACHE_LOGIC_FINGERPRINT ? value.data : null;
  } catch {
    return null;
  }
}

async function readJsonAsync(path) {
  try { return JSON.parse(await fs.readFile(path, 'utf8')); } catch { return null; }
}

function readRange(fd, start, length) {
  const data = Buffer.allocUnsafe(length);
  let count = 0;
  while (count < length) {
    const got = readSync(fd, data, count, length - count, start + count);
    if (!got) break;
    count += got;
  }
  return data.subarray(0, count);
}

function cachedBoundary(fd, previous, path, stat) {
  if (previous?.path !== path || stat.dev !== previous.dev || stat.ino !== previous.ino ||
    !Number.isFinite(previous.gpt) || !Number.isFinite(previous.gemini) ||
    !Number.isSafeInteger(previous.size) || !Number.isSafeInteger(previous.offset) ||
    previous.offset < 0 || previous.offset > previous.size ||
    stat.size < previous.size || (stat.size === previous.size &&
      (stat.ctimeMs !== previous.ctimeMs || stat.mtimeMs !== previous.mtimeMs))) return null;
  const length = Math.min(boundaryBytes, previous.offset);
  const head = readRange(fd, 0, length);
  const tail = previous.offset === length ? head : readRange(fd, previous.offset - length, length);
  if (head.length !== length || tail.length !== length ||
    hash(head) !== previous.head_hash || hash(tail) !== previous.tail_hash) return null;
  return { head, tail };
}

function validTranscriptPath(path, host) {
  if (!path || typeof path !== 'string') return false;
  const parent = dirname(dirname(path));
  return !(basename(parent) === '.system_generated' && basename(dirname(parent)) !== host);
}

function parseTranscriptSummary(text) {
  const total = { gpt: 0, gemini: 0 };
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.includes('PLANNER_RESPONSE')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.type !== 'PLANNER_RESPONSE') continue;
    const receipt = { gpt: 0, gemini: 0 };
    addReceipt(receipt, row.model, 'antigravity', {
      input_tokens: row.input_tokens, output_tokens: row.output_tokens, cache_read_tokens: row.cache_read_tokens,
    });
    total.gpt += receipt.gpt;
    total.gemini += receipt.gemini;
    rows.push([parseTimestampMs(row.created_at ?? row.timestamp ?? row.ts ?? row.t), receipt.gpt, receipt.gemini]);
  }
  return { total, rows };
}

function transcriptCursor(path, stat, text, total) {
  const bytes = Buffer.from(text);
  return { path, dev: stat.dev, ino: stat.ino, size: stat.size, ctimeMs: stat.ctimeMs, mtimeMs: stat.mtimeMs,
    offset: stat.size, head_hash: hash(bytes.subarray(0, boundaryBytes)), tail_hash: hash(bytes.subarray(-boundaryBytes)), ...total };
}

function readTranscriptSummary(path, stat) {
  return cachedSummary(transcriptSummaries, path, fileSignature(stat), () => {
    try {
      const text = readFileSync(path, 'utf8');
      const summary = parseTranscriptSummary(text);
      return { summary, cursor: transcriptCursor(path, stat, text, summary.total) };
    } catch {
      return null;
    }
  });
}

function addWindowedTranscript(tokens, path, host, sinceMs, nowMs) {
  if (!validTranscriptPath(path, host)) return;
  let stat;
  try { stat = statSync(path); } catch { return; }
  const parsed = readTranscriptSummary(path, stat);
  if (!parsed) return;
  for (const [timestamp, gpt, gemini] of parsed.summary.rows) {
    const rowTime = timestamp ?? Math.min(stat.mtimeMs, nowMs ?? stat.mtimeMs);
    if (!inWindow(rowTime, sinceMs, nowMs)) continue;
    tokens.gpt += gpt;
    tokens.gemini += gemini;
  }
  return parsed.cursor;
}

function addTranscript(tokens, path, host, previous) {
  if (!validTranscriptPath(path, host)) return;
  let fd;
  try {
    fd = openSync(path, 'r');
    const stat = fstatSync(fd);
    const { dev, ino, size, ctimeMs, mtimeMs } = stat;
    const boundary = cachedBoundary(fd, previous, path, stat);
    const sum = { gpt: boundary ? previous.gpt : 0, gemini: boundary ? previous.gemini : 0 };
    const start = boundary ? previous.offset : 0;
    if (boundary && size === start) {
      tokens.gpt += sum.gpt;
      tokens.gemini += sum.gemini;
      return previous;
    }
    const data = readRange(fd, start, size - start);
    const end = data.lastIndexOf(10) + 1;
    const prefix = data.subarray(0, end);
    addLines(sum, prefix.toString('utf8'));
    let head_hash = previous?.head_hash;
    if (!boundary || start < boundaryBytes) {
      const first = prefix.subarray(0, boundaryBytes - start);
      head_hash = hash(boundary ? Buffer.concat([boundary.head, first]) : first);
    }
    let last = prefix.subarray(-boundaryBytes);
    if (boundary && end < boundaryBytes) last = Buffer.concat([boundary.tail, last]).subarray(-boundaryBytes);
    const tail_hash = hash(last);
    const cursor = { path, dev, ino, size, ctimeMs, mtimeMs, offset: start + end, head_hash, tail_hash, ...sum };
    addLines(sum, data.toString('utf8', end));
    tokens.gpt += sum.gpt;
    tokens.gemini += sum.gemini;
    return cursor;
  } catch { return; } finally { if (fd !== undefined) closeSync(fd); }
}

async function readRangeAsync(handle, start, length) {
  const data = Buffer.allocUnsafe(length);
  let count = 0;
  while (count < length) {
    const { bytesRead } = await handle.read(data, count, length - count, start + count);
    if (!bytesRead) break;
    count += bytesRead;
  }
  return data.subarray(0, count);
}

async function cachedBoundaryAsync(handle, previous, path, stat) {
  if (previous?.path !== path || stat.dev !== previous.dev || stat.ino !== previous.ino ||
      !Number.isFinite(previous.gpt) || !Number.isFinite(previous.gemini) ||
      !Number.isSafeInteger(previous.size) || !Number.isSafeInteger(previous.offset) ||
      previous.offset < 0 || previous.offset > previous.size ||
      stat.size < previous.size || (stat.size === previous.size &&
        (stat.ctimeMs !== previous.ctimeMs || stat.mtimeMs !== previous.mtimeMs))) return null;
  const length = Math.min(boundaryBytes, previous.offset);
  const head = await readRangeAsync(handle, 0, length);
  const tail = previous.offset === length ? head : await readRangeAsync(handle, previous.offset - length, length);
  if (head.length !== length || tail.length !== length ||
      hash(head) !== previous.head_hash || hash(tail) !== previous.tail_hash) return null;
  return { head, tail };
}

async function readTranscriptSummaryAsync(path, stat) {
  const signature = fileSignature(stat);
  const saved = transcriptSummaries.get(path);
  if (saved?.signature === signature) {
    transcriptSummaries.delete(path);
    transcriptSummaries.set(path, saved);
    return saved.value;
  }
  try {
    const text = await fs.readFile(path, 'utf8');
    const summary = parseTranscriptSummary(text);
    const value = { summary, cursor: transcriptCursor(path, stat, text, summary.total) };
    transcriptSummaries.delete(path);
    if (transcriptSummaries.size >= 64) transcriptSummaries.delete(transcriptSummaries.keys().next().value);
    transcriptSummaries.set(path, { signature, value });
    return value;
  } catch {
    return null;
  }
}

async function addWindowedTranscriptAsync(tokens, path, host, sinceMs, nowMs) {
  if (!validTranscriptPath(path, host)) return;
  let stat;
  try { stat = await fs.stat(path); } catch { return; }
  const parsed = await readTranscriptSummaryAsync(path, stat);
  if (!parsed) return;
  for (const [timestamp, gpt, gemini] of parsed.summary.rows) {
    const rowTime = timestamp ?? Math.min(stat.mtimeMs, nowMs ?? stat.mtimeMs);
    if (!inWindow(rowTime, sinceMs, nowMs)) continue;
    tokens.gpt += gpt;
    tokens.gemini += gemini;
  }
  return parsed.cursor;
}

async function addTranscriptAsync(tokens, path, host, previous) {
  if (!validTranscriptPath(path, host)) return;
  let handle;
  try {
    handle = await fs.open(path, 'r');
    const stat = await handle.stat();
    const { dev, ino, size, ctimeMs, mtimeMs } = stat;
    const boundary = await cachedBoundaryAsync(handle, previous, path, stat);
    const sum = { gpt: boundary ? previous.gpt : 0, gemini: boundary ? previous.gemini : 0 };
    const start = boundary ? previous.offset : 0;
    if (boundary && size === start) {
      tokens.gpt += sum.gpt;
      tokens.gemini += sum.gemini;
      return previous;
    }
    const data = await readRangeAsync(handle, start, size - start);
    const end = data.lastIndexOf(10) + 1;
    const prefix = data.subarray(0, end);
    addLines(sum, prefix.toString('utf8'));
    let head_hash = previous?.head_hash;
    if (!boundary || start < boundaryBytes) {
      const first = prefix.subarray(0, boundaryBytes - start);
      head_hash = hash(boundary ? Buffer.concat([boundary.head, first]) : first);
    }
    let last = prefix.subarray(-boundaryBytes);
    if (boundary && end < boundaryBytes) last = Buffer.concat([boundary.tail, last]).subarray(-boundaryBytes);
    const tail_hash = hash(last);
    const cursor = { path, dev, ino, size, ctimeMs, mtimeMs, offset: start + end, head_hash, tail_hash, ...sum };
    addLines(sum, data.toString('utf8', end));
    tokens.gpt += sum.gpt;
    tokens.gemini += sum.gemini;
    return cursor;
  } catch { return; } finally { await handle?.close(); }
}

function consultSummary(session, host, fallbackTimestamp) {
  const turns = { ...session.turn_details };
  for (const [index, entry] of (Array.isArray(session.turns) ? session.turns : []).entries()) {
    if (entry && !entry.role && entry.usage) turns[index + 1] = { ...entry, ...turns[index + 1] };
  }
  const receipts = Object.values(turns).filter(Boolean);
  const sessionHost = receipts.every(turn => !Object.hasOwn(turn, 'host_conversation_id') || turn.host_conversation_id === session.host_conversation_id)
    ? session.host_conversation_id : null;
  const total = { gpt: 0, gemini: 0 };
  const rows = [];
  const sessionTimestamp = parseTimestampMs(session.updated_at) ?? parseTimestampMs(session.created_at) ?? fallbackTimestamp;
  for (const turn of receipts) {
    if ((Object.hasOwn(turn, 'host_conversation_id') ? turn.host_conversation_id : sessionHost) !== host) continue;
    const receipt = { gpt: 0, gemini: 0 };
    addReceipt(receipt, turn.served_model || turn.model || turn.sent_model || session.model, '', turn.usage, { defaultFamily: 'gpt' });
    total.gpt += receipt.gpt;
    total.gemini += receipt.gemini;
    const timestamp = parseTimestampMs(turn.finished_at) ?? parseTimestampMs(turn.updated_at) ??
      parseTimestampMs(turn.created_at) ?? parseTimestampMs(turn.timestamp) ?? parseTimestampMs(turn.ts) ??
      parseTimestampMs(turn.t) ?? sessionTimestamp;
    rows.push([timestamp, receipt.gpt, receipt.gemini]);
  }
  return { total, rows };
}

function addConsult(tokens, session, host) {
  const { total } = consultSummary(session, host);
  tokens.gpt += total.gpt;
  tokens.gemini += total.gemini;
}

function sameFile(prior, stat) {
  return prior && prior.ino === stat.ino && prior.dev === stat.dev && prior.size === stat.size &&
    prior.mtimeMs === stat.mtimeMs && prior.ctimeMs === stat.ctimeMs;
}

function isTerminalRun(receipt) {
  return ['finished', 'failed', 'interrupted', 'outcome_unknown', 'stopped'].includes(receipt?.state);
}

let lastHost, lastHostAsync, lastLegacyReceipts;
const validatedWindowsReceipts = new WeakSet();
const snapshotRows = new WeakMap();
const lastCursorPrune = new Map();
const RUN_ID_RE = /^[a-f0-9]{32}$/;
const FRESH_CURSOR_DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000;
const FRESH_CURSOR_PRUNE_INTERVAL_MS = 3_600_000;
const receiptVersion = receipt => [receipt.dev, receipt.ino, receipt.size, receipt.mtimeMs, receipt.ctimeMs].join(':');

function isLiveLockFile(path) {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    const match = /^([1-9]\d*):\d+$/.exec(raw);
    if (!match) return false;
    const pid = Number(match[1]);
    if (pid > 0x7fffffff) return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function pruneFreshCursors(sessionsDir, {
  maxAgeMs = FRESH_CURSOR_DEFAULT_TTL_MS,
  nowMs = Date.now(),
  dryRun = false,
  keepPaths = new Set(),
} = /** @type {Record<string, any>} */ ({})) {
  const resolved = resolveSessionsDir(sessionsDir);
  const dir = join(resolved, '.fresh-cursors');
  const result = { dir, scanned: 0, removed: 0, freed_bytes: 0, dry_run: Boolean(dryRun) };
  let dirEntries;
  try { dirEntries = readdirSync(dir, { withFileTypes: true }); } catch { return result; }
  const ttl = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : FRESH_CURSOR_DEFAULT_TTL_MS;
  for (const entry of dirEntries) {
    if (!entry.isFile()) continue;
    const fullPath = join(dir, entry.name);
    result.scanned++;
    if (keepPaths.has(fullPath)) continue;
    const stat = statSync(fullPath, { throwIfNoEntry: false });
    if (!stat) continue;
    if (nowMs - stat.mtimeMs <= ttl) continue;
    if (entry.name.endsWith('.lock') && isLiveLockFile(fullPath)) continue;
    result.removed++;
    result.freed_bytes += stat.size;
    if (!dryRun) {
      try { unlinkSync(fullPath); } catch { /* ignore concurrent removal */ }
    }
  }
  return result;
}

function maybePruneFreshCursors(cacheFilePath) {
  try {
    const cursorDir = dirname(cacheFilePath);
    if (basename(cursorDir) !== '.fresh-cursors') return;
    const sessionsDir = dirname(cursorDir);
    const now = Date.now();
    const last = lastCursorPrune.get(sessionsDir) || 0;
    if (now - last < FRESH_CURSOR_PRUNE_INTERVAL_MS) return;
    if (lastCursorPrune.size >= 32) lastCursorPrune.delete(lastCursorPrune.keys().next().value);
    lastCursorPrune.set(sessionsDir, now);
    pruneFreshCursors(sessionsDir, { nowMs: now, keepPaths: new Set([cacheFilePath]) });
  } catch { /* Non-fatal background cache maintenance. */ }
}

function saveCache(path, data) {
  try {
    atomicJson(path, cacheRecord(data));
    maybePruneFreshCursors(path);
  } catch { /* A read-only session can still use the in-memory cache. */ }
}

function snapshotRow(id, source, receipt) {
  let row = snapshotRows.get(receipt);
  if (row?.id !== id || row.source !== source) {
    row = Object.freeze({ id, source, ...receipt });
    snapshotRows.set(receipt, row);
  }
  return row;
}

function addLatest(latest, receipt) {
  if (latest.length === 10 && receipt.mtimeMs <= latest[9].mtimeMs) return;
  const index = latest.findIndex(item => item.mtimeMs < receipt.mtimeMs);
  latest.splice(index < 0 ? latest.length : index, 0, receipt);
  if (latest.length > 10) latest.pop();
}

function hasIndexableRuns(sessions) {
  if (existsSync(resolveRunDbPath(sessions))) return true;
  const runs = join(sessions, 'runs');
  let dirEntries;
  try { dirEntries = readdirSync(runs, { withFileTypes: true }); } catch { return false; }
  return dirEntries.some((entry) => entry.isDirectory() && RUN_ID_RE.test(entry.name));
}

function indexedReceiptSnapshot(sessions) {
  if (!runStoreEnabled() || !hasIndexableRuns(sessions)) return null;
  let entries;
  try { entries = listIndexedRunEntries({ sessionsDir: sessions, includeState: true }); } catch { return null; }
  if (!entries) return null;
  if (!entries.length || !indexedRunEntriesCurrent(sessions, entries)) {
    try {
      if (syncRunIndexWithDisk(sessions, { checkExisting: true })) {
        entries = listIndexedRunEntries({ sessionsDir: sessions, includeState: true });
      }
    } catch {
      return null;
    }
  }
  if (!entries?.length || !indexedRunEntriesCurrent(sessions, entries)) return null;
  const receipts = [], latest = [];
  const counts = { managed: entries.length, legacy: 0, pending: 0 };
  const diagnostics = { stateStats: entries.length, stateReads: 0, journalBytes: 0, journalFallback: false };
  for (const entry of entries) {
    let receipt;
    try { receipt = summarizeRunReceipt(entry.record, entry.stat); } catch { continue; }
    const row = snapshotRow('run/' + entry.id, 'managed', receipt);
    addLatest(latest, row);
    receipts.push(row);
  }
  return { receipts, latest, counts, diagnostics, strictError: null };
}

export async function readRunReceiptSnapshotAsync(sessions, { strict = false } = /** @type {Record<string, any>} */ ({})) {
  const indexed = indexedReceiptSnapshot(sessions);
  if (indexed) return indexed;
  const runs = join(sessions, 'runs');
  const diagnostics = { stateStats: 0, stateReads: 0, journalBytes: 0, journalFallback: true };
  let directories;
  try { directories = await fs.readdir(runs, { withFileTypes: true }); } catch (strictError) {
    if (strict) throw strictError;
    return { receipts: [], latest: [], counts: { managed: 0, legacy: 0, pending: 0 }, diagnostics, strictError };
  }
  const receipts = [], latest = [];
  const counts = { managed: 0, legacy: 0, pending: 0 };
  let strictError = null;
  for (const entry of directories) {
    if (!entry.isDirectory()) continue;
    const path = join(runs, entry.name, 'state.json');
    let stat;
    diagnostics.stateStats++;
    try { stat = await fs.stat(path); } catch (error) { strictError ??= error; continue; }
    diagnostics.stateReads++;
    let run;
    try { run = JSON.parse(await fs.readFile(path, 'utf8')); } catch { continue; }
    let receipt;
    try { receipt = summarizeRunReceipt(run, stat); } catch { continue; }
    counts.legacy++;
    const row = snapshotRow('run/' + entry.name, 'legacy', receipt);
    addLatest(latest, row);
    receipts.push(row);
  }
  return { receipts, latest, counts, diagnostics, strictError };
}

export async function withRunReceiptsAsync(sessions, visit, options) {
  const { receipts } = await readRunReceiptSnapshotAsync(sessions, options);
  return visit(receipts.map(receipt => ({ id: receipt.id, path: join(sessions, 'runs', receipt.id.slice(4), 'state.json'), stat: receipt,
    receipt: receipt.invalid ? null : receipt })), file => file.receipt);
}

function directoryVersion(path) {
  const { dev, ino, nlink, ctimeNs, mtimeNs } = statSync(path, { bigint: true });
  return [dev, ino, nlink, ctimeNs, mtimeNs].join(':');
}

function listRunDirectories(runs, previous) {
  const root = directoryVersion(runs);
  return previous?.root === root ? previous : { root, entries: readdirSync(runs, { withFileTypes: true }) };
}

function receiptSnapshot(runs, entries, journal, prior, diagnostics, root, validation) {
  const changedRoot = root !== validation?.root;
  const rejected = (!changedRoot && validation?.rejected) || new Map();
  const receipts = [], latest = [], files = Object.create(null);
  const counts = { managed: 0, legacy: 0, pending: 0 };
  let strictError = null, changed = false, receiptChanged = false, terminal = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = 'run/' + entry.name;
    const path = runs + sep + entry.name + sep + 'state.json';
    const managed = journal?.entries.get(entry.name);
    const cached = prior.files[id];
    let stat, receipt = managed, source = 'managed';
    if (!receipt || changedRoot || (rejected.has(id) && rejected.get(id) === receiptVersion(receipt)) ||
        (process.platform === 'win32' && !validatedWindowsReceipts.has(receipt))) {
      diagnostics.stateStats++;
      try { stat = statSync(path, { throwIfNoEntry: false }); } catch (error) { strictError ??= error; }
      if (stat && sameFile(receipt, stat)) {
        rejected.delete(id);
        if (process.platform === 'win32') validatedWindowsReceipts.add(receipt);
      } else {
        if (receipt) rejected.set(id, receiptVersion(receipt));
        receipt = null;
      }
      if (!stat) continue;
    }
    if (!receipt) {
      source = managed === null ? 'pending' : 'legacy';
      counts.legacy++;
      if (source === 'pending') counts.pending++;
      if (sameFile(cached, stat) && Number.isFinite(cached.gpt) && Number.isFinite(cached.gemini)) receipt = cached;
      else {
        receiptChanged = true;
        diagnostics.stateReads++;
        const run = readJsonSafe(path);
        if (run) receipt = summarizeRunReceipt(run, stat);
        if (isTerminalRun(cached) || isTerminalRun(receipt)) changed = true;
      }
      if (receipt) {
        files[id] = receipt;
        if (isTerminalRun(receipt)) terminal++;
      }
    } else counts.managed++;
    const row = receipt ? snapshotRow(id, source, receipt) : { id, source, mtimeMs: stat.mtimeMs, invalid: true };
    addLatest(latest, row);
    receipts.push(row);
  }
  return { snapshot: { receipts, latest, counts, diagnostics, strictError }, files, terminal, changed, receiptChanged, validation: { root, rejected } };
}

export function readRunReceiptSnapshot(sessions, { strict = false } = /** @type {Record<string, any>} */ ({})) {
  const indexed = indexedReceiptSnapshot(sessions);
  if (indexed) return indexed;
  const runs = join(sessions, 'runs');
  const cachePath = join(sessions, '.fresh-cursors', 'runs-v2.json');
  const validationPath = join(sessions, '.fresh-cursors', 'run-root-v2.json');
  const diagnostics = { stateStats: 0, stateReads: 0, journalBytes: 0, journalFallback: false };
  const previous = lastLegacyReceipts?.runs === runs ? lastLegacyReceipts : null;
  let listing;
  try { listing = listRunDirectories(runs, previous?.listing); } catch (strictError) {
    if (strict) throw strictError;
    return { receipts: [], latest: [], counts: { managed: 0, legacy: 0, pending: 0 }, diagnostics, strictError };
  }
  const files = previous?.files ?? readCache(cachePath) ?? {};
  const prior = previous ?? { files, terminal: Object.values(files).filter(isTerminalRun).length };
  const journalMissing = previous?.journalMissing && previous.listing === listing;
  let result, checkedJournal = false, validation = previous?.validation;
  try {
    for (let attempt = 0; !journalMissing && attempt < 2; attempt++) {
      const journal = readRunReceiptJournal(runs);
      if (!journal) break;
      checkedJournal = true;
      diagnostics.journalBytes += journal.bytesRead;
      const { root, entries } = listing;
      if (!validation) {
        const saved = readCache(validationPath);
        if (saved?.root === root) validation = { root, rejected: new Map(Object.entries(saved.rejected ?? {})) };
      }
      const candidate = receiptSnapshot(runs, entries, journal, prior, diagnostics, root, validation);
      if (root === directoryVersion(runs) && runReceiptJournalCurrent(journal)) {
        result = candidate;
        if (root !== validation?.root) saveCache(validationPath, { root, rejected: Object.fromEntries(result.validation.rejected) });
        break;
      }
      listing = listRunDirectories(runs, listing);
    }
  } catch { checkedJournal = true; }
  diagnostics.journalFallback = checkedJournal && !result;
  result ??= receiptSnapshot(runs, listing.entries, null, prior, diagnostics);
  const { snapshot, terminal, changed } = result;
  if (changed || terminal !== prior.terminal) {
    const rows = Object.entries(result.files).filter(([, receipt]) => isTerminalRun(receipt));
    saveCache(cachePath, Object.fromEntries(rows));
  }
  lastLegacyReceipts = { runs, listing, files: result.files, terminal,
    journalMissing: !checkedJournal && !result.receiptChanged, validation: result.validation.root ? result.validation : undefined };
  if (strict && snapshot.strictError) throw snapshot.strictError;
  return snapshot;
}

export function withRunReceipts(sessions, visit, options) {
  const { receipts } = readRunReceiptSnapshot(sessions, options);
  return visit(receipts.map(receipt => ({ id: receipt.id, path: join(sessions, 'runs', receipt.id.slice(4), 'state.json'), stat: receipt,
    receipt: receipt.invalid ? null : receipt })), file => file.receipt);
}

export function hostFreshTokens(conversationId, { sessionsDir, brainDir = process.env.GEMPT_AGY_BRAIN_DIR
  ?? join(homedir(), '.gemini', 'antigravity', 'brain'), transcriptPath, runSnapshot, getRunSnapshot,
  sinceMs, range, nowMs } = /** @type {Record<string, any>} */ ({})) {
  const tokens = { gpt: 0, gemini: 0 };
  if (isValidSessionId(conversationId)) {
    const sessions = resolveSessionsDir(sessionsDir);
    const cutoffMs = hostFreshSinceMs({ sinceMs, range, nowMs });
    const windowed = cutoffMs !== null;
    const key = hash(conversationId);
    const cachePath = join(sessions, '.fresh-cursors', key);
    const prior = lastHost?.cachePath === cachePath ? lastHost : {
      transcript: readCache(cachePath + '.transcript.json'), files: readCache(cachePath + '.receipts-v2.json'),
    };
    const path = transcriptPath || (brainDir && join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl'));
    const transcript = windowed
      ? addWindowedTranscript(tokens, path, conversationId, cutoffMs, nowMs)
      : addTranscript(tokens, path, conversationId, prior.transcript);
    if (transcript !== prior.transcript && (transcript || prior.transcript)) saveCache(cachePath + '.transcript.json', transcript ?? {});
    const snapshot = runSnapshot ?? getRunSnapshot?.() ?? readRunReceiptSnapshot(sessions);
    for (const receipt of snapshot.receipts) {
      if (receipt.host_conversation_id !== conversationId) continue;
      if (windowed && !inWindow(receipt.timestamp_ms ?? receipt.mtimeMs, cutoffMs, nowMs)) continue;
      tokens.gpt += receipt.gpt;
      tokens.gemini += receipt.gemini;
    }
    const files = Object.create(null);
    let fileCount = 0;
    let changed = false;
    for (const entry of entries(sessions)) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('exec-')) continue;
      const id = 'session/' + entry.name;
      const path = join(sessions, entry.name);
      let stat;
      try { stat = statSync(path); } catch { continue; }
      let item = prior.files?.[id];
      if (windowed) {
        const summary = cachedSummary(sessionReceiptSummaries, path, fileSignature(stat), () => {
          const row = readJsonSafe(path);
          if (!row) return null;
          return (row.mode ?? (entry.name.startsWith('consult-') && 'consult')) === 'consult'
            ? consultSummary(row, conversationId, stat.mtimeMs) : { total: { gpt: 0, gemini: 0 }, rows: [] };
        });
        if (!summary) continue;
        if (!sameFile(item, stat) || !Number.isFinite(item.gpt) || !Number.isFinite(item.gemini) ||
            item.gpt !== summary.total.gpt || item.gemini !== summary.total.gemini) {
          const { dev, ino, size, mtimeMs, ctimeMs } = stat;
          item = { dev, ino, size, mtimeMs, ctimeMs, ...summary.total };
          changed = true;
        }
        files[id] = item;
        fileCount++;
        for (const [timestamp, gpt, gemini] of summary.rows) {
          if (!inWindow(timestamp, cutoffMs, nowMs)) continue;
          tokens.gpt += gpt;
          tokens.gemini += gemini;
        }
        continue;
      }
      if (!sameFile(item, stat) || !Number.isFinite(item.gpt) || !Number.isFinite(item.gemini)) {
        const row = readJsonSafe(path);
        if (!row) continue;
        const { dev, ino, size, mtimeMs, ctimeMs } = stat;
        item = { dev, ino, size, mtimeMs, ctimeMs, gpt: 0, gemini: 0 };
        if ((row.mode ?? (entry.name.startsWith('consult-') && 'consult')) === 'consult') addConsult(item, row, conversationId);
        changed = true;
      }
      files[id] = item;
      fileCount++;
      tokens.gpt += item.gpt;
      tokens.gemini += item.gemini;
    }
    if (changed || fileCount !== (prior.fileCount ?? Object.keys(prior.files ?? {}).length)) saveCache(cachePath + '.receipts-v2.json', files);
    lastHost = { cachePath, transcript, files, fileCount };
  }
  return tokens;
}

export async function hostFreshTokensAsync(conversationId, { sessionsDir, brainDir = process.env.GEMPT_AGY_BRAIN_DIR
  ?? join(homedir(), '.gemini', 'antigravity', 'brain'), transcriptPath, runSnapshot, getRunSnapshot,
  sinceMs, range, nowMs } = /** @type {Record<string, any>} */ ({})) {
  const tokens = { gpt: 0, gemini: 0 };
  if (!isValidSessionId(conversationId)) return tokens;
  const sessions = resolveSessionsDir(sessionsDir);
  const cutoffMs = hostFreshSinceMs({ sinceMs, range, nowMs });
  const windowed = cutoffMs !== null;
  const key = hash(conversationId);
  const cachePath = join(sessions, '.fresh-cursors', key);
  const prior = lastHostAsync?.cachePath === cachePath ? lastHostAsync : {
    transcript: await readCacheAsync(cachePath + '.transcript.json'),
    files: await readCacheAsync(cachePath + '.receipts-v2.json'),
  };
  const path = transcriptPath || (brainDir && join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl'));
  const transcript = windowed
    ? await addWindowedTranscriptAsync(tokens, path, conversationId, cutoffMs, nowMs)
    : await addTranscriptAsync(tokens, path, conversationId, prior.transcript);
  if (transcript !== prior.transcript && (transcript || prior.transcript)) saveCache(cachePath + '.transcript.json', transcript ?? {});
  const snapshot = runSnapshot ?? await getRunSnapshot?.() ?? await readRunReceiptSnapshotAsync(sessions);
  for (const receipt of snapshot.receipts) {
    if (receipt.host_conversation_id !== conversationId) continue;
    if (windowed && !inWindow(receipt.timestamp_ms ?? receipt.mtimeMs, cutoffMs, nowMs)) continue;
    tokens.gpt += receipt.gpt;
    tokens.gemini += receipt.gemini;
  }
  const files = Object.create(null);
  let fileCount = 0;
  let changed = false;
  for (const entry of await entriesAsync(sessions)) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('exec-')) continue;
    const id = 'session/' + entry.name;
    const path = join(sessions, entry.name);
    let stat;
    try { stat = await fs.stat(path); } catch { continue; }
    let item = prior.files?.[id];
    if (windowed) {
      const summary = await cachedSummaryAsync(sessionReceiptSummaries, path, fileSignature(stat), async () => {
        const row = await readJsonAsync(path);
        if (!row) return null;
        return (row.mode ?? (entry.name.startsWith('consult-') && 'consult')) === 'consult'
          ? consultSummary(row, conversationId, stat.mtimeMs) : { total: { gpt: 0, gemini: 0 }, rows: [] };
      });
      if (!summary) continue;
      if (!sameFile(item, stat) || !Number.isFinite(item.gpt) || !Number.isFinite(item.gemini) ||
          item.gpt !== summary.total.gpt || item.gemini !== summary.total.gemini) {
        const { dev, ino, size, mtimeMs, ctimeMs } = stat;
        item = { dev, ino, size, mtimeMs, ctimeMs, ...summary.total };
        changed = true;
      }
      files[id] = item;
      fileCount++;
      for (const [timestamp, gpt, gemini] of summary.rows) {
        if (!inWindow(timestamp, cutoffMs, nowMs)) continue;
        tokens.gpt += gpt;
        tokens.gemini += gemini;
      }
      continue;
    }
    if (!sameFile(item, stat) || !Number.isFinite(item.gpt) || !Number.isFinite(item.gemini)) {
      const row = await readJsonAsync(path);
      if (!row) continue;
      const { dev, ino, size, mtimeMs, ctimeMs } = stat;
      item = { dev, ino, size, mtimeMs, ctimeMs, gpt: 0, gemini: 0 };
      if ((row.mode ?? (entry.name.startsWith('consult-') && 'consult')) === 'consult') addConsult(item, row, conversationId);
      changed = true;
    }
    files[id] = item;
    fileCount++;
    tokens.gpt += item.gpt;
    tokens.gemini += item.gemini;
  }
  if (changed || fileCount !== (prior.fileCount ?? Object.keys(prior.files ?? {}).length)) saveCache(cachePath + '.receipts-v2.json', files);
  lastHostAsync = { cachePath, transcript, files, fileCount };
  return tokens;
}

function epochRatio(tokens, profile, epoch) {
  const since = family => epoch && epoch.profile === profile && tokens[family] >= epoch[family] ? tokens[family] - epoch[family] : tokens[family];
  const shares = freshShares(since('gpt'), since('gemini'));
  return { scope: 'host_conversation', ...shares, ...freshTarget(profile, shares) };
}

export function readHostFreshRatio(conversationId, options = /** @type {Record<string, any>} */ ({})) {
  const state = options.configPath && isValidSessionId(conversationId) && readJsonSafe(hookStatePath(options.configPath, conversationId));
  const sinceMs = hostFreshSinceMs(options);
  const tokens = hostFreshTokens(conversationId, { ...options, sinceMs, transcriptPath: options.transcriptPath || state?.transcript_path });
  return epochRatio(tokens, normalizeWorkSplit(options.profile), sinceMs === null ? state?.fresh_epoch : undefined);
}

export async function readHostFreshRatioAsync(conversationId, options = /** @type {Record<string, any>} */ ({})) {
  const state = options.configPath && isValidSessionId(conversationId)
    && await readJsonAsync(hookStatePath(options.configPath, conversationId));
  const sinceMs = hostFreshSinceMs(options);
  const tokens = await hostFreshTokensAsync(conversationId, { ...options, sinceMs, transcriptPath: options.transcriptPath || state?.transcript_path });
  return epochRatio(tokens, normalizeWorkSplit(options.profile), sinceMs === null ? state?.fresh_epoch : undefined);
}

function applyFreshControl(host, state, tokens, options, refreshWarmup) {
  const { profile } = options;
  const turn = state.turn_key || 'initial';
  const cached = state.fresh_control;
  if (cached?.turn === turn && cached.profile === profile
      && !(refreshWarmup && ['warming_up', 'no_data'].includes(cached.status))) return cached;
  const prior = state.fresh_epoch?.profile ?? normalizeWorkSplit(typeof state.routing_key === 'string' && state.routing_key.split(':')[0]);
  if (prior && prior !== profile) {
    state.fresh_epoch = { profile, ...tokens };
    delete state.fresh_note_shown;
  } else if (!state.fresh_epoch) {
    state.fresh_epoch = { profile, gpt: 0, gemini: 0 };
  } else {
    for (const family of ['gpt', 'gemini']) {
      if (tokens[family] < state.fresh_epoch[family]) state.fresh_epoch[family] = 0;
    }
  }
  const ratio = epochRatio(tokens, profile, state.fresh_epoch);
  const { status, actual_gpt_share: share, combined_fresh: total, gpt_fresh_tokens: gpt } = ratio;
  const deep = profile === 'balanced' ? gpt * 100 < total * 35 : gpt * 100 > total * 25;
  let quotaStatus = status;
  if (profile === 'copilot' && cached?.profile === profile && status === 'on_target') {
    if (cached.quota_status === 'under_target' && share < 28) quotaStatus = 'under_target';
    if (cached.quota_status === 'over_target' && share > 37) quotaStatus = 'over_target';
  }
  return state.fresh_control = { turn, profile, status, share, deep, ...(profile === 'copilot' && { quota_status: quotaStatus }) };
}

export function turnFreshControl(host, state, options, refreshWarmup = false) {
  const { profile } = options;
  const turn = state.turn_key || 'initial';
  const cached = state.fresh_control;
  if (cached?.turn === turn && cached.profile === profile
      && !(refreshWarmup && ['warming_up', 'no_data'].includes(cached.status))) return cached;
  const tokens = hostFreshTokens(host, { ...options, transcriptPath: options.transcriptPath || state.transcript_path });
  return applyFreshControl(host, state, tokens, options, refreshWarmup);
}

export async function turnFreshControlAsync(host, state, options, refreshWarmup = false) {
  const { profile } = options;
  const turn = state.turn_key || 'initial';
  const cached = state.fresh_control;
  if (cached?.turn === turn && cached.profile === profile
      && !(refreshWarmup && ['warming_up', 'no_data'].includes(cached.status))) return cached;
  const tokens = await hostFreshTokensAsync(host, { ...options, transcriptPath: options.transcriptPath || state.transcript_path });
  return applyFreshControl(host, state, tokens, options, refreshWarmup);
}

export function turnQuotas(control, bypass) {
  const base = WORKLOAD.profiles[control.profile].workspace_budget;
  if (bypass) return base;
  if (control.profile === 'balanced') {
    if (control.status === 'under_target') return { ...base, workspace_reads: control.deep ? 0 : 1, non_metadata_commands: 0 };
    if (control.status === 'over_target') return { ...base, workspace_reads: 4, non_metadata_commands: 2 };
  }
  if (control.profile === 'copilot') {
    const status = control.quota_status || control.status;
    if (status === 'under_target') return { ...base, workspace_reads: 4, non_metadata_commands: 2 };
    if (status === 'over_target') return { ...base, workspace_reads: 12, non_metadata_commands: 6 };
  }
  if (control.profile === 'assist' && control.status === 'over_target') {
    return { ...base, inspect_runs: 0, non_chore_asks: control.deep ? 1 : null };
  }
  return base;
}
