import { FAILED_RUN_STATES, TERMINAL_WORKER_STATES } from './i18n.js';

export function isImplicitFinishedWorker(worker = {}) {
  return Boolean(worker.implicit && (worker.run_state === "finished"
    || (worker.state === "waiting" && !worker.error && worker.finished_at)));
}

export function workerVisualState(worker = {}) {
  const runState = worker.run_state || worker.telemetry?.state;
  if (worker.killed || worker.state === "killed") return "killed";
  if (FAILED_RUN_STATES.has(runState)) return "failed";
  if (runState === "finished") return "finished";
  if (runState === "cancelled") return "cancelled";
  if (runState === "waiting_gemini" || runState === "waiting_approval"
    || worker.state === "waiting_reply" || worker.state === "waiting_approval") return "waiting_reply";
  if (runState === "queued" || runState === "running" || worker.state === "working") return "working";
  if (isImplicitFinishedWorker(worker)) return "finished";
  if (!runState && worker.error && ["stopped", "waiting"].includes(worker.state)) return "failed";
  if (worker.state === "waiting") return "waiting";
  if (worker.state === "stopped") return "stopped";
  return "unknown";
}

export function isOverviewWorkerActive(worker = {}) {
  return ["working", "waiting_reply"].includes(workerVisualState(worker));
}

export function workerTimeMs(value) {
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function overviewWorkerTimestamp(worker = {}) {
  return workerTimeMs(worker.finished_at || worker.updated_at || worker.started_at || worker.created_at);
}

export function compareOverviewWorkers(a, b) {
  return overviewWorkerTimestamp(b) - overviewWorkerTimestamp(a);
}

export function overviewStatusSummary(workers = [], done = new Set()) {
  const completedNames = done instanceof Set ? done : new Set(done || []);
  let running = 0, completed = 0, failed = 0, waiting = 0;
  for (const worker of workers) {
    const state = workerVisualState(worker);
    const isDone = completedNames.has(worker.name) || isImplicitFinishedWorker(worker);
    if (isDone) completed++;
    else if (state === "working" || state === "waiting_reply") running++;
    else if (state === "failed") failed++;
    else if (state === "waiting") waiting++;
  }
  return { total: workers.length, running, completed, failed, waiting };
}

export function partitionOverviewWorkers(workers = [], nowMs = Date.now()) {
  const sorted = [...workers].sort(compareOverviewWorkers);
  const active = [], waiting = [], recent = [], historical = [];
  let terminalIndex = 0;
  for (const worker of sorted) {
    const state = workerVisualState(worker);
    if (state === "working" || state === "waiting_reply") active.push(worker);
    else if (state === "waiting") waiting.push(worker);
    else if (state === "unknown" || !TERMINAL_WORKER_STATES.has(state)) recent.push(worker);
    else {
      const index = terminalIndex++;
      if (index < 4 || nowMs - overviewWorkerTimestamp(worker) <= 20 * 60_000) recent.push(worker);
      else historical.push(worker);
    }
  }
  return { active, waiting, recent, historical };
}

export function overviewWorkerContent(worker = {}) {
  const state = workerVisualState(worker);
  const title = String(worker.display_title || worker.name || "").trim();
  const phase = String(worker.phase || "").trim();
  const command = String(worker.last_command || "").trim();
  const progress = String(worker.activity || worker.telemetry?.last_message || worker.result_summary || "").trim();
  let body = "";
  if (state === "working" || state === "waiting_reply") body = [phase, command].filter(Boolean).join(" · ") || progress;
  else if (state === "finished") body = String(worker.result_summary || "").trim();
  else if (state === "failed") body = String(worker.error_summary || worker.error || "").trim().split(/\r?\n/, 1)[0];
  else if (state === "cancelled" || state === "stopped") {
    body = String(worker.result_summary || worker.error_summary || worker.error || "").trim();
  }
  if (!body) body = String(worker.task_summary || worker.brief || "").replace(/\s+/g, " ").trim();
  return { state, title, body };
}

export function formatWorkerElapsed(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  const minutes = Math.floor(rounded / 60);
  if (minutes < 60) return `${minutes}m ${rounded % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function systemAttentionKey(alert = {}) {
  return [alert.kind || "attention", alert.run_id || alert.agent || alert.member || "swarm",
    alert.timestamp || alert.seq || alert.text || ""].join(":");
}

export function splitSystemAttention(alerts = [], dismissed = new Set()) {
  const hidden = dismissed instanceof Set ? dismissed : new Set(dismissed || []);
  const active = [], historical = [];
  for (const alert of alerts) {
    if (alert?.historical) historical.push(alert);
    else if (!hidden.has(systemAttentionKey(alert))) active.push(alert);
  }
  return { active, historical };
}

export function clampAttentionText(value, limit = 180) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return { text, truncated: false };
  const clipped = text.slice(0, limit + 1);
  const boundary = Math.max(clipped.lastIndexOf(" "), clipped.lastIndexOf("。"), clipped.lastIndexOf("，"));
  return { text: text.slice(0, boundary > limit * 0.55 ? boundary : limit).trim() + "…", truncated: true };
}

export function attentionActionSpec(alert = {}, worker = null, { boardReadOnly = false } = {}) {
  const kind = String(alert.kind || "");
  const actor = String(alert.agent ?? alert.member ?? worker?.name ?? "").trim();
  const runId = String(alert.run_id || worker?.run_id || "").trim();
  const canWakeActor = !boardReadOnly && Boolean(actor) && actor !== "coordinator" && actor !== "human";
  const actions = [];

  if (kind === "waiting_approval") {
    if (!boardReadOnly && runId) actions.push({ id: "approve", tone: "primary", runId, actor });
    if (runId) actions.push({ id: "inspect", tone: "ghost", runId, actor });
    if (canWakeActor) actions.push({ id: "reply", tone: "ghost", runId, actor });
    return actions;
  }

  if (kind === "waiting_gemini") {
    if (runId || canWakeActor) actions.push({ id: "reply", tone: "primary", runId, actor });
    if (runId) actions.push({ id: "inspect", tone: "ghost", runId, actor });
    return actions;
  }

  if (runId) actions.push({ id: "inspect", tone: "ghost", runId, actor });
  if (canWakeActor) actions.push({ id: "wake", tone: "ghost", runId, actor });
  if (!boardReadOnly && actor && actor !== "human" && kind !== "quota") {
    actions.push({ id: "reply", tone: "ghost", runId, actor });
  }
  return actions;
}
