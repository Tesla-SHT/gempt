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
    if (value.startsWith("#") && start > 0 && /[\w@#-]/.test(raw[start - 1])) continue;
    if (start > lastIndex) tokens.push({ type: "text", value: raw.slice(lastIndex, start) });
    if (value.startsWith("@#")) tokens.push({ type: "channel_mention", value, channel: value.slice(2).toLowerCase() });
    else if (value.startsWith("#")) tokens.push({ type: "seq_ref", value, seq: Number(value.slice(1)) });
    else tokens.push({ type: value.startsWith("@") ? "mention" : "done", value });
    lastIndex = start + value.length;
  }
  if (lastIndex < raw.length) tokens.push({ type: "text", value: raw.slice(lastIndex) });
  return tokens;
}

export function findAutocompleteContext(text, caretPos) {
  const raw = String(text || "");
  const end = Number.isInteger(caretPos) ? Math.max(0, Math.min(raw.length, caretPos)) : raw.length;
  const before = raw.slice(0, end);
  // Find the nearest trigger token starting at line/word boundary.
  const atMatch = /(^|[\s(\[{,:;])@(#?[a-z0-9_-]*)$/i.exec(before);
  if (atMatch) {
    const start = end - atMatch[2].length - 1;
    return { trigger: "@", query: atMatch[2], start, end };
  }
  const hashMatch = /(^|[\s(\[{,:;])#(\d*)$/.exec(before);
  if (hashMatch) {
    const start = end - hashMatch[2].length - 1;
    return { trigger: "#", query: hashMatch[2], start, end };
  }
  return null;
}

export function matchAutocompleteItems(context, { roster = [], channels = [], messages = [] } = {}, limit = 8) {
  if (!context) return [];
  const q = String(context.query || "").toLowerCase();
  if (context.trigger === "@") {
    const seen = new Set();
    const items = [];
    const push = (value, detail, kind) => {
      const key = value.toLowerCase();
      if (!value || seen.has(key)) return;
      seen.add(key);
      items.push({ value, label: `@${value}`, detail: detail || "", kind });
    };
    push("all", "broadcast", "system");
    push("coordinator", "coordinator", "system");
    for (const worker of Array.isArray(roster) ? roster : []) {
      if (!worker?.name || worker.state === "killed") continue;
      push(worker.name, [worker.role, worker.state].filter(Boolean).join(" · "), "worker");
    }
    for (const ch of Array.isArray(channels) ? channels : []) {
      if (!ch?.name || ch.archived || ch.name === "main") continue;
      push(`#${ch.name}`, ch.topic || "channel", "channel");
    }
    const filtered = !q
      ? items
      : items
        .filter((item) => item.value.toLowerCase().includes(q) || item.label.toLowerCase().includes(q))
        .sort((a, b) => {
          const ap = a.value.toLowerCase().startsWith(q) ? 0 : 1;
          const bp = b.value.toLowerCase().startsWith(q) ? 0 : 1;
          return ap - bp || a.value.localeCompare(b.value);
        });
    return filtered.slice(0, limit);
  }
  if (context.trigger === "#") {
    const list = Array.isArray(messages) ? [...messages].sort((a, b) => (b.seq || 0) - (a.seq || 0)) : [];
    const items = [];
    for (const msg of list) {
      if (!Number.isSafeInteger(msg?.seq) || msg.seq <= 0) continue;
      const seqStr = String(msg.seq);
      if (q && !seqStr.includes(q)) continue;
      const snippet = String(msg.text || "").replace(/\s+/g, " ").trim().slice(0, 48);
      items.push({
        value: seqStr,
        label: `#${seqStr}`,
        detail: [msg.from_agent ? `@${msg.from_agent}` : "", snippet].filter(Boolean).join(" · "),
        kind: "seq",
        seq: msg.seq,
      });
    }
    if (q) {
      items.sort((a, b) => {
        const ap = a.value.startsWith(q) ? 0 : 1;
        const bp = b.value.startsWith(q) ? 0 : 1;
        return ap - bp || (b.seq - a.seq);
      });
    }
    return items.slice(0, limit);
  }
  return [];
}

export function applyAutocompleteSelection(text, context, item) {
  const raw = String(text || "");
  if (!context || !item) return { value: raw, caret: raw.length };
  const token = `${context.trigger}${item.value}`;
  const after = raw.slice(context.end);
  const trailingSpace = after.startsWith(" ") ? "" : " ";
  const next = `${raw.slice(0, context.start)}${token}${trailingSpace}${after}`;
  const caret = context.start + token.length + trailingSpace.length;
  return { value: next, caret };
}

export function buildBoardTokenNodes(text, { msg = null, citation, onMentionClick, documentRef = document } = {}) {
  const nodes = [];
  for (const token of tokenizeBoardText(text)) {
    if (token.type === "seq_ref") {
      const seq = msg?.source_key ? msg.references?.[token.seq] : token.seq;
      nodes.push(seq && typeof citation === "function" ? citation(seq) : documentRef.createTextNode(token.value));
    } else if (token.type === "mention" || token.type === "channel_mention") {
      if (typeof onMentionClick === "function") {
        const btn = documentRef.createElement("button");
        btn.type = "button";
        btn.className = "swarm-mention mono";
        btn.textContent = token.value;
        btn.dataset.mention = token.value;
        btn.addEventListener("click", (event) => onMentionClick(token, event));
        nodes.push(btn);
      } else {
        const span = documentRef.createElement("span");
        span.className = "swarm-mention mono";
        span.textContent = token.value;
        nodes.push(span);
      }
    } else if (token.type === "done") {
      const span = documentRef.createElement("span");
      span.className = "swarm-done-tag mono";
      span.textContent = token.value;
      nodes.push(span);
    } else {
      nodes.push(documentRef.createTextNode(token.value));
    }
  }
  return nodes;
}

const SKIP_TAGS = new Set(["CODE", "PRE", "BUTTON", "A", "SCRIPT", "STYLE"]);

export function enhanceBoardMarkdownNode(root, options = {}) {
  if (!root) return root;
  const documentRef = options.documentRef || (typeof document !== "undefined" ? document : null);
  if (!documentRef) return root;

  const walk = (parent) => {
    if (!parent || !parent.childNodes) return;
    if (parent.tagName && SKIP_TAGS.has(String(parent.tagName).toUpperCase())) return;
    const children = [...parent.childNodes];
    for (const child of children) {
      if (child.nodeType === 3) {
        const raw = child.data ?? child.textContent ?? "";
        const tokens = tokenizeBoardText(raw);
        if (!tokens.length || (tokens.length === 1 && tokens[0].type === "text")) continue;
        const replacement = buildBoardTokenNodes(raw, { ...options, documentRef });
        const frag = typeof documentRef.createDocumentFragment === "function" ? documentRef.createDocumentFragment() : null;
        if (frag) {
          for (const part of replacement) frag.appendChild(part);
          parent.replaceChild(frag, child);
        } else {
          for (const part of replacement) parent.insertBefore(part, child);
          parent.removeChild(child);
        }
      } else if (child.nodeType === 1) {
        walk(child);
      }
    }
  };

  walk(root);
  return root;
}
