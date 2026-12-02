import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { WORKLOAD } from './assets.mjs';
import { DEFAULT_WORK_SPLIT, hookStatePath, normalizeWorkSplit, readJsonSafe, resolveSessionsDir } from './config.mjs';
import { isValidSessionId } from './state.mjs';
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

function addTranscript(tokens, path, host) {
  if (typeof path !== 'string' || !path) return;
  const logParent = dirname(dirname(path));
  if (basename(logParent) === '.system_generated' && basename(dirname(logParent)) !== host) return;
  let data;
  try { data = readFileSync(path, 'utf8'); } catch { return; }
  for (const line of data.split('\n')) {
    if (!line.includes('PLANNER_RESPONSE')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.type === 'PLANNER_RESPONSE') addReceipt(tokens, row.model, 'antigravity', {
      input_tokens: row.input_tokens, output_tokens: row.output_tokens, cache_read_tokens: row.cache_read_tokens,
    });
  }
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

function hostFreshTokens(conversationId, { sessionsDir, brainDir = process.env.GEMPT_AGY_BRAIN_DIR
  ?? join(homedir(), '.gemini', 'antigravity', 'brain'), transcriptPath }) {
  const tokens = { gpt: 0, gemini: 0 };
  if (isValidSessionId(conversationId)) {
    addTranscript(tokens, transcriptPath || (brainDir && join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl')), conversationId);
    const sessions = resolveSessionsDir(sessionsDir);
    const runs = join(sessions, 'runs');
    for (const entry of entries(runs)) {
      if (!entry.isDirectory()) continue;
      const run = readJsonSafe(join(runs, entry.name, 'state.json'));
      if (run?.host_conversation_id !== conversationId) continue;
      const result = run.result;
      const usage = [result?.usage, run.progress?.token_usage, run.usage].find(value => value && Object.keys(value).length);
      addReceipt(tokens, result?.served_model || result?.model || run.model, run.cli, usage);
    }
    for (const entry of entries(sessions)) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('exec-')) continue;
      const session = readJsonSafe(join(sessions, entry.name));
      if (!session || (session.mode ?? (entry.name.startsWith('consult-') && 'consult')) !== 'consult') continue;
      addConsult(tokens, session, conversationId);
    }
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
  return state.fresh_control = { turn, profile, status, share, deep };
}

export function turnQuotas(control, bypass) {
  const base = WORKLOAD.profiles[control.profile].quotas;
  if (bypass) return base;
  if (control.profile === 'balanced') {
    if (control.status === 'under_target') return { ...base, workspace_reads: control.deep ? 0 : 1, non_metadata_commands: 0 };
    if (control.status === 'over_target') return { ...base, workspace_reads: 4, non_metadata_commands: 2 };
  }
  if (control.profile === 'assist' && control.status === 'over_target') {
    return { ...base, inspect_runs: 0, non_chore_asks: control.deep ? 1 : null };
  }
  return base;
}
