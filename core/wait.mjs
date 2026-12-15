#!/usr/bin/env node
import { closeSync, existsSync, openSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { pidAlive } from '../magpie_plugin/lib/app-server-process.mjs';
import { ACTIVE_STATES, buildReplyCommand, changedFiles, childRuns, compactRunReceipt, nextPollDelay, pendingToolCalls, readRun, refreshRun, replyFields, runDirectory, waitForRuns } from './runs.mjs';
import { detectSystemAttention, getBoardHead, listChannels, listRoster, mentionMatchesAgent, openSwarmDb, readBoardMessages } from './swarm-bus.mjs';

import { restoreCommandOutput } from './command-output.mjs';
import { visitJournal } from './run-journal.mjs';
import { ALL, activeAt, countsUnread, mentionsIn } from './swarm-channels.mjs';

const HEARTBEAT_SEC = 30;
const configuredStaleSec = Number(process.env.GEMPT_WAIT_STALE_SEC);
const STALE_SEC = Number.isFinite(configuredStaleSec) && configuredStaleSec >= 0 ? configuredStaleSec : 180;
const configuredRepeatFail = Number(process.env.GEMPT_WAIT_REPEAT_FAIL_THRESHOLD);
const REPEAT_FAIL_THRESHOLD = Number.isFinite(configuredRepeatFail) && configuredRepeatFail >= 0 ? configuredRepeatFail : 8;
const COMPLETE_COMPACT_BYTES = 16 * 1024;
const FULL_COMMAND_BYTES = 1024;
const FULL_OUTPUT_TAIL_BYTES = 2048;
const WAIT_FAILURE_STATES = new Set(['failed', 'interrupted', 'cancelled', 'canceled', 'stopped', 'timed_out', 'outcome_unknown']);
const monitorUsage = '[--compact] [--heartbeat-sec N] [--stale-sec N]';
export const waitUsage = (command) => `Usage: ${command} [--all [--fail-fast]] [--full | --raw] ${monitorUsage} RUN_ID[,RUN_ID...] [RUN_ID ...]\n`
  + `       ${command} --children RUN_ID [--heartbeat-sec N]\n`
  + `       ${command} --board SWARM_ID [--since SEQ] [--channel NAME] [--all-messages] ${monitorUsage}`;
export const STATUS_USAGE = 'Usage: gempt status [RUN_ID | --run-id RUN_ID | --run-ids RUN_ID[,RUN_ID...]] [--wait | --wait-all] [--heartbeat-sec N] [--stale-sec N] [--config PATH] [--json]';

function timestamp(value) {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  return Date.parse(value) || 0;
}

function lookupRecord(records, ...keys) {
  for (const key of keys) {
    if (!key) continue;
    const record = records instanceof Map ? records.get(key) : records?.[key];
    if (record) return record;
  }
  return null;
}

export function filterStaleSystemAttention(systemAttention, {
  roster = [], messages = [], records = new Map(), since = 0,
} = /** @type {Record<string, any>} */ ({})) {
  const sinceMessage = messages.find((message) => Number(message.seq) === Number(since));
  const sinceAt = timestamp(sinceMessage?.created_at ?? sinceMessage?.time);
  const activeRecords = records instanceof Map ? [...records.values()] : Object.values(records || {});
  const activeStarts = activeRecords.filter((record) => ACTIVE_STATES.has(record?.state))
    .map((record) => [record.started_at, record.created_at].map(timestamp).find(Boolean)).filter(Boolean);
  const runWatermark = activeStarts.length ? Math.min(...activeStarts) : 0;
  const watermark = Math.max(sinceAt, runWatermark);
  if (!watermark) return systemAttention;
  return systemAttention.filter((item) => {
    if (item.kind !== 'error') return true;
    const worker = roster.find((entry) => entry.name === item.agent || entry.run_id === item.run_id);
    const record = lookupRecord(records, item.run_id, worker?.run_id, worker?.name, item.agent);
    const ownStart = record && ACTIVE_STATES.has(record.state)
      ? [record.started_at, record.created_at].map(timestamp).find(Boolean) : 0;
    const threshold = Math.max(watermark, ownStart);
    const eventMessage = item.seq === undefined ? null : messages.find((message) => Number(message.seq) === Number(item.seq));
    const eventAt = [item.timestamp, item.created_at, item.time, item.at, eventMessage?.created_at, eventMessage?.time,
      record?.finished_at, worker?.updated_at, record?.updated_at].map(timestamp).find(Boolean);
    return !eventAt || eventAt >= threshold;
  });
}

function activity(record, sessionsDir, fallback) {
  const directory = runDirectory(record.run_id, sessionsDir);
  const journal = join(directory, 'events.jsonl');
  const stats = statSync(journal, { throwIfNoEntry: false });
  return { journal, stats, updated: Math.max(fallback, stats?.mtimeMs ?? 0,
    statSync(join(directory, 'state.json'), { throwIfNoEntry: false })?.mtimeMs ?? 0,
    timestamp(record.progress?.updated_at), timestamp(record.updated_at), timestamp(record.started_at), timestamp(record.created_at)) };
}

/** @param {Record<string, any>} info */
function journalHeartbeat({ journal, stats }, cache) {
  if (!stats?.size) return {};
  let tail = cache.get(journal);
  if (!tail || tail.inode !== stats.ino || tail.offset > stats.size) {
    tail = { inode: stats.ino, offset: 0 };
    cache.set(journal, tail);
  }
  if (tail.offset === stats.size) return tail;
  let fd;
  try {
    fd = openSync(journal, 'r');
    tail.offset = visitJournal(fd, stats.size, tail.offset, (event) => {
      const { method, params } = event;
      const item = params?.item;
      const command = item?.command ?? params?.command ?? event.command;
      if (typeof command === 'string' && command) tail.command = command;
      if (item?.type === 'commandExecution' && Number.isInteger(item.exitCode)) {
        if (item.exitCode !== 0) {
          tail.consecutiveFailures = (tail.consecutiveFailures || 0) + 1;
          tail.sameCmdFailStreak = tail.lastFailCmd === item.command ? (tail.sameCmdFailStreak || 0) + 1 : 1;
          tail.lastFailCmd = item.command || '';
        } else {
          tail.consecutiveFailures = 0;
          tail.sameCmdFailStreak = 0;
          tail.lastFailCmd = '';
        }
      }
      tail.error = undefined;
      tail.willRetry = false;
      if ((method ?? event.type) === 'error') {
        const detail = params?.error ?? event.error ?? params ?? event;
        tail.error = detail.message ?? (typeof detail === 'string' ? detail : JSON.stringify(detail));
        tail.willRetry = Boolean(params?.willRetry ?? event.willRetry);
      }
    });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return tail;
}

function preview(value) {
  const line = String(value).replace(/\s+/g, ' ').trim();
  return line.length <= 80 ? line : `${line.slice(0, 79).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

export function waitMonitor(heartbeatSec, staleSec, sessionsDir, warnOnly = false, options = /** @type {Record<string, any>} */ ({})) {
  const started = performance.now();
  const wallStart = Date.now();
  const journalCache = new Map();
  const warnedStale = new Set();
  const warnedRepeatFail = new Map();
  const stallWarningSince = new Map();
  const hardStallEnabled = options.hardStall ?? (String(process.env.GEMPT_WAIT_HARD_STALE || '1').trim() !== '0');
  const hardMultiplier = Number(options.hardMultiplier) > 1 ? Number(options.hardMultiplier) : 2;
  const hardStaleSec = staleSec > 0 ? staleSec * hardMultiplier : 0;
  const stallWarningPersistSec = Number.isFinite(options.stallWarningPersistSec)
    ? options.stallWarningPersistSec
    : Math.min(staleSec, 60);
  let nextHeartbeat = heartbeatSec * 1000;
  let previousSummary;
  return {
    inspect(entries, boardHead) {
      const elapsed = performance.now() - started;
      const now = Date.now();
      const heartbeat = heartbeatSec > 0 && elapsed >= nextHeartbeat;
      const summaries = [];
      const updates = [];
      const stalls = new Map();
      for (const { label, record, updated = 0, active = ['queued', 'running'].includes(record?.state) } of entries) {
        if (record?.worker_pid_exited || (record?.state === 'running'
            && Number.isSafeInteger(record.pid) && record.pid > 0 && !pidAlive(record.pid))) {
          stalls.set(label, { stalled: true, stale_sec: staleSec, reason: 'worker_pid_exited' });
          continue;
        }
        if (!active) continue;
        const info = record ? activity(record, sessionsDir, updated) : { updated };
        const age = Math.max(0, now - (info.updated || wallStart));
        const tail = journalHeartbeat(info, journalCache);
        if (staleSec > 0 && age >= staleSec * 1000) {
          if (!warnOnly) {
            stalls.set(label, { stalled: true, stale_sec: staleSec, reason: 'no_progress' });
          } else {
            if (!warnedStale.has(label)) {
              warnedStale.add(label);
              const liveness = Number.isSafeInteger(record?.pid) && record.pid > 0 ? (pidAlive(record.pid) ? 'alive' : 'dead') : 'unknown';
              console.error(`[gempt-wait] stale: ${label || record?.run_id || 'worker'} has no progress for ${Math.floor(age / 1000)}s (threshold=${staleSec}s, hard_threshold=${hardStaleSec}s, worker_pid=${liveness})`);
            }
            if (hardStallEnabled && hardStaleSec > 0 && age >= hardStaleSec * 1000
                && !(tail.willRetry && elapsed < staleSec * 1000)) {
              stalls.set(label, {
                stalled: true,
                stale_sec: staleSec,
                hard_stale_sec: hardStaleSec,
                elapsed_stale_sec: Math.floor(age / 1000),
                reason: 'no_progress',
              });
            }
          }
        } else if (age < staleSec * 1000) {
          warnedStale.delete(label);
        }
        const stallWarning = record?.progress?.stall_warning;
        if (staleSec > 0 && hardStallEnabled && stallWarning) {
          const observed = stallWarningSince.get(label);
          const reportedSince = timestamp(record?.progress?.stall_warning_since);
          const since = observed ? observed.since : (reportedSince > 0 ? Math.min(reportedSince, now) : now);
          if (!observed) {
            stallWarningSince.set(label, { text: stallWarning, since });
            console.error(`[gempt-wait] stall_warning: ${label || record?.run_id || 'worker'} ${stallWarning}`);
          }
          if (!stalls.has(label) && now - since >= Math.max(0, stallWarningPersistSec) * 1000) {
            stalls.set(label, {
              stalled: true,
              stale_sec: staleSec,
              reason: 'stall_warning',
              stall_warning: stallWarning,
            });
          }
        } else if (!stallWarning) {
          stallWarningSince.delete(label);
        }
        const failStreak = tail.consecutiveFailures || 0;
        const sameStreak = tail.sameCmdFailStreak || 0;
        const hitRepeat = (REPEAT_FAIL_THRESHOLD > 0 && failStreak >= REPEAT_FAIL_THRESHOLD) || sameStreak >= 5;
        if (hitRepeat) {
          const prevWarned = warnedRepeatFail.get(label) || 0;
          if (failStreak >= prevWarned + 5 || prevWarned === 0) {
            warnedRepeatFail.set(label, failStreak);
            console.error(`[gempt-wait] warning: ${label || record?.run_id || 'worker'} repeat command failures (streak=${failStreak}, same_cmd=${sameStreak}, last_cmd=${JSON.stringify(preview(tail.lastFailCmd || tail.command || ''))})`);
          }
        } else if (failStreak === 0) {
          warnedRepeatFail.delete(label);
        }
        if (heartbeat) {
          const phase = record?.progress?.phase || record?.state || 'working';
          const command = (info.stats?.mtimeMs > timestamp(record?.progress?.updated_at) && tail.command)
            || record?.progress?.recent_commands?.at(-1)?.command;
          const tps = record?.progress?.token_usage?.output_tokens_per_sec;
          const warning = record?.progress?.stall_warning;
          summaries.push(`${warning ? `[STALL WARNING: ${warning}] ` : ''}${label ? `${label} ` : ''}${record?.state || 'working'} · phase=${phase}`
            + (Number.isFinite(tps) && tps > 0 ? ` · ${tps} tok/s` : '')
            + (failStreak >= 3 ? ` · fail_streak=${failStreak}` : '')
            + (command ? ` · last_cmd=${JSON.stringify(preview(command))}` : '')
            + (tail.error ? ` · error=${JSON.stringify(preview(tail.error))}` : ''));
          updates.push(` · updated ${Math.floor(age / 1000)}s ago`);
        }
      }
      if (heartbeat) {
        const seconds = Math.floor(elapsed / 1000);
        nextHeartbeat = (Math.floor(elapsed / (heartbeatSec * 1000)) + 1) * heartbeatSec * 1000;
        const head = boardHead === undefined ? '' : `board head=#${boardHead} · `;
        const summary = JSON.stringify([boardHead, summaries]);
        if (summary !== previousSummary) {
          previousSummary = summary;
          const lines = summaries.map((line, index) => line + updates[index]);
          console.error(`[gempt-wait ${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s] ${head}${lines.join(' | ') || 'waiting'}`);
        }
      }
      return stalls;
    },
  };
}

function compactWaitReceipt(record, stall) {
  const receipt = compactRunReceipt(record, stall);
  if (!receipt.truncated || stall || ACTIVE_STATES.has(record.state)) return receipt;
  const text = record.result?.text || record.progress?.last_message || '';
  if (text.length > COMPLETE_COMPACT_BYTES) return receipt;
  const { truncated, ...complete } = receipt;
  complete.text = text;
  return Buffer.byteLength(JSON.stringify(complete)) <= COMPLETE_COMPACT_BYTES ? complete : receipt;
}

function commandExcerpt(value, limit, tail = false) {
  if (value.length <= limit && Buffer.byteLength(JSON.stringify(value)) <= limit + 2) return value;
  const chars = Array.from(tail ? value.slice(-limit) : value.slice(0, limit));
  if (tail) chars.reverse();
  let length = 0;
  for (const char of chars) {
    limit -= Buffer.byteLength(JSON.stringify(char)) - 2;
    if (limit < 0 || !char.isWellFormed()) break;
    length++;
  }
  const kept = chars.slice(0, length);
  return (tail ? kept.reverse() : kept).join('');
}

function summarizeCommand(entry, reportedFailures = []) {
  if (!entry) return entry;
  const { output, output_tail, ...summary } = entry;
  const { command } = summary;
  if (typeof command === 'string') {
    summary.command = commandExcerpt(command, FULL_COMMAND_BYTES);
    if (summary.command !== command) summary.command_bytes ??= Buffer.byteLength(command);
  }
  if (typeof output === 'string') summary.output_bytes ??= Buffer.byteLength(output);
  const failure = output_tail || output;
  if (Number.isInteger(entry.exit_code) && entry.exit_code !== 0 && typeof failure === 'string' && failure
      && !reportedFailures.some(other => other?.command === command && other?.exit_code === entry.exit_code
        && (other.output_tail || other.output) === failure)) {
    summary.output_tail = commandExcerpt(failure, FULL_OUTPUT_TAIL_BYTES, true);
  }
  return summary;
}

export function fullRunReceipt(record, { raw = false, sessionsDir } = /** @type {Record<string, any>} */ ({})) {
  record = restoreCommandOutput(record, raw && record.run_id ? runDirectory(record.run_id, sessionsDir) : null, raw);
  const { before, after, config_path, source, pid, ...receipt } = record;
  const files = changedFiles(record);
  if (files) receipt.changed_files = files;
  const { result, progress } = record;
  const verification = result?.verification;
  if (Array.isArray(verification?.checks)) {
    const checks = raw ? verification.checks.map(check => check?.exit_code && check.output
      ? { ...check, output_tail: check.output } : check) : verification.checks.map(check => summarizeCommand(check));
    receipt.result = { ...result, verification: { ...verification, checks } };
  }
  if (!raw) {
    const commands = Array.isArray(result?.commands) ? result.commands : [];
    if (commands.length) receipt.result = { ...receipt.result, commands: commands.map(entry => summarizeCommand(entry)) };
    if (progress) {
      const { last_message, recent_commands } = progress;
      receipt.progress = { ...progress };
      if (typeof result?.text === 'string' && last_message && result.text.endsWith(last_message)) {
        delete receipt.progress.last_message;
      }
      if (Array.isArray(recent_commands)) {
        const reportedFailures = [commands, record.failed_commands, verification?.checks]
          .filter(Array.isArray).flat().filter(entry => Number.isInteger(entry?.exit_code) && entry.exit_code !== 0);
        receipt.progress.recent_commands = recent_commands.map(entry => summarizeCommand(entry, reportedFailures));
      }
    }
    if (result?.text && receipt.text === result.text) delete receipt.text;
  }
  return { ...receipt, ...replyFields(record) };
}

function compactRoster(roster) {
  return roster.map(({ name, state, cli, model, run_id, session_id, last_seq, parked_on, error, task_summary }) => ({
    name, state, cli, model, run_id, session_id, last_seq, parked_on, error, task_summary,
  }));
}

function rosterSignature(roster) {
  return roster.map((w) => `${w.name}:${w.state}:${w.run_id || ''}:${w.parked_on || ''}:${w.error || ''}`).join('|');
}

function isAttentionWorker(worker) {
  return worker.state === 'waiting_reply'
    || worker.state === 'failed'
    || worker.state === 'interrupted'
    || (worker.state === 'stopped' && Boolean(worker.error));
}

export async function waitForBoard(swarmId, {
  since = 0, allMessages = false, channel, sessionsDir, pollIntervalMs, timeoutMs = Infinity,
  heartbeatSec = HEARTBEAT_SEC, staleSec = STALE_SEC, staleSecExplicit = false,
} = /** @type {Record<string, any>} */ ({})) {
  const after = Math.max(0, Math.trunc(Number(since) || 0));
  const deadline = Number.isFinite(timeoutMs) ? performance.now() + timeoutMs : Infinity;
  const monitor = waitMonitor(heartbeatSec, staleSec, sessionsDir, !staleSecExplicit);
  const monitorMs = Math.min(heartbeatSec || Infinity, staleSec || Infinity) * 1000;
  const db = await openSwarmDb(sessionsDir);
  try {
    const initialRoster = await listRoster(swarmId, { includeKilled: false, db });
    const initialSig = rosterSignature(initialRoster);
    let previousRoster = initialRoster;
    let delayMs = pollIntervalMs;
    let previousHead = -1, previousSig, history = [], channels = [];
    const lastPostByWorker = new Map();
    const questionsBySeq = new Map();
    let messages = [], matching = [], system_attention = [], detectedAttention = [];
    while (true) {
      const [head, roster] = await Promise.all([
        getBoardHead(swarmId, { db }),
        listRoster(swarmId, { includeKilled: false, db }),
      ]);
      const boardChanged = head !== previousHead;
      if (boardChanged) {
        const fresh = await readBoardMessages(swarmId, { since: Math.max(0, previousHead), limit: Infinity, db });
        history = history.concat(fresh);
        channels = await listChannels(swarmId, { db });
        previousHead = fresh.at(-1)?.seq ?? head;
        const active = activeAt(channels, fresh);
        const visible = (m) => m.seq > after && (!channel || channel === ALL || m.channel === channel) && countsUnread(m);
        for (const message of fresh) {
          if (countsUnread(message)) lastPostByWorker.set(message.from_agent, message.created_at);
          if (message.kind === 'question') questionsBySeq.set(message.seq, message);
        }
        messages = messages.concat(fresh.filter(visible));
        matching = allMessages ? messages : fresh.filter((m, i) => visible(m) && m.from_agent !== 'coordinator' &&
          (m.kind === 'question' || mentionMatchesAgent(m.mentions, 'coordinator') ||
            mentionsIn(m.text, 'coordinator', [ALL], active[i])));
      }
      const records = new Map();
      for (const worker of roster) {
        if (!worker.run_id) continue;
        try {
          const record = readRun(worker.run_id, sessionsDir);
          if ((!record.swarm_id || record.swarm_id === swarmId) && (!record.swarm_agent || record.swarm_agent === worker.name)) {
            records.set(worker.name, record);
          }
        } catch (error) {
          if (error.status !== 400 && error.status !== 404) throw error;
        }
      }
      const stalls = monitor.inspect(roster.map((worker) => {
        const record = records.get(worker.name);
        const lastPost = lastPostByWorker.get(worker.name);
        return { label: worker.name, record, updated: Math.max(timestamp(worker.updated_at), timestamp(lastPost)),
          active: worker.state === 'working' && !worker.parked_on?.startsWith('board_wait')
            && (!record || ['queued', 'running'].includes(record.state)) };
      }), previousHead);
      const pending = roster.flatMap((worker) => {
        const record = records.get(worker.name);
        const calls = pendingToolCalls(record);
        if (calls.length) return calls.map((call) => ({
          agent: worker.name, run_id: record.run_id, state: record.state,
          call_id: call.call_id, question: call.arguments?.question,
          reply_command: buildReplyCommand(record.run_id, call.call_id),
        }));
        if (worker.state === 'waiting_reply' && worker.parked_on?.startsWith('board_ask:')) {
          const question = questionsBySeq.get(Number(worker.parked_on.slice('board_ask:'.length)));
          if (question) return [{ agent: worker.name, state: 'waiting_reply', ...boardQuestion(question) }];
        }
        return [];
      });
      const anyWorking = roster.some((w) => w.state === 'working');
      const sig = rosterSignature(roster);
      const changed = boardChanged || sig !== previousSig;
      if (changed) {
        detectedAttention = detectSystemAttention(null, roster, history, channels);
        previousSig = sig;
      }
      system_attention = filterStaleSystemAttention(detectedAttention, { roster, messages: history, records, since: after });
      const liveErrorAgents = new Set(system_attention.filter((item) => item.kind === 'error').map((item) => item.agent));
      const attention = roster.some((worker) => isAttentionWorker(worker)
        && !(worker.error && ['failed', 'interrupted', 'stopped'].includes(worker.state) && !liveErrorAgents.has(worker.name)));
      const allIdleWithChange = roster.length > 0 && !anyWorking && (messages.length || sig !== initialSig);
      const remaining = deadline - performance.now();
      if (pending.length || stalls.size || matching.length > 0 || system_attention.some((item) => item.kind === 'stall')
          || attention || allIdleWithChange || remaining <= 0) {
        return {
          swarm_id: swarmId,
          head: previousHead,
          messages: messages.map((message) => {
            if (message.kind !== 'question') return message;
            const ask = pending.find((item) => item.agent === message.from_agent && item.call_id
              && item.call_id === message.meta?.call_id && item.run_id === message.meta?.run_id);
            if (ask) return { ...message, reply_command: ask.reply_command };
            return message.meta?.call_id ? message : { ...message, ...boardQuestion(message) };
          }),
          roster: compactRoster(roster).map((worker) => ({
            ...worker, ...replyFields(records.get(worker.name)), ...stalls.get(worker.name),
          })), system_attention,
          ...(pending.length ? { pending_questions: pending } : {}),
          ...(stalls.size ? { ...stalls.values().next().value } : {}),
        };
      }
      if (pollIntervalMs === undefined) {
        const rosterUpdated = roster.some((worker, index) => worker.updated_at !== previousRoster[index]?.updated_at
          || worker.board_capable !== previousRoster[index]?.board_capable);
        delayMs = nextPollDelay(delayMs, changed || rosterUpdated);
        previousRoster = roster;
      }
      await sleep(Math.min(delayMs, monitorMs, remaining));
    }
  } finally {
    db.close();
  }
}

function boardQuestion(message) {
  return { seq: message.seq, question: message.text,
    reply_command: `gempt board post --swarm ${message.swarm_id} --from coordinator --channel ${message.channel}`
      + ` --reply-to ${message.seq} --text "@${message.from_agent} <answer>"` };
}

export async function waitForChildren(parentRunId, { sessionsDir, configPath, env, heartbeatSec = HEARTBEAT_SEC } = /** @type {Record<string, any>} */ ({})) {
  const parent = readRun(parentRunId, sessionsDir);
  const monitor = waitMonitor(heartbeatSec, 0, sessionsDir);
  let runs = childRuns(parentRunId, sessionsDir);
  while (runs.length) {
    const joined = await waitForRuns(runs.map(({ run_id }) => run_id), { sessionsDir, configPath, env, waitAll: true, heartbeatSec,
      shouldReturn({ runs }) {
        monitor.inspect(Object.entries(runs).map(([label, record]) => ({ label: record.swarm_agent || label, record })));
        return Object.values(runs).some((run) => run.state === 'waiting_approval' || pendingToolCalls(run).length);
      },
    });
    const latest = childRuns(parentRunId, sessionsDir);
    runs = Object.values(joined.runs);
    if (runs.some((run) => ACTIVE_STATES.has(run.state)) || latest.length === runs.length) break;
    runs = latest;
  }
  const waiting = runs.some((run) => ACTIVE_STATES.has(run.state));
  return { parent_run_id: parentRunId, root_run_id: parent.root_run_id || parentRunId,
    state: waiting ? (runs.some((run) => run.state === 'waiting_approval') ? 'waiting_approval' : 'waiting_gemini')
      : runs.every((run) => run.state === 'finished') ? 'finished' : 'incomplete',
    children: runs.map((run) => {
      const receipt = compactRunReceipt(run);
      return { name: run.swarm_agent, run_id: run.run_id, state: run.state,
        ...(receipt.pending_approval ? { pending_approval: receipt.pending_approval } : {}),
        ...(receipt.text ? { text: commandExcerpt(receipt.text, 512) } : {}), ...(receipt.error ? { error: commandExcerpt(receipt.error, 256) } : {}),
        ...replyFields(run) };
    }) };
}

const WAIT_PENDING_STATES = ACTIVE_STATES;

async function waitForRunsFailFast(runIds, { sessionsDir, env, configPath, heartbeatSec, staleSec, monitor, stalls }) {
  const ids = String(runIds).split(',').map((id) => id.trim()).filter(Boolean);
  const monitorMs = Math.min(heartbeatSec || Infinity, staleSec || Infinity) * 1000;
  let delayMs;
  let previousActivity;
  while (true) {
    const runs = Object.fromEntries(await Promise.all(ids.map(async (id) =>
      [id, await refreshRun(readRun(id, sessionsDir), { sessionsDir, env, configPath })])));
    const entries = Object.entries(runs);
    const inspectedStalls = monitor.inspect(entries.map(([label, record]) => ({ label, record })));
    for (const [id, stall] of inspectedStalls) stalls.set(id, stall);
    const active = entries.filter(([, record]) => WAIT_PENDING_STATES.has(record.state)).map(([id]) => id);
    const ready = entries.filter(([, record]) => !WAIT_PENDING_STATES.has(record.state)).map(([id]) => id);
    if (stalls.size || !active.length || entries.some(([, record]) => WAIT_FAILURE_STATES.has(record.state))) {
      return { ready, active, runs, ...stalls.values().next().value };
    }
    const activity = JSON.stringify(entries.map(([id, record]) => {
      const journal = statSync(join(runDirectory(id, sessionsDir), 'events.jsonl'), { throwIfNoEntry: false });
      return [record.state, record.progress?.phase, journal?.ino, journal?.size];
    }));
    delayMs = nextPollDelay(delayMs, activity !== previousActivity);
    previousActivity = activity;
    await sleep(Math.min(delayMs, monitorMs));
  }
}

export async function runWait(args, { sessionsDir, readOnly = false, command = 'gempt-wait' } = /** @type {Record<string, any>} */ ({})) {
  const legacy = args[0] === 'status';
  const usage = legacy ? STATUS_USAGE : waitUsage(command);
  try {
    /** @type {import('node:util').ParseArgsOptionsConfig} */
    const monitorOptions = {
      help: { type: 'boolean', short: 'h' },
      'heartbeat-sec': { type: 'string' },
      'stale-sec': { type: 'string' },
    };
    const { values: parsedValues, positionals } = parseArgs({ args: legacy ? args.slice(1) : args, allowPositionals: !legacy,
      options: { ...monitorOptions, ...(legacy ? { 'run-id': { type: 'string' }, 'run-ids': { type: 'string' },
        wait: { type: 'boolean' }, 'wait-all': { type: 'boolean' } } : {
          all: { type: 'boolean' },
          'fail-fast': { type: 'boolean' },
          compact: { type: 'boolean' },
          full: { type: 'boolean' },
          raw: { type: 'boolean' },
          board: { type: 'string' },
          children: { type: 'string' },
          since: { type: 'string' },
          channel: { type: 'string' },
          'all-messages': { type: 'boolean' },
        }) } });
    const values = /** @type {Record<string, any>} */ (parsedValues);
    if (values.help) {
      console.log(usage);
      return 0;
    }
    const seconds = (key, fallback) => {
      if (values[key] === undefined) return fallback;
      const value = Number(values[key]);
      if (!String(values[key]).trim() || !Number.isFinite(value) || value < 0) throw new Error(`Invalid --${key} value.`);
      return value;
    };
    const heartbeatSec = seconds('heartbeat-sec', HEARTBEAT_SEC);
    const staleSec = seconds('stale-sec', STALE_SEC);
    if (values.children !== undefined) {
      if (positionals.length || values.all || values['fail-fast'] || values.board || values.full || values.raw) throw new Error('Use --children with a parent run ID.');
      const result = await waitForChildren(values.children, { sessionsDir, heartbeatSec });
      console.log(JSON.stringify(result));
      return Number(result.state === 'incomplete');
    }
    if (values.board !== undefined) {
      if (!values.board || positionals.length || values.all || values['fail-fast']) throw new Error('Expected --board SWARM_ID without run IDs, --all or --fail-fast.');
      const since = values.since !== undefined ? Number(values.since) : 0;
      if (!Number.isSafeInteger(since) || since < 0) throw new Error('Invalid --since value.');
      const snapshot = await waitForBoard(values.board, {
        since,
        allMessages: Boolean(values['all-messages']),
        channel: values.channel,
        sessionsDir,
        heartbeatSec,
        staleSec,
        staleSecExplicit: values['stale-sec'] !== undefined,
      });
      console.log(JSON.stringify(snapshot));
      return Number(Boolean(snapshot.stalled));
    }
    if (values.since !== undefined || values.channel !== undefined || values['all-messages']) {
      throw new Error('--since, --channel and --all-messages require --board.');
    }
    const ids = legacy ? values['run-id'] || values['run-ids'] : positionals.join(',');
    if (!ids || (legacy && (positionals.length || (values['run-id'] && values['run-ids'])))) {
      throw new Error('Expected at least one run ID. Choose run IDs as separate arguments or a comma-separated list.');
    }
    const failFast = Boolean(values['fail-fast']);
    const waitAll = Boolean(values.all || values['wait-all'] || failFast);
    const wait = !readOnly || values.wait || waitAll;
    const monitor = wait ? waitMonitor(heartbeatSec, staleSec, sessionsDir, values['stale-sec'] === undefined) : null;
    let stalls = new Map();
    const result = failFast
      ? await waitForRunsFailFast(ids, { sessionsDir, env: process.env, configPath: undefined, heartbeatSec, staleSec, monitor, stalls })
      : await waitForRuns(ids, { waitAll, sessionsDir, timeoutSec: wait ? undefined : 0,
        heartbeatSec, staleSec,
        shouldReturn: monitor && (({ runs }) => {
          const entries = Object.entries(runs);
          stalls = monitor.inspect(entries.map(([id, record]) => ({ label: id, record })));
          return stalls.size > 0 || entries.some(([, record]) => record.state === 'waiting_approval' || pendingToolCalls(record).length > 0);
        }),
      });
    const entries = Object.entries(result.runs);
    const single = !values['run-ids'] && entries.length === 1;
    const compactReceipt = single ? compactWaitReceipt : compactRunReceipt;
    const runs = Object.fromEntries(entries.map(([id, record]) => {
      if (wait && !legacy && !values.full && !values.raw) return [id, compactReceipt(record, stalls.get(id))];
      return [id, { ...(wait ? fullRunReceipt(record, { raw: legacy || values.raw, sessionsDir }) : { ...record, ...replyFields(record) }), ...stalls.get(id) }];
    }));
    const records = Object.values(runs);
    console.log(JSON.stringify(single ? records[0] : { ...result, runs, ...stalls.values().next().value }));
    const checked = (single || waitAll) ? records : result.ready.map((id) => runs[id]).filter(Boolean);
    return Number(Boolean(stalls.size || (wait && checked.some(({ state }) => WAIT_FAILURE_STATES.has(state)))));
  } catch (error) {
    console.error(error.message);
    console.error(usage);
    return 1;
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.exitCode = await runWait(process.argv.slice(2));
}
