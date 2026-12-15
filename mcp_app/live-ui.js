import { bindLanguage, locale, localizedFormat, tr, errorText } from '../magpie_plugin/ui/i18n.js';
import { formatRootRunTotals, mountConsole, orderRunFamily } from "../magpie_plugin/ui/app.js";
import { icon } from "./icons.js";
import { renderMarkdown } from "./markdown.js";
import { linkTarget, listArguments, timelineMessages } from "./live-state.js";
import { buildSidecarDeepLink } from "../core/mcp-app.mjs";
import { mountThemeControls } from "./theme.js";
import { mountSwarm } from "./swarm-ui.js";
import { enhanceComposerInput } from "./composer-input.js";
import {
  ACTIVE_RUN_STATES,
  computeDetailPollDelay,
  computeListPollDelay,
  filterLiveSessions,
  isActiveRunState,
  isRetryableRunState,
  isTerminalRunState,
  mountLiveFilters,
} from "./live-filters.js";
import { createCheckpointPanel, createWorktreeDrawer, renderLiveDiffStrip } from "./worktree-drawer.js";
import { mountShortcuts } from "./shortcuts.js";

const revisions = new WeakMap();
const liveLabel = (zh, en) => locale() === "en" ? en : zh;

export function sessionTurns(run, runs, olderTurns = []) {
  const turns = new Map();
  if (run.session_id) {
    for (const item of [...olderTurns, ...runs]) {
      if (item.session_id === run.session_id) turns.set(item.run_id, item);
    }
  }
  turns.set(run.run_id, run);
  return [...turns.values()].sort((left, right) => (left.started_at || 0) - (right.started_at || 0));
}

export function patchStream(parent, entries, range = window.getSelection()) {
  if (range?.rangeCount && !range.isCollapsed && range.toString() && range.getRangeAt(0).intersectsNode(parent)) return false;
  const previous = new Map([...parent.children].map((child) => [child.dataset.key, child]));
  let changed = false;
  for (const [index, { key, revision, build, update }] of entries.entries()) {
    let child = previous.get(key);
    previous.delete(key);
    if (!child || revisions.get(child) !== revision) {
      const replacement = build(child);
      replacement.dataset.key = key;
      revisions.set(replacement, revision);
      if (child) child.replaceWith(replacement);
      child = replacement;
      changed = true;
    }
    if (parent.children[index] !== child) {
      parent.insertBefore(child, parent.children[index] || null);
      changed = true;
    }
    if (update?.(child)) changed = true;
  }
  for (const child of previous.values()) child.remove();
  return changed || previous.size > 0;
}

export function showIsolationWarning(run) {
  return Boolean(run.isolation_warning && run.effective_isolation !== "unrestricted_inspect");
}

export function quoteActions(text, runId, bridge, { copy, followUp, toast }) {
  const quote = text.replace(/^/gm, "> ");
  const actions = [];
  if (typeof bridge?.ui?.addArtifactComment === "function") actions.push([liveLabel("引用到主对话", "Quote in main chat"), async () => {
    if (text.length > 100000) throw new Error(liveLabel("选区过长，请缩短后重试。", "Select a shorter passage and try again."));
    await bridge.ui.addArtifactComment({
      uri: `file:///GemPT/Live/${encodeURIComponent(runId)}.md`, pageTitle: "GemPT Live",
      comment: liveLabel("来自 GemPT Live 的引用", "Quoted from GemPT Live"), selection: { content: text },
      sidecarViewLink: buildSidecarDeepLink({ kind: "live", run_id: runId }),
    });
    toast(liveLabel("已添加到主对话输入框。", "Added to the main chat draft."));
  }]);
  if (typeof bridge?.agent?.sendMessage === "function") actions.push([liveLabel("直发主对话", "Send to main chat"), async () => {
    await bridge.agent.sendMessage(quote);
    toast(liveLabel("已发送到主对话。", "Sent to main chat."));
  }]);
  actions.push([liveLabel("追问 GPT", "Ask GPT"), () => followUp(`${quote}\n\n`)], [liveLabel("复制引用", "Copy quote"), () => copy(quote)]);
  return actions;
}

export function mountLive({ transport, sidecar, initialRoute = null }) {
  const applyLanguage = bindLanguage(document.body);
  const controlsReadOnly = Boolean(transport.controlsReadOnly);
  const params = new URLSearchParams(location.search);
  const tabs = ["live", "swarm", "overview", "requests", "sessions"];
  const active = ACTIVE_RUN_STATES;
  const statuses = {
    queued: "排队中", running: "运行中", waiting_gemini: "等待回复", waiting_approval: "Approval required",
    finished: "已完成", failed: "失败", interrupted: "已中止", cancelled: "已取消", canceled: "已取消",
    stopped: "已停止", timed_out: "已超时", outcome_unknown: "状态未确认",
  };
  const number = localizedFormat(Intl.NumberFormat);
  const percent = localizedFormat(Intl.NumberFormat, { style: "percent", maximumFractionDigits: 1 });
  const $ = (id) => document.getElementById(id);
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const put = (id, value) => {
    const el = $(id);
    if (el && el.textContent !== value) el.textContent = value;
  };
  const statusLabel = (run) => {
    if (run?.state === "running" && run.verify_status === "running") return tr("验证中");
    if (run?.state === "running" && run.verify_status === "retrying") return tr("正在修复验证失败项（第 {0} 次）", run.verify_attempts || 1);
    return tr(statuses[run?.state]) || tr("未知");
  };
  const basename = (p) => String(p || "").split(/[\\/]/).filter(Boolean).pop() || String(p || "");

  let ready = false;
  let appTab = "live";
  let sharedConsole;
  let swarmController;
  let latestMagpieStatus;
  let languagePreference = "auto";
  let savingLanguage = false;
  let languageRevision = 0;
  let replyBusy = false;
  let replyKey = "";
  let submittedReply = "";
  let runs = [];
  let selected = null;
  let viewMode = "list"; // "list" | "detail"
  let selection = 0;
  let snapshot = null;
  let transcript = { text: "", complete: false };
  let fullGoal = null;
  let goalLoading = null;
  let scope = sidecar ? "session" : "all";
  let linkedSession = null;
  let focusRun = null;
  let magpieCheck;
  let magpieTimer;
  let lockedConversation = null;
  let nextOffset = null;
  let requestedCount = 0;
  let lastListConversation = null;
  let listLoaded = false;
  let listVersion = 0;
  let listTimer, streamTimer;
  let readingList = false;
  let listWanted = false;
  let readingStream = false;
  let streamWanted = false;
  let control = null;
  let confirming = false;
  let toastTimer;
  let toastPath = "";
  let sseState = "idle";
  let sseSub = null;
  let sseDebounceTimer;
  let idleListStreak = 0;
  let lastRunsSignature = "";
  let visibleSessions = [];
  let keyboardRunId = null;
  let approvalKey = "";
  let approvalBusy = false;
  let retryBusy = false;
  let retryModelsLoaded = false;
  let retryModels = [];
  let swarmPaletteCache = [];
  const hostStyleKeys = new Set();
  const turnCache = new Map();
  const inputs = new Map();
  let olderTurns = [];
  let historyRequest = null;
  let anchorId = null;
  let follow = true;
  let unread = 0;
  let deferred = false;
  let quoteDraft = false;
  let stepTimer, quoteTimer;
  let steerComposer = null;
  let replyComposer = null;
  let liveFilters = null;
  let worktreeDrawer = null;
  let checkpointPanel = null;

  function applyHost(context) {
    const root = document.documentElement;
    if (context?.theme) root.dataset.hostTheme = context.theme;
    const variables = context?.styles?.variables ?? {};
    for (const key of hostStyleKeys) {
      if (!(key in variables)) document.documentElement.style.removeProperty(key);
    }
    hostStyleKeys.clear();
    for (const key of Object.keys(variables)) hostStyleKeys.add(key);
    for (const [key, value] of Object.entries(variables)) document.documentElement.style.setProperty(key, value);
  }

  function notice(id, message = "") {
    put(id, message);
    $(id).hidden = !message;
  }

  function toast(message, path = "", kind = "info") {
    clearTimeout(toastTimer);
    toastPath = path;
    put("toast-message", message);
    $("toast").hidden = !message;
    $("toast-copy").hidden = !path;
    $("toast").dataset.kind = kind;
    if (message && !path) toastTimer = setTimeout(() => toast(""), 3200);
  }


  const currentRun = () => snapshot?.run ?? runs.find((run) => run.run_id === selected);
  const canFetch = () => appTab === "live" && ready && !document.hidden;

  function updateHash(tab, id) {
    const hash = `#${tab}${id ? "/" + encodeURIComponent(id) : ""}`;
    if (hash !== location.hash) history.pushState(null, "", hash);
  }

  function hashLocation() {
    const rawHash = location.hash.slice(1);
    if (rawHash) {
      const [tab, raw] = rawHash.split("/");
      let id;
      try { if (raw) id = decodeURIComponent(raw); } catch { /* Ignore invalid fragments. */ }
      return { tab: tabs.includes(tab) ? tab : sidecar ? "live" : "overview", id };
    }
    const q = new URLSearchParams(location.search);
    const runParam = q.get("run");
    if (runParam) return { tab: "live", id: runParam };
    const swarmParam = q.get("swarm");
    if (swarmParam) return { tab: "swarm", id: swarmParam };
    return { tab: sidecar ? "live" : "overview", id: undefined };
  }

  function navigate(tab, { id, sessionId, focus = false, fromHash = false } = {}) {
    dismissQuote();
    appTab = tab;
    if (!fromHash) updateHash(tab, id);
    for (const name of tabs) {
      const chosen = name === tab;
      const button = $(`tab-${name}`);
      button.tabIndex = chosen ? 0 : -1;
      button.setAttribute("aria-selected", String(chosen));
    }
    if (focus) $(`tab-${tab}`).focus();
    const live = tab === "live";
    const swarm = tab === "swarm";
    const consoleTab = !live && !swarm;
    $("live-panel").hidden = !live;
    $("swarm-panel").hidden = !swarm;
    $("view-console").hidden = !consoleTab;
    swarmController?.setActive(swarm, { swarmId: swarm ? id : undefined });
    if (consoleTab && !sharedConsole) {
      sharedConsole = mountConsole($("view-console"), transport, {
        onState: (state) => {
          if (!savingLanguage && state.ui?.language) setLanguage(state.ui.language);
        },
        onLanguage: saveLanguage,
        refreshGateway: () => void Promise.resolve(magpieCheck).then(() => refreshMagpieStatus(true)),
        navigate,
        showToast: (message, kind) => toast(message, "", kind),
        copyText: copy,
      });
      if (latestMagpieStatus) sharedConsole.patchGatewayStatus(latestMagpieStatus);
    }
    if (consoleTab) sharedConsole?.setTab(tab, { id });
    else sharedConsole?.setTab("live", {});
    clearTimeout(listTimer);
    clearTimeout(streamTimer);
    if (live) {
      if (id || sessionId) {
        scope = "all";
        linkedSession = sessionId || null;
        lockedConversation = null;
        requestedCount = 0;
        listVersion++;
        if (id !== selected || fromHash) resetSelection(id || null);
        focusRun = focus ? id || true : null;
        render();
      } else {
        resetSelection();
        linkedSession = null;
        lockedConversation = null;
        listVersion++;
        render();
      }
      void refreshRuns();
      if (selected) void refreshStream();
    } else if (tab === "overview" && ready) {
      void refreshMagpieStatus();
    }
  }

  function renderMagpieStatus(status) {
    const dot = $("magpie-status");
    dot.dataset.state = status.reachable === null ? "checking" : status.reachable ? "online" : "offline";
    dot.title = status.reachable === null ? tr("正在检查 Magpie 连接") : status.reachable ? tr("Magpie 在线") : tr("Magpie 离线");
    dot.setAttribute("aria-label", dot.title);
  }

  function refreshMagpieStatus(force = false) {
    if (magpieCheck) return magpieCheck;
    const revision = languageRevision;
    magpieCheck = transport.getMagpieStatus(force).then((status) => {
      latestMagpieStatus = status;
      if (!savingLanguage && status.ui?.language && revision === languageRevision) setLanguage(status.ui.language);
      renderMagpieStatus(status);
      sharedConsole?.patchGatewayStatus(status);
    }).catch(() => renderMagpieStatus({ reachable: false })).finally(() => { magpieCheck = null; });
    return magpieCheck;
  }

  function scheduleMagpieStatus(delay = 15_000) {
    clearTimeout(magpieTimer);
    magpieTimer = setTimeout(async () => {
      if (!document.hidden) {
        await refreshMagpieStatus();
        void swarmController?.pollBadge();
      }
      scheduleMagpieStatus();
    }, delay);
  }

  function setLanguage(preference) {
    if (languagePreference === preference) return;
    languagePreference = preference;
    const previous = locale();
    applyLanguage(preference);
    if (locale() === previous) return;
    if (latestMagpieStatus) renderMagpieStatus(latestMagpieStatus);
    themeControls.updateLabels();
    liveFilters?.renderLanguage();
    if (worktreeDrawer?.isOpen()) worktreeDrawer.render();
    render();
    sharedConsole?.renderLanguage();
    swarmController?.renderLanguage();
  }

  async function saveLanguage(preference) {
    if (savingLanguage || transport.settingsReadOnly) return;
    const previous = languagePreference;
    savingLanguage = true;
    languageRevision++;
    $("language-toggle").disabled = true;
    setLanguage(preference);
    try {
      await transport.saveSettings({ ui: { language: preference }, scope: 'global' });
      toast(tr("语言设置已保存"));
    } catch (error) {
      setLanguage(previous);
      toast(tr("无法保存语言：{0}", errorText(error.message)), "", "error");
    } finally {
      savingLanguage = false;
      $("language-toggle").disabled = false;
    }
  }

  $("language-toggle").onclick = () => void saveLanguage(locale() === "zh" ? "en" : "zh");

  function formatElapsed(seconds) {
    if (seconds == null) return "";
    const elapsed = Math.max(0, Math.floor(seconds));
    return elapsed < 60 ? tr("{0} 秒", elapsed) : tr("{0} 分 {1} 秒", Math.floor(elapsed / 60), elapsed % 60);
  }

  function groupSessions(runList) {
    const bySession = new Map();
    for (const run of runList) {
      const key = run.session_id || run.run_id;
      let group = bySession.get(key);
      if (!group) {
        group = { key, session_id: run.session_id || "", runs: [], latest: run };
        bySession.set(key, group);
      }
      group.runs.push(run);
    }
    const groups = [...bySession.values()].map((g) => {
      // Chronological turns (oldest -> newest) for turn pills; latest is active or most recent.
      const chrono = [...g.runs].sort((a, b) => (a.started_at || 0) - (b.started_at || 0));
      const latest = g.runs.find((r) => active.has(r.state)) || chrono[chrono.length - 1] || g.latest;
      return { ...g, runs: chrono, latest };
    });
    groups.sort((a, b) => {
      const aAct = active.has(a.latest.state) ? 1 : 0;
      const bAct = active.has(b.latest.state) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return (b.latest.started_at || 0) - (a.latest.started_at || 0);
    });
    return groups;
  }

  async function openLink(target, path = target.value) {
    try {
      if (target.kind === "web") {
        window.open(target.value, "_blank", "noopener,noreferrer");
        return;
      }
      if (sidecar?.ui?.toggleAuxPane && target.kind === "file") {
        const approved = linkTarget(target.value, null, { fileUris: snapshot?.file_uris });
        if (!approved) throw new Error("File preview was not approved");
        sidecar.ui.toggleAuxPane({ tabType: "fileView", uri: approved.value });
        return;
      }
      toast(tr("当前视图无法打开文件预览。"), path);
    } catch {
      if (target.kind === "file") toast(tr("当前视图无法打开文件预览。"), path);
      else toast(tr("当前视图无法打开链接。"));
    }
  }

  function makeFileChip(path, uri, restrictedReason = "") {
    const target = !restrictedReason
      ? (uri ? linkTarget(uri, null, { approved: true }) : linkTarget(path, sidecar ? null : currentRun()?.cwd))
      : null;
    if (target?.kind === "file") {
      const button = node("button", "", "file-chip");
      button.type = "button";
      button.title = path;
      button.append(icon("file"), node("span", basename(path)));
      button.addEventListener("click", () => void openLink(target, path));
      return button;
    }
    const chip = node("span", "", "file-chip is-restricted");
    const outside = restrictedReason === "outside_workspace";
    chip.title = outside ? tr("{0}（位于工作区外，已禁止预览）", path) : tr("{0}（仅只读显示）", path);
    chip.append(icon("file"), node("span", basename(path)), node("span", outside ? tr("工作区外") : tr("只读"), "file-chip-tag"));
    return chip;
  }

  function resetSelection(runId = null) {
    selected = runId;
    viewMode = runId ? "detail" : "list";
    selection++;
    snapshot = null;
    transcript = { text: "", complete: false };
    fullGoal = null;
    goalLoading = null;
    confirming = false;
    turnCache.clear();
    olderTurns = [];
    historyRequest = null;
    anchorId = runId;
    quoteDraft = deferred = false;
    follow = true;
    unread = 0;
    clearTimeout(stepTimer);
    dismissQuote();
    jump.hidden = true;
    if (streamSelection()) window.getSelection().removeAllRanges();
    for (const turn of [...$("stream").children]) turn.remove();
    approvalKey = "";
    approvalBusy = false;
    retryBusy = false;
    worktreeDrawer?.close();
    checkpointPanel?.close();
    if (steerComposer) steerComposer.clear();
    else $("steer").value = "";
    $("feed-wrap").scrollTop = 0;
    $("meta-drawer").hidden = true;
    $("goal-details").open = false;
    $("info-toggle").setAttribute("aria-expanded", "false");
    notice("stream-error");
    setControlStatus();
  }

  function openSessionDetail(runId, { focus = true } = {}) {
    const run = runs.find((item) => item.run_id === runId);
    if (!run) return;
    if (scope === "session" && run.host_conversation_id && lockedConversation !== run.host_conversation_id) {
      lockedConversation = run.host_conversation_id;
      listVersion++;
      void refreshRuns();
    }
    if (selected !== runId) resetSelection(runId);
    updateHash("live", runId);
    render();
    if (focus) $("detail-title").focus();
    void refreshStream();
  }

  function backToList() {
    const previous = selected;
    linkedSession = null;
    lockedConversation = null;
    updateHash("live");
    listVersion++;
    resetSelection();
    render();
    scheduleStream();
    const card = [...$("session-cards").querySelectorAll("button")].find((button) => button.dataset.runId === previous);
    (card || $("scope-session")).focus();
    void refreshRuns();
  }

  function statusIcon(state) {
    return icon(state === "finished" ? "check" : ["failed", "interrupted", "timed_out"].includes(state) ? "close" : "dot");
  }

  function buildStatusGlyph(state) {
    const wrap = node("span", "", "status-glyph");
    wrap.dataset.state = state || "";
    wrap.append(statusIcon(state));
    return wrap;
  }

  function runTitle(run) {
    const title = (run.title || run.goal || run.session_id || run.run_id).replace(/\s+/g, " ").trim();
    const workspace = run.workspace_name;
    const prefix = workspace && (workspace + " · ");
    return prefix && title.toLowerCase().startsWith(prefix.toLowerCase()) ? title.slice(prefix.length) || title : title;
  }

  function sessionPreview(run) {
    return (run.pending_tool_call?.arguments?.question || run.error || run.last_command || run.last_message || "")
      .replace(/\s+/g, " ").trim();
  }

  function renderList() {
    const allSessions = orderRunFamily(groupSessions(runs), (session) => session.latest);
    liveFilters?.updateFacets(allSessions, runs);
    const filterState = liveFilters?.getState() || { query: "", state: "all", runner: "" };
    const sessions = filterLiveSessions(allSessions, filterState);
    visibleSessions = sessions;
    const loading = !listLoaded && !allSessions.length;
    $("list-loading").hidden = !loading;
    $("list-wrap").setAttribute("aria-busy", String(loading));
    $("empty").hidden = loading || sessions.length > 0;
    $("load-more").hidden = nextOffset == null;
    $("load-more").disabled = readingList;
    $("scope-session").setAttribute("aria-pressed", String(scope === "session"));
    $("scope-all").setAttribute("aria-pressed", String(scope === "all" && !linkedSession));
    $("clear-live-session").hidden = !linkedSession;
    if (!sessions.length && !loading) {
      if (allSessions.length > 0) {
        put("empty-title", tr("No matching tasks"));
        put("empty-message", tr("Try adjusting your search or filter pills."));
      } else {
        put("empty-title", scope === "all" ? tr("暂无任务") : tr("当前会话暂无任务"));
        put("empty-message", scope === "all" ? tr("发起任务后，执行进度会显示在这里。") : tr("可发起任务，或切换到「全部」查看记录。"));
      }
    }

    const list = $("session-cards");
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.runId : null;
    patchStream(list, sessions.map((session) => ({
      key: session.key,
      revision: JSON.stringify([scope, locale(), session.latest, session.runs.length,
        session.runs.some((item) => item.run_id === selected), keyboardRunId === session.latest.run_id]),
      build: () => sessionCard(session),
    })), null);
    if (focused) [...list.querySelectorAll("button")].find((button) => button.dataset.runId === focused)?.focus({ preventScroll: true });

    function sessionCard(session) {
      const run = session.latest;
      const li = node("li");
      if (run.depth) li.dataset.helper = "true";
      const card = node("button", "", "session-card");
      card.type = "button";
      card.dataset.runId = run.run_id;
      if (session.runs.some((item) => item.run_id === selected)) card.setAttribute("aria-current", "true");
      if (keyboardRunId === run.run_id) card.dataset.kbSelected = "true";
      const title = runTitle(run);
      const label = node("span", title, "sc-title");
      label.title = title;
      const meta = node("span", "", "sc-meta");
      meta.append(node("span", statusLabel(run)));
      if (run.root_totals) meta.append(node("span", formatRootRunTotals(run.root_totals)));
      if (run.worktree_path) meta.append(node("span", "Worktree", "run-kind"));
      if (showIsolationWarning(run)) {
        const warning = node("span", run.effective_isolation, "unconfirmed-badge");
        warning.title = run.isolation_warning;
        meta.append(warning);
      }
      if (run.state === "waiting_approval" || (isActiveRunState(run.state) && run.pending_approval)) meta.append(node("span", tr("Approval required"), "unconfirmed-badge"));
      if (run.remote_turn_unconfirmed) meta.append(node("span", tr("远端终态未确认"), "unconfirmed-badge"));
      const elapsed = formatElapsed(run.elapsed_sec);
      if (elapsed) meta.append(node("span", elapsed));
      if (session.runs.length > 1) meta.append(node("span", tr("{0} 轮", session.runs.length)));
      if (scope === "all" && run.workspace_name) meta.append(node("span", run.workspace_name, "sc-workspace"));
      const preview = sessionPreview(run);
      card.append(buildStatusGlyph(run.state), label, icon("chevron", "sc-chevron"), meta);
      if (preview) {
        const line = node("span", preview, "sc-preview");
        line.title = preview;
        card.append(line);
      }
      card.addEventListener("click", () => openSessionDetail(run.run_id));
      li.append(card);
      return li;
    }
  }

  async function loadHistory(run) {
    if (historyRequest === selection || !run.session_id || !canFetch()) return;
    const generation = selection;
    const session = run.session_id;
    historyRequest = generation;
    try {
      if (nextOffset != null && !olderTurns.length) {
        const args = { ...listArguments(scope, lockedConversation), session_id: session };
        let offset = 0;
        do {
          const page = await transport.live("runs", { ...args, offset });
          if (generation !== selection) return;
          olderTurns.push(...page.runs);
          offset = page.next_offset > offset ? page.next_offset : null;
        } while (offset != null);
        render();
      }
      const pending = sessionTurns(run, runs, olderTurns).reverse().filter((turn) => {
        const cached = turnCache.get(turn.run_id);
        return turn.run_id !== selected && (!cached || cached.state !== turn.state ||
          (active.has(turn.state) && cached.updated !== (turn.progress?.updated_at ?? turn.elapsed_sec)));
      });
      async function worker() {
        while (generation === selection && pending.length && canFetch()) {
          const turn = pending.shift();
          const id = turn.run_id;
          try {
            const data = await transport.live("stream", { run_id: id, max_events: 200 });
            if (generation !== selection || data.run.session_id !== session) continue;
            for (const field of ["goal", "text"]) {
              const next = `next_${field}_offset`;
              let offset = data[next];
              while (offset != null && generation === selection) {
                const page = await transport.live("stream", { run_id: id, [`${field}_offset`]: offset,
                  ...(field === "text" ? { text_revision: data.text_revision } : {}) });
                if (page.stale_text_revision) throw new Error(liveLabel("内容已更新，请重新加载。", "The transcript changed. Reload to continue."));
                if (field === "goal") data.run.goal += page.goal;
                else data.full_text += page.full_text;
                offset = page[next] > offset ? page[next] : null;
              }
            }
            if (generation !== selection) return;
            turnCache.set(id, { data, state: turn.state, updated: turn.progress?.updated_at ?? turn.elapsed_sec });
          } catch (error) {
            if (generation !== selection) return;
            turnCache.set(id, { state: turn.state, error: errorText(error.message) });
          }
          renderStream();
        }
      }
      await Promise.all([worker(), worker()]);
    } catch (error) {
      if (generation === selection) notice("stream-error", errorText(error.message));
    } finally {
      if (generation === selection) historyRequest = null;
    }
  }

  function renderTurnStrip(run) {
    const strip = $("turn-strip");
    const turns = sessionTurns(run, runs, olderTurns);
    $("turn-bar").hidden = turns.length < 2;
    strip.setAttribute("role", "navigation");
    const key = JSON.stringify([locale(), selected, turns.map((turn) => [turn.run_id, turn.state, turn.verify_status, turn.verify_attempts])]);
    if (strip.dataset.key === key) return;
    strip.dataset.key = key;
    const focused = strip.contains(document.activeElement) ? document.activeElement.id : null;
    strip.replaceChildren(...turns.map((turn, index) => {
      const button = node("button", "", "turn-pill");
      button.id = `turn-${turn.run_id}`;
      button.type = "button";
      button.setAttribute("aria-controls", `round-${turn.run_id}`);
      if (turn.run_id === anchorId) button.setAttribute("aria-current", "location");
      button.title = statusLabel(turn);
      button.append(buildStatusGlyph(turn.state), node("span", tr("第 {0} 轮", index + 1)));
      button.addEventListener("click", () => {
        follow = feed.scrollHeight <= feed.clientHeight || (index === turns.length - 1 && atBottom());
        autoTop = null;
        setAnchor(turn.run_id);
        button.focus({ preventScroll: true });
        $(`round-${turn.run_id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
        updateJump();
      });
      return button;
    }));
    if (focused) $(focused)?.focus({ preventScroll: true });
  }

  const feed = $("feed-wrap");
  const stream = $("stream");
  const jump = node("button", "", "jump-bottom");
  jump.type = "button";
  jump.hidden = true;
  jump.append(node("span", "↓"), node("span", "", "unread-count"));
  const jumpHost = node("div", "", "jump-host");
  jumpHost.append(jump);
  feed.after(jumpHost);
  let autoTop = null;
  const atBottom = () => feed.scrollHeight - feed.clientHeight - feed.scrollTop <= 3;
  function setAnchor(id) {
    if (!id || anchorId === id) return;
    $(`turn-${anchorId}`)?.removeAttribute("aria-current");
    anchorId = id;
    const button = $(`turn-${id}`);
    button?.setAttribute("aria-current", "location");
    if (button) {
      const strip = $("turn-strip");
      const left = button.getBoundingClientRect().left - strip.getBoundingClientRect().left;
      if (left < 0) strip.scrollLeft += left;
      else if (left + button.offsetWidth > strip.clientWidth) strip.scrollLeft += left + button.offsetWidth - strip.clientWidth;
    }
  }
  function updateJump() {
    jump.hidden = follow;
    jump.title = liveLabel("回到底部", "Back to bottom");
    jump.setAttribute("aria-label", jump.title + (unread ? ` (${unread})` : ""));
    jump.lastChild.hidden = !unread;
    jump.lastChild.textContent = unread > 99 ? "99+" : String(unread);
  }
  function stickBottom() {
    if (!follow || streamSelection()) return;
    feed.scrollTop = feed.scrollHeight;
    autoTop = feed.scrollTop;
    unread = 0;
    setAnchor(stream.lastElementChild?.dataset.key);
    updateJump();
  }
  jump.addEventListener("click", () => {
    window.getSelection()?.removeAllRanges();
    follow = true;
    stickBottom();
  });
  function onFeedScroll() {
    dismissQuote();
    if (autoTop !== feed.scrollTop) {
      follow = atBottom();
      if (follow) unread = 0;
      updateJump();
    }
    autoTop = null;
  }
  function syncAnchor() {
    const top = feed.getBoundingClientRect().top + 24;
    const turn = follow ? stream.lastElementChild : [...stream.children].find((item) => item.getBoundingClientRect().bottom > top);
    setAnchor(turn?.dataset.key);
  }
  feed.addEventListener("scroll", onFeedScroll, { passive: true });
  feed.addEventListener("scrollend", syncAnchor);
  const resize = new ResizeObserver(stickBottom);
  resize.observe(feed.firstElementChild);
  resize.observe(feed);

  const popup = node("div", "", "selection-quote-popup");
  const pill = node("div", "", "agy-selection-pill");
  popup.append(pill);
  popup.hidden = true;
  document.body.append(popup);
  for (const name of ["mousedown", "pointerdown"]) {
    popup.addEventListener(name, (event) => { event.preventDefault(); event.stopPropagation(); });
  }
  function streamSelection() {
    const range = window.getSelection();
    return range?.rangeCount && !range.isCollapsed && range.toString() && range.getRangeAt(0).intersectsNode(stream) ? range : null;
  }
  function dismissQuote() {
    clearTimeout(quoteTimer);
    popup.hidden = true;
  }
  function followUp(value) {
    window.getSelection()?.removeAllRanges();
    quoteDraft = true;
    steerComposer.setValue(value + $("steer").value);
    $("steer").focus();
    $("steer").setSelectionRange(value.length, value.length);
  }
  function showQuote() {
    const selectedText = streamSelection();
    if (!selectedText?.toString().trim()) return;
    const range = selectedText.getRangeAt(0);
    const owner = (element) => (element.closest ? element : element.parentElement)?.closest("[data-quotable]");
    const start = owner(range.startContainer);
    const end = owner(range.endContainer);
    if (!start || !stream.contains(start) || !end || !stream.contains(end)) return;
    const rect = range.getBoundingClientRect();
    const runId = start.closest(".stream-turn").dataset.key;
    const actions = quoteActions(selectedText.toString(), runId, window.sidecar, { copy, followUp, toast });
    pill.replaceChildren(...actions.map(([label, action]) => {
      const button = node("button", label);
      button.type = "button";
      button.addEventListener("click", async () => {
        dismissQuote();
        try { await action(); } catch (error) { toast(errorText(error.message), "", "error"); }
      });
      return button;
    }));
    popup.hidden = false;
    popup.style.left = `${Math.max(8, Math.min(rect.right + 8, innerWidth - popup.offsetWidth - 8))}px`;
    const top = rect.bottom + 8;
    popup.style.top = `${top + popup.offsetHeight + 8 <= innerHeight ? top : Math.max(8, rect.top - popup.offsetHeight - 8)}px`;
  }
  function scheduleQuote() {
    dismissQuote();
    quoteTimer = setTimeout(showQuote, 20);
  }
  function selectionChanged() {
    if (streamSelection()) return;
    dismissQuote();
    if (deferred && currentRun()) renderStream();
  }
  for (const event of ["mouseup", "touchend"]) stream.addEventListener(event, scheduleQuote);
  document.addEventListener("selectionchange", selectionChanged);
  document.addEventListener("pointerdown", dismissQuote);
  window.addEventListener("resize", dismissQuote);

  function bubble(text, label, previous) {
    const box = node("div", "", "agy-bubble");
    box.dataset.quotable = "";
    box.setAttribute("aria-label", label);
    box.title = label;
    const content = node("div", text, "agy-content");
    const toggle = node("button", "", "agy-expand");
    toggle.type = "button";
    toggle.hidden = true;
    const expand = (expanded) => {
      box.dataset.expanded = String(expanded);
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.textContent = expanded ? liveLabel("收起", "Collapse") : liveLabel("展开", "Expand");
    };
    expand(previous?.dataset.expanded === "true");
    box.append(content, toggle);
    box.addEventListener("click", (event) => {
      if (!toggle.hidden && !streamSelection() && (event.target === toggle || box.dataset.expanded !== "true")) expand(box.dataset.expanded !== "true");
    });
    requestAnimationFrame(() => {
      if (box.isConnected) toggle.hidden = box.dataset.expanded !== "true" && content.scrollHeight <= content.clientHeight + 1;
    });
    return box;
  }

  function step(event, options, running, previous) {
    const { type, command, output, exit_code: exit, paths = [], arguments: args } = event;
    const details = node("details", "", "step-row");
    details.open = Boolean(previous?.open);
    const failed = exit != null && exit !== 0;
    details.dataset.state = running ? "running" : failed ? "failed" : "done";
    const summary = node("summary");
    const title = type === "reasoning" ? tr("思考：{0}", (event.text || "").replace(/\*\*|`|^#+\s*/g, "").replace(/\s+/g, " ").slice(0, 140))
      : type === "files" ? tr("变更 {0} 个文件", event.count || paths.length)
      : type === "ask_gemini" ? args?.question || tr("请求主对话回复") : command || tr("执行命令");
    const symbol = { reasoning: "think", command: "terminal", files: "files", ask_gemini: "chat" }[type];
    summary.append(node("span", "", "step-dot"), icon(symbol), node("span", title, "step-title"));
    if (exit != null) summary.append(node("span", tr("退出码 {0}", exit), "step-meta"));
    const start = event.started_at ? event.started_at * 1000 : Number(previous?.dataset.start) || Date.now() - (event.elapsed_sec || 0) * 1000;
    if (running || previous?.dataset.start || event.elapsed_sec != null || event.started_at) {
      details.dataset.start = String(start);
      const end = event.finished_at ? event.finished_at * 1000 : Number(previous?.dataset.end) || Date.now();
      if (!running) details.dataset.end = String(end);
      const clock = node("time", formatElapsed(event.elapsed_sec ?? ((end - start) / 1000)), "step-meta");
      if (running) clock.dataset.since = String(start);
      summary.append(clock);
    }
    summary.append(icon("chevron", "step-chevron"));
    details.append(summary);
    if (type === "files") {
      const body = node("div", "", "step-files step-body");
      body.append(...paths.map((path) => makeFileChip(path, options.fileUris[path], options.restricted[path])));
      details.append(body);
    } else if (type === "command") {
      details.append(node("pre", [command, output].filter(Boolean).join("\n\n"), "step-body"));
    } else {
      const body = renderMarkdown(type === "reasoning" ? event.text : args?.context || args?.question, options);
      body.classList.add("step-body", "is-prose");
      body.dataset.quotable = "";
      details.append(body);
    }
    if (previous?.open) {
      const content = previous.lastChild;
      const scrollTop = content.scrollTop;
      const stick = content.scrollHeight > content.clientHeight && content.scrollHeight - content.clientHeight - scrollTop < 3;
      requestAnimationFrame(() => { details.lastChild.scrollTop = stick ? details.lastChild.scrollHeight : scrollTop; });
    }
    return details;
  }

  function rememberInput(runId, message, callId) {
    const items = inputs.get(runId) || [];
    const events = snapshot?.timeline || [];
    const anchor = callId ? events.find((event) => event.call_id === callId) : events.at(-1);
    items.push({ message, callId, anchor: anchor?.id || anchor?.call_id, after: events.length });
    inputs.set(runId, items);
    if (runId === selected) renderStream();
  }

  function turnBlocks(turn) {
    const current = turn.run_id === selected;
    const cached = turnCache.get(turn.run_id);
    const data = current ? snapshot : cached?.data;
    const run = data?.run || turn;
    const goal = current ? fullGoal ?? run.goal : run.goal;
    const fullText = current ? transcript.text : data?.full_text;
    const complete = !current || transcript.complete;
    const events = data?.timeline || [];
    const messages = timelineMessages(events, fullText);
    const lastMessage = [...messages.keys()].at(-1);
    const options = { cwd: sidecar ? null : run.cwd, fileUris: data?.file_uris || {}, restricted: data?.restricted_files || {}, openLink, copy };
    const pending = run.state === "waiting_gemini" && run.pending_tool_call;
    const entries = [];
    const add = (key, content, build) => entries.push({ key, revision: JSON.stringify([locale(), content]), build });
    const agy = (key, text, label) => {
      if (text) add(key, text, (previous) => bubble(text, label, previous));
    };
    agy("goal", goal, "AGY");
    function message(key, value, last) {
      add(key, [value, last, last && complete, options.fileUris], () => {
        const box = node("div", "", "msg-block");
        const body = renderMarkdown(value, options);
        body.dataset.quotable = "";
        box.append(body);
        if (last) {
          const button = node("button", "", "copy-btn");
          button.type = "button";
          button.append(icon("copy"), tr("复制全文"));
          button.disabled = !complete;
          button.addEventListener("click", () => void copy(fullText || value));
          box.append(button);
        }
        return box;
      });
    }
    const additions = new Map();
    for (const [position, item] of (inputs.get(turn.run_id) || []).entries()) {
      if (events.some((event) => (event.reply || event.response || event.message || event.text) === item.message && !messages.has(event))) continue;
      const anchor = item.anchor ? events.findIndex((event) => (event.id || event.call_id) === item.anchor) : -1;
      const index = anchor < 0 ? Math.min(item.after, events.length) : anchor + 1;
      if (!additions.has(index)) additions.set(index, []);
      additions.get(index).push(() => agy(`input-${position}`, item.message, item.callId ? tr("回复提问") : tr("补充执行指令")));
    }
    const insertLocal = (index) => additions.get(index)?.forEach((insert) => insert());
    insertLocal(0);
    for (const [index, event] of events.entries()) {
      const key = `${event.type}-${event.id ?? event.call_id ?? index}`;
      if (["steer", "user_message", "ask_gemini_reply", "reply"].includes(event.type)) {
        agy(key, event.message || event.text || event.reply, "AGY");
      } else if (["command", "reasoning", "files", "ask_gemini"].includes(event.type)) {
        const waiting = event.type === "ask_gemini" && pending && (pending.call_id === (event.call_id || event.id) || pending.arguments?.question === event.arguments?.question);
        const running = active.has(run.state) && ((event.type === "command" && event.exit_code == null) ||
          (event.type === "reasoning" && index === events.length - 1 && run.state === "running") || Boolean(waiting));
        if (!waiting || !current) add(key, [event, running, event.type === "files" && [options.fileUris, options.restricted]],
          (previous) => step(event, options, running, previous));
        if (event.type === "ask_gemini") agy(`${key}-reply`, event.reply || event.response, tr("回复提问"));
      } else if (messages.has(event)) message(key, messages.get(event), event === lastMessage);
      insertLocal(index + 1);
    }
    if (messages.has(undefined)) message("transcript", messages.get(undefined), true);
    if (cached?.error && !current) add("retry", cached.error, () => {
      const button = node("button", `${cached.error} · ${tr("重试")}`, "btn-ghost");
      button.type = "button";
      button.onclick = () => { turnCache.delete(turn.run_id); void loadHistory(currentRun()); };
      return button;
    });
    else if (!data) add("loading", "", () => node("div", "", "skeleton-stream"));
    else if (active.has(run.state) && !pending) add("state", statusLabel(run), () => {
      const indicator = node("div", "", "streaming-indicator");
      indicator.append(buildStatusGlyph(run.state), statusLabel(run));
      return indicator;
    });
    else if (!entries.length && !pending) add("empty", "", () => node("p", tr("暂无输出"), "empty"));
    return entries;
  }

  function tickSteps() {
    clearTimeout(stepTimer);
    const clocks = stream.querySelectorAll("time[data-since]");
    if (!clocks.length) return;
    if (!streamSelection()) {
      for (const clock of clocks) {
        const value = formatElapsed((Date.now() - Number(clock.dataset.since)) / 1000);
        if (clock.textContent !== value) clock.textContent = value;
      }
    }
    stepTimer = setTimeout(tickSteps, 1000);
  }

  function renderStream() {
    const run = currentRun();
    if (!run) return;
    if (streamSelection()) { deferred = true; return; }
    deferred = false;
    let currentChanged = false;
    const changed = patchStream(stream, sessionTurns(run, runs, olderTurns).map((turn) => ({
      key: turn.run_id,
      build() {
        const section = node("li", "", "stream-turn");
        section.id = `round-${turn.run_id}`;
        return section;
      },
      update(section) {
        const cached = turn.run_id === selected ? null : turnCache.get(turn.run_id);
        if (cached && cached.rendered === section && cached.locale === locale()) return false;
        const updated = patchStream(section, turnBlocks(turn), null);
        if (cached) { cached.rendered = section; cached.locale = locale(); }
        if (turn.run_id === selected) currentChanged = updated;
        return updated;
      },
    })), null);
    if (!changed) return;
    tickSteps();
    if (follow) stickBottom();
    else if (currentChanged) { unread++; updateJump(); }
  }

  function renderControls(run = currentRun()) {
    const usable = !controlsReadOnly && run?.can_steer && !control;
    const draftOnly = quoteDraft && (!run?.can_steer || controlsReadOnly);
    $("controls").hidden = !active.has(run?.state) && !quoteDraft;
    const instruction = draftOnly ? liveLabel("输入追问后复制到主对话", "Write a follow-up to copy to main chat") : tr("补充执行指令");
    $("steer").placeholder = instruction + "…";
    $("steer").setAttribute("aria-label", instruction);
    $("steer").disabled = !usable && !draftOnly;
    $("send-steer").disabled = (!usable && !draftOnly) || !$("steer").value.trim();
    put("send-steer", draftOnly ? liveLabel("复制追问", "Copy follow-up") : tr("发送指令"));
    $("interrupt").hidden = draftOnly;
    $("interrupt").disabled = controlsReadOnly || !run?.can_interrupt || Boolean(control);
    $("cancel-interrupt").hidden = !confirming;
    put("interrupt", confirming ? tr("确认中止") : tr("中止"));
    const canConfirmInterrupt = Boolean(run?.remote_turn_unconfirmed && run.can_interrupt);
    $("unconfirmed-interrupt").hidden = !canConfirmInterrupt;
    $("unconfirmed-interrupt").disabled = controlsReadOnly || !canConfirmInterrupt || Boolean(control);
    if (controlsReadOnly) setControlStatus(tr("嵌入式只读视图"));
  }

  function renderAsk(run) {
    const ask = run.state === "waiting_gemini" && run.pending_tool_call?.arguments;
    $("ask").hidden = !ask;
    if (!ask) return;
    const keyForCall = `${run.run_id}:${run.pending_tool_call.call_id}`;
    if (replyKey !== keyForCall) {
      replyKey = keyForCall;
      if (replyComposer) replyComposer.clear();
      else $("reply-message").value = "";
      notice("reply-status");
    }
    $("reply-message").disabled = controlsReadOnly || replyBusy || submittedReply === replyKey;
    if (controlsReadOnly) notice("reply-status", tr("嵌入式只读视图"));
    syncReplyButton();
    put("ask-question", ask.question || tr("正在等待回应"));
    $("ask-context").hidden = !ask.context;
    put("ask-context", ask.context || "");
    const media = ask.media_paths || [];
    const uris = snapshot?.file_uris || {};
    const restricted = snapshot?.restricted_files || {};
    const mediaList = $("ask-media");
    mediaList.hidden = !media.length;
    const key = JSON.stringify([run.run_id, media.map((path) => [path, uris[path], restricted[path]])]);
    if (mediaList.dataset.key !== key) {
      mediaList.dataset.key = key;
      mediaList.replaceChildren(...media.map((path) => {
        const li = node("li");
        li.append(makeFileChip(path, uris[path], restricted[path]));
        return li;
      }));
    }
  }

  function syncReplyButton() {
    const field = $("reply-message");
    $("send-reply").disabled = field.disabled || !field.value.trim();
  }

  async function replyToAsk() {
    const run = currentRun();
    const callId = run?.pending_tool_call?.call_id;
    const message = $("reply-message").value.trim();
    if (controlsReadOnly || replyBusy || submittedReply === replyKey || run?.state !== "waiting_gemini" || !callId || !message) return;
    const key = replyKey;
    replyBusy = true;
    renderAsk(run);
    try {
      await transport.live("reply", { run_id: run.run_id, call_id: callId, message });
      rememberInput(run.run_id, message, callId);
      submittedReply = key;
      if (replyKey === key) notice("reply-status", tr("已发送回复。"));
      void refreshStream();
      void refreshRuns();
    } catch (error) {
      if (replyKey === key) notice("reply-status", errorText(error.message));
    } finally {
      replyBusy = false;
      if (currentRun()) renderAsk(currentRun());
    }
  }

  function renderApprovalBar(run) {
    const bar = $("approval-bar");
    if (!bar) return;
    const isActive = isActiveRunState(run?.state);
    const pendingApproval = isActive ? (run?.pending_approval || (run?.state === "waiting_approval" ? {} : null)) : null;
    bar.hidden = !pendingApproval;
    if (!pendingApproval) return;
    const key = `${run.run_id}:${pendingApproval.id || ""}`;
    if (approvalKey !== key) {
      approvalKey = key;
      $("approval-pattern").value = pendingApproval.pattern || pendingApproval.command || pendingApproval.path || "";
      $("approval-feedback").value = "";
      put("approval-status", "");
      $("approval-status").hidden = true;
    }
    put("approval-title", tr("Approval required"));
    const risk = String(pendingApproval.risk || pendingApproval.kind || "review");
    put("approval-risk", risk);
    $("approval-risk").hidden = !risk;
    put("approval-summary", pendingApproval.summary || pendingApproval.kind || tr("Action requires approval before continuing."));
    const publish = pendingApproval.kind === "publish";
    const cmdText = (publish
      ? [pendingApproval.target_cwd, pendingApproval.export_branch, pendingApproval.base_head_before,
        pendingApproval.patch_sha256, ...(pendingApproval.files || []), pendingApproval.verify_cmd]
      : [pendingApproval.command, ...(pendingApproval.paths || [pendingApproval.path])]).filter(Boolean).join("\n");
    $("approval-command").hidden = !cmdText;
    put("approval-command", cmdText);
    const disabled = controlsReadOnly || approvalBusy;
    $("approval-once").disabled = disabled;
    const onceOnly = publish || ["high", "critical"].includes(pendingApproval.risk);
    $("approval-allow").disabled = disabled || onceOnly;
    $("approval-deny").disabled = disabled;
    $("approval-pattern").disabled = disabled || onceOnly;
    $("approval-feedback").disabled = disabled;
    if (controlsReadOnly) {
      put("approval-status", tr("嵌入式只读视图"));
      $("approval-status").hidden = false;
    }
  }

  async function submitApproval(decision) {
    const run = currentRun();
    if (controlsReadOnly || approvalBusy || !run?.run_id) return;
    const pendingApproval = run.pending_approval || {};
    const generation = selection;
    approvalBusy = true;
    renderApprovalBar(run);
    put("approval-status", tr("发送中…"));
    $("approval-status").hidden = false;
    try {
      const payload = {
        run_id: run.run_id,
        ...(pendingApproval.id ? { approval_id: pendingApproval.id } : {}),
        decision,
        ...(decision === "allow_pattern" && $("approval-pattern").value.trim()
          ? { pattern: $("approval-pattern").value.trim() } : {}),
        ...(decision === "deny" && $("approval-feedback").value.trim()
          ? { feedback: $("approval-feedback").value.trim() } : {}),
      };
      await transport.live("approve", payload);
      if (generation !== selection) return;
      put("approval-status", decision === "deny" ? tr("Denied.") : tr("Approved."));
      void refreshStream();
      void refreshRuns();
    } catch (error) {
      if (generation === selection) {
        put("approval-status", errorText(error.message));
        $("approval-status").dataset.error = "true";
      }
    } finally {
      approvalBusy = false;
      if (currentRun()) renderApprovalBar(currentRun());
    }
  }

  function populateRetryModels(run) {
    const select = $("retry-model");
    if (!select) return;
    const current = select.value;
    const options = [{ value: "", label: run?.model ? `${tr("Keep model")} (${run.model})` : tr("Keep model") }];
    const seen = new Set([""]);
    for (const model of retryModels) {
      const id = typeof model === "string" ? model : model?.id || model?.model || "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      options.push({ value: id, label: id });
    }
    const key = JSON.stringify(options);
    if (select.dataset.key === key) return;
    select.dataset.key = key;
    select.replaceChildren(...options.map((opt) => {
      const o = node("option", opt.label);
      o.value = opt.value;
      return o;
    }));
    if (seen.has(current)) select.value = current;
  }

  async function ensureRetryModels() {
    if (retryModelsLoaded || !transport.getModels) return;
    retryModelsLoaded = true;
    try {
      const data = await transport.getModels();
      const list = Array.isArray(data) ? data : (data?.models || data?.items || data?.data || []);
      if (Array.isArray(list)) {
        retryModels = list;
        if (currentRun()) populateRetryModels(currentRun());
      }
    } catch { /* Keep default model option if /api/models is unavailable. */ }
  }

  function renderRetryBar(run) {
    const bar = $("retry-bar");
    if (!bar) return;
    const show = Boolean(run && isRetryableRunState(run.state));
    bar.hidden = !show;
    if (!show) return;
    void ensureRetryModels();
    populateRetryModels(run);
    $("retry-model").disabled = controlsReadOnly || retryBusy;
    $("retry-run-btn").disabled = controlsReadOnly || retryBusy;
    put("retry-run-btn", retryBusy ? tr("发送中…") : tr("重试"));
  }

  async function retryCurrentRun() {
    const run = currentRun();
    if (controlsReadOnly || retryBusy || !run?.run_id) return;
    const generation = selection;
    retryBusy = true;
    renderRetryBar(run);
    put("retry-status", tr("Retrying task…"));
    $("retry-status").hidden = false;
    try {
      const chosenModel = $("retry-model")?.value || "";
      const result = await transport.live("retry", {
        run_id: run.run_id,
        ...(chosenModel ? { model: chosenModel } : {}),
      });
      if (generation !== selection) return;
      const nextId = result?.run_id || result?.run?.run_id;
      toast(tr("Task retried."));
      if (nextId && nextId !== run.run_id) {
        resetSelection(nextId);
        updateHash("live", nextId);
        render();
        void refreshRuns();
        void refreshStream();
      } else {
        void refreshRuns();
        void refreshStream();
      }
    } catch (error) {
      if (generation === selection) {
        put("retry-status", errorText(error.message));
        $("retry-status").dataset.error = "true";
      }
    } finally {
      retryBusy = false;
      if (currentRun()) renderRetryBar(currentRun());
    }
  }

  function renderDetail(run) {
    const title = runTitle(run);
    put("detail-title", title);
    $("detail-title").title = title;
    $("open-run-swarm").hidden = !run.swarm_id || !transport.swarm;
    const dot = $("dot");
    if (dot.dataset.state !== run.state || !dot.firstChild) {
      dot.dataset.state = run.state || "";
      dot.replaceChildren(statusIcon(run.state));
    }
    put("detail-status", statusLabel(run));
    const unconfirmed = Boolean(run.remote_turn_unconfirmed);
    $("unconfirmed-banner").hidden = !unconfirmed;
    if (unconfirmed) {
      const canConfirmInterrupt = Boolean(run.can_interrupt);
      put("unconfirmed-text", canConfirmInterrupt
        ? tr("远端回合可能仍在运行。可点击「尝试中断确认」向远端补发中断。")
        : tr("远端回合可能仍在运行。请等待当前回合结束后再继续。"));
    }
    $("open-run-session").hidden = !run.session_id;

    renderTurnStrip(run);
    renderControls(run);
    const usage = snapshot?.usage ?? run.usage ?? {};
    const tokens = usage.total_tokens ?? (usage.input_tokens != null ? usage.input_tokens + (usage.output_tokens ?? 0) : null);
    const rate = snapshot?.cache_hit_rate ?? (usage.input_tokens && usage.cached_input_tokens != null
      ? Math.min(1, usage.cached_input_tokens / usage.input_tokens) : null);
    const tps = snapshot?.tokens_per_sec ?? run.tokens_per_sec
      ?? (usage.output_tokens > 0 && run.elapsed_sec > 0 ? usage.output_tokens / run.elapsed_sec : null);
    put("model", run.model || "—");
    put("elapsed", formatElapsed(run.elapsed_sec) || "—");
    put("tokens", tokens == null ? "—" : number.format(tokens));
    put("cache", rate == null ? "—" : percent.format(rate));
    put("tps", tps == null ? "—" : `${Number(tps).toFixed(1)} tok/s`);
    put("goal", fullGoal ?? (run.goal || tr("未记录任务目标")));
    $("detail-worktree").hidden = !run.worktree_path;
    put("workspace", run.worktree_path || run.cwd || "—");
    put("run-id", run.run_id);
    put("session-id", run.session_id || "—");
    $("session-id").disabled = !run.session_id;
    notice("run-error", errorText(run.error || ""));
    checkpointPanel?.syncTrigger(run);
    renderLiveDiffStrip($("live-diff-strip"), run, {
      onOpenWorktree: (targetRun) => worktreeDrawer?.open(targetRun),
      makeFileChip,
      fileUris: snapshot?.file_uris || {},
      restrictedFiles: snapshot?.restricted_files || {},
      touchedFiles: snapshot?.touched_files || [],
    });
    renderApprovalBar(run);
    renderRetryBar(run);
    renderAsk(run);
    renderStream();
    void loadHistory(run);
  }

  function render() {
    const run = viewMode === "detail" ? currentRun() : null;
    document.querySelector(".shell").dataset.view = run ? "detail" : "list";
    $("detail-empty").hidden = Boolean(run);
    $("detail-bar").hidden = $("turn-panel").hidden = !run;
    renderList();
    if (run) renderDetail(run);
    else $("turn-bar").hidden = true;
  }

  function acceptSnapshot(data) {
    const previousRevision = snapshot?.text_revision;
    snapshot = data;
    if (data.next_text_offset == null || !transcript.complete || previousRevision !== data.text_revision) {
      transcript = { text: data.full_text, complete: data.next_text_offset == null };
    }
    render();
    void loadGoal();
  }

  async function loadGoal() {
    const generation = selection;
    let offset = snapshot?.next_goal_offset;
    if (offset == null || fullGoal !== null || goalLoading === generation || !canFetch()) return;
    const runId = selected;
    let goal = snapshot.run.goal;
    goalLoading = generation;
    try {
      while (offset != null && generation === selection) {
        const page = await transport.live("stream", { run_id: runId, goal_offset: offset });
        if (generation !== selection) return;
        goal += page.goal;
        offset = page.next_goal_offset;
      }
      if (generation === selection) {
        fullGoal = goal;
        render();
      }
    } catch (error) {
      if (generation === selection) {
        if (!currentRun()) notice("list-error", errorText(error.message));
        else notice("stream-error", errorText(error.message));
      }
    } finally {
      if (goalLoading === generation) goalLoading = null;
    }
  }

  async function loadMoreTranscript(data) {
    let offset = data.next_text_offset;
    if (offset == null || transcript.complete || !canFetch()) return;
    let text = data.full_text;
    while (offset != null && snapshot === data && canFetch()) {
      const page = await transport.live("stream", {
        run_id: data.run.run_id, text_offset: offset, text_revision: data.text_revision,
      });
      if (snapshot !== data || page.stale_text_revision) return;
      text += page.full_text;
      offset = page.next_text_offset;
    }
    if (snapshot === data && offset == null) {
      transcript = { text, complete: true };
      render();
    }
  }

  function scheduleList() {
    clearTimeout(listTimer);
    if (!canFetch()) return;
    const hasActiveRuns = runs.some((run) => active.has(run.state));
    const delay = computeListPollDelay({ hasActiveRuns, sseOpen: sseState === "open", idleStreak: idleListStreak });
    if (delay != null) listTimer = setTimeout(() => void refreshRuns(), delay);
  }

  function scheduleStream() {
    clearTimeout(streamTimer);
    if (!canFetch() || viewMode !== "detail" || !selected) return;
    const delay = computeDetailPollDelay({
      runState: currentRun()?.state,
      hasSnapshot: Boolean(snapshot),
      sseOpen: sseState === "open",
    });
    // Zero polling when the viewed run has reached a terminal state.
    if (delay == null) return;
    streamTimer = setTimeout(() => void refreshStream(), delay);
  }

  function changeScope(next) {
    if (next === scope && !lockedConversation && !linkedSession) return;
    scope = next;
    linkedSession = null;
    updateHash("live");
    lockedConversation = null;
    requestedCount = 0;
    nextOffset = null;
    lastListConversation = null;
    listLoaded = false;
    runs = [];
    listVersion++;
    resetSelection();
    notice("list-error");
    render();
    void refreshRuns();
  }

  function applyRunList(data) {
    lastListConversation = data.bound_conversation_id ?? null;
    listLoaded = true;
    runs = data.runs;
    const signature = JSON.stringify(runs.map((r) => [r.run_id, r.state, r.elapsed_sec, r.error]));
    if (signature === lastRunsSignature && !runs.some((r) => active.has(r.state))) {
      idleListStreak = Math.min(8, idleListStreak + 1);
    } else {
      idleListStreak = 0;
      lastRunsSignature = signature;
    }
    nextOffset = data.next_offset ?? null;
    if (!selected && linkedSession && runs[0]) {
      const id = runs[0].run_id;
      resetSelection(id);
      updateHash("live", id);
      void refreshStream();
    }
    render();
  }

  async function refreshRuns() {
    if (!canFetch() && !(sidecar && appTab === "live" && ready && !listLoaded)) return;
    if (readingList) { listWanted = true; return; }
    readingList = true;
    listWanted = false;
    clearTimeout(listTimer);
    const version = listVersion;
    $("load-more").disabled = true;
    try {
      const args = listArguments(scope, lockedConversation);
      if (linkedSession) args.session_id = linkedSession;
      const first = await transport.live("runs", args);
      if (version !== listVersion) return;
      if (scope === "session" && !lockedConversation && lastListConversation !== first.bound_conversation_id) requestedCount = 0;
      const collected = new Map(first.runs.map((run) => [run.run_id, run]));
      let cursor = first.next_offset;
      while (cursor != null && collected.size < requestedCount) {
        const page = await transport.live("runs", { ...args, offset: cursor });
        if (version !== listVersion) return;
        if (scope === "session" && page.bound_conversation_id !== first.bound_conversation_id) {
          listWanted = true;
          return;
        }
        for (const run of page.runs) collected.set(run.run_id, run);
        cursor = page.next_offset > cursor ? page.next_offset : null;
      }
      applyRunList({ ...first, next_offset: cursor, runs: [...collected.values()] });
      notice("list-error");
    } catch (error) {
      if (version === listVersion) {
        listLoaded = true;
        notice("list-error", errorText(error.message));
        render();
      }
    } finally {
      readingList = false;
      $("load-more").disabled = false;
      if (listWanted) void refreshRuns();
      else scheduleList();
    }
  }

  async function refreshStream() {
    if (!canFetch() || viewMode !== "detail" || !selected) return;
    if (readingStream) { streamWanted = true; return; }
    readingStream = true;
    streamWanted = false;
    clearTimeout(streamTimer);
    const generation = selection;
    const runId = selected;
    try {
      const data = await transport.live("stream", { run_id: runId, max_events: 200 });
      if (generation !== selection) return;
      const openingLinkedRun = scope === "all" && !currentRun();
      acceptSnapshot(data);
      if (openingLinkedRun && !linkedSession && data.run.session_id) {
        linkedSession = data.run.session_id;
        listVersion++;
        void refreshRuns();
      }
      if (focusRun === true || focusRun === runId) {
        focusRun = null;
        $("detail-title").focus();
      }
      await loadMoreTranscript(data);
      if (snapshot === data) notice("stream-error");
    } catch (error) {
      if (generation === selection) notice("stream-error", errorText(error.message));
    } finally {
      readingStream = false;
      if (streamWanted) void refreshStream();
      else scheduleStream();
    }
  }

  function setControlStatus(message = "", error = false) {
    for (const id of ["control-status", "unconfirmed-status"]) {
      const el = $(id);
      if (!el) continue;
      const show = Boolean(message) && (id === "unconfirmed-status" ? !$("unconfirmed-banner").hidden : !$("controls").hidden);
      el.hidden = !show;
      el.dataset.error = String(error);
      put(id, show ? message : "");
    }
  }

  async function sendControl(name, args, doneMessage) {
    if (controlsReadOnly || !selected || control) return;
    const generation = selection;
    control = name;
    confirming = false;
    renderControls();
    setControlStatus(tr("发送中…"));
    try {
      await transport.live(name, args);
      if (generation !== selection) return;
      if (name === "steer") {
        rememberInput(args.run_id, args.message);
        quoteDraft = false;
        if (steerComposer) steerComposer.clear();
        else $("steer").value = "";
      }
      setControlStatus(doneMessage);
      void refreshStream();
      void refreshRuns();
    } catch (error) {
      if (generation === selection) setControlStatus(error.message, true);
    } finally {
      control = null;
      renderControls();
    }
  }

  async function copy(value, message = "") {
    if (!value) return false;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(value);
    } catch {
      const field = $("console-copy-text");
      const dialog = $("console-copy-dialog");
      field.value = value;
      if (!dialog.open) dialog.showModal();
      field.select();
      return false;
    }
    toast(message || tr("已复制。"));
    return true;
  }

  for (const element of document.querySelectorAll("[data-icon]")) element.append(icon(element.dataset.icon));
  for (const [index, tab] of tabs.entries()) {
    const button = $(`tab-${tab}`);
    button.onclick = () => {
      if (tab !== appTab) navigate(tab);
    };
    button.onkeydown = (event) => {
      const direction = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      const next = direction ? tabs[(index + direction + tabs.length) % tabs.length]
        : event.key === "Home" ? tabs[0] : event.key === "End" ? tabs.at(-1) : null;
      if (next) {
        event.preventDefault();
        navigate(next, { focus: true });
      }
    };
  }
  $("refresh-btn").onclick = async () => {
    const button = $("refresh-btn");
    button.disabled = true;
    button.classList.add("is-spinning");
    try {
      if (appTab === "live") await Promise.all([refreshRuns(), refreshStream()]);
      else if (appTab === "swarm") await swarmController?.refresh();
      else if (appTab === "overview") {
        await Promise.all([refreshMagpieStatus(true), sharedConsole?.refresh()]);
      } else await sharedConsole?.refresh();
    } finally {
      button.disabled = false;
      button.classList.remove("is-spinning");
    }
  };
  $("open-run-requests").onclick = () => {
    const run = currentRun();
    if (run) navigate("requests", { id: `run-${run.run_id}`, focus: true });
  };
  $("open-run-session").onclick = () => {
    const run = currentRun();
    if (run?.session_id) navigate("sessions", { id: run.session_id, focus: true });
  };
  $("console-copy-close").onclick = () => $("console-copy-dialog").close();
  $("send-reply").addEventListener("click", () => void replyToAsk());
  replyComposer = enhanceComposerInput($("reply-message"), {
    enterSubmits: true,
    isDisabled: () => $("send-reply").disabled,
    onInput: syncReplyButton,
    onSubmit: () => void replyToAsk(),
  });
  $("approval-once")?.addEventListener("click", () => void submitApproval("approve_once"));
  $("approval-allow")?.addEventListener("click", () => void submitApproval("allow_pattern"));
  $("approval-deny")?.addEventListener("click", () => void submitApproval("deny"));
  $("retry-run-btn")?.addEventListener("click", () => void retryCurrentRun());
  $("scope-session").addEventListener("click", () => changeScope("session"));
  $("scope-all").addEventListener("click", () => changeScope("all"));
  $("clear-live-session").addEventListener("click", () => changeScope("all"));
  $("load-more").addEventListener("click", () => {
    requestedCount = runs.length + 50;
    void refreshRuns();
  });
  $("toast-copy").addEventListener("click", () => void copy(toastPath, tr("已复制路径。")));
  $("toast-dismiss").addEventListener("click", () => toast(""));
  $("turn-strip").addEventListener("keydown", (event) => {
    const tabs = [...$("turn-strip").querySelectorAll("button")];
    const index = tabs.indexOf(document.activeElement);
    const offsets = { ArrowLeft: -1, ArrowRight: 1 };
    if (index < 0 || (!Object.hasOwn(offsets, event.key) && !["Home", "End"].includes(event.key))) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
      : (index + offsets[event.key] + tabs.length) % tabs.length;
    tabs[next]?.click();
  });

  $("open-run-swarm").onclick = () => {
    const id = currentRun()?.swarm_id;
    if (id) navigate("swarm", { id, focus: true });
  };
  $("back-btn").addEventListener("click", backToList);
  $("info-toggle").addEventListener("click", () => {
    const drawer = $("meta-drawer");
    const open = drawer.hidden;
    drawer.hidden = !open;
    $("info-toggle").setAttribute("aria-expanded", String(open));
  });
  $("goal-details").addEventListener("toggle", () => { if ($("goal-details").open) void loadGoal(); });
  $("run-id").addEventListener("click", () => copy($("run-id").textContent));
  $("session-id").addEventListener("click", () => copy($("session-id").textContent));
  $("detail-worktree").addEventListener("click", () => {
    const run = currentRun();
    if (run?.worktree_path) worktreeDrawer?.open(run);
  });
  function submitSteer(message) {
    if (!message) return;
    if (quoteDraft && (controlsReadOnly || !currentRun()?.can_steer)) {
      void copy(message);
      return;
    }
    if (currentRun()?.can_steer) void sendControl("steer", { run_id: selected, message }, tr("已发送纠偏指令"));
  }
  steerComposer = enhanceComposerInput($("steer"), {
    enterSubmits: true,
    isDisabled: () => $("send-steer").disabled,
    onInput: () => renderControls(),
    onSubmit: submitSteer,
  });
  $("send-steer").addEventListener("click", () => submitSteer($("steer").value.trim()));
  $("interrupt").addEventListener("click", () => {
    if (!confirming) { confirming = true; renderControls(); return; }
    void sendControl("interrupt", { run_id: selected }, tr("已请求中止当前回合"));
  });
  $("unconfirmed-interrupt").addEventListener("click", () => {
    void sendControl("interrupt", { run_id: selected }, tr("已尝试向远端发送中断确认"));
  });
  $("cancel-interrupt").addEventListener("click", () => { confirming = false; renderControls(); });

  liveFilters = mountLiveFilters({
    container: $("live-filter-bar"),
    onChange: () => {
      keyboardRunId = null;
      renderList();
    },
  });

  worktreeDrawer = createWorktreeDrawer({
    container: $("worktree-drawer"),
    transport,
    controlsReadOnly,
    copy,
    showToast: (message, kind) => toast(message, "", kind),
    onSendSteer: async (runId, message) => {
      await transport.live("steer", { run_id: runId, message });
      rememberInput(runId, message);
      void refreshStream();
      void refreshRuns();
    },
    onAfterDiscard: () => {
      void refreshRuns();
      void refreshStream();
    },
  });

  checkpointPanel = createCheckpointPanel({
    container: $("checkpoint-panel"),
    triggerButton: $("checkpoint-rollback-btn"),
    transport,
    controlsReadOnly,
    showToast: (message, kind) => toast(message, "", kind),
    onAfterRollback: () => {
      void refreshStream();
      void refreshRuns();
    },
  });

  function moveKeyboardSelection(delta) {
    if (!visibleSessions.length) return;
    const currentIndex = visibleSessions.findIndex((s) => s.latest.run_id === (keyboardRunId || selected));
    const nextIndex = currentIndex < 0
      ? (delta > 0 ? 0 : visibleSessions.length - 1)
      : Math.max(0, Math.min(visibleSessions.length - 1, currentIndex + delta));
    keyboardRunId = visibleSessions[nextIndex]?.latest?.run_id || null;
    renderList();
    const card = [...$("session-cards").querySelectorAll("button")].find((b) => b.dataset.runId === keyboardRunId);
    card?.focus?.();
  }

  function openKeyboardSelection() {
    const targetId = keyboardRunId || visibleSessions[0]?.latest?.run_id;
    if (!targetId) return false;
    openSessionDetail(targetId);
    return true;
  }

  function handleEscapeShortcut() {
    if (worktreeDrawer?.isOpen()) { worktreeDrawer.close(); return true; }
    if (checkpointPanel?.isOpen()) { checkpointPanel.close(); return true; }
    if (viewMode === "detail") { backToList(); return true; }
    return false;
  }

  function refreshSwarmPaletteCache() {
    if (!transport.swarm) return;
    void transport.swarm("list", { scope: "all" }).then((data) => {
      const list = Array.isArray(data?.swarms) ? data.swarms : Array.isArray(data) ? data : [];
      swarmPaletteCache = list.slice(0, 20);
    }).catch(() => {});
  }

  function buildPaletteItems() {
    refreshSwarmPaletteCache();
    const items = [];
    const tabLabels = { live: tr("实时流"), swarm: tr("协作"), overview: tr("概览"), requests: tr("请求"), sessions: tr("会话") };
    for (const tab of tabs) {
      items.push({
        kind: "tab",
        badge: "Tab",
        label: tabLabels[tab] || tab,
        subtitle: `#${tab}`,
        keywords: tab,
        onSelect: () => navigate(tab, { focus: true }),
      });
    }
    for (const run of runs.slice(0, 30)) {
      items.push({
        kind: "run",
        badge: statusLabel(run),
        label: runTitle(run),
        subtitle: [run.model, run.run_id?.slice(0, 8)].filter(Boolean).join(" · "),
        keywords: `${run.run_id} ${run.cwd || ""} ${run.model || ""}`,
        onSelect: () => navigate("live", { id: run.run_id, focus: true }),
      });
    }
    for (const sw of swarmPaletteCache) {
      const id = sw.swarm_id || sw.id;
      if (!id) continue;
      items.push({
        kind: "swarm",
        badge: "Swarm",
        label: sw.title || id,
        subtitle: id,
        keywords: `${id} ${sw.goal || ""}`,
        onSelect: () => navigate("swarm", { id, focus: true }),
      });
    }
    return items;
  }

  const shortcuts = mountShortcuts({
    getContext: () => ({ appTab, viewMode, drawerOpen: worktreeDrawer?.isOpen() }),
    getPaletteItems: buildPaletteItems,
    onFocusSearch: () => liveFilters?.focusSearch(),
    onMoveSelection: moveKeyboardSelection,
    onOpenSelected: openKeyboardSelection,
    onEscape: handleEscapeShortcut,
  });

  function startSse() {
    if (sseSub || typeof transport.subscribeEvents !== "function") return;
    sseSub = transport.subscribeEvents("live", {
      eventName: "live",
      onStateChange(next) {
        sseState = next;
        if (canFetch()) {
          scheduleList();
          scheduleStream();
        }
      },
      onEvent(payload) {
        if (!canFetch()) return;
        clearTimeout(sseDebounceTimer);
        sseDebounceTimer = setTimeout(() => {
          idleListStreak = 0;
          void refreshRuns();
          const run = currentRun();
          if (viewMode === "detail" && selected && (!isTerminalRunState(run?.state) || payload?.run_id === selected)) {
            void refreshStream();
          }
        }, 120);
      },
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { clearTimeout(listTimer); clearTimeout(streamTimer); }
    else {
      idleListStreak = 0;
      void refreshRuns();
      const run = currentRun();
      if (viewMode === "detail" && (!snapshot || !isTerminalRunState(run?.state))) void refreshStream();
    }
  });

  function start() {
    $("language-toggle").disabled = Boolean(transport.settingsReadOnly);
    render();
    startSse();
    const revision = languageRevision;
    void transport.getSummary().then(({ magpie, ui }) => {
      if (ui?.language && revision === languageRevision) setLanguage(ui.language);
      if (!magpieCheck && $("magpie-status").dataset.state === "checking") renderMagpieStatus(magpie);
    }).catch(() => {});
    void refreshMagpieStatus().finally(() => scheduleMagpieStatus(1500));
    if (transport.swarm && !swarmController) {
      swarmController = mountSwarm({
        transport,
        sidecar,
        navigate,
        openLink,
        copy,
        showToast: (message, kind) => toast(message, "", kind),
      });
    }
    void swarmController?.pollBadge();
    const loc = initialRoute?.tab ? initialRoute : hashLocation();
    navigate(loc.tab, { id: loc.id, fromHash: true });
  }

  const context = () => {
    const theme = params.get("theme");
    const variables = {};
    for (const [key, target] of Object.entries({
      "--magpie-bg": "--color-background-primary", "--magpie-card": "--color-background-secondary",
      "--magpie-surface": "--color-background-secondary", "--magpie-subtle": "--color-background-tertiary",
      "--magpie-fg": "--color-text-primary", "--magpie-muted": "--color-text-secondary",
      "--magpie-border": "--color-border-secondary", "--magpie-accent": "--color-ring-primary",
      "--magpie-font": "--font-sans", "--magpie-mono": "--font-mono",
    })) variables[key] = target;
    let hostVariables = {};
    if (params.has("tokens")) {
      try {
        const decoded = new TextDecoder().decode(Uint8Array.from(atob(params.get("tokens")), (c) => c.charCodeAt(0)));
        for (const [key, value] of Object.entries(JSON.parse(decoded))) {
          const val = String(value ?? "").trim();
          if (!/^--[a-z0-9-]+$/i.test(key) || !val || val.length > 200 || /[;{}]|url\(/i.test(val)) continue;
          hostVariables[key] = val;
          if (Object.hasOwn(variables, key)) hostVariables[variables[key]] = val;
        }
      } catch { /* Fall back to the standalone theme. */ }
    }
    applyHost({ theme: ["light", "dark"].includes(theme) ? theme : undefined, styles: { variables: hostVariables } });
  };
  context();
  const themeControls = mountThemeControls({ navigate });
  if (sidecar) {
    document.documentElement.dataset.sidecar = "";
    let hasWorkspace = false;
    sidecar.onWorkspaceChange((uris) => {
      sharedConsole?.refreshConversation();
      const first = !hasWorkspace;
      hasWorkspace = true;
      // The initial request can already be in flight. Apply a late workspace
      // scope while retaining the URL's original run or session selection.
      if (first && !uris.length) return;
      listVersion++;
      if (!first) {
        lockedConversation = null;
        linkedSession = null;
      }
      requestedCount = 0;
      nextOffset = null;
      lastListConversation = null;
      listLoaded = false;
      runs = [];
      resetSelection(first ? selected : null);
      if (!first && appTab === "live") updateHash("live");
      render();
      void refreshRuns();
      if (first && selected) void refreshStream();
      swarmController?.onWorkspaceChange();
    });
  } else {
    $("scope-session").hidden = true;
    $("scope-all").parentElement.hidden = true;
  }
  ready = true;
  const onHashChange = () => {
    const loc = hashLocation();
    navigate(loc.tab, { id: loc.id, fromHash: true });
  };
  window.addEventListener("hashchange", onHashChange);
  start();
  return {
    navigate,
    hashLocation,
    destroy() {
      clearTimeout(listTimer);
      clearTimeout(streamTimer);
      clearTimeout(magpieTimer);
      clearTimeout(sseDebounceTimer);
      clearTimeout(stepTimer);
      dismissQuote();
      popup.remove();
      jumpHost.remove();
      resize.disconnect();
      feed.removeEventListener("scroll", onFeedScroll);
      feed.removeEventListener("scrollend", syncAnchor);
      document.removeEventListener("selectionchange", selectionChanged);
      document.removeEventListener("pointerdown", dismissQuote);
      window.removeEventListener("resize", dismissQuote);
      themeControls.destroy();
      for (const event of ["mouseup", "touchend"]) stream.removeEventListener(event, scheduleQuote);
      sseSub?.close();
      shortcuts?.destroy();
      steerComposer?.destroy();
      replyComposer?.destroy();
      window.removeEventListener("hashchange", onHashChange);
    },
  };
}
