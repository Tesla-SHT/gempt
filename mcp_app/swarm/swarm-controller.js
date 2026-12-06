import { formatRootRunTotals, orderRunFamily } from "../../magpie_plugin/ui/app.js";
import { BOARD_WINDOW, boardGroup, historyQuery, memberGroups, normalizeMessage, selectBoardRows, snapshotQuery, unreadBoundary } from "../swarm-view-state.js";
import { channelsAt, channelRegistry, effectiveChannels } from "../../core/swarm-channels.mjs";
import { createBeeAvatar, createHiveView, graphSnapshot, renderMentions, replayDelay, exportGraphGif } from "../swarm-visuals.js";
import { errorText, locale, localizedFormat } from "../../magpie_plugin/ui/i18n.js";
import { bindFormSubmit } from "../../magpie_plugin/ui/form.js";
import { icon } from "../icons.js";
import { linkTarget } from "../live-state.js";
import { english, tr, WORKER_STATUS_LABELS } from "./i18n.js";
import {
  clampAttentionText, compareOverviewWorkers, formatWorkerElapsed, isImplicitFinishedWorker,
  isOverviewWorkerActive, overviewStatusSummary, overviewWorkerContent, overviewWorkerTimestamp,
  partitionOverviewWorkers, splitSystemAttention, systemAttentionKey, workerVisualState,
} from "./overview.js";
import { boundedDiffPreview, worktreeActionPath, worktreeDiffStat } from "./worktree.js";
import {
  KIND_LABELS, agentPaletteIndex, basename, compactSwarmView, groupWorkersByThreads, node,
  senderDisplayName, tokenizeBoardText,
} from "./board.js";
import { swarmHeader } from './swarm-header.js';
import { swarmNarrator } from './swarm-narrator.js';
import { swarmWorktree } from './swarm-worktree.js';
import { swarmOverview } from './swarm-overview.js';
import { swarmRoster } from './swarm-roster.js';
import { swarmBoard } from './swarm-board.js';
import { swarmGraph } from './swarm-graph.js';

export function mountSwarm({ transport, sidecar, navigate, openLink, copy, showToast }, helpers) {
  const {
    buildNarratorSrcdoc, frameDataUrl, markImplicitFinished, overviewSections, overviewAttention,
    OVERVIEW_HISTORY_CLASS, markWorktreeDiff, markWorktreeApply,
  } = helpers;
  const $ = (id) => document.getElementById(id);
  const put = (id, value) => {
    const el = $(id);
    if (el && el.textContent !== value) el.textContent = value;
  };
  const timeFmt = localizedFormat(Intl.DateTimeFormat, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const pctFmt = localizedFormat(Intl.NumberFormat, { style: "percent", maximumFractionDigits: 1 });
  const dateFmt = localizedFormat(Intl.DateTimeFormat, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

  let active = false;
  let scope = sidecar ? "session" : "all";
  const tabs = ["overview", "board", "members", "graph", "raw"];
  let subtab = "overview";
  let cursor = null, historyCursor = null, loadOlder = null, focusSeq = null;
  let following = true, raw = null, rawRequest = null, showKilled = false;
  let narratorFrame = null, narratorFrameKey = null, narratorLastGood = null, narratorRequested = false;
  let narratorWatchdog, narratorFailure = false, narratorData = null, frameSelection = 0;
  let narratorInputsAt = -Infinity, narratorActivationAt = -Infinity;
  const languageLabels = [...panelTextBindings()];
  function* panelTextBindings() {
    const panel = $("swarm-panel");
    const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const item = walker.currentNode;
      const source = item.data.trim();
      if (Object.hasOwn(english, source)) yield () => { item.data = tr(source); };
    }
    for (const item of panel.querySelectorAll("[aria-label]")) {
      const source = item.getAttribute("aria-label");
      if (Object.hasOwn(english, source)) yield () => item.setAttribute("aria-label", tr(source));
    }
  }
  let historyLowerBound = null;
  const frameRequests = new Map();
  const read = (operation, query) => transport.listActivity(`swarm/${operation}`, { scope, ...query });
  const panel = $("swarm-panel");
  let channel = "*", channelBusy = false;
  let loadingGraph = false;
  let graphMode = "hive", step = null, replayTimer, playing = false, exporting = false;
  let graphKey = "", graphDrawKey = "", snapshot, hive, boardRevision = 0;
  let selectionVersion = 0;
  const messages = () => [...boardBySeq.values()].sort((a,b) => a.seq-b.seq);
  const registry = () => overview?.channels || [];
  let swarms = [];
  let activeWorkersTotal = 0;
  let selectedSwarmId = null;
  let linkedSwarmId = null;
  let overview = null;
  let boardHead = 0;
  const boardBySeq = new Map();
  let listLoaded = false;
  let loading = false;
  let fetching = false;
  let fetchWanted = false;
  let pollTimer = null;
  let opaqueWriteBlocked = Boolean(transport.controlsReadOnly);
  const fused = () => ["native", "hybrid"].includes(overview?.source);
  const boardReadOnly = () => opaqueWriteBlocked || fused();

  let posting = false;
  let replyTo = null; // { seq, from }
  let pendingConfirm = null; // { action: "interrupt" | "kill", name }
  let busyWorkerAction = null; // `${action}:${name}`
  let editingTitle = false;
  let savingTitle = false;
  const expandedOverviewHistory = new Set();
  const dismissedAttention = new Set();
  const expandedAttention = new Set();
  const worktreeStates = new Map();
  let historyAttentionExpanded = false;

  const openMetadata = new Set();

  async function renderRaw() {
    const version = selectionVersion;
    const key = JSON.stringify([selectedSwarmId, boardHead, cursor?.rosterKey, cursor?.timelineKey, overview.rawKey, overview.view?.jsonMtime, overview.plan, overview.swarm.title]);
    const output = $("swarm-raw");
    if (raw?.key === key) {
      const files = [["members", "members.json"], ["board", "board.jsonl"], ["view", "view.json"], ["plan", "plan.json"]];
      const origins = ["native", "gempt"].filter((origin) => raw.data[origin]);
      const entries = origins.length ? origins.flatMap((origin) => [
        ...files, ...(origin === "native" && raw.data.native.html ? [["html", "view.html"]] : []),
      ].map(([kind, filename]) => [origin + "/" + kind, (origin === "native" ? "Native" : "GemPT") + " · " + filename])) : files;
      selectOptions("swarm-raw-kind", entries);
      const [origin, kind] = $("swarm-raw-kind").value.split("/");
      const value = kind ? raw.data[origin]?.[kind] : raw.data[origin];
      output.textContent = typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2);
      $("swarm-raw-copy").disabled = false;
      return;
    }
    if (rawRequest === key) return;
    rawRequest = key;
    $("swarm-raw-copy").disabled = true;
    output.textContent = tr("正在加载…");
    try {
      const data = await read("raw", { swarm_id: selectedSwarmId });
      if (version !== selectionVersion || rawRequest !== key) return;
      raw = { key, data };
      void renderRaw();
    } catch (error) {
      if (version === selectionVersion && rawRequest === key) output.textContent = errorText(error.message);
    } finally {
      if (version === selectionVersion && rawRequest === key) rawRequest = null;
    }
  }

  function render() {
    updateStandaloneLink();
    renderHeader();
    const hasSwarm = Boolean(selectedSwarmId && overview?.swarm);
    const showLoading = !listLoaded && loading && !hasSwarm;
    $("swarm-loading").hidden = !showLoading;
    $("swarm-empty").hidden = showLoading || hasSwarm;
    for (const name of tabs) $("swarm-sub-" + name).hidden = !hasSwarm || subtab !== name;
    $("swarm-view-overview").hidden = !hasSwarm || subtab !== "overview";
    $("swarm-view-board").hidden = !hasSwarm || subtab !== "board";

    if (!hasSwarm && !showLoading) {
      const inSessionEmpty = scope === "session";
      put("swarm-empty-title", inSessionEmpty ? tr("当前会话暂无 Swarm") : tr("暂无协作 Swarm"));
      put("swarm-empty-message", inSessionEmpty
        ? tr("当前会话尚无 Swarm，可切换到「全部」查看其他工作区协作。")
        : tr("在当前会话发起任务后，工位会显示在这里。"));
      $("swarm-empty-show-all").hidden = !inSessionEmpty;
    }

    if (hasSwarm) {
      if (subtab === "overview") renderOverview();
      if (subtab === "board") { renderBoard(); void fillBoardWindow(); }
      if (subtab === "members") renderMembers();
      if (subtab === "graph") renderGraph();
      if (subtab === "raw") void renderRaw();
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (!active || document.hidden) return;
    pollTimer = setTimeout(() => void refresh({ silent: true }), overview ? 1500 : 3000);
  }

  async function refresh({ silent = false, forceBoard = false } = {}) {
    if (fetching) { fetchWanted ||= forceBoard ? "full" : "delta"; return; }
    fetching = true;
    const version = selectionVersion;
    fetchWanted = false;
    clearTimeout(pollTimer);
    if (!silent && !listLoaded) { loading = true; render(); }
    let needsRender = true;
    try {
      const requested = linkedSwarmId;
      const result = await read("snapshot", snapshotQuery({
        swarmId: requested, scope, cursor: forceBoard ? null : cursor,
      }));
      if (version !== selectionVersion) return;
      listLoaded = true;
      if (result.unchanged) { needsRender = false; return; }
      if (Array.isArray(result.swarms)) {
        swarms = result.swarms.map(item => ({ ...item, id: item.id ?? item.swarm_id }));
        activeWorkersTotal = swarms.reduce((sum, item) => sum + (item.counts?.active || 0), 0);
        updateTabBadge(activeWorkersTotal);
      }
      const nextId = result.empty ? null : result.swarm_id;
      if (nextId !== selectedSwarmId) {
        if (nextId) resetBoardCache();
        selectedSwarmId = nextId;
      }
      if (!nextId) {
        cursor = historyCursor = null; overview = null; boardBySeq.clear();
        setError("");
        return;
      }
      const delta = result.mode === "delta" && !result.reset && cursor;
      const rows = (result.messages || []).map(normalizeMessage);
      if (!delta) {
        boardBySeq.clear();
        for (const message of rows) boardBySeq.set(message.seq, message);
        historyLowerBound = result.beforeSeq || rows[0]?.seq || null;
        historyCursor = { offset: result.offset ?? 0,
          hasMore: result.hasMore };
      } else {
        for (const message of rows) boardBySeq.set(message.seq, message);
      }
      cursor = { etag: result.etag, head: result.head, rosterKey: result.rosterKey, viewKey: result.viewKey,
        known: result.totalMessages, timelineKey: result.timelineKey };
      if (historyCursor) historyCursor.rosterKey = result.rosterKey;
      boardHead = result.head;
      boardRevision++;
      const members = (result.members || []).map(member => ({ ...member, state: member.state ?? member.status }));
      const grouped = memberGroups(members);
      const plan = result.plan || {};
      overview = { ...result,
        swarm: { id: nextId, title: result.title, goal_title: plan.goal?.title, goal_line: plan.goal?.line, threads: plan.threads },
        roster: members.map(member => ({ ...member, task_summary: plan.tasks?.[member.name] ?? member.task_summary })),
        pinned: Array.isArray(result.pinnedMessages) ? result.pinnedMessages.map(normalizeMessage)
          : (delta ? overview?.pinned || [] : []),
        screenshots: result.frames || [],
        system_attention: result.attention || [],
        counts: { active: grouped.active.length, working: grouped.active.filter(m => m.state === "working").length,
          waiting: grouped.waiting.filter(m => m.state === "waiting").length,
          waiting_reply: grouped.active.filter(m => m.state === "waiting_reply").length,
          stopped: grouped.waiting.filter(m => m.state === "stopped").length, killed: grouped.killed.length, total: members.length },
      };
      if (!swarms.some(item => item.id === nextId)) swarms = [{ id: nextId, title: result.title }, ...swarms];
      setError("");
    } catch (error) {
      if (version !== selectionVersion) return;
      listLoaded = true;
      setError(errorText(error.message));
    } finally {
      loading = false;
      fetching = false;
      if (needsRender) render();
      if (fetchWanted) void refresh({ silent: true, forceBoard: fetchWanted === "full" });
      else schedulePoll();
    }
  }

  async function pollBadge() {
    if (active || document.hidden || !transport.swarm) return;
    try {
      const listRes = await transport.swarm("list", { scope });
      activeWorkersTotal = Number(listRes.active_workers_total ?? 0);
      updateTabBadge(activeWorkersTotal);
    } catch {
      /* Badge refresh is best-effort. */
    }
  }

  function setSubtab(next, { focus = false } = {}) {
    if (!tabs.includes(next) || $(`swarm-subtab-${next}`).hidden) return;
    if (next !== "graph") stopReplay();
    if (next !== "overview") removeNarratorFrame();
    subtab = next;
    render();
    if (next === "graph" && overview && historyCursor?.hasMore) void loadFullGraph();
    if (focus) $(`swarm-subtab-${next}`)?.focus();
    if (next === "board" && following) {
      const wrap = $("swarm-board-wrap");
      if (wrap) wrap.scrollTop = wrap.scrollHeight;
    }
  }

  function changeScope(next) {
    if (next === scope) return;
    scope = next;
    linkedSwarmId = null;
    listLoaded = false;
    selectedSwarmId = null;
    overview = null;
    resetBoardCache();
    render();
    void refresh();
  }

  const ctx = {
    $,
    OVERVIEW_HISTORY_CLASS,
    get active() { return active; },
    set active(value) { active = value; },
    boardBySeq,
    get boardHead() { return boardHead; },
    set boardHead(value) { boardHead = value; },
    boardReadOnly,
    get boardRevision() { return boardRevision; },
    set boardRevision(value) { boardRevision = value; },
    buildNarratorSrcdoc,
    get busyWorkerAction() { return busyWorkerAction; },
    set busyWorkerAction(value) { busyWorkerAction = value; },
    get channel() { return channel; },
    set channel(value) { channel = value; },
    get channelBusy() { return channelBusy; },
    set channelBusy(value) { channelBusy = value; },
    copy,
    get cursor() { return cursor; },
    set cursor(value) { cursor = value; },
    dateFmt,
    dismissedAttention,
    get editingTitle() { return editingTitle; },
    set editingTitle(value) { editingTitle = value; },
    expandedAttention,
    expandedOverviewHistory,
    get exporting() { return exporting; },
    set exporting(value) { exporting = value; },
    get focusSeq() { return focusSeq; },
    set focusSeq(value) { focusSeq = value; },
    get following() { return following; },
    set following(value) { following = value; },
    frameDataUrl,
    frameRequests,
    get frameSelection() { return frameSelection; },
    set frameSelection(value) { frameSelection = value; },
    fused,
    get graphDrawKey() { return graphDrawKey; },
    set graphDrawKey(value) { graphDrawKey = value; },
    get graphKey() { return graphKey; },
    set graphKey(value) { graphKey = value; },
    get graphMode() { return graphMode; },
    set graphMode(value) { graphMode = value; },
    get historyAttentionExpanded() { return historyAttentionExpanded; },
    set historyAttentionExpanded(value) { historyAttentionExpanded = value; },
    get historyCursor() { return historyCursor; },
    set historyCursor(value) { historyCursor = value; },
    get historyLowerBound() { return historyLowerBound; },
    set historyLowerBound(value) { historyLowerBound = value; },
    get hive() { return hive; },
    set hive(value) { hive = value; },
    get loadOlder() { return loadOlder; },
    set loadOlder(value) { loadOlder = value; },
    get loadingGraph() { return loadingGraph; },
    set loadingGraph(value) { loadingGraph = value; },
    markImplicitFinished,
    markWorktreeApply,
    markWorktreeDiff,
    messages,
    get narratorData() { return narratorData; },
    set narratorData(value) { narratorData = value; },
    get narratorFailure() { return narratorFailure; },
    set narratorFailure(value) { narratorFailure = value; },
    get narratorFrame() { return narratorFrame; },
    set narratorFrame(value) { narratorFrame = value; },
    get narratorFrameKey() { return narratorFrameKey; },
    set narratorFrameKey(value) { narratorFrameKey = value; },
    get narratorLastGood() { return narratorLastGood; },
    set narratorLastGood(value) { narratorLastGood = value; },
    get narratorRequested() { return narratorRequested; },
    set narratorRequested(value) { narratorRequested = value; },
    get narratorWatchdog() { return narratorWatchdog; },
    set narratorWatchdog(value) { narratorWatchdog = value; },
    navigate,
    get opaqueWriteBlocked() { return opaqueWriteBlocked; },
    set opaqueWriteBlocked(value) { opaqueWriteBlocked = value; },
    openLink,
    openMetadata,
    get overview() { return overview; },
    set overview(value) { overview = value; },
    overviewAttention,
    overviewSections,
    panel,
    pctFmt,
    get pendingConfirm() { return pendingConfirm; },
    set pendingConfirm(value) { pendingConfirm = value; },
    get playing() { return playing; },
    set playing(value) { playing = value; },
    get posting() { return posting; },
    set posting(value) { posting = value; },
    put,
    get raw() { return raw; },
    set raw(value) { raw = value; },
    get rawRequest() { return rawRequest; },
    set rawRequest(value) { rawRequest = value; },
    read,
    refresh,
    registry,
    render,
    get replayTimer() { return replayTimer; },
    set replayTimer(value) { replayTimer = value; },
    get replyTo() { return replyTo; },
    set replyTo(value) { replyTo = value; },
    get savingTitle() { return savingTitle; },
    set savingTitle(value) { savingTitle = value; },
    get scope() { return scope; },
    set scope(value) { scope = value; },
    get selectedSwarmId() { return selectedSwarmId; },
    set selectedSwarmId(value) { selectedSwarmId = value; },
    get selectionVersion() { return selectionVersion; },
    set selectionVersion(value) { selectionVersion = value; },
    setSubtab,
    get showKilled() { return showKilled; },
    set showKilled(value) { showKilled = value; },
    showToast,
    sidecar,
    get snapshot() { return snapshot; },
    set snapshot(value) { snapshot = value; },
    get step() { return step; },
    set step(value) { step = value; },
    get subtab() { return subtab; },
    set subtab(value) { subtab = value; },
    get swarms() { return swarms; },
    set swarms(value) { swarms = value; },
    tabs,
    timeFmt,
    transport,
    worktreeStates,
  };
  Object.assign(ctx,
    swarmHeader(ctx),
    swarmNarrator(ctx),
    swarmWorktree(ctx),
    swarmOverview(ctx),
    swarmRoster(ctx),
    swarmBoard(ctx),
    swarmGraph(ctx),
  );
  const {
    actionTarget, applyWorktreeNow, citation, exportReplay, fillBoardWindow, filterBoard, formatRelativeTime, formatStamp, graphData, graphOptions, handleWriteError, hiveGroups, insertMention, jumpTo, loadFullGraph, loadHistory, loadWorktreeDiff, makeScreenshotChip, memberJump, narratorAction, narratorFallback, narratorTheme, openScreenshot, previewFrame, readFrame, recipients, removeNarratorFrame, renderAttention, renderBoard, renderBoardTools, renderFrameThumbnails, renderGraph, renderHeader, renderMembers, renderMentionChips, renderNarrator, renderOverview, renderOverviewWorker, renderReplyBanner, renderWorkerRow, renderWorktreePanel, requestFeedback, resetBoardCache, runWorkerAction, scheduleStep, seek, selectOptions, setComposerStatus, setError, showEarlier, sourceBadge, startReplyTo, stopReplay, submitPost, submitTitle, syncComposerControls, updateStandaloneLink, updateTabBadge, worktreeApplyMessage, worktreeState, writeChannel,
  } = ctx;

  // Event bindings
  $("swarm-picker")?.addEventListener("change", (event) => {
    const next = event.target.value || null;
    if (next && next !== selectedSwarmId) {
      linkedSwarmId = next;
      selectedSwarmId = next;
      overview = null;
      editingTitle = false;
      resetBoardCache();
      render();
      void refresh({ forceBoard: true });
    }
  });
  $("swarm-scope-session")?.addEventListener("click", () => changeScope("session"));
  $("swarm-scope-all")?.addEventListener("click", () => changeScope("all"));
  $("swarm-empty-show-all")?.addEventListener("click", () => changeScope("all"));
  $("swarm-edit-title")?.addEventListener("click", () => {
    editingTitle = true;
    const input = $("swarm-title-input");
    input.value = overview?.swarm?.title || "";
    renderHeader();
    input.focus();
    input.select();
  });
  $("swarm-title-cancel")?.addEventListener("click", () => {
    editingTitle = false;
    renderHeader();
  });
  bindFormSubmit($("swarm-title-form"), $("swarm-title-save"), submitTitle);

  for (const name of tabs) {
    const btn = $(`swarm-subtab-${name}`);
    btn?.addEventListener("click", () => setSubtab(name));
    btn?.addEventListener("keydown", (event) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const visible = tabs.filter(tab => !$(`swarm-subtab-${tab}`).hidden);
        const next = event.key === "Home" ? visible[0]
          : event.key === "End" ? visible.at(-1)
            : visible[(visible.indexOf(name) + (event.key === "ArrowRight" ? 1 : -1) + visible.length) % visible.length];
        setSubtab(next, { focus: true });
      }
    });
  }

  $("swarm-composer-input")?.addEventListener("input", syncComposerControls);
  $("swarm-composer-input")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      void submitPost();
    }
  });
  $("swarm-composer-send")?.addEventListener("click", () => void submitPost());
  $("swarm-reply-clear")?.addEventListener("click", () => {
    replyTo = null;
    renderReplyBanner();
  });
  $("swarm-copy-link")?.addEventListener("click", () => {
    const href = $("swarm-copy-link").dataset.href || transport.installPage || "";
    if (href) void copy(href);
  });

  $("swarm-show-killed").onchange = event => { showKilled = event.target.checked; renderMembers(); };
  $("swarm-earlier").onclick = () => void showEarlier();
  function followLatest() {
    following = true; focusSeq = null;
    renderBoard();
    const wrap = $("swarm-board-wrap"); wrap.scrollTop = wrap.scrollHeight;
  }
  $("swarm-latest").onclick = followLatest;
  $("swarm-follow").onchange = event => {
    if (event.target.checked) followLatest();
    else { following = false; $("swarm-latest").hidden = false; }
  };
  $("swarm-board-wrap").onscroll = () => {
    const wrap = $("swarm-board-wrap");
    if (!following || wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 48) return;
    following = false; $("swarm-follow").checked = false; $("swarm-latest").hidden = false;
  };
  $("swarm-clear-filters").onclick = () => {
    channel = "*";
    $("swarm-search").value = $("swarm-from").value = $("swarm-mentioned").value = "";
    focusSeq = null;
    renderBoard();
  };
  $("swarm-narrator-mode").onclick = () => {
    narratorRequested = narratorFailure || !narratorRequested;
    narratorFailure = false;
    renderNarrator();
  };
  for (const type of ["pointerdown", "keydown"]) document.addEventListener(type, () => {
    narratorInputsAt = performance.now();
  }, true);
  window.addEventListener("message", event => {
    const frame = narratorFrame, data = event.data;
    if (!frame || event.source !== frame.contentWindow || !data || typeof data !== "object") return;
    if (data.type === "READY") {
      frame.contentWindow?.postMessage({ type: "THEME", theme: narratorTheme() }, "*");
    } else if (data.type === "RENDERED" && Number.isFinite(data.height)) {
      clearTimeout(narratorWatchdog);
      frame.style.height = `${Math.max(120, Math.min(20000, data.height))}px`;
    } else if (data.type === "ERROR") narratorFallback();
    else if (["NAVIGATE", "FEEDBACK_INTENT"].includes(data.type)) {
      const now = performance.now();
      if (!navigator.userActivation?.isActive || document.activeElement !== frame
        || now - narratorInputsAt < 5500 || now - narratorActivationAt < 250
        || typeof (data.target_id ?? data.action?.target) !== "string"
        || String(data.target_id ?? data.action?.target).length > 2048) return;
      narratorActivationAt = now;
      setTimeout(() => {
        if (narratorFrame !== frame || document.activeElement !== frame || narratorInputsAt >= now) return;
        if (data.type === "NAVIGATE") narratorAction(data.action);
        else requestFeedback(data.target_id);
      }, 100);
    }
  });
  const sendNarratorTheme = () => {
    narratorFrame?.contentWindow?.postMessage({ type: "THEME", theme: narratorTheme() }, "*");
  };
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", sendNarratorTheme);
  new MutationObserver(sendNarratorTheme).observe(document.documentElement, {
    attributes: true, attributeFilter: ["style", "data-theme"],
  });
  $("swarm-reel").ontoggle = () => { if ($("swarm-reel").open) renderFrameThumbnails(); };
  $("swarm-raw-kind").onchange = () => void renderRaw();
  $("swarm-raw-copy").onclick = () => void copy($("swarm-raw").textContent);
  $("swarm-filter-toggle").onclick = e => {
    const filters=$("swarm-filters");filters.hidden=!filters.hidden;
    e.currentTarget.setAttribute("aria-expanded",String(!filters.hidden));
  };
  const channelForm = $("swarm-channel-form");
  bindFormSubmit(channelForm, channelForm.querySelector('button[type="submit"]'), () => writeChannel("create"));
  $("swarm-archive").onclick = () => void writeChannel("archive");
  $("swarm-search").oninput = () => { focusSeq = null; renderBoard(); };
  $("swarm-from").onchange = $("swarm-mentioned").onchange = renderBoard;
  $("swarm-channel-filter").onchange = e => {channel=e.target.value;replyTo=null;renderReplyBanner();renderBoard();};
  for(const btn of document.querySelectorAll("[data-graph-mode]")) btn.onclick=()=>{graphMode=btn.dataset.graphMode;renderGraph();};
  $("swarm-hide-inactive").onchange=$("swarm-expand").onchange=renderGraph;
  $("swarm-scrubber").oninput=e=>seek(Number(e.target.value));
  $("swarm-start").onclick=()=>seek(0);
  $("swarm-prev").onclick=()=>seek(Math.max(0,(step ?? graphData().messages.length)-1));
  $("swarm-next").onclick=()=>seek(Math.min(graphData().messages.length,(step ?? 0)+1));
  $("swarm-live").onclick=()=>seek(null);
  $("swarm-play").onclick=()=>{
    if(playing) stopReplay();
    else {
      if(step===null || step===graphData().messages.length) step=0;
      playing=true;scheduleStep();
    }
    renderGraph();
  };
  $("swarm-speed").onchange=$("swarm-pace").onchange=()=>{if(playing){clearTimeout(replayTimer);scheduleStep();}};
  new ResizeObserver(()=>{if(active && overview && subtab==="graph" && graphMode==="mentions") renderGraph();}).observe($("swarm-mentions-wrap"));
  $("swarm-full-graph").onclick = () => void loadFullGraph();
  $("swarm-export").onclick=()=>void exportReplay();

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { clearTimeout(pollTimer); stopReplay(); }
    else if (active) void refresh({ silent: true });
  });

  languageLabels.forEach(update => update());
  return {
    setActive(isActive, { swarmId } = {}) {
      active = Boolean(isActive);
      if (!active) { stopReplay(); removeNarratorFrame(); }
      if (swarmId && swarmId !== linkedSwarmId) {
        linkedSwarmId = swarmId;
        selectedSwarmId = swarmId;
        overview = null;
        resetBoardCache();
      }
      clearTimeout(pollTimer);
      if (active) {
        render();
        void refresh();
      }
    },
    refresh: () => refresh({ forceBoard: true }),
    pollBadge,
    renderLanguage() {
      languageLabels.forEach(update => update());
      delete $("swarm-pills").dataset.key;
      delete $("swarm-board-feed").dataset.key;
      render();
    },
    onWorkspaceChange() {
      linkedSwarmId = null;
      listLoaded = false;
      selectedSwarmId = null;
      overview = null;
      resetBoardCache();
      if (active) void refresh({ forceBoard: true });
      else void pollBadge();
    },
  };
}
