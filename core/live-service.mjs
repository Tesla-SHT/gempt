import { normalizeUsage, cacheHitRatio, outputTokensPerSec } from './token-usage.mjs';
import { visitJournal } from './run-journal.mjs';
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listConsultSessions, workspaceName } from '../magpie_plugin/lib/activity.mjs';
import { readRoutingSummary } from '../magpie_plugin/lib/backend.mjs';
import { resolvePendingApproval, VALID_APPROVAL_DECISIONS } from './approval-gate.mjs';
import { diffWorkspaceCheckpoint, rollbackWorkspaceCheckpoint } from './checkpoints.mjs';
import { GEMPT_VERSION } from './config.mjs';
import { readHostContext } from './host-context.mjs';
import { ACTIVE_STATES, dispatchRun, interruptRun, readRun, reconcileRunState, refreshRun, replyToolCall, runDirectory, runRuntimeSummary, rootRunTotals, stateEntries, steerRun } from './runs.mjs';
import { updateRunState } from './runs-io.mjs';
import { listIndexedRunEntries, readIndexedRunEntry, syncRunIndexWithDisk } from './run-store.mjs';
import { resolvePath, withinPath } from './state.mjs';
import { dedupeTouchedPaths, recordInWorkspace, workspaceFileRoots } from './worktrees.mjs';

const TEXT_BYTES = 96 * 1024;
const GOAL_BYTES = 16 * 1024;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
const array = (value) => Array.isArray(value) ? value : [];
const text = (value, limit) => typeof value === 'string' ? Array.from(value.slice(0, limit * 2)).slice(0, limit).join('') : '';
const number = (value) => typeof value === 'number' && Math.abs(value) <= 1e18 ? value : null;
const jsonSize = (value) => Buffer.byteLength(JSON.stringify(value));
const firstObject = (...values) => values.map(object).find((value) => Object.keys(value).length) || {};
const RUN_STATE_CACHE_LIMIT = 1024;
const runStateCache = new Map();

export function readRunCached(runId, sessionsDir, { stat, indexed: indexedEntry = null, readonly = false, allowLegacyId = false } = /** @type {Record<string, any>} */ ({})) {
  const path = join(runDirectory(runId, sessionsDir), 'state.json');
  let indexed = indexedEntry;
  if (!indexed) {
    try { indexed = readIndexedRunEntry(runId, { sessionsDir, includeState: false }); } catch { /* Use state.json below. */ }
  }
  stat ??= statSync(path, { throwIfNoEntry: false });
  if (!stat) indexed = null;
  const version = indexed ? `idx:${indexed.updated_at}:${stat?.mtimeMs}:${stat?.size}`
    : stat && `${stat.mtimeMs}:${stat.size}`;
  const cached = runStateCache.get(path);
  if (version && cached?.version === version) {
    runStateCache.delete(path);
    runStateCache.set(path, cached);
    const record = readonly ? { ...cached.record } : structuredClone(cached.record);
    const state = record.state;
    const unconfirmed = record.remote_turn_unconfirmed;
    reconcileRunState(record, () => stat.mtimeMs, true);
    if (record.state === state && record.remote_turn_unconfirmed === unconfirmed) return record;
  }
  const record = readRun(runId, sessionsDir, { stat, readonly, allowLegacyId });
  if (version) {
    runStateCache.delete(path);
    if (runStateCache.size >= RUN_STATE_CACHE_LIMIT) runStateCache.delete(runStateCache.keys().next().value);
    runStateCache.set(path, { version, record: structuredClone(record) });
  }
  return record;
}

function timestamp(value) {
  if (typeof value !== 'string') return number(value);
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function pageText(value, offset, budget = TEXT_BYTES) {
  // Read enough UTF-16 units for the requested code-point page and its lookahead.
  const chars = typeof value === 'string' ? Array.from(value.slice(0, 2 * (offset + budget + 1))) : [];
  let low = Math.min(offset, chars.length);
  let high = Math.min(chars.length, low + budget);
  const start = low;
  if (jsonSize(chars.slice(start, high).join('')) > budget) {
    while (low < high) {
      const middle = Math.floor((low + high + 1) / 2);
      if (jsonSize(chars.slice(start, middle).join('')) <= budget) low = middle;
      else high = middle - 1;
    }
  }
  return { full_text: chars.slice(start, high).join(''), next_text_offset: high < chars.length ? high : null };
}

const bounded = (value, budget) => pageText(value, 0, budget).full_text;

function withinBudget(items, budget) {
  const selected = [];
  for (const item of items) {
    const size = jsonSize(item) + 2;
    if (size <= budget) {
      selected.push(item);
      budget -= size;
    }
  }
  return selected;
}

function pending(value, compact = false) {
  const args = object(value.arguments);
  return {
    call_id: text(value.call_id, 128), tool: 'ask_gemini',
    arguments: { reason: text(args.reason, 64), question: bounded(args.question, compact ? 512 : 8192),
      context: bounded(args.context, compact ? 512 : 16384),
      media_paths: withinBudget(array(args.media_paths).filter((path) => typeof path === 'string'), compact ? 512 : 8192) },
    requested_at: timestamp(value.requested_at),
  };
}

const isLiveActiveState = (state) => ACTIVE_STATES.has(state);
const RETRYABLE_STATES = new Set(['failed', 'interrupted', 'cancelled', 'canceled', 'stopped', 'timed_out', 'outcome_unknown']);

function sanitizePendingApproval(value, compact = false) {
  if (!value || typeof value !== 'object') return null;
  return {
    id: text(value.id, 128),
    kind: text(value.kind, 64),
    summary: bounded(value.summary, compact ? 240 : 2000),
    command: value.command ? bounded(value.command, compact ? 240 : 4000) : null,
    path: value.path ? bounded(value.path, compact ? 240 : 2000) : null,
    ...(value.paths?.length ? { paths: value.paths } : {}),
    ...(value.kind === 'publish' ? { receipt_id: value.receipt_id, patch_sha256: value.patch_sha256,
      base_head_before: value.base_head_before, files: value.files, verify_cmd: value.verify_cmd,
      target_cwd: value.target_cwd, export_branch: value.export_branch } : {}),
    risk: text(value.risk, 32),
    reasons: withinBudget(array(value.reasons).filter((entry) => typeof entry === 'string'), compact ? 512 : 2048),
    suggested_pattern: value.suggested_pattern ? text(value.suggested_pattern, 256) : null,
    created_at: timestamp(value.created_at),
  };
}

function sanitizeLiveDiff(value, compact = false) {
  if (!value || typeof value !== 'object') return null;
  const files = array(value.files)
    .filter((entry) => entry && typeof entry.path === 'string' && entry.path)
    .slice(0, compact ? 50 : 200)
    .map((entry) => ({
      path: text(entry.path, 512),
      status: text(entry.status || 'modified', 32),
      added: Number.isFinite(Number(entry.added)) ? Math.max(0, Math.trunc(Number(entry.added))) : 0,
      removed: Number.isFinite(Number(entry.removed)) ? Math.max(0, Math.trunc(Number(entry.removed))) : 0,
    }));
  const rawPreview = typeof value.raw_preview === 'string' ? value.raw_preview : '';
  if (!files.length && !rawPreview) return null;
  return {
    updated_at: timestamp(value.updated_at),
    files,
    total_added: files.reduce((sum, entry) => sum + entry.added, 0),
    total_removed: files.reduce((sum, entry) => sum + entry.removed, 0),
    ...(compact ? {} : {
      raw_preview: bounded(rawPreview, 64 * 1024),
      truncated: Boolean(value.truncated),
    }),
  };
}

export function runSummary(record, compact = false) {
  const result = object(record.result);
  const progress = object(record.progress);
  const started = timestamp(record.started_at);
  const finished = timestamp(record.finished_at);
  const elapsed = number(result.elapsed_sec) ?? (started === null ? null
    : Math.round(Math.max(0, (finished ?? Date.now() / 1000) - started) * 10) / 10);
  const lastCommand = array(progress.recent_commands).at(-1);
  const remoteTurnUnconfirmed = Boolean(record.remote_turn_unconfirmed);
  const rawUsage = firstObject(result.usage, progress.token_usage, record.usage);
  const usage = normalizeUsage(rawUsage);
  const tps = outputTokensPerSec(usage, elapsed)
    ?? (Number.isFinite(rawUsage.output_tokens_per_sec) ? rawUsage.output_tokens_per_sec : null)
    ?? (Number.isFinite(result.tokens_per_sec) ? result.tokens_per_sec : null);
  const liveDiff = sanitizeLiveDiff(progress.live_diff, compact);
  return {
    run_id: record.run_id, session_id: text(record.session_id, 128), state: text(record.state, 32),
    ...runRuntimeSummary(record), swarm_id: record.swarm_id ?? null,
    cwd: bounded(record.cwd, 8192), worktree_path: bounded(record.worktree_path, 8192) || null,
    source_cwd: bounded(record.source_cwd, 8192) || null,
    ...(record.turn_checkpoint_oid ? { turn_checkpoint_oid: text(record.turn_checkpoint_oid, 64) } : {}),
    ...(record.rolled_back_to ? { rolled_back_to: text(record.rolled_back_to, 64) } : {}),
    execution_timeout_sec: Number.isFinite(record.execution_timeout_sec) ? record.execution_timeout_sec : null,
    deadline: Number.isFinite(record.deadline) ? record.deadline : timestamp(record.deadline),
    title: record.title, workspace_name: bounded(workspaceName(record.source_cwd || record.cwd), 512),
    host_conversation_id: record.host_conversation_id ?? null,
    remote_turn_unconfirmed: remoteTurnUnconfirmed,
    model: text(result.model || record.model, 128), tier: text(result.tier || record.tier, 64),
    goal: bounded(record.goal, compact ? 512 : GOAL_BYTES), last_message: text(progress.last_message || result.text, 200),
    last_command: text(typeof lastCommand === 'string' ? lastCommand : lastCommand?.command, 160),
    started_at: started, finished_at: finished, elapsed_sec: elapsed,
    ...(tps != null ? { tokens_per_sec: tps } : {}),
    usage,
    progress: {
      phase: text(progress.phase, 64),
      updated_at: timestamp(progress.updated_at),
      ...(liveDiff ? { live_diff: liveDiff } : {}),
    },
    pending_tool_call: isLiveActiveState(record.state) && record.pending_tool_call ? pending(record.pending_tool_call, compact) : null,
    pending_approval: isLiveActiveState(record.state) && record.pending_approval ? sanitizePendingApproval(record.pending_approval, compact) : null,
    ...(record.effective_isolation ? { effective_isolation: record.effective_isolation, isolation_warning: record.isolation_warning } : {}),
    ...(record.verify_status ? { verify_status: text(record.verify_status, 32) } : {}),
    ...(Number.isInteger(record.verify_attempts) && record.verify_attempts > 0 ? { verify_attempts: record.verify_attempts } : {}),
    ...(record.error_reason ? { error_reason: text(record.error_reason, 64) } : {}),
    ...(record.failure_stage ? { failure_stage: text(record.failure_stage, 64) } : {}),
    ...(record.verification && typeof record.verification === 'object' ? {
      verification: {
        status: text(record.verification.status, 32),
        ...(record.verification.command ? { command: bounded(record.verification.command, compact ? 160 : 512) } : {}),
        ...(record.verification.exit_code !== undefined ? { exit_code: record.verification.exit_code } : {}),
        ...(record.verification.signal ? { signal: text(record.verification.signal, 32) } : {}),
      },
    } : {}),
    error: text(record.error, compact ? 240 : 2000),
  };
}

function workspaceScope({ root, workspaceRoots }) {
  return (workspaceRoots ?? (root ? [root] : null))?.map((path) => resolvePath(path)) ?? null;
}

function recordBoundAcrossWorkspaces(record, conversationId) {
  return Boolean(conversationId && record.host_cwd_bound === true && record.host_conversation_id === conversationId);
}

function workspaceRun(id, options) {
  const record = readRunCached(id, options.sessionsDir);
  const roots = workspaceScope(options);
  if (!recordInWorkspace(record, roots) && !recordBoundAcrossWorkspaces(record, options.conversationId)) {
    throw Object.assign(new Error('Run outside host workspace'), { status: 403 });
  }
  return record;
}

export function scopedRunRecords(args, options) {
  const { root, workspaceRoots, conversationId, configPath, sessionsDir } = options;
  const roots = workspaceScope({ root, workspaceRoots });
  const context = readHostContext(configPath, root);
  const active = conversationId === undefined ? context.conversation_id || null : conversationId;
  const bound = args.host_conversation_id || active || null;
  const { routing } = readRoutingSummary({ configPath, conversationId: bound });
  const scope = args.scope ?? 'session';
  const sidecarConversation = scope === 'session' && bound === conversationId ? conversationId : null;
  const inScope = (record) => recordInWorkspace(record, roots) || recordBoundAcrossWorkspaces(record, sidecarConversation);
  const workspace = bound && bound === active ? workspaceName(roots?.[0] ?? array(context.workspace_paths)[0]) : '';
  let sessionCount = 0;
  const items = [];
  if (scope === 'session' && !bound) {
    return { items, active, bound, scope, workspace, sessionCount, routing, inScope };
  }
  let entries = null;
  try {
    if (syncRunIndexWithDisk(sessionsDir)) {
      const query = /** @type {Record<string, any>} */ ({ sessionsDir, includeState: false });
      if (scope === 'session') {
        query.hostConversationId = bound;
      } else if (args.session_id && !bound) {
        query.sessionId = args.session_id;
      }
      entries = listIndexedRunEntries(query);
    }
  } catch { /* Use the directory scan. */ }
  const candidates = entries ?? stateEntries(sessionsDir);
  for (const entry of candidates) {
    const { id } = entry;
    try {
      const record = readRunCached(id, sessionsDir, {
        ...(entries ? { indexed: entry } : { stat: entry.stat }),
        readonly: true,
      });
      if (!inScope(record)) continue;
      const matches = Boolean(bound && record.host_conversation_id === bound);
      if (matches) sessionCount++;
      if ((!args.session_id || record.session_id === args.session_id) && (scope === 'all' || matches)) items.push(record);
    } catch {
      continue;
    }
  }
  items.sort((left, right) => Number(isLiveActiveState(right.state)) - Number(isLiveActiveState(left.state)));
  return { items, active, bound, scope, workspace, sessionCount, routing, inScope };
}

async function listRuns(args, options) {
  const { items, active, bound, scope, workspace, sessionCount, routing, inScope } = scopedRunRecords(args, options);
  const offset = args.offset ?? 0;
  const limit = args.limit ?? (scope === 'all' ? Infinity : 20);
  let budget = TEXT_BYTES;
  const runs = [];
  const totals = rootRunTotals(items);
  for (const record of items.slice(offset, offset + limit)) {
    const item = /** @type {Record<string, any>} */ (runSummary(await refreshRun(record, options), true));
    if (totals.has(item.run_id)) item.root_totals = totals.get(item.run_id);
    budget -= jsonSize(item) + 2;
    if (budget < 0) break;
    runs.push(item);
  }
  return {
    active_conversation_id: active, bound_conversation_id: bound, scope, unbound_session: !bound && scope === 'session',
    bound_workspace_name: workspace, session_count: sessionCount, routing,
    runs, next_offset: runs.length && offset + runs.length < items.length ? offset + runs.length : null,
    ...(args.include_consults ? {
      consult_sessions: listConsultSessions(options.sessionsDir, {
        limit: Math.min(limit, 50),
        matches: (record) => inScope(record)
          && (scope === 'all' || Boolean(bound && record.host_conversation_id === bound)),
      }),
    } : {}),
    app_server: { name: 'gempt', version: GEMPT_VERSION },
  };
}

let nextRevision = 1;
const journals = new Map();

class Journal {
  constructor(identity) {
    this.identity = identity;
    this.offset = 0;
    this.rows = new Map();
    this.messages = new Map();
    this.commands = new Map();
    this.files = new Set();
    this.requestIds = new Map();
    this.usage = {};
    this.transcripts = new Map();
  }

  row(type, id, init = /** @type {Record<string, any>} */ ({ type, id }), index = null) {
    const key = JSON.stringify([type, id, index]);
    if (!this.rows.has(key)) this.rows.set(key, init);
    return this.rows.get(key);
  }

  command(id) {
    this.row('command', id);
    if (!this.commands.has(id)) this.commands.set(id, { id, command: '', exit_code: null, output: '' });
    return this.commands.get(id);
  }

  reasoning(id, index, value, append = false) {
    if (typeof value !== 'string' || !value) return;
    const row = this.row('reasoning', id, { type: 'reasoning', text: '' }, index);
    row.text = text((append ? row.text : '') + value, 4000);
  }

  ask(id, args, status) {
    const row = this.row('ask_gemini', id, { type: 'ask_gemini' });
    if (!row.arguments || args && typeof args === 'object' && !Array.isArray(args)) {
      Object.assign(row, pending({ call_id: id, arguments: args }));
    }
    row.status = status;
  }

  item(value, completed) {
    const { type, id } = object(value);
    if (typeof id !== 'string') return;
    if (type === 'agentMessage') {
      this.row('agent_message', id);
      if (completed && typeof value.text === 'string') this.messages.set(id, [value.text]);
      else if (!this.messages.has(id)) this.messages.set(id, []);
    } else if (type === 'reasoning') {
      const summary = typeof value.summary === 'string' ? [value.summary] : array(value.summary);
      summary.forEach((part, index) => this.reasoning(id, index, part));
    } else if (type === 'commandExecution') {
      const command = this.command(id);
      command.command = text(value.command, 3000) || command.command;
      command.exit_code = number(value.exitCode);
      if (typeof value.aggregatedOutput === 'string' && value.aggregatedOutput) command.output = value.aggregatedOutput.slice(-4000);
    } else if (type === 'fileChange') {
      const paths = array(value.changes).map((change) => change?.path).filter((path) => typeof path === 'string');
      for (const path of paths) this.files.add(path);
      Object.assign(this.row('files', id, { type: 'files' }), { count: paths.length, paths: withinBudget(paths, 4096) });
    } else if (type === 'dynamicToolCall' && value.tool === 'ask_gemini') {
      this.ask(text(value.callId, 200) || id, value.arguments, text(value.status, 32) || (completed ? 'completed' : 'pending'));
    }
  }

  event(raw, record) {
    const { method, params: values, id } = object(raw);
    const params = object(values);
    const turn = object(params.turn);
    const threadId = params.threadId || params.conversationId;
    const turnId = params.turnId || turn.id;
    if ((record.codex_thread_id && threadId && threadId !== record.codex_thread_id)
        || (record.turn_id && turnId && turnId !== record.turn_id)) return;
    const itemId = params.itemId;
    if (method === 'item/started' || method === 'item/completed') {
      this.item(params.item, method === 'item/completed');
    } else if (method === 'turn/completed') {
      for (const item of array(turn.items)) this.item(item, true);
    } else if (method === 'item/agentMessage/delta' && typeof itemId === 'string') {
      this.row('agent_message', itemId);
      if (typeof params.delta === 'string') {
        if (!this.messages.has(itemId)) this.messages.set(itemId, []);
        this.messages.get(itemId).push(params.delta);
      }
    } else if (method === 'item/reasoning/summaryTextDelta' && typeof itemId === 'string' && Number.isInteger(params.summaryIndex ?? 0)) {
      this.reasoning(itemId, params.summaryIndex ?? 0, params.delta, true);
    } else if (method === 'item/commandExecution/outputDelta' && typeof itemId === 'string') {
      const command = this.command(itemId);
      command.output = (command.output + text(params.delta, 4000)).slice(-4000);
    } else if (method === 'item/tool/call' && params.tool === 'ask_gemini' && typeof params.callId === 'string') {
      this.ask(params.callId, params.arguments, 'pending');
      if (typeof id === 'string' || Number.isInteger(id)) this.requestIds.set(id, params.callId);
    } else if (method === 'serverRequest/resolved' && this.requestIds.has(params.requestId)) {
      const callId = this.requestIds.get(params.requestId);
      this.requestIds.delete(params.requestId);
      this.row('ask_gemini', callId).status = 'resolved';
    } else if (method === 'thread/tokenUsage/updated') {
      this.usage = normalizeUsage(firstObject(raw.runUsage, params.tokenUsage?.total, params.tokenUsage?.last));
    }
  }

  read(fd, size, record) {
    this.offset = visitJournal(fd, size, this.offset, (raw) => this.event(raw, record));
  }

  textPage(value) {
    if (this.lastTextPage?.value === value) return this.lastTextPage.page;
    const page = pageText(value, 0);
    this.lastTextPage = { value, page };
    if (page.next_text_offset === null) return page;
    let latest = [...this.transcripts].at(-1);
    if (!latest || latest[1] !== value) {
      latest = [nextRevision++, value];
      this.transcripts.set(...latest);
      if (this.transcripts.size > 2) this.transcripts.delete(this.transcripts.keys().next().value);
    }
    page.text_revision = latest[0];
    return page;
  }
}

function readJournal(path, record) {
  let fd;
  try {
    try { fd = openSync(path, 'r'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const stat = fd === undefined ? null : fstatSync(fd, { bigint: true });
    const size = stat && Number(stat.size);
    const identity = JSON.stringify([stat?.dev.toString(), stat?.ino.toString(), record.codex_thread_id, record.turn_id]);
    let journal = journals.get(path);
    const version = stat && `${size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    if (!journal || journal.identity !== identity || (stat && (size < journal.size
        || (size === journal.size && journal.version !== version)))) journal = new Journal(identity);
    journals.delete(path);
    journals.set(path, journal);
    if (journals.size > 8) journals.delete(journals.keys().next().value);
    if (stat && journal.version !== version) {
      journal.read(fd, size, record);
      journal.messageText = null;
      journal.version = version;
      journal.size = size;
    }
    return journal;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readMemberActivity(record, sessionsDir) {
  const journal = readJournal(join(runDirectory(record.run_id, sessionsDir), 'events.jsonl'), record);
  const last = [...journal.rows.values()].at(-1);
  const progress = record.progress || {};
  return {
    steps: Math.max(journal.rows.size, Number(progress.steps) || Number(progress.event_count) || 0),
    activity: text(progress.last_message || (last?.type === 'command' && journal.commands.get(last.id)?.command)
      || last?.text || progress.phase || record.result?.text, 200),
    activityKind: last?.type || '',
  };
}

export function antigravityApplicationData(env = process.env) {
  const directory = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (typeof directory !== 'string' || !isAbsolute(directory)) return null;
  for (let path = directory; dirname(path) !== path; path = dirname(path)) {
    if (basename(path) === 'sidecar_data') return dirname(path);
  }
  return directory;
}

export function readCoordinatorActivity(conversationId, env = process.env) {
  const appData = antigravityApplicationData(env);
  if (!appData || !/^[A-Za-z0-9-]{1,128}$/.test(conversationId ?? '')) return null;
  const path = join(appData, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size) return null;
    const start = Math.max(0, stat.size - 256 * 1024);
    const tail = Buffer.alloc(stat.size - start);
    const size = readSync(fd, tail, 0, tail.length, start);
    const lines = tail.toString('utf8', 0, size).trimEnd().split('\n').slice(start ? 1 : 0);
    const steps = lines.map((line) => { try { return JSON.parse(line); } catch { return null; } });
    const last = steps.findLast(Boolean);
    if (!last) return null;
    const planner = steps.findLastIndex((step) => ['USER_INPUT', 'PLANNER_RESPONSE'].includes(step?.type));
    const calls = array(steps[planner]?.tool_calls);
    const results = steps.slice(planner + 1);
    const wait = calls.findIndex(({ name }) => name === 'swarm_wait' || name === 'gpt_board_wait');
    const idle = steps[planner]?.type === 'PLANNER_RESPONSE' && (
      !calls.length ? results.length === 0 : wait >= 0 && results.length === calls.length && results[wait]?.status === 'DONE');
    const state = last.type === 'ERROR_MESSAGE' ? 'stopped' : idle ? 'waiting' : 'working';
    const tool = calls.at(-1);
    return { state, steps: Number.isInteger(last.step_index) ? last.step_index + 1 : steps.length,
      activity: state === 'working' ? text(tool?.toolSummary || tool?.name || '', 200) : '',
      activityKind: tool ? 'tool' : '', transcriptMtime: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function resolveAllowedFileUri(file, { cwd, allowedRoots }) {
  if (typeof file !== 'string') return { allowed: false, reason: 'outside_workspace' };
  const raw = file.trim();
  if (!raw || /[\x00-\x1f\x7f]/.test(raw) || !allowedRoots.length) {
    return { allowed: false, reason: 'outside_workspace' };
  }
  try {
    let resolved;
    const windowsPath = /^[a-z]:[\\/]/i.test(raw);
    if (!windowsPath && /^[a-z][a-z\d+.-]*:/i.test(raw)) {
      if (!/^file:\/\//i.test(raw)) return { allowed: false, reason: 'outside_workspace' };
      const parsed = new URL(raw);
      if (parsed.protocol !== 'file:' || parsed.hostname || parsed.username || parsed.password) {
        return { allowed: false, reason: 'outside_workspace' };
      }
      resolved = resolvePath(fileURLToPath(parsed));
    } else {
      if (!cwd && !isAbsolute(raw)) return { allowed: false, reason: 'outside_workspace' };
      resolved = resolvePath(cwd ? resolve(cwd, raw) : raw);
    }
    if (allowedRoots.some((base) => withinPath(resolved, base))) {
      return { allowed: true, uri: pathToFileURL(resolved).href };
    }
  } catch {
    // Unresolvable or malformed path stays restricted.
  }
  return { allowed: false, reason: 'outside_workspace' };
}

function stream(record, args, options) {
  const { sessionsDir } = options;
  const roots = workspaceScope(options);
  const journal = readJournal(join(runDirectory(record.run_id, sessionsDir), 'events.jsonl'), record);
  const offset = args.text_offset || 0;
  if (offset && args.text_revision !== undefined) {
    const prior = journal.transcripts.get(args.text_revision);
    return prior === undefined ? { stale_text_revision: true } : pageText(prior, offset);
  }
  const result = object(record.result);
  const progress = object(record.progress);
  const messages = journal.messageText ??= new Map([...journal.messages].map(([id, chunks]) => [id, chunks.join('')]));
  let fullText = typeof result.text === 'string' ? result.text : '';
  const prefix = typeof result.summary === 'string' ? `${result.summary}\n\n` : null;
  if (prefix && fullText.startsWith(prefix)) fullText = fullText.slice(prefix.length);
  fullText ||= [...messages.values()].filter(Boolean).join('\n\n') || text(progress.last_message, 1500);
  if (offset) return pageText(fullText, offset);
  const timeline = [...journal.rows.values()].slice(-(args.max_events ?? 60)).map((row) => {
    if (row.type === 'agent_message') return { ...row, text: text(messages.get(row.id), 1200) };
    if (row.type !== 'command') return row;
    const command = journal.commands.get(row.id);
    return { ...row, command: text(command.command, 600), exit_code: command.exit_code, output: command.output.slice(-600) };
  });
  let commands = [...journal.commands.values()];
  if (!commands.length) {
    const fallback = [result.verification?.commands, result.commands, progress.recent_commands].find((value) => array(value).length);
    commands = array(fallback).flatMap((command, index) => command && typeof command === 'object' && !Array.isArray(command)
      ? [{ id: String(index), command: text(command.command, 3000), exit_code: number(command.exit_code), output: text(command.output, 4000) }]
      : []);
  }
  const effectiveCwd = record.worktree_path || record.cwd || null;
  const reportedFiles = [
    ...journal.files,
    ...array(record.touched_files),
    ...array(progress.touched_files),
    ...array(progress.live_diff?.files).map((entry) => entry?.path),
    ...array(result.touched_files),
  ].filter((file) => typeof file === 'string' && file);
  const mergedFiles = dedupeTouchedPaths(reportedFiles, { cwd: effectiveCwd });
  const touched = withinBudget([...mergedFiles].reverse(), 8 * 1024).reverse();
  const cwd = typeof effectiveCwd === 'string' && isAbsolute(effectiveCwd) ? resolvePath(effectiveCwd) : null;
  const allowedRoots = workspaceFileRoots(record, roots);
  const candidateFiles = [];
  const seenFiles = new Set();
  const addCandidate = (file) => {
    if (typeof file !== 'string' || seenFiles.has(file)) return;
    seenFiles.add(file);
    candidateFiles.push(file);
  };
  for (const file of touched) addCandidate(file);
  for (const file of withinBudget(reportedFiles.reverse(), 8 * 1024)) addCandidate(file);
  for (const row of timeline) {
    if (row.type === 'files') {
      for (const file of array(row.paths)) addCandidate(file);
    } else if (row.type === 'ask_gemini') {
      for (const file of array(row.arguments?.media_paths)) addCandidate(file);
    }
  }
  for (const file of array(record.pending_tool_call?.arguments?.media_paths)) addCandidate(file);
  const uris = [];
  const restricted = [];
  for (const file of candidateFiles) {
    const check = resolveAllowedFileUri(file, { cwd, allowedRoots });
    if (check.allowed) uris.push([file, check.uri]);
    else restricted.push([file, check.reason]);
  }
  const summary = runSummary(record);
  const rawUsage = firstObject(result.usage, journal.usage, progress.token_usage, record.usage);
  const totals = normalizeUsage(rawUsage);
  const tps = outputTokensPerSec(totals, summary.elapsed_sec)
    ?? (Number.isFinite(rawUsage.output_tokens_per_sec) ? rawUsage.output_tokens_per_sec : null)
    ?? summary.tokens_per_sec ?? null;
  return {
    run: { ...summary, usage: totals, ...(tps != null ? { tokens_per_sec: tps } : {}) }, timeline: withinBudget(timeline.reverse(), 56 * 1024).reverse(),
    ...journal.textPage(fullText), commands: withinBudget(commands.reverse(), 48 * 1024).reverse(),
    next_goal_offset: pageText(record.goal, 0, GOAL_BYTES).next_text_offset,
    touched_files: touched, file_uris: Object.fromEntries(withinBudget(uris, 24 * 1024)),
    restricted_files: Object.fromEntries(withinBudget(restricted, 8 * 1024)), usage: totals,
    cache_hit_rate: cacheHitRatio(totals),
    ...(tps != null ? { tokens_per_sec: tps } : {}),
  };
}


export async function runLiveOperation(operation, args, options) {
  const schema = Object.hasOwn(LIVE_OPERATIONS, operation) && LIVE_OPERATIONS[operation];
  if (!schema) throw Object.assign(new Error('Unknown Live operation.'), { status: 404 });
  checkArgs(operation, args, schema);
  if (operation === 'runs') return listRuns(args, options);
  if (operation === 'open') {
    const data = await listRuns(args, options);
    let record;
    if (args.run_id) {
      try { record = readRunCached(args.run_id, options.sessionsDir); } catch (error) {
        if (error.status !== 404) throw error;
      }
      const sidecarConversation = data.scope === 'session' && data.bound_conversation_id === options.conversationId
        ? options.conversationId : null;
      if (record && ((!recordInWorkspace(record, workspaceScope(options)) && !recordBoundAcrossWorkspaces(record, sidecarConversation)) ||
          (data.scope === 'session' && (!data.bound_conversation_id ||
           record.host_conversation_id !== data.bound_conversation_id)))) record = null;
      if (record) record = await refreshRun(record, options);
    }
    return { ...data, run_id: record?.run_id ?? null, requested_run: Boolean(record),
      stream: record ? stream(record, {}, options) : null };
  }
  const record = workspaceRun(args.run_id, options);
  if (operation === 'stream') {
    const refreshed = await refreshRun(record, options);
    if (args.goal_offset !== undefined) {
      const page = pageText(record.goal, args.goal_offset, GOAL_BYTES);
      return { goal: page.full_text, next_goal_offset: page.next_text_offset };
    }
    return stream(refreshed, args, options);
  }
  if (operation === 'reply') {
    if (!args.message.trim()) throw Object.assign(new Error('A reply message is required.'), { status: 400 });
    if (record.pending_tool_call?.tool !== 'ask_gemini') throw Object.assign(new Error('Run has no pending ask_gemini call.'), { status: 409 });
    return replyToolCall(args.run_id, args.call_id, args.message, options);
  }
  if (operation === 'approve') {
    const result = resolvePendingApproval(args.run_id, args, { sessionsDir: options.sessionsDir });
    runStateCache.delete(join(runDirectory(args.run_id, options.sessionsDir), 'state.json'));
    return result;
  }
  if (operation === 'checkpoint-diff') {
    const checkpointOid = args.checkpoint_oid || record.turn_checkpoint_oid;
    if (!checkpointOid) throw Object.assign(new Error('Run has no recorded workspace checkpoint.'), { status: 409 });
    const targetCwd = record.worktree_path || record.cwd;
    if (!targetCwd) throw Object.assign(new Error('Run has no target workspace.'), { status: 409 });
    const diffRes = diffWorkspaceCheckpoint(targetCwd, checkpointOid, { env: options.env || process.env });
    return {
      ok: true,
      run_id: record.run_id,
      checkpoint_oid: checkpointOid,
      changed: diffRes.changed,
      diff: diffRes.diff,
      stat: diffRes.stat,
      files: diffRes.files,
      repo_root: diffRes.repo_root,
    };
  }
  if (operation === 'rollback') {
    if (ACTIVE_STATES.has(record.state)) {
      throw Object.assign(new Error('Cannot roll back while run is actively executing; interrupt it first.'), { status: 409 });
    }
    const checkpointOid = args.checkpoint_oid || record.turn_checkpoint_oid;
    if (!checkpointOid) throw Object.assign(new Error('Run has no recorded workspace checkpoint.'), { status: 409 });
    const targetCwd = record.worktree_path || record.cwd;
    if (!targetCwd) throw Object.assign(new Error('Run has no target workspace.'), { status: 409 });
    const rbRes = rollbackWorkspaceCheckpoint(targetCwd, checkpointOid, { env: options.env || process.env });
    const stateFile = join(runDirectory(record.run_id, options.sessionsDir), 'state.json');
    try {
      updateRunState(stateFile, (latest) => ({
        ...latest,
        rolled_back_to: checkpointOid,
        rolled_back_at: new Date().toISOString(),
      }), { sessionsDir: options.sessionsDir });
      runStateCache.delete(stateFile);
    } catch { /* Best-effort metadata persistence after successful rollback. */ }
    return {
      ok: true,
      run_id: record.run_id,
      rolled_back_to: checkpointOid,
      restored_files: rbRes.restored_files,
      removed_files: rbRes.removed_files,
    };
  }
  if (operation === 'retry') {
    if (isLiveActiveState(record.state)) {
      throw Object.assign(new Error('Run is still active; interrupt it before retrying.'), { status: 409 });
    }
    if (!RETRYABLE_STATES.has(record.state)) {
      throw Object.assign(new Error(`Run in state '${record.state}' cannot be retried; only failed, interrupted, cancelled, or stopped runs can be retried.`), { status: 409 });
    }
    if (typeof record.goal !== 'string' || !record.goal.trim()) {
      throw Object.assign(new Error('Run has no recorded goal to retry.'), { status: 409 });
    }
    const targetCwd = record.source_cwd || record.cwd;
    if (!targetCwd) throw Object.assign(new Error('Run has no recorded workspace directory.'), { status: 409 });
    const overrideModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
    const overrideTier = typeof args.tier === 'string' && args.tier.trim() ? args.tier.trim() : undefined;
    const overrideEffort = typeof args.reasoning_effort === 'string' && args.reasoning_effort.trim() ? args.reasoning_effort.trim() : undefined;
    const retryArgs = {
      goal: record.goal,
      cwd: targetCwd,
      workspace: record.worktree_path ? 'share' : 'inherit',
      access: record.access || (record.sandbox === 'read-only' ? 'inspect' : 'change'),
      background: true,
      fresh: true,
      ...(record.title ? { title: record.title } : {}),
      ...(record.host_conversation_id || options.conversationId ? { host_conversation_id: record.host_conversation_id || options.conversationId } : {}),
      ...(record.verify_cmd ? { verify_cmd: record.verify_cmd } : {}),
      ...(Number.isInteger(record.max_verify_retries) ? { max_verify_retries: record.max_verify_retries } : {}),
      ...(Array.isArray(record.owned_paths) && record.owned_paths.length ? { owned_paths: record.owned_paths } : {}),
      ...(record.owned_base_ref ? { owned_base_ref: record.owned_base_ref } : {}),
      ...(Number.isFinite(record.execution_timeout_sec) && record.execution_timeout_sec > 0 ? { timeout_sec: record.execution_timeout_sec } : {}),
      ...(overrideModel ? { model: overrideModel } : (record.model ? { model: record.model } : {})),
      ...(!overrideModel && record.cli ? { cli: record.cli } : {}),
      ...(overrideTier ? { tier: overrideTier } : (record.tier ? { tier: record.tier } : {})),
      ...(overrideEffort ? { reasoning_effort: overrideEffort } : (record.applied_effort ? { reasoning_effort: record.applied_effort } : {})),
    };
    const dispatch = options.dispatchRunImpl || dispatchRun;
    const launched = await dispatch(retryArgs, {
      configPath: options.configPath,
      sessionsDir: options.sessionsDir,
      magpieConfigDir: options.magpieConfigDir,
      probeTimeoutMs: options.probeTimeoutMs,
      env: options.env || process.env,
      returnRecord: true,
    });
    return {
      ok: true,
      retried_from: record.run_id,
      run_id: launched.run_id,
      run: runSummary(launched, true),
    };
  }
  if (operation === 'steer') return steerRun(args.run_id, args.message, options);
  return interruptRun(args.run_id, options);
}

export { workspaceRun };

const RUN_ID = { type: 'string', pattern: '^[0-9a-f]{32}$' };
const SCOPE = {
  host_conversation_id: { type: 'string', description: 'Antigravity conversation to bind to.' },
  scope: { type: 'string', enum: ['session', 'all'], default: 'session' },
};
const STRING = { type: 'string' };
const BOOL = { type: 'boolean' };

export const LIVE_OPERATIONS = {
  runs: { properties: { limit: { type: 'integer', minimum: 1, maximum: 50 },
    offset: { type: 'integer', minimum: 0 }, include_consults: BOOL, session_id: STRING, ...SCOPE } },
  stream: { properties: {
    run_id: RUN_ID, max_events: { type: 'integer', minimum: 1, maximum: 200 },
    text_offset: { type: 'integer', minimum: 0 }, text_revision: { type: 'integer', minimum: 1 },
    goal_offset: { type: 'integer', minimum: 0 },
  }, required: ['run_id'] },
  interrupt: { properties: { run_id: RUN_ID }, required: ['run_id'] },
  steer: { properties: { run_id: RUN_ID, message: STRING }, required: ['run_id', 'message'] },
  reply: { properties: {
    run_id: RUN_ID, call_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,200}$' }, message: STRING,
  }, required: ['run_id', 'call_id', 'message'] },
  approve: { properties: {
    run_id: RUN_ID,
    approval_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
    scope: { type: 'string', enum: ['session', 'workspace', 'cwd', 'once'] },
    decision: { type: 'string', enum: [...VALID_APPROVAL_DECISIONS] },
    pattern: STRING,
    feedback: STRING,
  }, required: ['run_id', 'approval_id', 'decision'] },
  'checkpoint-diff': { properties: {
    run_id: RUN_ID,
    checkpoint_oid: { type: 'string', pattern: '^[0-9a-f]{7,64}$' },
  }, required: ['run_id'] },
  rollback: { properties: {
    run_id: RUN_ID,
    checkpoint_oid: { type: 'string', pattern: '^[0-9a-f]{7,64}$' },
  }, required: ['run_id'] },
  retry: { properties: {
    run_id: RUN_ID,
    model: STRING,
    tier: STRING,
    reasoning_effort: STRING,
  }, required: ['run_id'] },
  open: { properties: { run_id: RUN_ID, ...SCOPE } },
};

export function checkArgs(name, args, { properties, required = [] }) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some((key) => !Object.hasOwn(properties, key)) || required.some((key) => !Object.hasOwn(args, key))) {
    throw Object.assign(new Error(`Unexpected or missing arguments for ${name}.`), { status: 400 });
  }
  for (const [key, value] of Object.entries(args)) {
    const field = properties[key];
    if (field.type === 'object') {
      checkArgs(key, value, field);
      continue;
    }
    let valid;
    if (field.type === 'string') {
      valid = typeof value === 'string' && (!field.pattern || new RegExp(field.pattern).test(value))
        && (!field.enum || field.enum.includes(value));
    } else if (field.type === 'array') {
      valid = Array.isArray(value) && field.items.type === 'string' && value.every((item) => typeof item === 'string');
    } else if (field.type === 'boolean') {
      valid = typeof value === 'boolean';
    } else {
      valid = (field.type === 'integer' ? Number.isSafeInteger(value) : Number.isFinite(value))
        && value >= (field.minimum ?? -Infinity) && value <= (field.maximum ?? Infinity);
    }
    if (!valid) throw Object.assign(new Error(`Invalid ${key}.`), { status: 400 });
  }
}
