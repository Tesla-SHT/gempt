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

export function swarmOverview(ctx) {
function renderOverviewWorker(worker) {
    const content = overviewWorkerContent(worker);
    const row = node("li", "", "sw-thread-member sw-overview-worker");
    row.dataset.state = content.state;
    if (worker.run_id) row.dataset.runId = worker.run_id;
    if (worker.parent_run_id) {
      row.dataset.helper = "true";
      row.dataset.parentRunId = worker.parent_run_id;
    }
    const main = node("div", "", "sw-overview-worker-main");
    const head = node("div", "", "sw-overview-worker-head");
    const status = node("span", "", "sw-worker-status");
    status.dataset.state = content.state;
    status.append(node("span", "", "swarm-dot"), node("span", tr(WORKER_STATUS_LABELS[content.state] || "未知")));
    const titleText = content.title || worker.name || "";
    const jump = ctx.memberJump(worker);
    const title = jump ? node("button", titleText, "sw-overview-worker-title sw-member-link") : node("strong", titleText, "sw-overview-worker-title");
    title.title = titleText;
    if (jump) { title.type = "button"; title.onclick = jump; }
    head.append(status, title);

    const meta = node("div", "", "sw-overview-worker-meta");
    meta.append(node("span", "@" + worker.name, "sw-meta-pill"));
    const runtime = [worker.cli, worker.model].filter(Boolean).join(" · ");
    if (runtime) meta.append(node("span", runtime, "sw-meta-pill"));
    const elapsed = formatWorkerElapsed(worker.elapsed_sec);
    if (elapsed) meta.append(node("span", elapsed, "sw-meta-pill"));
    const relative = ctx.formatRelativeTime(worker.finished_at || worker.updated_at || worker.started_at || worker.created_at);
    if (relative) meta.append(node("span", relative, "sw-meta-pill"));
    const ratio = worker.cache_hit_ratio ?? worker.telemetry?.cache_hit_ratio;
    if (Number.isFinite(ratio)) meta.append(node("span", tr("缓存命中率") + " " + ctx.pctFmt.format(ratio), "sw-meta-pill"));
    if (worker.root_totals) meta.append(node("span", formatRootRunTotals(worker.root_totals), "sw-meta-pill"));
    if (worker.last_post_seq) meta.append(ctx.citation(worker.last_post_seq));
    head.append(meta);
    main.append(head);

    if (content.body) {
      const body = node("p", content.body, "sw-overview-worker-body");
      body.title = content.body;
      body.dataset.kind = content.state;
      main.append(body);
    }

    const actions = node("div", "", "sw-overview-worker-actions");
    if (worker.worktree_path && /^[a-f0-9]{32}$/.test(String(worker.run_id || ""))) {
      const state = ctx.worktreeState(worker.run_id);
      const diff = node("button", state.diffLoading ? "…" : "Diff", "btn-ghost swarm-action-btn");
      diff.type = "button"; diff.disabled = state.diffLoading; ctx.markWorktreeDiff(diff);
      diff.onclick = () => void ctx.loadWorktreeDiff(worker);
      const apply = node("button", state.confirm ? tr("确认应用") : "Apply", "btn-ghost swarm-action-btn");
      apply.type = "button"; apply.disabled = ctx.opaqueWriteBlocked || state.applying; ctx.markWorktreeApply(apply);
      if (state.confirm) apply.dataset.confirm = "true";
      apply.onclick = () => {
        if (ctx.opaqueWriteBlocked || state.applying) return;
        if (!state.confirm) { state.confirm = true; renderOverview(); return; }
        void ctx.applyWorktreeNow(worker);
      };
      actions.append(diff, apply);
      if (state.diff || state.diffLoading || state.diffError || state.confirm || state.applyResult || state.applyError) {
        main.append(ctx.renderWorktreePanel(worker, state));
      }
    }
    if (actions.childNodes.length) main.append(actions);
    row.append(main);
    return row;
  }

function renderOverview() {
    const container = ctx.$("swarm-threads");
    const shotsCard = ctx.$("swarm-screenshots-card");
    const shotsList = ctx.$("swarm-screenshots-list");
    if (!ctx.overview?.swarm) {
      container.replaceChildren();
      shotsCard.hidden = true;
      return;
    }

    ctx.renderNarrator();
    const done = new Set([...ctx.overview.pinned, ...ctx.boardBySeq.values()]
      .filter(message => /(?:^|\s)\[done\](?:\s|$)/i.test(message.text || ""))
      .map(message => message.from_agent));
    for (const worker of ctx.overview.roster) ctx.markImplicitFinished(worker, done);
    const overviewKey = JSON.stringify([locale(), ctx.selectedSwarmId, ctx.overview.roster, ctx.overview.swarm.threads,
      ctx.overview.screenshots, ctx.overview.system_attention, [...done], [...ctx.expandedOverviewHistory], [...ctx.dismissedAttention],
      [...ctx.expandedAttention], ctx.historyAttentionExpanded, [...ctx.worktreeStates]]);
    if (container.dataset.key === overviewKey) return;
    container.dataset.key = overviewKey;
    renderAttention();
    const groups = groupWorkersByThreads(ctx.overview.swarm.threads,
      ctx.overview.roster.filter(member => member.state !== "killed" && !["coordinator", "narrator", "monitor"].includes(member.role)));
    container.replaceChildren(...groups.map((group) => {
      const card = node("section", "", "swarm-card");
      card.dataset.threadId = group.id;
      const head = node("header", "", "swarm-card-head");
      const titleText = group.isDefault
        ? tr("工位")
        : group.isOther
          ? tr("其他工位")
          : group.title;
      head.append(node("h2", titleText, "swarm-card-title"));
      if (group.workers.length) {
        const summary = overviewStatusSummary(group.workers, done);
        const parts = [tr("运行中 {0}", summary.running), tr("已完成 {0}/{1}", summary.completed, summary.total),
          tr("失败 {0}", summary.failed)];
        if (summary.waiting) parts.push(tr("待命 {0}", summary.waiting));
        head.append(node("span", parts.join(" · "), "swarm-card-meta"));
      }
      card.append(head);

      if (group.goal) {
        card.append(node("p", group.goal, "swarm-thread-goal"));
      }
      if (group.tasks.length) {
        const taskList = node("ul", "", "swarm-thread-tasks");
        for (const t of group.tasks) taskList.append(node("li", t));
        card.append(taskList);
      }

      if (group.workers.length) {
        const sections = ctx.overviewSections(group);
        const visible = [...sections.active, ...sections.waiting, ...sections.recent];
        if (visible.length) {
          const ul = node("ul", "", "swarm-worker-list");
          ul.append(...visible.map(renderOverviewWorker));
          card.append(ul);
        }
        if (sections.historical.length) {
          const key = ctx.selectedSwarmId + ":" + group.id;
          const history = node("details", "", ctx.OVERVIEW_HISTORY_CLASS);
          history.open = ctx.expandedOverviewHistory.has(key);
          history.ontoggle = () => {
            if (history.open) ctx.expandedOverviewHistory.add(key); else ctx.expandedOverviewHistory.delete(key);
          };
          history.append(node("summary", tr("更早历史工位 ({0})", sections.historical.length)));
          const historicalList = node("ul", "", "swarm-worker-list");
          historicalList.append(...sections.historical.map(renderOverviewWorker));
          history.append(historicalList);
          card.append(history);
        }
      } else {
        card.append(node("p", tr("暂无工位"), "swarm-card-empty"));
      }
      return card;
    }));

    const shots = (ctx.overview.screenshots || [])
      .filter(item => typeof item?.path === "string").slice(-40);
    shotsCard.hidden = shots.length === 0;
    if (shots.length) {
      ctx.put("swarm-screenshots-count", tr(shots.length === 1 ? "1 张截图" : "{0} 张截图", shots.length));
      shotsList.replaceChildren(...shots.map((item) => {
        const li = node("li", "", "swarm-shot-item");
        const meta = node("div", "", "swarm-shot-meta");
        meta.append(
          node("span", senderDisplayName(item.from_agent || item.agent || "narrator"), "swarm-sender-pill"),
        );
        meta.lastChild.dataset.palette = agentPaletteIndex(item.from_agent || item.agent);
        if (Number.isSafeInteger(item.seq)) meta.prepend(ctx.citation(item.seq));
        const stamp = ctx.formatStamp(item.created_at ?? item.time);
        if (stamp) meta.append(node("span", stamp, "swarm-time"));
        li.append(meta);
        if (item.caption) li.append(node("p", item.caption, "swarm-shot-caption"));
        const chip = ctx.makeScreenshotChip(item);
        chip.dataset.frame = item.path;
        if (item.seq) chip.dataset.seq = String(item.seq);
        li.append(chip);
        return li;
      }));
    }
    if (ctx.$("swarm-reel").open) ctx.renderFrameThumbnails();
  }

function renderAttention() {
    const roster = ctx.overview.roster || [];
    const attention = ctx.$("swarm-attention");
    const { active, historical } = ctx.overviewAttention(ctx.overview, ctx.dismissedAttention);
    const labels = { error:"错误", quota:"配额暂停", stuck:"工位无更新", stall:"协作停滞", waiting_gemini:"等待回复" };
    const renderAlert = (alert, isHistorical = false) => {
      const actor = alert.agent ?? alert.member;
      const worker = roster.find(w => w.name === actor);
      const key = systemAttentionKey(alert);
      const expanded = ctx.expandedAttention.has(key);
      const clamped = clampAttentionText(alert.text ?? alert.title);
      const row = node("div", "", "sw-alert" + (isHistorical ? " sw-alert-historical" : ""));
      row.dataset.severity = alert.kind;
      const content = node("button", "", "sw-alert-content");
      content.type = "button";
      const titleRow = node("span", "", "sw-alert-title-row");
      titleRow.append(node("strong", tr(labels[alert.kind] || "需要关注")),
        node("span", alert.display_title || worker?.display_title || actor || tr("需要关注"), "sw-alert-title"));
      const relative = ctx.formatRelativeTime(alert.timestamp);
      if (relative) titleRow.append(node("span", relative, "sw-alert-time"));
      const fullText = String(alert.text ?? alert.title ?? "").slice(0, 4000);
      const text = node("span", expanded ? fullText : clamped.text, "sw-alert-text");
      text.dataset.expanded = String(expanded);
      content.append(titleRow, text);
      content.onclick = () => {
        if (expanded) ctx.expandedAttention.delete(key); else ctx.expandedAttention.add(key);
        renderAttention();
      };
      row.append(content);
      if (!isHistorical) {
        const dismiss = node("button", "×", "sw-alert-dismiss");
        dismiss.type = "button"; dismiss.title = tr("关闭"); dismiss.setAttribute("aria-label", tr("关闭"));
        dismiss.onclick = () => { ctx.dismissedAttention.add(key); renderAttention(); };
        row.append(dismiss);
      }
      return row;
    };
    attention.hidden = !active.length && !historical.length;
    const children = active.map(alert => renderAlert(alert));
    if (historical.length) {
      const details = node("details", "", "sw-alert-history");
      details.open = ctx.historyAttentionExpanded;
      details.ontoggle = () => { ctx.historyAttentionExpanded = details.open; };
      details.append(node("summary", tr("历史异常 ({0}) — 点击展开", historical.length)));
      const list = node("div", "", "sw-alert-history-list");
      list.append(...historical.map(alert => renderAlert(alert, true)));
      details.append(list);
      children.push(details);
    }
    attention.replaceChildren(...children);
  }

  return { renderOverviewWorker, renderOverview, renderAttention };
}
