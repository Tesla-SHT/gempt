import { BOARD_WINDOW, boardGroup, historyQuery, normalizeMessage, selectBoardRows, unreadBoundary } from "../swarm-view-state.js";
import { errorText, locale } from "../../magpie_plugin/ui/i18n.js";
import { tr } from "./i18n.js";
import {
  KIND_LABELS, agentPaletteIndex, applyAutocompleteSelection, buildBoardTokenNodes,
  enhanceBoardMarkdownNode, findAutocompleteContext, matchAutocompleteItems, node,
  senderDisplayName, tokenizeBoardText,
} from "./board.js";

let mdPromise = null;
let cachedMarkdown = null;

export function channelTabs(channels, messages, { hasMore, channelCounts, known } = {}) {
  const counts = new Map();
  for (const message of messages) {
    const name = message.channel || "main";
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const tabs = [{ name: "*", label: tr("全部"), count: Math.max(messages.length, known || 0) }];
  for (const channel of [{ name: "main" }, ...channels.filter(item => item.name !== "main")]) {
    const { name, archived } = channel;
    const label = archived ? tr("#{0}（已归档）", name) : "#" + name;
    const count = hasMore && channelCounts ? (channelCounts[name] || 0) : (counts.get(name) || 0);
    tabs.push({ ...channel, label, count, incomplete: Boolean(hasMore && !channelCounts) });
  }
  return tabs;
}

function resolveMarkdown(onLoaded) {
  if (cachedMarkdown) return cachedMarkdown;
  if (!mdPromise) {
    mdPromise = import("../markdown.js")
      .then((mod) => {
        if (typeof mod?.renderMarkdown === "function") cachedMarkdown = mod.renderMarkdown;
        onLoaded?.();
        return cachedMarkdown;
      })
      .catch(() => null);
  }
  return null;
}

export function swarmBoard(ctx) {
  let acState = null; // { context, items, index }
  const hiddenAgents = new Set();
  let fillingVersion = null;
  const recipientCache = new WeakMap();

  function clearBoardFilters() {
    hiddenAgents.clear();
    ctx.focusSeq = null;
    ctx.$("swarm-search").value = ctx.$("swarm-from").value = ctx.$("swarm-mentioned").value = "";
  }

  function selectChannel(channel) {
    if (ctx.channel !== channel) ctx.replyTo = null;
    if (channel === "*" && !canPostTo(ctx.channel) && ctx.channel !== "*" && ctx.$("swarm-composer-input").value.trim()) {
      ctx.$("swarm-target").value = "";
    }
    ctx.channel = channel;
    ctx.focusSeq = null;
    renderBoard();
  }

  function showMemberPosts(name) {
    clearBoardFilters();
    ctx.channel = "*";
    ctx.replyTo = null;
    ctx.following = true;
    renderBoardTools(ctx.messages());
    ctx.$("swarm-from").value = name;
    ctx.$("swarm-filters").hidden = false;
    ctx.$("swarm-filter-toggle").setAttribute("aria-expanded", "true");
    ctx.setSubtab("board");
  }

  function filtersActive() {
    return Boolean(ctx.channel !== "*" || hiddenAgents.size || ctx.$("swarm-from").value
      || ctx.$("swarm-mentioned").value || ctx.$("swarm-search").value.trim());
  }

  function ensureAutocompleteMenu() {
    let menu = ctx.$("swarm-autocomplete");
    if (menu) return menu;
    const composerCol = ctx.$("swarm-composer")?.querySelector(".swarm-composer-col");
    const row = composerCol?.querySelector(".swarm-composer-row");
    if (!composerCol) return null;
    menu = node("div", "", "swarm-autocomplete");
    menu.id = "swarm-autocomplete";
    menu.setAttribute("role", "listbox");
    menu.hidden = true;
    if (row) composerCol.insertBefore(menu, row);
    else composerCol.append(menu);
    return menu;
  }

  function closeAutocomplete() {
    acState = null;
    const menu = ctx.$("swarm-autocomplete");
    if (menu) {
      menu.hidden = true;
      menu.replaceChildren();
    }
  }

  function selectAutocompleteItem(item) {
    const input = ctx.$("swarm-composer-input");
    if (!input || !acState || !item) return;
    const next = applyAutocompleteSelection(input.value, acState.context, item);
    input.value = next.value;
    input.focus();
    if (typeof input.setSelectionRange === "function") {
      input.setSelectionRange(next.caret, next.caret);
    }
    closeAutocomplete();
    syncComposerControls();
  }

  function renderAutocomplete() {
    const menu = ensureAutocompleteMenu();
    if (!menu) return;
    if (!acState || !acState.items.length) {
      menu.hidden = true;
      menu.replaceChildren();
      return;
    }
    menu.hidden = false;
    menu.replaceChildren(...acState.items.map((item, idx) => {
      const btn = node("button", "", "swarm-ac-item");
      btn.type = "button";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(idx === acState.index));
      btn.append(node("span", item.label, "swarm-ac-label mono"));
      if (item.detail) btn.append(node("span", item.detail, "swarm-ac-detail"));
      btn.addEventListener("mousedown", (event) => {
        event.preventDefault();
        selectAutocompleteItem(item);
      });
      return btn;
    }));
  }

  function updateAutocomplete() {
    const input = ctx.$("swarm-composer-input");
    if (!input || input.disabled || ctx.boardReadOnly()) {
      closeAutocomplete();
      return;
    }
    const caret = input.selectionStart ?? input.value.length;
    const context = findAutocompleteContext(input.value, caret);
    if (!context) {
      closeAutocomplete();
      return;
    }
    const items = matchAutocompleteItems(context, {
      roster: ctx.overview?.roster || [],
      channels: ctx.registry(),
      messages: ctx.messages(),
    });
    if (!items.length) {
      closeAutocomplete();
      return;
    }
    const prevValue = acState?.items?.[acState.index]?.value;
    const nextIndex = prevValue ? Math.max(0, items.findIndex((item) => item.value === prevValue)) : 0;
    acState = { context, items, index: nextIndex };
    renderAutocomplete();
  }

  function handleComposerKeydown(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (acState && acState.items.length) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        acState.index = (acState.index + 1) % acState.items.length;
        renderAutocomplete();
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        acState.index = (acState.index - 1 + acState.items.length) % acState.items.length;
        renderAutocomplete();
        return;
      }
      if ((event.key === "Enter" && !event.ctrlKey && !event.metaKey) || event.key === "Tab") {
        event.preventDefault();
        selectAutocompleteItem(acState.items[acState.index]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeAutocomplete();
        return;
      }
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      closeAutocomplete();
      void submitPost();
    }
  }

  function onComposerInput() {
    syncComposerControls();
    updateAutocomplete();
  }

  function resetBoardCache() {
    ctx.selectionVersion++;
    ctx.openMetadata.clear();
    ctx.cursor = ctx.historyCursor = null;
    ctx.historyLowerBound = null;
    ctx.focusSeq = null; ctx.following = true;
    ctx.raw = ctx.rawRequest = null;
    ctx.frameRequests.clear(); ctx.frameSelection++;
    if (ctx.$("swarm-frame-dialog").open) ctx.$("swarm-frame-dialog").close();
    ctx.narratorRequested = ctx.narratorFailure = false; ctx.narratorLastGood = null;
    ctx.removeNarratorFrame();
    ctx.loadOlder = null;
    ctx.stopReplay();
    ctx.graphKey = ctx.graphDrawKey = "";
    ctx.$("swarm-gif-modal")?.close();
    ctx.channel = "*"; ctx.step = null; ctx.snapshot = null; ctx.hive?.reset();
    clearBoardFilters();
    ctx.resetMemberSearch?.();
    ctx.$("swarm-target").value = "main"; ctx.$("swarm-channel-actions").open = false;
    ctx.boardRevision++;
    ctx.$("swarm-composer-input").value = "";
    closeAutocomplete();
    ctx.setComposerStatus();
    ctx.boardHead = 0;
    ctx.boardBySeq.clear();
    ctx.replyTo = null;
    ctx.pendingConfirm = null;
    ctx.expandedOverviewHistory.clear();
    ctx.dismissedAttention.clear();
    ctx.expandedAttention.clear();
    ctx.worktreeStates.clear();
    ctx.historyAttentionExpanded = false;
    delete ctx.$("swarm-board-feed").dataset.key;
  }

  function renderMentionChips() {
    const wrap = ctx.$("swarm-mention-chips");
    if (!wrap) return;
    const roster = (ctx.overview?.roster || []).filter((w) => w.state !== "killed");
    const names = [...new Set(["all", "coordinator", ...roster.map((w) => w.name), ...ctx.registry().filter(c => !c.archived && c.name !== "main").map(c => "#" + c.name)])];
    const key = JSON.stringify([ctx.boardReadOnly(), names]);
    if (wrap.dataset.key === key) return;
    wrap.dataset.key = key;
    wrap.replaceChildren(...names.map((name) => {
      const chip = node("button", `@${name}`, "swarm-mention-chip mono");
      chip.type = "button";
      chip.disabled = ctx.boardReadOnly();
      chip.dataset.mention = name;
      chip.addEventListener("click", () => insertMention(name));
      return chip;
    }));
  }

  function insertMention(name) {
    const input = ctx.$("swarm-composer-input");
    if (!input || input.disabled) return;
    const clean = String(name || "").replace(/^@/, "");
    const token = `@${clean} `;
    const val = input.value;
    const start = input.selectionStart ?? val.length;
    const end = input.selectionEnd ?? val.length;
    const prefix = start > 0 && !/\s$/.test(val.slice(0, start)) ? " " : "";
    const next = val.slice(0, start) + prefix + token + val.slice(end);
    input.value = next;
    const caret = start + prefix.length + token.length;
    input.setSelectionRange(caret, caret);
    input.focus();
    closeAutocomplete();
    syncComposerControls();
  }

  function handleMentionClick(token, event) {
    if (!token?.value) return;
    if (token.type === "channel_mention") {
      if (event?.shiftKey || ctx.boardReadOnly()) {
        selectChannel(token.channel || "*");
        return;
      }
      insertMention(`#${token.channel}`);
      return;
    }
    const targetValue = token.value.toLowerCase();
    if (event?.shiftKey || ctx.boardReadOnly()) {
      const mentioned = ctx.$("swarm-mentioned");
      if (mentioned && [...mentioned.options].some((opt) => opt.value.toLowerCase() === targetValue)) {
        mentioned.value = mentioned.value.toLowerCase() === targetValue ? "" : targetValue;
        const filters = ctx.$("swarm-filters");
        if (filters && mentioned.value) {
          filters.hidden = false;
          ctx.$("swarm-filter-toggle").setAttribute("aria-expanded", "true");
        }
        ctx.focusSeq = null;
        renderBoard();
      }
      return;
    }
    insertMention(token.value.slice(1));
  }

  function startReplyTo(msg) {
    const channel = msg.channel || "main";
    if (!canPostTo(channel)) return;
    ctx.replyTo = { seq: msg.seq, from: msg.from_agent, channel };
    ctx.$("swarm-target").value = channel;
    renderReplyBanner();
    const input = ctx.$("swarm-composer-input");
    if (input && !input.disabled) {
      const prefix = `@${msg.from_agent} `;
      if (!input.value.trim().toLowerCase().startsWith(`@${msg.from_agent.toLowerCase()}`)) {
        input.value = input.value ? `${prefix}${input.value}` : prefix;
      }
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      syncComposerControls();
    }
  }

  function renderReplyBanner() {
    const banner = ctx.$("swarm-reply-banner");
    if (!banner) return;
    banner.hidden = !ctx.replyTo;
    if (ctx.replyTo) {
      ctx.put("swarm-reply-label", tr("正在回复 #{0}（@{1}）", ctx.replyTo.seq, ctx.replyTo.from));
    }
  }

  function canPostTo(channel) {
    return !ctx.boardReadOnly() && (channel === "main" || ctx.registry().some(item => item.name === channel && !item.archived));
  }

  function postTarget() {
    return ctx.channel === "*" ? ctx.$("swarm-target").value : ctx.channel;
  }

  function syncComposerControls() {
    const input = ctx.$("swarm-composer-input");
    const send = ctx.$("swarm-composer-send");
    if (!input || !send) return;
    const composer = ctx.$("swarm-composer");
    const readOnly = ctx.fused();
    composer.querySelector(".swarm-composer-col").hidden = readOnly;
    let notice = composer.querySelector(".sw-board-readonly");
    if (readOnly && !notice) {
      notice = node("p", "", "reading-column sw-board-readonly");
      composer.append(notice);
    }
    if (notice) {
      notice.hidden = !readOnly;
      notice.textContent = tr(ctx.overview?.source === "native" ? "原生消息板为只读。" : "融合消息板为只读。");
    }
    input.disabled = !ctx.selectedSwarmId || !canPostTo(postTarget());
    if (input.disabled) closeAutocomplete();
    const disabled = input.disabled || ctx.posting;
    send.disabled = disabled || !input.value.trim();
  }

  function filterBoard(all) {
    const query = ctx.$("swarm-search").value.trim().toLowerCase();
    const from = ctx.$("swarm-from").value;
    const target = ctx.$("swarm-mentioned").value;
    return all.filter(m => (ctx.channel === "*" || (m.channel || "main") === ctx.channel)
      && !hiddenAgents.has(m.from_agent)
      && (!from || m.from_agent === from) && (!target || recipients(m).includes(target)
        || (!target.startsWith("@#") && (m.all || m.via_channel?.includes(target.slice(1)))))
      && (!query || [m.text, m.from_agent, m.channel, "#" + m.seq].join(" ").toLowerCase().includes(query)));
  }

  function renderMessageBody(msg, mdRender) {
    const body = node("div", "", "swarm-msg-body");
    const text = String(msg.text || "");
    if (typeof mdRender === "function") {
      try {
        const mdRoot = mdRender(text, {
          cwd: ctx.overview?.swarm?.cwd || null,
          fileUris: ctx.overview?.allowedFiles,
          copy: ctx.copy,
          openLink: ctx.openLink,
        });
        enhanceBoardMarkdownNode(mdRoot, {
          msg,
          citation,
          onMentionClick: handleMentionClick,
        });
        body.classList.add("swarm-msg-md");
        body.append(mdRoot);
        return body;
      } catch {
        /* Fallback to plain tokenized nodes if markdown rendering fails. */
      }
    }
    body.append(...buildBoardTokenNodes(text, {
      msg,
      citation,
      onMentionClick: handleMentionClick,
    }));
    return body;
  }

  function renderBoard() {
    const feed = ctx.$("swarm-board-feed");
    const wrap = ctx.$("swarm-board-wrap");
    const empty = ctx.$("swarm-board-empty");
    const all = ctx.messages();
    renderBoardTools(all);
    void fillBoardWindow();
    const visible = filterBoard(all);
    const self = typeof ctx.overview.self === "string"
      ? ctx.overview.roster.find(member => member.name === ctx.overview.self) ?? { name: ctx.overview.self }
      : ctx.overview.self;
    const mounted = selectBoardRows(visible, BOARD_WINDOW, ctx.focusSeq);
    const divider = !filtersActive() && ctx.overview.firstUnreadSeq
      ? ctx.overview.firstUnreadSeq : unreadBoundary(visible, self, ctx.overview.unseen);
    ctx.$("swarm-earlier").hidden = !ctx.historyCursor?.hasMore && mounted[0] === visible[0];
    ctx.$("swarm-earlier").disabled = Boolean(ctx.loadOlder);
    ctx.$("swarm-latest").hidden = ctx.following;
    ctx.$("swarm-follow").checked = ctx.following;
    const partial = ctx.historyCursor?.hasMore && filtersActive();
    const historyStatus = ctx.$("swarm-history-status");
    historyStatus.hidden = !partial;
    historyStatus.textContent = !partial ? "" : ctx.historyCursor.failed
      ? (locale() === "en" ? "History incomplete. Load earlier posts to retry." : "历史加载未完成，可点击加载更早消息重试。")
      : (locale() === "en" ? "Searching earlier posts…" : "正在检索更早的消息…");
    empty.hidden = visible.length > 0 || Boolean(partial);
    empty.querySelector(".empty-title").textContent = tr(all.length ? "没有符合筛选条件的消息" : "消息板暂无消息");
    empty.querySelector("p:last-child").hidden = Boolean(all.length);
    renderMentionChips();
    renderReplyBanner();
    syncComposerControls();

    const mdRender = ctx.renderMarkdown || resolveMarkdown(() => {
      if (ctx.subtab === "board" && ctx.overview?.swarm) {
        const focused = ctx.focusSeq && document.activeElement?.dataset.seq === String(ctx.focusSeq);
        delete ctx.$("swarm-board-feed").dataset.key;
        renderBoard();
        if (focused) focusMessage(ctx.focusSeq);
      }
    });

    const key = JSON.stringify([locale(), ctx.boardReadOnly(), Boolean(mdRender), ctx.selectedSwarmId, ctx.boardRevision, mounted.map(m => m.seq), divider]);
    if (feed.dataset.key === key) return;
    feed.dataset.key = key;
    const old = new Map([...feed.children].map(el => [el.dataset.seq ?? "divider", el]));
    const desired = [];
    const predecessor = new Map(all.map((message, index) => [message, all[index - 1]]));
    mounted.forEach((msg, index) => {
      const previous = mounted[index - 1];
      const grouped = msg.seq !== divider && predecessor.get(msg)?.seq === previous?.seq && boardGroup(previous, msg);
      if (msg.seq === divider) desired.push(node("li", tr("未读消息"), "sw-unread-divider"));
      const replyAllowed = canPostTo(msg.channel || "main");
      const itemKey = JSON.stringify([locale(), replyAllowed, Boolean(mdRender), grouped, msg, self?.name]);
      const existing = old.get(String(msg.seq));
      if (existing?.dataset.key === itemKey) { desired.push(existing); return; }
      const li = node("li", "", "swarm-msg");
      li.dataset.seq = String(msg.seq);
      li.tabIndex = 0;
      li.dataset.key = itemKey;
      li.classList.toggle("sw-grouped", grouped);
      li.classList.toggle("sw-addressed", Boolean(self?.name && recipients(msg).includes("@" + self.name)));
      li.dataset.kind = msg.kind || "message";
      li.dataset.from = msg.from_agent || "";

      const head = node("div", "", "swarm-msg-head");
      const seqEl = node("span", `#${msg.seq}`, "swarm-seq mono");
      const worker = msg.origin && ctx.overview.roster.find(({ name }) => name === msg.from_agent);
      const jump = msg.run_id ? () => ctx.navigate("live", { id: msg.run_id, focus: true }) : ctx.memberJump(worker);
      const sender = node(jump ? "button" : "span", senderDisplayName(msg.from_agent), "swarm-sender-pill");
      if (jump) { sender.type = "button"; sender.onclick = jump; }
      sender.dataset.palette = agentPaletteIndex(msg.from_agent);
      sender.title = `@${msg.from_agent}`;
      head.append(seqEl, sender);
      const origin = ctx.sourceBadge(msg);
      if (origin) head.append(origin);
      const channelChip = node("button", "#" + (msg.channel || "main"), "sw-meta-pill mono");
      channelChip.type = "button";
      channelChip.onclick = () => selectChannel(msg.channel || "main");
      head.append(channelChip);
      const to = recipients(msg);
      if (to.length) head.append(node("span", "→ " + to.join(" "), "sw-recipients"));
      if (msg.control) li.classList.add("sw-control");

      if (msg.kind && msg.kind !== "message" && Object.hasOwn(KIND_LABELS, msg.kind)) {
        const badge = node("span", tr(KIND_LABELS[msg.kind]), "swarm-kind-badge");
        badge.dataset.kind = msg.kind;
        head.append(badge);
      }
      if (msg.reply_to_seq) {
        head.append(citation(msg.reply_to_seq));
      }
      const stamp = ctx.formatStamp(msg.created_at);
      if (stamp) {
        const time = node("span", stamp, "swarm-time");
        time.title = `#${msg.seq} · ${msg.created_at}`;
        head.append(time);
      }
      head.hidden = grouped && JSON.stringify(to) === JSON.stringify(recipients(previous));
      li.append(head);

      const body = renderMessageBody(msg, mdRender);
      if (String(msg.text).length > 700) {
        const more = node("button", tr("展开全文"), "btn-ghost");
        more.type = "button"; more.setAttribute("aria-expanded", "false");
        body.classList.add("sw-collapsed-text");
        more.onclick = () => {
          const expanded = !body.classList.toggle("sw-collapsed-text");
          more.setAttribute("aria-expanded", String(expanded));
          more.textContent = tr(expanded ? "收起全文" : "展开全文");
        };
        li.append(body, more);
      } else li.append(body);

      if (Array.isArray(msg.screenshots) && msg.screenshots.length) {
        const chips = node("div", "", "swarm-msg-shots");
        const shotLookup = new Map((ctx.overview?.postedFrames || ctx.overview?.screenshots || [])
          .filter((s) => s.seq === msg.seq)
          .map((s) => [s.path, s]));
        for (const shot of msg.screenshots) {
          const enriched = shotLookup.get(shot.path) || { seq: msg.seq, from_agent: msg.from_agent, ...shot };
          chips.append(ctx.makeScreenshotChip(enriched));
        }
        li.append(chips);
      }

      if (!msg.control && replyAllowed && msg.from_agent && msg.from_agent !== "human") {
        const actions = node("div", "", "swarm-msg-actions");
        const replyBtn = node("button", tr("回复 @{0}", msg.from_agent), "btn-ghost swarm-reply-btn");
        replyBtn.type = "button";
        replyBtn.addEventListener("click", () => startReplyTo(msg));
        actions.append(replyBtn);
        li.append(actions);
      }

      desired.push(li);
    });
    const wanted = new Set(desired);
    for (const child of [...feed.children]) if (!wanted.has(child)) child.remove();
    desired.forEach((child, index) => {
      const actual = feed.children[index];
      if (actual !== child) feed.insertBefore(child, actual ?? null);
    });
    if (ctx.following) wrap.scrollTop = wrap.scrollHeight;
  }

  function handleWriteError(error, statusFn) {
    if (error?.status === 403 && /invalid origin/i.test(String(error.message || ""))) {
      ctx.opaqueWriteBlocked = true;
      ctx.render();
    }
    const msg = errorText(error?.message || "Request failed");
    if (statusFn) statusFn(msg, true);
    else ctx.showToast?.(msg, "error");
  }

  async function submitPost() {
    const input = ctx.$("swarm-composer-input");
    const text = input?.value.trim();
    const channel = postTarget();
    if (!ctx.selectedSwarmId || !text || ctx.posting || input.disabled || !canPostTo(channel)) return;
    const version = ctx.selectionVersion;
    ctx.posting = true;
    closeAutocomplete();
    syncComposerControls();
    ctx.setComposerStatus(tr("发送中…"));
    try {
      const payload = {
        swarm_id: ctx.selectedSwarmId,
        text,
        channel,
        ...(ctx.replyTo?.seq ? { reply_to_seq: ctx.replyTo.seq } : {}),
      };
      const res = await ctx.transport.swarm("post", payload);
      if (version !== ctx.selectionVersion) return;
      input.value = "";
      ctx.replyTo = null;
      if (res?.message) {
        ctx.boardBySeq.set(res.message.seq, res.message);
        ctx.boardRevision++;
      }
      const delivered = (res?.deliveries || []).filter(d => ["reply", "steer", "wake"].includes(d.mode)).map(d => "@" + d.worker);
      ctx.setComposerStatus(delivered.length
        ? tr("已发送 #{0} · 已传达 {1}", res.head, delivered.join(", "))
        : tr("已发送 #{0}", res.head));
      ctx.poller?.noteActivity?.();
      ctx.render();
      void ctx.refresh({ silent: true });
    } catch (error) {
      if (version === ctx.selectionVersion) handleWriteError(error, ctx.setComposerStatus);
    } finally {
      ctx.posting = false;
      syncComposerControls();
    }
  }

  function recipients(msg) {
    if (recipientCache.has(msg)) return recipientCache.get(msg);
    const tokens = tokenizeBoardText(msg.text).filter(t => (t.type === "mention" && !msg.source_key) || t.type === "channel_mention");
    const names = [...new Set([...tokens.map(t => t.value.toLowerCase()), ...(msg.mentions || []).map(name =>
      "@" + name.replace(/^@/, "")), ...(msg.all ? ["@all"] : [])])];
    recipientCache.set(msg, names);
    return names;
  }

  function citation(seq) {
    const btn = node("button", "#" + seq, "sw-citation mono");
    btn.type = "button";
    btn.setAttribute("aria-label", tr("跳转到消息 #{0}", seq));
    btn.onclick = () => jumpTo(seq);
    return btn;
  }

  async function loadHistory(fromSeq) {
    const version = ctx.selectionVersion;
    if (ctx.loadOlder) {
      const result = await ctx.loadOlder;
      if (version !== ctx.selectionVersion || !result || fromSeq == null || ctx.boardBySeq.has(fromSeq)) return result;
      return loadHistory(fromSeq);
    }
    if (!ctx.cursor || !ctx.historyCursor?.offset || !ctx.historyLowerBound) return null;
    const target = ctx.historyCursor;
    const request = fetchHistoryPage(version, target, fromSeq);
    ctx.loadOlder = request;
    ctx.$("swarm-earlier").disabled = true;
    try {
      return await request;
    } finally {
      if (ctx.loadOlder === request) {
        ctx.loadOlder = null;
        ctx.$("swarm-earlier").disabled = false;
      }
    }
  }

  async function fetchHistoryPage(version, target, fromSeq) {
    try {
      const response = await ctx.read("messages", historyQuery(ctx.selectedSwarmId, {
        rosterKey: ctx.cursor.rosterKey, timelineKey: ctx.cursor.timelineKey, offset: target?.offset ?? 0,
      }, ctx.historyLowerBound, fromSeq));
      if (ctx.selectionVersion !== version || target !== ctx.historyCursor) return null;
      if (response.stale || (response.rosterKey && response.rosterKey !== ctx.cursor?.rosterKey)) {
        await ctx.refresh({ silent: true, forceBoard: true });
        return null;
      }
      const rows = (response.messages || []).map(normalizeMessage);
      const offset = response.offset ?? Math.max(0, target.offset - rows.length);
      if (!rows.length || offset < 0 || offset + rows.length !== target.offset) return null;
      for (const message of rows) ctx.boardBySeq.set(message.seq, message);
      ctx.historyLowerBound = rows[0].seq;
      ctx.historyCursor = { offset, hasMore: offset > 0 && response.hasMore !== false };
      ctx.boardRevision++;
      return response;
    } catch (error) {
      if (version === ctx.selectionVersion) ctx.showToast?.(errorText(error.message));
      return null;
    }
  }

  async function fillBoardWindow() {
    const version = ctx.selectionVersion;
    const needsPage = () => version === ctx.selectionVersion && ctx.active && ctx.subtab === "board"
      && ctx.historyCursor?.hasMore && !ctx.historyCursor.failed && (ctx.boardBySeq.size < BOARD_WINDOW || filtersActive());
    if (fillingVersion === version || !needsPage()) return;
    fillingVersion = version;
    let retried = false;
    try {
      while (needsPage()) {
        const previous = ctx.historyCursor;
        if (await loadHistory()) continue;
        if (!needsPage()) break;
        if (previous === ctx.historyCursor || retried) {
          ctx.historyCursor.failed = true;
          break;
        }
        retried = true;
      }
    } finally {
      if (fillingVersion === version) fillingVersion = null;
    }
    if (version === ctx.selectionVersion && ctx.active && ctx.subtab === "board") ctx.renderBoard();
  }

  async function showEarlier() {
    const version = ctx.selectionVersion;
    const wrap = ctx.$("swarm-board-wrap");
    const first = Number(ctx.$("swarm-board-feed").querySelector("[data-seq]")?.dataset.seq);
    const before = filterBoard(ctx.messages());
    const previous = before.findIndex(message => message.seq === first);
    if (ctx.historyCursor?.hasMore && previous < BOARD_WINDOW) await loadHistory();
    if (version !== ctx.selectionVersion || ctx.subtab !== "board") return;
    ctx.following = false;
    const visible = filterBoard(ctx.messages());
    const anchor = visible.findIndex(message => message.seq === first);
    ctx.focusSeq = visible[Math.max(0, anchor - Math.floor(BOARD_WINDOW / 2) + 20)]?.seq ?? null;
    renderBoard();
    wrap.scrollTop = wrap.scrollHeight;
  }

  async function jumpTo(seq) {
    seq = Number(seq);
    if (!Number.isSafeInteger(seq) || seq <= 0) return;
    const version = ctx.selectionVersion;
    if (!ctx.boardBySeq.has(seq) && ctx.historyCursor?.hasMore) await loadHistory(seq);
    if (version !== ctx.selectionVersion) return;
    const msg = ctx.boardBySeq.get(seq);
    if (!msg) { ctx.showToast?.(tr("找不到消息 #{0}", seq)); return; }
    if (ctx.channel !== "*" && ctx.channel !== (msg.channel || "main")) { ctx.channel = "*"; ctx.replyTo = null; }
    clearBoardFilters();
    ctx.following = false; ctx.focusSeq = seq;
    ctx.setSubtab("board");
    focusMessage(seq);
  }

  function focusMessage(seq) {
    const el = ctx.$("swarm-board-feed").querySelector(`[data-seq="${seq}"]`);
    if (!el) return;
    el.tabIndex = -1; el.focus({ preventScroll: true }); el.scrollIntoView({ block: "center" });
    el.classList.remove("sw-jump"); void el.offsetWidth; el.classList.add("sw-jump");
  }

  function selectOptions(id, entries) {
    const select = ctx.$(id), key = JSON.stringify(entries);
    if (select.dataset.key === key) return;
    const previous = select.value;
    select.replaceChildren(...entries.map(([value, label]) => new Option(label, value)));
    if (entries.some(([value]) => previous === value)) select.value = previous;
    select.dataset.key = key;
  }

  function mountBoardTools() {
    const label = ctx.$("swarm-channel-filter").closest("label");
    label.hidden = true;
    const strip = node("div", "", "sw-channel-tabs");
    strip.id = "swarm-channel-tabs";
    strip.setAttribute("role", "tablist");
    strip.onkeydown = event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const tabs = [...strip.children];
      const index = tabs.indexOf(event.target);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : (index + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
      tabs[next].click();
      strip.children[next].focus();
    };
    label.after(strip);
    const toggles = node("div", "", "sw-agent-toggles");
    toggles.id = "swarm-agent-toggles";
    toggles.setAttribute("role", "group");
    ctx.$("swarm-filters").append(toggles);
    const status = node("span", "", "swarm-card-meta");
    status.id = "swarm-history-status";
    status.setAttribute("role", "status");
    ctx.$("swarm-search").after(status);
  }

  function renderChannels(tabs) {
    const strip = ctx.$("swarm-channel-tabs");
    strip.hidden = tabs.length <= 2;
    strip.setAttribute("aria-label", tr("频道"));
    const key = JSON.stringify([locale(), tabs]);
    if (strip.dataset.key !== key) {
      const focused = strip.contains(document.activeElement) && document.activeElement.dataset.channel;
      strip.dataset.key = key;
      strip.replaceChildren(...tabs.map(({ name: value, label, archived, topic, created_by, count, incomplete }) => {
        const tab = node("button", value === "*" ? label : `#${value}`, "sw-channel-tab");
        tab.type = "button";
        tab.dataset.channel = value;
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-controls", "swarm-board-wrap");
        tab.classList.toggle("archived", Boolean(archived));
        tab.append(node("span", String(count) + (incomplete ? "+" : ""), "sw-chip-count"));
        tab.title = [label, topic, created_by && (locale() === "en" ? "Created by " : "创建者 ") + created_by,
          incomplete && (locale() === "en" ? "Loaded posts only" : "仅统计已加载的消息")].filter(Boolean).join("\n");
        tab.onclick = () => selectChannel(value);
        return tab;
      }));
      if (focused) [...strip.children].find(tab => tab.dataset.channel === focused)?.focus();
    }
    for (const tab of strip.children) {
      const selected = tab.dataset.channel === ctx.channel;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
  }

  function toggleAgent(name) {
    if (!hiddenAgents.delete(name)) hiddenAgents.add(name);
    ctx.focusSeq = null;
    ctx.renderBoard();
  }

  function renderAgentToggles(names) {
    const group = ctx.$("swarm-agent-toggles");
    group.setAttribute("aria-label", locale() === "en" ? "Visible senders" : "显示发送者");
    const key = JSON.stringify(names);
    if (group.dataset.key !== key) {
      group.dataset.key = key;
      group.replaceChildren(...names.map(name => {
        const chip = node("button", `@${name}`, "sw-agent-toggle");
        chip.type = "button";
        chip.dataset.agent = name;
        chip.onclick = () => toggleAgent(name);
        return chip;
      }));
    }
    for (const chip of group.children) {
      const hidden = hiddenAgents.has(chip.dataset.agent);
      chip.setAttribute("aria-pressed", String(!hidden));
      chip.title = locale() === "en" ? (hidden ? "Show posts" : "Hide posts") : (hidden ? "显示消息" : "隐藏消息");
    }
    ctx.$("swarm-filter-toggle").classList.toggle("active", Boolean(hiddenAgents.size || ctx.$("swarm-from").value || ctx.$("swarm-mentioned").value));
  }

  function renderBoardTools(all) {
    const tabs = channelTabs(ctx.registry(), all, { hasMore: ctx.historyCursor?.hasMore,
      known: ctx.cursor?.known, channelCounts: ctx.overview.channelCounts });
    const channels = tabs.slice(2);
    const choices = tabs.map(({ name, label }) => [name, label]);
    const previousTarget = postTarget();
    if (!choices.some(([value]) => value === ctx.channel)) { ctx.channel = "*"; ctx.replyTo = null; }
    if (ctx.replyTo && !canPostTo(ctx.replyTo.channel)) ctx.replyTo = null;
    const roster = ctx.overview.roster.map(member => member.name);
    const authors = [...new Set([...roster, ...(ctx.overview.extraPosters || []), ...all.map(m => m.from_agent),
      ...hiddenAgents, ctx.$("swarm-from").value].filter(Boolean))].sort();
    const targets = new Set(["@all", ...roster.map(name => "@" + name), ...all.flatMap(recipients), ctx.$("swarm-mentioned").value].filter(Boolean));
    selectOptions("swarm-from", [["", tr("全部")], ...authors.map(n => [n, "@" + n])]);
    selectOptions("swarm-mentioned", [["", tr("全部")], ...[...targets].sort().map(n => [n, n])]);
    selectOptions("swarm-channel-filter", choices);
    ctx.$("swarm-channel-filter").value = ctx.channel;
    renderChannels(tabs);
    renderAgentToggles(authors);
    const targetsForPost = [["main", "#main"], ...channels.filter(c => !c.archived).map(c => [c.name, "#" + c.name])];
    const needsTarget = ctx.channel === "*" && !ctx.boardReadOnly() && ctx.$("swarm-composer-input").value.trim()
      && !canPostTo(previousTarget);
    if (needsTarget) targetsForPost.unshift(["", locale() === "en" ? "Select a channel" : "请选择频道"]);
    selectOptions("swarm-target", targetsForPost);
    if (needsTarget) ctx.$("swarm-target").value = "";
    ctx.$("swarm-target-label").hidden = ctx.channel !== "*" || targetsForPost.length < 2 || ctx.boardReadOnly();
    ctx.$("swarm-channel-actions").hidden = ctx.boardReadOnly();
    ctx.$("swarm-archive").hidden = ctx.boardReadOnly() || !channels.some(c => c.name === ctx.channel && !c.archived);
    ctx.$("swarm-archive").disabled = ctx.channelBusy;
  }

  async function writeChannel(op) {
    if (ctx.boardReadOnly() || ctx.channelBusy || !ctx.selectedSwarmId) return;
    const name = op === "create" ? ctx.$("swarm-channel-name").value.trim() : ctx.channel;
    const version = ctx.selectionVersion;
    ctx.channelBusy = true;
    const form = ctx.$("swarm-channel-form");
    form.querySelector("button").disabled = true;
    ctx.$("swarm-archive").disabled = true;
    try {
      await ctx.transport.swarm("action", { swarm_id: ctx.selectedSwarmId, action: "channel", op, channel: name, ...(op === "create" ? { topic: ctx.$("swarm-channel-topic").value.trim() } : {}) });
      if (version !== ctx.selectionVersion) return;
      form.reset(); ctx.$("swarm-channel-actions").open = false;
      ctx.replyTo = null;
      ctx.focusSeq = null;
      if (op === "create") ctx.channel = name;
      else if (!ctx.$("swarm-composer-input").value.trim()) ctx.channel = "*";
      await ctx.refresh({ silent: true });
    } catch (e) { handleWriteError(e); }
    finally { ctx.channelBusy = false; form.querySelector("button").disabled = false; ctx.$("swarm-archive").disabled = false; }
  }

  return {
    mountBoardTools, clearBoardFilters, selectChannel, showMemberPosts, toggleAgent,
    resetBoardCache, renderMentionChips, insertMention, startReplyTo, renderReplyBanner,
    syncComposerControls, filterBoard, renderBoard, handleWriteError, submitPost,
    recipients, citation, loadHistory, fillBoardWindow, showEarlier, jumpTo,
    selectOptions, renderBoardTools, writeChannel, handleComposerKeydown,
    onComposerInput, updateAutocomplete, closeAutocomplete,
  };
}
