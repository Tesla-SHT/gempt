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

export function swarmRoster(ctx) {
function renderWorkerRow(worker) {
    const li = node("li", "", "swarm-worker-row");
    li.dataset.worker = worker.name;
    li.dataset.state = worker.state || "";
    if (worker.run_id) li.dataset.runId = worker.run_id;
    if (worker.parent_run_id) {
      li.dataset.helper = "true";
      li.dataset.parentRunId = worker.parent_run_id;
    }

    const main = node("div", "", "swarm-worker-main");
    const top = node("div", "", "swarm-worker-top");

    const dot = node("span", "", "swarm-dot");
    const nameEl = node("span", worker.name, "swarm-worker-name mono");
    nameEl.dataset.palette = agentPaletteIndex(worker.name);
    const state = worker.telemetry?.state === "waiting_gemini" ? "waiting_reply" : worker.state;
    dot.dataset.state = state;
    const stateLabel = node("span", tr(WORKER_STATUS_LABELS[state] || "未知"), "swarm-worker-state");
    stateLabel.dataset.state = state || "";

    top.append(createBeeAvatar(worker.name, worker.state), dot, nameEl, stateLabel);
    if (["monitor", "narrator"].includes(worker.role)) top.append(node("span", tr(worker.role === "monitor" ? "监控员" : "记录员"), "sw-meta-pill"));
    if (worker.name === (ctx.overview.self?.name ?? ctx.overview.self)) top.append(node("span", tr("你"), "sw-meta-pill"));
    if (worker.unread) {
      const unread = node("span", tr("{0} 条未读", worker.unread), "sw-unread");
      unread.title = tr("已读至 #{0}", worker.last_read_seq || 0);
      top.append(unread);
    }
    if (worker.steps != null) top.append(node("span", tr("{0} 步", worker.steps), "sw-meta-pill"));

    const details = node("div", "", "sw-worker-details");
    const origin = ctx.sourceBadge(worker);
    if (origin) top.append(origin);
    else if (worker.cli) {
      const cliPill = node("span", worker.cli, "swarm-cli-pill mono");
      cliPill.dataset.cli = worker.cli;
      cliPill.title = tr("执行 CLI：{0}", worker.cli);
      top.append(cliPill);
    }

    if (worker.model) {
      const rt = node("span", worker.model, "swarm-worker-runtime mono");
      rt.title = worker.model;
      top.append(rt);
    }

    const ratio = worker.cache_hit_ratio ?? worker.telemetry?.cache_hit_ratio;
    if (Number.isFinite(ratio)) details.append(node("span", tr("缓存命中率") + " " + ctx.pctFmt.format(ratio), "sw-meta-pill"));
    if (worker.workspace === "share" || worker.worktree_path) {
      const wt = node("span", "Worktree", "run-kind");
      if (worker.worktree_path) wt.title = worker.worktree_path;
      details.append(wt);
    }

    main.append(top);
    for (const ch of worker.channels || []) details.append(node("span", ch === "*" ? tr("全部频道") : "#" + ch, "sw-meta-pill"));
    if (worker.wake_mode) details.append(node("span", tr(worker.wake_mode === "anything" ? "任意消息唤醒" : "提及时唤醒")));
    if (worker.root_totals) details.append(node("span", formatRootRunTotals(worker.root_totals)));
    if (worker.added_by) details.append(node("span", tr("由 @{0} 添加", worker.added_by)));
    if (worker.worktree_path) details.append(node("span", worker.worktree_path, "mono"));
    if (worker.quota_paused_seq) {
      const note = node("p", tr("配额暂停于"), "swarm-worker-wait");
      note.append(ctx.citation(worker.quota_paused_seq));
      main.append(note);
    }

    const summary = String(worker.task_summary || "").trim()
      || String(worker.brief || "").replace(/\s+/g, " ").trim().slice(0, 140);
    if (summary) {
      const summaryEl = node("p", summary, "swarm-worker-task");
      summaryEl.title = summary;
      main.append(summaryEl);
    }
    if (worker.error) {
      const errEl = node("p", errorText(worker.error), "swarm-worker-error");
      errEl.title = worker.error;
      main.append(errEl);
    }

    if (details.childNodes.length) {
      const key = ctx.selectedSwarmId + "/" + worker.name;
      const more = node("details");
      more.open = ctx.openMetadata.has(key);
      more.ontoggle = () => more.open ? ctx.openMetadata.add(key) : ctx.openMetadata.delete(key);
      more.append(node("summary", tr("详情")), details);
      main.append(more);
    }
    const activity = worker.activity || worker.telemetry?.last_message;
    if (activity && ["working", "waiting_reply"].includes(state)) {
      const current = node("p", activity, "sw-member-activity");
      current.title = activity;
      main.append(current);
    }
    const actions = node("div", "", "swarm-worker-actions");
    const jump = ctx.memberJump(worker);
    if (jump) {
      const open = node("button", worker.name, "sw-member-link");
      open.type = "button"; open.title = tr("打开成员会话");
      open.onclick = jump;
      nameEl.replaceChildren(open);
      li.onclick = event => { if (!event.target.closest("button,summary,a,input")) jump(); };
    }

    const canControl = !ctx.opaqueWriteBlocked && Boolean(ctx.actionTarget(worker));
    const canInterrupt = canControl && Boolean(worker.run_id)
      && (worker.telemetry?.can_interrupt ?? (worker.state === "working" || worker.state === "waiting_reply"));
    const canKill = canControl && worker.state !== "killed" && worker.role !== "coordinator";

    if (canInterrupt) {
      const isConfirm = ctx.pendingConfirm?.action === "interrupt" && ctx.pendingConfirm?.name === worker.name;
      const busy = ctx.busyWorkerAction === `interrupt:${worker.name}`;
      const btn = node("button", isConfirm ? tr("确认中断") : tr("中断"), "btn-ghost swarm-action-btn");
      btn.type = "button";
      btn.disabled = Boolean(ctx.busyWorkerAction);
      btn.dataset.workerAction = "interrupt";
      if (isConfirm) btn.dataset.confirm = "true";
      btn.addEventListener("click", () => {
        if (!isConfirm) {
          ctx.pendingConfirm = { action: "interrupt", name: worker.name };
          ctx.render();
          return;
        }
        if (!busy) void runWorkerAction("interrupt", worker.name);
      });
      actions.append(btn);
    }

    if (canKill) {
      const isConfirm = ctx.pendingConfirm?.action === "kill" && ctx.pendingConfirm?.name === worker.name;
      const busy = ctx.busyWorkerAction === `kill:${worker.name}`;
      const btn = node("button", isConfirm ? tr("确认终止") : tr("终止"), "btn-danger swarm-action-btn");
      btn.type = "button";
      btn.disabled = Boolean(ctx.busyWorkerAction);
      btn.dataset.workerAction = "kill";
      if (isConfirm) btn.dataset.confirm = "true";
      btn.addEventListener("click", () => {
        if (!isConfirm) {
          ctx.pendingConfirm = { action: "kill", name: worker.name };
          ctx.render();
          return;
        }
        if (!busy) void runWorkerAction("kill", worker.name);
      });
      actions.append(btn);
    }

    if (canControl && worker.role !== "coordinator" && ["waiting", "stopped"].includes(worker.state)) {
      const form = node("form", "", "sw-tool-row sw-model-form");
      const input = node("input");
      input.placeholder = tr("模型名称"); input.setAttribute("aria-label", input.placeholder);
      input.required = true;
      const submit = node("button", tr("切换模型"), "btn-ghost");
      submit.disabled = Boolean(ctx.busyWorkerAction);
      form.append(input, submit);
      form.onclick = event => event.stopPropagation();
      bindFormSubmit(form, submit, () => {
        if (input.value.trim()) void runWorkerAction("model", worker.name, { model: input.value.trim() });
      });
      const menu = node("details"); menu.append(node("summary", tr("模型")), form); actions.append(menu);
    }
    li.append(main, actions);
    return li;
  }

function renderMembers() {
    const root = ctx.$("swarm-members");
    const visible = ctx.overview.roster.filter((worker) => ctx.showKilled || worker.state !== "killed");
    const children = new Set(visible.filter((worker) => worker.parent_run_id).map((worker) => worker.run_id));
    const roots = new Set(visible.filter((worker) => !worker.parent_run_id).map((worker) => worker.run_id));
    const nested = visible.filter((worker) => children.has(worker.run_id) && roots.has(worker.parent_run_id));
    const grouped = memberGroups(ctx.overview.roster.filter((worker) => !nested.includes(worker)));
    const hasKilled = ctx.overview.roster.some((worker) => worker.killed || worker.state === "killed");
    const toggle = ctx.$("swarm-show-killed");
    toggle.parentElement.hidden = !hasKilled;
    const key = JSON.stringify([locale(), grouped, nested, ctx.overview.self, ctx.showKilled, ctx.pendingConfirm, ctx.busyWorkerAction, ctx.opaqueWriteBlocked]);
    if (root.dataset.key === key) return;
    if (!ctx.busyWorkerAction && root.contains(document.activeElement) && document.activeElement.closest(".sw-model-form")) return;
    root.dataset.key = key;
    root.replaceChildren(...Object.entries(grouped).filter(([state, rows]) =>
      rows.length && (state !== "killed" || ctx.showKilled)).map(([state, rows]) => {
      const section = node("section", "", "sw-member-group");
      section.dataset.state = state;
      const names = { active: "运行中", waiting: "待命", killed: "已终止" };
      section.append(node("h2", tr(names[state]) + " · " + rows.length));
      const list = node("ul", "", "swarm-worker-list");
      const rowIds = new Set(rows.map((worker) => worker.run_id));
      list.append(...orderRunFamily([...rows, ...nested.filter((worker) => rowIds.has(worker.parent_run_id))]).map(renderWorkerRow));
      section.append(list);
      return section;
    }));
  }

async function runWorkerAction(action, name, extras = {}) {
    const target = ctx.actionTarget(ctx.overview?.roster.find((worker) => worker.name === name));
    if (!target || ctx.busyWorkerAction || ctx.opaqueWriteBlocked) return;
    ctx.busyWorkerAction = `${action}:${name}`;
    ctx.pendingConfirm = null;
    ctx.render();
    try {
      await ctx.transport.swarm("action", { ...target, action, ...extras });
      ctx.showToast?.(tr({ kill: "已终止工位 {0}", interrupt: "已中断 {0}", model: "已切换 {0} 的模型" }[action], name));
      await ctx.refresh({ silent: true });
    } catch (error) {
      ctx.handleWriteError(error);
    } finally {
      ctx.busyWorkerAction = null;
      ctx.render();
    }
  }

async function submitTitle() {
    const nextTitle = ctx.$("swarm-title-input").value.trim();
    if (!ctx.selectedSwarmId || !nextTitle || ctx.savingTitle || ctx.boardReadOnly()) return;
    ctx.savingTitle = true;
    ctx.$("swarm-title-save").disabled = true;
    try {
      await ctx.transport.swarm("action", { swarm_id: ctx.selectedSwarmId, action: "title", title: nextTitle });
      ctx.editingTitle = false;
      ctx.showToast?.(tr("已重命名 Swarm"));
      await ctx.refresh({ silent: true });
    } catch (error) {
      ctx.handleWriteError(error);
    } finally {
      ctx.savingTitle = false;
      ctx.$("swarm-title-save").disabled = false;
    }
  }

  return { renderWorkerRow, renderMembers, runWorkerAction, submitTitle };
}
