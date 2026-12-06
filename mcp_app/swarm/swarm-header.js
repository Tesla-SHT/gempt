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
  partitionOverviewWorkers, splitSystemAttention, systemAttentionKey, workerVisualState, workerTimeMs,
} from "./overview.js";
import { boundedDiffPreview, worktreeActionPath, worktreeDiffStat } from "./worktree.js";
import {
  KIND_LABELS, agentPaletteIndex, basename, compactSwarmView, groupWorkersByThreads, node,
  senderDisplayName, tokenizeBoardText,
} from "./board.js";

export function swarmHeader(ctx) {
function memberJump(worker) {
    if (!worker) return null;
    if (worker.run_id) return () => ctx.navigate("live", { id: worker.run_id, focus: true });
    const conv = worker.origin === "native" ? worker.conversationId :
      worker.host_conversation_id || (worker.conversation_id !== worker.session_id ? worker.conversation_id : null);
    if (!conv || !ctx.sidecar?.ui) return null;
    if (typeof ctx.sidecar.ui.openConversation === "function") return () => ctx.sidecar.ui.openConversation(conv);
    if (typeof ctx.sidecar.ui.toggleConversation === "function") return () => ctx.sidecar.ui.toggleConversation(conv);
    return null;
  }

function sourceBadge(item) {
    if (!item?.origin) return null;
    const label = item.origin === "native" ? "Gemini / Native" : item.cli || "GemPT";
    const badge = node("span", label, "sw-source-badge");
    badge.dataset.origin = item.origin;
    return badge;
  }

function actionTarget(worker) {
    if (!worker || worker.origin === "native") return null;
    if (!ctx.fused()) return { swarm_id: ctx.selectedSwarmId, name: worker.name };
    return worker.origin === "gempt" && worker.control_swarm_id ?
      { swarm_id: worker.control_swarm_id, name: worker.control_name } : null;
  }

function formatStamp(iso) {
    if (!iso) return "";
    const ms = typeof iso === "number" ? (iso < 1e12 ? iso * 1000 : iso) : Date.parse(iso);
    if (!Number.isFinite(ms)) return "";
    const diffSec = Math.round((Date.now() - ms) / 1000);
    if (diffSec >= 0 && diffSec < 45) return tr("刚刚");
    const d = new Date(ms);
    const now = new Date();
    return d.toDateString() === now.toDateString() ? ctx.timeFmt.format(d) : ctx.dateFmt.format(d);
  }

function formatRelativeTime(value) {
    const ms = workerTimeMs(value);
    if (!ms) return "";
    const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (seconds < 60) return tr("刚刚");
    if (seconds < 3600) return tr("{0} 分钟前", Math.floor(seconds / 60));
    if (seconds < 86400) return tr("{0} 小时前", Math.floor(seconds / 3600));
    return tr("{0} 天前", Math.floor(seconds / 86400));
  }

function updateTabBadge(count) {
    const badge = ctx.$("swarm-tab-badge");
    if (!badge) return;
    const total = Number.isFinite(count) && count > 0 ? count : 0;
    badge.textContent = total > 0 ? String(total) : "";
    badge.hidden = total <= 0;
  }

function updateStandaloneLink() {
    const banner = ctx.$("swarm-opaque-banner");
    if (!banner) return;
    banner.hidden = !ctx.opaqueWriteBlocked;
    if (!ctx.opaqueWriteBlocked) return;
    const base = ctx.transport.installPage || "";
    const href = base ? `${base}#swarm${ctx.selectedSwarmId ? "/" + encodeURIComponent(ctx.selectedSwarmId) : ""}` : "";
    const link = ctx.$("swarm-standalone-link");
    const copyBtn = ctx.$("swarm-copy-link");
    if (link) {
      link.hidden = !href;
      if (href) link.href = href;
    }
    if (copyBtn) {
      copyBtn.hidden = !href;
      copyBtn.dataset.href = href;
    }
  }

function setError(message = "") {
    ctx.put("swarm-error", message);
    ctx.$("swarm-error").hidden = !message;
  }

function setComposerStatus(message = "", error = false) {
    const el = ctx.$("swarm-composer-status");
    if (!el) return;
    el.hidden = !message;
    el.dataset.error = String(error);
    el.textContent = message;
  }

function renderHeader() {
    const scopeSwitch = ctx.$("swarm-scope-switch");
    if (scopeSwitch) {
      scopeSwitch.hidden = false;
      ctx.$("swarm-scope-session").setAttribute("aria-pressed", String(ctx.scope === "session"));
      ctx.$("swarm-scope-all").setAttribute("aria-pressed", String(ctx.scope === "all"));
    }

    const picker = ctx.$("swarm-picker");
    const hasSwarm = Boolean(ctx.selectedSwarmId && ctx.overview?.swarm);
    if (picker) {
      picker.hidden = ctx.swarms.length <= 1;
      picker.disabled = !ctx.swarms.length;
      if (ctx.swarms.length) {
        const key = JSON.stringify([ctx.selectedSwarmId, ctx.swarms.map((s) => [s.id, s.title, s.counts?.active, s.head])]);
        if (picker.dataset.key !== key) {
          picker.dataset.key = key;
          picker.replaceChildren(...ctx.swarms.map((item) => {
            const opt = document.createElement("option");
            opt.value = item.id;
            const label = item.title || item.goal_title || item.id;
            const suffix = item.counts?.active > 0 ? ` (${item.counts.active})` : "";
            opt.textContent = `${label}${suffix}`;
            opt.selected = item.id === ctx.selectedSwarmId;
            return opt;
          }));
        }
        picker.value = ctx.selectedSwarmId || "";
      } else { picker.replaceChildren(new Option(tr("暂无协作 Swarm"), "")); delete picker.dataset.key; }
    }

    const swarm = ctx.overview?.swarm;
    const displayTitle = swarm ? (swarm.title || swarm.goal_title || (swarm.id.startsWith("conversation-") ? tr("会话协作") : swarm.id)) : tr("Swarm 协作");
    ctx.put("swarm-title", displayTitle);
    ctx.$("swarm-title").title = swarm ? `${displayTitle} (${swarm.id})` : displayTitle;
    ctx.$("swarm-edit-title").hidden = !hasSwarm || ctx.boardReadOnly() || ctx.editingTitle;
    ctx.$("swarm-title-form").hidden = !hasSwarm || ctx.boardReadOnly() || !ctx.editingTitle;

    const goalEl = ctx.$("swarm-goal");
    const goalParts = [swarm?.goal_title, swarm?.goal_line].filter(Boolean);
    if (hasSwarm && goalParts.length) {
      goalEl.hidden = false;
      goalEl.replaceChildren();
      if (swarm.goal_title) goalEl.append(node("strong", swarm.goal_title));
      if (swarm.goal_title && swarm.goal_line) goalEl.append(document.createTextNode(" · "));
      if (swarm.goal_line) goalEl.append(document.createTextNode(swarm.goal_line));
    } else {
      goalEl.hidden = true;
    }

    const pills = ctx.$("swarm-pills");
    if (hasSwarm && ctx.overview?.counts) {
      pills.hidden = false;
      const c = ctx.overview.counts;
      const items = [];
      if (c.working > 0) items.push({ state: "working", label: tr("运行中 {0}", c.working) });
      if (c.waiting_reply > 0) items.push({ state: "waiting_reply", label: tr("等待回复 {0}", c.waiting_reply) });
      if (c.waiting > 0) items.push({ state: "waiting", label: tr("待命 {0}", c.waiting) });
      if (c.stopped > 0) items.push({ state: "stopped", label: tr("已停止 {0}", c.stopped) });
      if (c.killed > 0) items.push({ state: "killed", label: tr("已终止 {0}", c.killed) });
      if (!items.length) items.push({ state: "idle", label: tr("共 {0} 个工位", c.total) });

      const key = JSON.stringify([ctx.overview.source, items]);
      if (pills.dataset.key !== key) {
        pills.dataset.key = key;
        const origin = ctx.overview.source === "hybrid" ? "Hybrid · Native Gemini + External CLI" :
          ctx.overview.source === "native" ? "Native · Gemini" : null;
        const originPill = origin ? node("span", origin, "sw-source-badge sw-source-summary") : null;
        if (originPill) originPill.dataset.origin = ctx.overview.source;
        pills.replaceChildren(...(originPill ? [originPill] : []), ...items.map((item) => {
          const pill = node("span", "", "swarm-pill");
          pill.dataset.state = item.state;
          pill.append(node("span", "", "swarm-dot"));
          pill.append(node("span", item.label));
          return pill;
        }));
      }
    } else {
      pills.hidden = true;
    }

    const latest = ctx.boardBySeq.get(ctx.boardHead)?.created_at;
    const freshness = ctx.$("swarm-freshness");
    freshness.hidden = !latest;
    if (latest) freshness.textContent = tr("最新消息 {0}", formatStamp(latest));
    const subtabs = ctx.$("swarm-subtabs");
    subtabs.hidden = false;
    const rawTab = ctx.$("swarm-subtab-raw");
    const showRaw = Boolean(ctx.overview?.rawTab || ctx.overview?.flags?.rawTab);
    if (!showRaw && ctx.subtab === "raw") {
      ctx.subtab = "board";
      if (document.activeElement === rawTab || ctx.$("swarm-sub-raw").contains(document.activeElement)) {
        ctx.$("swarm-subtab-board").focus();
      }
    }
    rawTab.hidden = !showRaw;
    for (const name of ctx.tabs) {
      const tab = ctx.$(`swarm-subtab-${name}`);
      tab.setAttribute("aria-selected", String(ctx.subtab === name));
      tab.tabIndex = ctx.subtab === name ? 0 : -1;
    }
  }

  return { memberJump, sourceBadge, actionTarget, formatStamp, formatRelativeTime, updateTabBadge, updateStandaloneLink, setError, setComposerStatus, renderHeader };
}
