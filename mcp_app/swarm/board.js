import { tr } from './i18n.js';

export const KIND_LABELS = {
  brief: "任务单",
  question: "提问",
  summary: "总结",
  error: "错误",
  system: "系统",
};

const MENTION_TOKEN_RE = /@#[a-z][a-z0-9-]{0,23}(?![\w-])|@[a-z0-9][a-z0-9_-]{0,23}|\[done\]|#\d+(?![\w-])/gi;

export function node(tag, text = "", className = "") {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}

export function basename(p) {
  return String(p || "").split(/[\\/]/).filter(Boolean).pop() || String(p || "");
}

export function agentPaletteIndex(name) {
  const raw = String(name || "").toLowerCase();
  if (raw === "coordinator") return "coordinator";
  if (raw === "human") return "human";
  let hash = 0;
  for (let i = 0; i < raw.length; i++) hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
  return `w${Math.abs(hash) % 6}`;
}

export function senderDisplayName(name) {
  const raw = String(name || "").toLowerCase();
  if (raw === "coordinator") return tr("协调者");
  if (raw === "human") return tr("用户");
  return String(name || "");
}

export function compactSwarmView(overview, messages = []) {
  if (!overview?.swarm) return false;
  const visible = overview.roster.filter(worker => worker.state !== "killed");
  if (visible.length !== 1 || visible.some(worker => worker.state === "waiting_reply" || worker.telemetry?.state === "waiting_gemini")) return false;
  for (const message of messages) {
    if (message.kind !== "system" && !message.control) return false;
  }
  return true;
}

export function groupWorkersByThreads(threads, roster = []) {
  const list = Array.isArray(roster) ? roster : [];
  if (!Array.isArray(threads) || !threads.length) {
    return [{
      id: "__all__",
      title: null,
      goal: "",
      tasks: [],
      workers: list,
      isDefault: true,
    }];
  }

  const byName = new Map(list.map((worker) => [worker.name, worker]));
  const assigned = new Set();
  const groups = threads.map((thread, index) => {
    const workers = [];
    const seenLocal = new Set();
    const extraTasks = [];
    const claim = (candidate) => {
      const key = typeof candidate === "string" ? candidate.trim() : "";
      if (key && byName.has(key) && !seenLocal.has(key)) {
        seenLocal.add(key);
        assigned.add(key);
        workers.push(byName.get(key));
        return true;
      }
      return false;
    };
    for (const candidate of [...(Array.isArray(thread?.workers) ? thread.workers : []),
      ...(Array.isArray(thread?.members) ? thread.members : [])]) {
      claim(candidate);
    }
    for (const task of Array.isArray(thread?.tasks) ? thread.tasks : []) {
      if (typeof task === "string") {
        if (!claim(task) && task.trim()) extraTasks.push(task.trim());
      } else if (task && typeof task === "object") {
        const claimed = claim(task.worker || task.name);
        const label = String(task.summary || task.title || task.label || "").trim();
        if (!claimed && label) extraTasks.push(label);
      }
    }
    return {
      id: String(thread?.id || `thread-${index + 1}`),
      title: String(thread?.title || tr("线程 {0}", index + 1)),
      goal: String(thread?.goal || "").trim(),
      tasks: extraTasks,
      workers,
      isDefault: false,
      isOther: false,
    };
  });

  const remaining = list.filter((worker) => !assigned.has(worker.name));
  if (remaining.length) {
    groups.push({
      id: "__other__",
      title: null,
      goal: "",
      tasks: [],
      workers: remaining,
      isDefault: false,
      isOther: true,
    });
  }
  return groups;
}

export function tokenizeBoardText(text) {
  const raw = String(text || "");
  if (!raw) return [];
  const tokens = [];
  let lastIndex = 0;
  for (const match of raw.matchAll(MENTION_TOKEN_RE)) {
    const start = match.index;
    const value = match[0];
    // Avoid matching email addresses like foo@bar.
    if (value.startsWith("@") && start > 0 && /[A-Za-z0-9_.-]/.test(raw[start - 1])) continue;
    if (value.startsWith("#") && start > 0 && /[\w@#-]/.test(raw[start-1])) continue;
    if (start > lastIndex) tokens.push({ type: "text", value: raw.slice(lastIndex, start) });
    if (value.startsWith("@#")) tokens.push({ type: "channel_mention", value, channel: value.slice(2).toLowerCase() });
    else if (value.startsWith("#")) tokens.push({ type: "seq_ref", value, seq: Number(value.slice(1)) });
    else tokens.push({ type: value.startsWith("@") ? "mention" : "done", value });
    lastIndex = start + value.length;
  }
  if (lastIndex < raw.length) tokens.push({ type: "text", value: raw.slice(lastIndex) });
  return tokens;
}
