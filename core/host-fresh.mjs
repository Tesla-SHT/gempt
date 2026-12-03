import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { hash as digest } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { WORKLOAD } from './assets.mjs';
import { DEFAULT_WORK_SPLIT, hookStatePath, normalizeWorkSplit, readJsonSafe, resolveSessionsDir } from './config.mjs';
import { atomicJson, isValidSessionId } from './state.mjs';
import { normalizeUsage } from './token-usage.mjs';

export function classifyRatioModel(model, provider = '') {
  const name = String(model || '').trim().toLowerCase();
  const source = String(provider || '').trim().toLowerCase();
  if (name.includes('gpt') || name.startsWith('codex/') || name.startsWith('openai/') || ['codex', 'openai'].includes(source)) return 'gpt';
  if (name.includes('gemini') || ['gemini', 'google', 'vertex', 'antigravity'].includes(source)) return 'gemini';
  return 'other';
}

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

function addReceipt(tokens, model, provider, raw) {
  const family = classifyRatioModel(model, model ? '' : provider);
  if (family === 'other' || !raw) return;
  const usage = normalizeUsage(raw);
  tokens[family] += Math.max(0, (usage.input_tokens ?? 0) - (usage.cached_input_tokens ?? 0)) + (usage.output_tokens ?? 0);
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

function addTranscript(tokens, path, host, previous) {
  if (!path || typeof path !== 'string') return;
  const parent = dirname(dirname(path));
  if (basename(parent) === '.system_generated' && basename(dirname(parent)) !== host) return;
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

function addConsult(tokens, session, host) {
  const turns = { ...session.turn_details };
  for (const [index, entry] of (Array.isArray(session.turns) ? session.turns : []).entries()) {
    if (entry && !entry.role && entry.usage) turns[index + 1] = { ...entry, ...turns[index + 1] };
  }
  const receipts = Object.values(turns).filter(Boolean);
  const sessionHost = receipts.every(turn => !Object.hasOwn(turn, 'host_conversation_id') || turn.host_conversation_id === session.host_conversation_id)
    ? session.host_conversation_id : null;
  for (const turn of receipts) {
    if ((Object.hasOwn(turn, 'host_conversation_id') ? turn.host_conversation_id : sessionHost) !== host) continue;
    addReceipt(tokens, turn.served_model || turn.model || turn.sent_model || session.model, '', turn.usage);
  }
}

function sameFile(prior, stat) {
  return prior && prior.ino === stat.ino && prior.dev === stat.dev && prior.size === stat.size &&
    prior.mtimeMs === stat.mtimeMs && prior.ctimeMs === stat.ctimeMs;
}

function isTerminalRun(receipt) {
  return ['finished', 'failed', 'interrupted', 'outcome_unknown', 'stopped'].includes(receipt?.state);
}

let lastHost, lastRunScan;

function saveCache(path, data) {
  try { atomicJson(path, data); } catch { /* A read-only session can still use the in-memory cache. */ }
}

export function withRunReceipts(sessions, visit, { strict = false } = {}) {
  const runs = join(sessions, 'runs');
  const previous = lastRunScan?.runs === runs ? lastRunScan : null;
  let directory, paths;
  try {
    directory = statSync(runs);
    paths = sameFile(previous?.directory, directory) ? previous.paths
      : readdirSync(runs, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(({ name }) =>
        ({ id: 'run/' + name, path: runs + sep + name + sep + 'state.json' }));
  } catch (error) {
    if (strict) throw error;
    return visit([], () => null);
  }
  const cachePath = join(sessions, '.fresh-cursors', 'runs.json');
  const files = previous?.files ?? readJsonSafe(cachePath) ?? {};
  let changed = false;
  if (paths !== previous?.paths) {
    const ids = new Set(paths.map(file => file.id));
    for (const id of Object.keys(files)) {
      if (ids.has(id)) continue;
      if (isTerminalRun(files[id])) changed = true;
      delete files[id];
    }
  }
  const scan = [];
  for (const { id, path } of paths) {
    let stat;
    try { stat = statSync(path, { throwIfNoEntry: false }); } catch (error) { if (strict) throw error; }
    if (stat) scan.push({ id, path, stat });
    else if (files[id]) {
      if (isTerminalRun(files[id])) changed = true;
      delete files[id];
    }
  }
  const result = visit(scan, ({ id, path, stat }) => {
    const item = files[id];
    if (sameFile(item, stat)) return item;
    if (isTerminalRun(item)) changed = true;
    const run = readJsonSafe(path);
    if (!run) {
      delete files[id];
      return null;
    }
    const { dev, ino, size, mtimeMs, ctimeMs } = stat;
    const { host_conversation_id, parent_run_id, state, finished_at, pid, result } = run;
    const receipt = { dev, ino, size, mtimeMs, ctimeMs, host_conversation_id, parent_run_id, state, finished_at, pid, gpt: 0, gemini: 0 };
    const usage = [result?.usage, run.progress?.token_usage, run.usage].find(value => value && Object.keys(value).length);
    addReceipt(receipt, result?.served_model || result?.model || run.model, run.cli, usage);
    if (isTerminalRun(receipt)) changed = true;
    return files[id] = receipt;
  });
  if (changed) {
    const terminal = Object.entries(files).filter(([, receipt]) => isTerminalRun(receipt) &&
      (typeof receipt.finished_at !== 'number' || Number.isFinite(receipt.finished_at)));
    saveCache(cachePath, Object.fromEntries(terminal));
  }
  lastRunScan = { runs, directory, paths, files };
  return result;
}

function hostFreshTokens(conversationId, { sessionsDir, brainDir = process.env.GEMPT_AGY_BRAIN_DIR
  ?? join(homedir(), '.gemini', 'antigravity', 'brain'), transcriptPath }) {
  const tokens = { gpt: 0, gemini: 0 };
  if (isValidSessionId(conversationId)) {
    const sessions = resolveSessionsDir(sessionsDir);
    const key = hash(conversationId);
    const cachePath = join(sessions, '.fresh-cursors', key);
    const prior = lastHost?.cachePath === cachePath ? lastHost : {
      transcript: readJsonSafe(cachePath + '.transcript.json'), files: readJsonSafe(cachePath + '.receipts.json'),
    };
    const path = transcriptPath || (brainDir && join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl'));
    const transcript = addTranscript(tokens, path, conversationId, prior.transcript);
    if (transcript !== prior.transcript && (transcript || prior.transcript)) saveCache(cachePath + '.transcript.json', transcript ?? {});
    withRunReceipts(sessions, (scan, read) => {
      for (const file of scan) {
        const receipt = read(file);
        if (receipt?.host_conversation_id !== conversationId) continue;
        tokens.gpt += receipt.gpt;
        tokens.gemini += receipt.gemini;
      }
    });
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
    if (changed || fileCount !== (prior.fileCount ?? Object.keys(prior.files ?? {}).length)) saveCache(cachePath + '.receipts.json', files);
    lastHost = { cachePath, transcript, files, fileCount };
  }
  return tokens;
}

function epochRatio(tokens, profile, epoch) {
  const since = family => epoch && epoch.profile === profile && tokens[family] >= epoch[family] ? tokens[family] - epoch[family] : tokens[family];
  const shares = freshShares(since('gpt'), since('gemini'));
  return { scope: 'host_conversation', ...shares, ...freshTarget(profile, shares) };
}

export function readHostFreshRatio(conversationId, options = {}) {
  const state = options.configPath && isValidSessionId(conversationId) && readJsonSafe(hookStatePath(options.configPath, conversationId));
  const tokens = hostFreshTokens(conversationId, { ...options, transcriptPath: options.transcriptPath || state?.transcript_path });
  return epochRatio(tokens, normalizeWorkSplit(options.profile), state?.fresh_epoch);
}

export function turnFreshControl(host, state, options, refreshWarmup = false) {
  const { profile } = options;
  const turn = state.turn_key || 'initial';
  const cached = state.fresh_control;
  if (cached?.turn === turn && cached.profile === profile
      && !(refreshWarmup && ['warming_up', 'no_data'].includes(cached.status))) return cached;
  const tokens = hostFreshTokens(host, { ...options, transcriptPath: options.transcriptPath || state.transcript_path });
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
