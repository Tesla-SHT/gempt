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

export function swarmBoard(ctx) {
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
    ctx.$("swarm-search").value = ""; ctx.$("swarm-from").value = ""; ctx.$("swarm-mentioned").value = "";
    ctx.$("swarm-target").value = "main"; ctx.$("swarm-channel-actions").open = false;
    ctx.boardRevision++;
    ctx.$("swarm-composer-input").value = "";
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
    const token = `@${name} `;
    const val = input.value;
    const start = input.selectionStart ?? val.length;
    const end = input.selectionEnd ?? val.length;
    const prefix = start > 0 && !/\s$/.test(val.slice(0, start)) ? " " : "";
    const next = val.slice(0, start) + prefix + token + val.slice(end);
    input.value = next;
    const caret = start + prefix.length + token.length;
    input.setSelectionRange(caret, caret);
    input.focus();
    syncComposerControls();
  }

function startReplyTo(msg) {
    ctx.replyTo = { seq: msg.seq, from: msg.from_agent };
    if ([...ctx.$("swarm-target").options].some(o => o.value === msg.channel)) ctx.$("swarm-target").value = msg.channel;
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
    input.disabled = ctx.boardReadOnly() || !ctx.selectedSwarmId || ctx.registry().some(c => c.name === ctx.channel && c.archived);
    const disabled = input.disabled || ctx.posting;
    send.disabled = disabled || !input.value.trim();
  }

function filterBoard(all) {
    const query = ctx.$("swarm-search").value.trim().toLowerCase();
    const from = ctx.$("swarm-from").value;
    const target = ctx.$("swarm-mentioned").value;
    return all.filter(m => (ctx.channel === "*" || m.channel === ctx.channel)
      && (!from || m.from_agent === from) && (!target || recipients(m).includes(target))
      && (!query || [m.text, m.from_agent, m.channel, "#" + m.seq].join(" ").toLowerCase().includes(query)));
  }

function renderBoard() {
    const feed = ctx.$("swarm-board-feed");
    const wrap = ctx.$("swarm-board-wrap");
    const empty = ctx.$("swarm-board-empty");
    const all = ctx.messages();
    renderBoardTools(all);
    const visible = filterBoard(all);
    const self = typeof ctx.overview.self === "string"
      ? ctx.overview.roster.find(member => member.name === ctx.overview.self) ?? { name: ctx.overview.self }
      : ctx.overview.self;
    const mounted = selectBoardRows(visible, BOARD_WINDOW, ctx.focusSeq);
    const divider = unreadBoundary(mounted, self, ctx.overview.unseen);
    ctx.$("swarm-earlier").hidden = !ctx.historyCursor?.hasMore && mounted[0] === visible[0];
    ctx.$("swarm-earlier").disabled = Boolean(ctx.loadOlder);
    ctx.$("swarm-latest").hidden = ctx.following;
    ctx.$("swarm-follow").checked = ctx.following;
    empty.hidden = visible.length > 0;
    empty.querySelector(".empty-title").textContent = tr(all.length ? "没有符合筛选条件的消息" : "消息板暂无消息");
    empty.querySelector("p:last-child").hidden = Boolean(all.length);
    renderMentionChips();
    renderReplyBanner();
    syncComposerControls();

    const key = JSON.stringify([locale(), ctx.boardReadOnly(), ctx.selectedSwarmId, ctx.boardRevision, mounted.map(m => m.seq), divider]);
    if (feed.dataset.key === key) return;
    feed.dataset.key = key;
    const old = new Map([...feed.children].map(el => [el.dataset.seq ?? "divider", el]));
    const desired = [];
    const predecessor = new Map(all.map((message, index) => [message, all[index - 1]]));
    mounted.forEach((msg, index) => {
      const previous = mounted[index - 1];
      const grouped = msg.seq !== divider && predecessor.get(msg)?.seq === previous?.seq && boardGroup(previous, msg);
      if (msg.seq === divider) desired.push(node("li", tr("未读消息"), "sw-unread-divider"));
      const itemKey = JSON.stringify([locale(), ctx.boardReadOnly(), grouped, msg, self?.name]);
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
      head.append(node("span", "#" + (msg.channel || "main"), "sw-meta-pill mono"));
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

      const body = node("div", "", "swarm-msg-body");
      for (const token of tokenizeBoardText(msg.text)) {
        if (token.type === "seq_ref") {
          const seq = msg.source_key ? msg.references?.[token.seq] : token.seq;
          body.append(seq ? citation(seq) : document.createTextNode(token.value));
        } else if (token.type === "mention" || token.type === "channel_mention") {
          body.append(node("span", token.value, "swarm-mention mono"));
        } else if (token.type === "done") {
          body.append(node("span", token.value, "swarm-done-tag mono"));
        } else {
          body.append(document.createTextNode(token.value));
        }
      }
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

      if (!msg.control && !ctx.boardReadOnly() && msg.from_agent && msg.from_agent !== "human") {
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
    if (!ctx.selectedSwarmId || !text || ctx.posting || input.disabled) return;
    const version = ctx.selectionVersion;
    ctx.posting = true;
    syncComposerControls();
    ctx.setComposerStatus(tr("发送中…"));
    try {
      const payload = {
        swarm_id: ctx.selectedSwarmId,
        text,
        channel: ctx.channel === "*" ? ctx.$("swarm-target").value : ctx.channel,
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
    const tokens = tokenizeBoardText(msg.text).filter(t => (t.type === "mention" && !msg.source_key) || t.type === "channel_mention");
    return [...new Set([...tokens.map(t => t.value.toLowerCase()), ...(msg.mentions || []).map(name =>
      "@" + name.replace(/^@/, "")), ...(msg.all ? ["@all"] : [])])];
  }

function citation(seq) {
    const btn = node("button", "#" + seq, "sw-citation mono");
    btn.type = "button";
    btn.setAttribute("aria-label", tr("跳转到消息 #{0}", seq));
    btn.onclick = () => jumpTo(seq);
    return btn;
  }

async function loadHistory(fromSeq) {
    if (!ctx.cursor || !ctx.historyCursor?.offset || !ctx.historyLowerBound || ctx.loadOlder) return null;
    const version = ctx.selectionVersion;
    const target = ctx.historyCursor;
    const marker = {};
    ctx.loadOlder = marker;
    ctx.$("swarm-earlier").disabled = true;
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
      for (const message of rows) ctx.boardBySeq.set(message.seq, message);
      // A citation page can lie apart from the tail. Only a sequential page
      // moves the older-history cursor.
      if (fromSeq == null && rows.length && target === ctx.historyCursor) {
        ctx.historyLowerBound = rows[0].seq;
        ctx.historyCursor = { ...target, hasMore: response.hasMore,
          offset: response.offset ?? Math.max(0, target.offset - rows.length) };
      }
      ctx.boardRevision++;
      return response;
    } catch (error) {
      if (version === ctx.selectionVersion) ctx.showToast?.(errorText(error.message));
      return null;
    } finally {
      if (ctx.loadOlder === marker) {
        ctx.loadOlder = null;
        ctx.$("swarm-earlier").disabled = false;
      }
    }
  }

async function fillBoardWindow() {
    if (ctx.loadOlder || !ctx.historyCursor?.hasMore || ctx.boardBySeq.size >= BOARD_WINDOW) return;
    const version = ctx.selectionVersion;
    const result = await loadHistory();
    if (result && version === ctx.selectionVersion && ctx.subtab === "board") renderBoard();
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
    if (ctx.channel !== "*" && ctx.channel !== (msg.channel || "main")) ctx.channel = "*";
    ctx.$("swarm-from").value = ctx.$("swarm-mentioned").value = ctx.$("swarm-search").value = "";
    ctx.following = false; ctx.focusSeq = seq;
    ctx.setSubtab("board");
    const el = ctx.$("swarm-board-feed").querySelector(`[data-seq="${seq}"]`);
    if (!el) return;
    el.tabIndex = -1; el.focus({ preventScroll:true }); el.scrollIntoView({block:"center"});
    el.classList.remove("sw-jump"); void el.offsetWidth; el.classList.add("sw-jump");
  }

function selectOptions(id, entries) {
    const select = ctx.$(id), key = JSON.stringify(entries);
    if (select.dataset.key === key) return;
    const previous = select.value;
    select.replaceChildren(...entries.map(([value,label]) => new Option(label,value)));
    if (entries.some(([value]) => previous===value)) select.value=previous;
    select.dataset.key=key;
  }

function renderBoardTools(all) {
    const channels = ctx.registry().filter(c=>c.name!=="main");
    const choices = [["*",tr("全部")],["main","#main"],...channels.map(c=>[c.name,c.archived ? tr("#{0}（已归档）",c.name) : "#"+c.name])];
    const authors = new Set(all.map(m=>m.from_agent));
    const targets = new Set(all.flatMap(recipients));
    selectOptions("swarm-from",[["",tr("全部")],...[...authors].sort().map(n=>[n,"@"+n])]);
    selectOptions("swarm-mentioned",[["",tr("全部")],...[...targets].sort().map(n=>[n,n])]);
    selectOptions("swarm-channel-filter",choices);
    ctx.$("swarm-channel-filter").value=ctx.channel;
    selectOptions("swarm-target",[["main","#main"],...channels.filter(c=>!c.archived).map(c=>[c.name,"#"+c.name])]);
    ctx.$("swarm-target-label").hidden = ctx.channel !== "*" || !channels.some(c => !c.archived) || ctx.boardReadOnly();
    ctx.$("swarm-channel-actions").hidden = ctx.boardReadOnly();
    ctx.$("swarm-archive").hidden=ctx.boardReadOnly() || !channels.some(c=>c.name===ctx.channel && !c.archived);
    ctx.$("swarm-archive").disabled=ctx.channelBusy;
  }

async function writeChannel(op) {
    if (ctx.boardReadOnly() || ctx.channelBusy || !ctx.selectedSwarmId) return;
    const name = op==="create" ? ctx.$("swarm-channel-name").value.trim() : ctx.channel;
    const version=ctx.selectionVersion;
    ctx.channelBusy=true;
    const form=ctx.$("swarm-channel-form");form.querySelector("button").disabled=true;ctx.$("swarm-archive").disabled=true;
    try {
      await ctx.transport.swarm("action",{swarm_id:ctx.selectedSwarmId, action:"channel", op, channel:name, ...(op==="create" ? {topic:ctx.$("swarm-channel-topic").value.trim()} : {})});
      if(version!==ctx.selectionVersion) return;
      form.reset(); ctx.$("swarm-channel-actions").open = false;
      ctx.channel=op==="create" ? name : "*";
      await ctx.refresh({silent:true});
    } catch(e) {handleWriteError(e);}
    finally {ctx.channelBusy=false;form.querySelector("button").disabled=false;ctx.$("swarm-archive").disabled=false;}
  }

  return { resetBoardCache, renderMentionChips, insertMention, startReplyTo, renderReplyBanner, syncComposerControls, filterBoard, renderBoard, handleWriteError, submitPost, recipients, citation, loadHistory, fillBoardWindow, showEarlier, jumpTo, selectOptions, renderBoardTools, writeChannel };
}
