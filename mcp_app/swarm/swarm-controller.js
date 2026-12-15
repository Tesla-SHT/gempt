import { memberGroups, normalizeMessage, snapshotQuery } from "../swarm-view-state.js";
import { errorText, localizedFormat } from "../../magpie_plugin/ui/i18n.js";
import { bindFormSubmit } from "../../magpie_plugin/ui/form.js";
import { english, tr } from "./i18n.js";
import { createSwarmPoller } from "./swarm-poller.js";
import { swarmHeader } from "./swarm-header.js";
import { swarmNarrator } from "./swarm-narrator.js";
import { swarmWorktree } from "./swarm-worktree.js";
import { swarmOverview } from "./swarm-overview.js";
import { swarmRoster } from "./swarm-roster.js";
import { swarmBoard } from "./swarm-board.js";
import { swarmGraph } from "./swarm-graph.js";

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
  const messages = () => [...boardBySeq.values()].sort((a, b) => a.seq - b.seq);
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
  let opaqueWriteBlocked = Boolean(transport.controlsReadOnly);
  const fused = () => ["native", "hybrid"].includes(overview?.source);
  const boardReadOnly = () => opaqueWriteBlocked || fused();

  let posting = false;
  let replyTo = null;
  let pendingConfirm = null;
  let busyWorkerAction = null;
  let editingTitle = false;
  let savingTitle = false;
  let availableModels = [];
  let modelsLoaded = false;
  let modelsLoading = false;
  let addWorkerOpen = false;
  let addingWorker = false;
  const expandedOverviewHistory = new Set();
  const dismissedAttention = new Set();
  const expandedAttention = new Set();
  const worktreeStates = new Map();
  let historyAttentionExpanded = false;
  const openMetadata = new Set();

  const poller = createSwarmPoller({
    getActive: () => active,
    getHidden: () => Boolean(document.hidden),
    getOverview: () => overview,
    getSwarms: () => swarms,
    getSwarmId: () => linkedSwarmId || selectedSwarmId,
    getScope: () => scope, getApiKey: () => document.querySelector('meta[name="gempt-key"]')?.content || "",
    canUseSse: () => !sidecar && typeof EventSource === "function" && self.origin !== "null",
    refresh: (opts) => refresh(opts),
  });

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
    output.textContent = tr("加载中…");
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
      if (subtab === "board") renderBoard();
      if (subtab === "members") renderMembers();
      if (subtab === "graph") renderGraph();
      if (subtab === "raw") void renderRaw();
    }
  }

  async function refresh({ silent = false, forceBoard = false } = {}) {
    if (fetching) { fetchWanted ||= forceBoard ? "full" : "delta"; return; }
    fetching = true;
    const version = selectionVersion;
    fetchWanted = false;
    poller.clearPoll();
    if (!silent && !listLoaded) { loading = true; render(); }
    let needsRender = true;
    let changed = false;
    try {
      const requested = linkedSwarmId;
      const result = await read("snapshot", snapshotQuery({
        swarmId: requested, scope, cursor: forceBoard ? null : cursor,
      }));
      if (version !== selectionVersion) return;
      listLoaded = true;
      if (result.unchanged) { needsRender = false; return; }
      changed = true;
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
        header.setError("");
        return;
      }
      const delta = result.mode === "delta" && !result.reset && cursor;
      const rows = (result.messages || []).map(normalizeMessage);
      if (!delta) {
        boardBySeq.clear();
        for (const message of rows) boardBySeq.set(message.seq, message);
        historyLowerBound = result.beforeSeq || rows[0]?.seq || null;
        const offset = result.offset ?? result.messagesOffset ?? 0;
        historyCursor = { offset, hasMore: result.hasMore ?? offset > 0 };
      } else {
        for (const message of rows) boardBySeq.set(message.seq, message);
      }
      cursor = {
        etag: result.etag, head: result.head, rosterKey: result.rosterKey, viewKey: result.viewKey,
        known: result.totalMessages, timelineKey: result.timelineKey,
      };
      if (historyCursor) historyCursor.rosterKey = result.rosterKey;
      boardHead = result.head;
      boardRevision++;
      const members = (result.members || []).map(member => ({ ...member, state: member.state ?? member.status }));
      const grouped = memberGroups(members);
      const plan = result.plan || {};
      overview = {
        ...result,
        swarm: { id: nextId, title: result.title, goal_title: plan.goal?.title, goal_line: plan.goal?.line, threads: plan.threads },
        roster: members.map(member => ({ ...member, task_summary: plan.tasks?.[member.name] ?? member.task_summary })),
        pinned: Array.isArray(result.pinnedMessages) ? result.pinnedMessages.map(normalizeMessage)
          : (delta ? overview?.pinned || [] : []),
        screenshots: result.frames || [],
        system_attention: result.attention ?? result.systemAttention ?? [],
        counts: {
          active: grouped.active.length, working: grouped.active.filter(m => m.state === "working").length,
          waiting: grouped.waiting.filter(m => m.state === "waiting").length,
          waiting_reply: grouped.active.filter(m => m.state === "waiting_reply").length,
          stopped: grouped.waiting.filter(m => m.state === "stopped").length, killed: grouped.killed.length, total: members.length,
        },
      };
      if (!swarms.some(item => item.id === nextId)) swarms = [{ id: nextId, title: result.title }, ...swarms];
      header.setError("");
    } catch (error) {
      if (version !== selectionVersion) return;
      listLoaded = true;
      header.setError(errorText(error.message));
    } finally {
      loading = false;
      fetching = false;
      if (needsRender) render();
      if (fetchWanted) void refresh({ silent: true, forceBoard: fetchWanted === "full" });
      else poller.onRefreshComplete({ changed });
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
    poller.noteActivity();
    render();
    void refresh();
  }

  const ctx = {
    $, OVERVIEW_HISTORY_CLASS, boardBySeq, boardReadOnly, buildNarratorSrcdoc, copy, dateFmt,
    dismissedAttention, expandedAttention, expandedOverviewHistory, frameDataUrl, frameRequests,
    fused, markImplicitFinished, markWorktreeApply, markWorktreeDiff, messages, navigate,
    openLink, openMetadata, overviewAttention, overviewSections, panel, pctFmt, poller, put,
    read, refresh, registry, render, setSubtab, showToast, sidecar, tabs, timeFmt, transport,
    worktreeStates,
    get active() { return active; }, set active(v) { active = v; },
    get addWorkerOpen() { return addWorkerOpen; }, set addWorkerOpen(v) { addWorkerOpen = v; },
    get addingWorker() { return addingWorker; }, set addingWorker(v) { addingWorker = v; },
    get availableModels() { return availableModels; }, set availableModels(v) { availableModels = v; },
    get boardHead() { return boardHead; }, set boardHead(v) { boardHead = v; },
    get boardRevision() { return boardRevision; }, set boardRevision(v) { boardRevision = v; },
    get busyWorkerAction() { return busyWorkerAction; }, set busyWorkerAction(v) { busyWorkerAction = v; },
    get channel() { return channel; }, set channel(v) { channel = v; },
    get channelBusy() { return channelBusy; }, set channelBusy(v) { channelBusy = v; },
    get cursor() { return cursor; }, set cursor(v) { cursor = v; },
    get editingTitle() { return editingTitle; }, set editingTitle(v) { editingTitle = v; },
    get exporting() { return exporting; }, set exporting(v) { exporting = v; },
    get focusSeq() { return focusSeq; }, set focusSeq(v) { focusSeq = v; },
    get following() { return following; }, set following(v) { following = v; },
    get frameSelection() { return frameSelection; }, set frameSelection(v) { frameSelection = v; },
    get graphDrawKey() { return graphDrawKey; }, set graphDrawKey(v) { graphDrawKey = v; },
    get graphKey() { return graphKey; }, set graphKey(v) { graphKey = v; },
    get graphMode() { return graphMode; }, set graphMode(v) { graphMode = v; },
    get historyAttentionExpanded() { return historyAttentionExpanded; }, set historyAttentionExpanded(v) { historyAttentionExpanded = v; },
    get historyCursor() { return historyCursor; }, set historyCursor(v) { historyCursor = v; },
    get historyLowerBound() { return historyLowerBound; }, set historyLowerBound(v) { historyLowerBound = v; },
    get hive() { return hive; }, set hive(v) { hive = v; },
    get loadOlder() { return loadOlder; }, set loadOlder(v) { loadOlder = v; },
    get loadingGraph() { return loadingGraph; }, set loadingGraph(v) { loadingGraph = v; },
    get modelsLoaded() { return modelsLoaded; }, set modelsLoaded(v) { modelsLoaded = v; },
    get modelsLoading() { return modelsLoading; }, set modelsLoading(v) { modelsLoading = v; },
    get narratorData() { return narratorData; }, set narratorData(v) { narratorData = v; },
    get narratorFailure() { return narratorFailure; }, set narratorFailure(v) { narratorFailure = v; },
    get narratorFrame() { return narratorFrame; }, set narratorFrame(v) { narratorFrame = v; },
    get narratorFrameKey() { return narratorFrameKey; }, set narratorFrameKey(v) { narratorFrameKey = v; },
    get narratorLastGood() { return narratorLastGood; }, set narratorLastGood(v) { narratorLastGood = v; },
    get narratorRequested() { return narratorRequested; }, set narratorRequested(v) { narratorRequested = v; },
    get narratorWatchdog() { return narratorWatchdog; }, set narratorWatchdog(v) { narratorWatchdog = v; },
    get opaqueWriteBlocked() { return opaqueWriteBlocked; }, set opaqueWriteBlocked(v) { opaqueWriteBlocked = v; },
    get overview() { return overview; }, set overview(v) { overview = v; },
    get pendingConfirm() { return pendingConfirm; }, set pendingConfirm(v) { pendingConfirm = v; },
    get playing() { return playing; }, set playing(v) { playing = v; },
    get posting() { return posting; }, set posting(v) { posting = v; },
    get raw() { return raw; }, set raw(v) { raw = v; },
    get rawRequest() { return rawRequest; }, set rawRequest(v) { rawRequest = v; },
    get replayTimer() { return replayTimer; }, set replayTimer(v) { replayTimer = v; },
    get replyTo() { return replyTo; }, set replyTo(v) { replyTo = v; },
    get savingTitle() { return savingTitle; }, set savingTitle(v) { savingTitle = v; },
    get scope() { return scope; }, set scope(v) { scope = v; },
    get selectedSwarmId() { return selectedSwarmId; }, set selectedSwarmId(v) { selectedSwarmId = v; },
    get selectionVersion() { return selectionVersion; }, set selectionVersion(v) { selectionVersion = v; },
    get showKilled() { return showKilled; }, set showKilled(v) { showKilled = v; },
    get snapshot() { return snapshot; }, set snapshot(v) { snapshot = v; },
    get step() { return step; }, set step(v) { step = v; },
    get subtab() { return subtab; }, set subtab(v) { subtab = v; },
    get swarms() { return swarms; }, set swarms(v) { swarms = v; },
  };
  const header = swarmHeader(ctx);
  Object.assign(ctx, header, swarmNarrator(ctx), swarmWorktree(ctx),
    swarmOverview(ctx), swarmRoster(ctx), swarmBoard(ctx), swarmGraph(ctx));
  const {
    closeAutocomplete, exportReplay, graphData, handleComposerKeydown,
    loadFullGraph, narratorAction, narratorFallback, narratorTheme, onComposerInput,
    removeNarratorFrame, renderBoard, renderFrameThumbnails, renderGraph, renderHeader,
    renderMembers, renderNarrator, renderOverview, renderReplyBanner, requestFeedback,
    resetBoardCache, scheduleStep, seek, selectOptions, showEarlier, stopReplay, submitPost,
    submitTitle, updateAutocomplete, updateStandaloneLink, updateTabBadge, writeChannel,
  } = ctx;

  $("swarm-picker")?.addEventListener("change", (event) => {
    const next = event.target.value || null;
    if (next && next !== selectedSwarmId) {
      linkedSwarmId = next;
      selectedSwarmId = next;
      overview = null;
      editingTitle = false;
      resetBoardCache();
      poller.noteActivity();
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

  const composerInput = $("swarm-composer-input");
  composerInput?.addEventListener("input", onComposerInput);
  composerInput?.addEventListener("click", updateAutocomplete);
  composerInput?.addEventListener("keydown", handleComposerKeydown);
  composerInput?.addEventListener("blur", closeAutocomplete);
  $("swarm-composer-send")?.addEventListener("click", () => void submitPost());
  function clearReply() {
    replyTo = null;
    renderReplyBanner();
    ctx.syncComposerControls();
  }
  $("swarm-reply-clear")?.addEventListener("click", clearReply);
  $("swarm-target").onchange = clearReply;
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
  ctx.mountBoardTools();
  $("swarm-clear-filters").onclick = () => { ctx.clearBoardFilters(); ctx.selectChannel("*"); };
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
    const filters = $("swarm-filters"); filters.hidden = !filters.hidden;
    e.currentTarget.setAttribute("aria-expanded", String(!filters.hidden));
  };
  const channelForm = $("swarm-channel-form");
  bindFormSubmit(channelForm, channelForm.querySelector('button[type="submit"]'), () => writeChannel("create"));
  $("swarm-archive").onclick = () => void writeChannel("archive");
  $("swarm-search").oninput = $("swarm-from").onchange = $("swarm-mentioned").onchange = () => { focusSeq = null; renderBoard(); };
  $("swarm-channel-filter").onchange = e => ctx.selectChannel(e.target.value);
  for (const btn of document.querySelectorAll("[data-graph-mode]")) btn.onclick = () => { graphMode = btn.dataset.graphMode; renderGraph(); };
  $("swarm-hide-inactive").onchange = $("swarm-expand").onchange = renderGraph;
  $("swarm-scrubber").oninput = e => seek(Number(e.target.value));
  $("swarm-start").onclick = () => seek(0);
  $("swarm-prev").onclick = () => seek(Math.max(0, (step ?? graphData().messages.length) - 1));
  $("swarm-next").onclick = () => seek(Math.min(graphData().messages.length, (step ?? 0) + 1));
  $("swarm-live").onclick = () => seek(null);
  $("swarm-play").onclick = () => {
    if (playing) stopReplay();
    else {
      if (step === null || step === graphData().messages.length) step = 0;
      playing = true; scheduleStep();
    }
    renderGraph();
  };
  $("swarm-speed").onchange = $("swarm-pace").onchange = () => { if (playing) { clearTimeout(replayTimer); scheduleStep(); } };
  new ResizeObserver(() => { if (active && overview && subtab === "graph" && graphMode === "mentions") renderGraph(); }).observe($("swarm-mentions-wrap"));
  $("swarm-full-graph").onclick = () => void loadFullGraph();
  $("swarm-export").onclick = () => void exportReplay();

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopReplay();
    poller.onVisibilityChange();
  });
  window.addEventListener("focus", () => poller.onFocus());

  languageLabels.forEach(update => update());
  return {
    setActive(isActive, { swarmId } = {}) {
      active = Boolean(isActive);
      if (!active) { stopReplay(); removeNarratorFrame(); poller.stop(); }
      if (swarmId && swarmId !== linkedSwarmId) {
        linkedSwarmId = swarmId;
        selectedSwarmId = swarmId;
        overview = null;
        resetBoardCache();
      }
      if (active) {
        render();
        poller.start();
        void refresh();
      }
    },
    refresh: () => { poller.noteActivity(); return refresh({ forceBoard: true }); },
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
      if (active) { poller.noteActivity(); void refresh({ forceBoard: true }); }
      else void pollBadge();
    },
  };
}
