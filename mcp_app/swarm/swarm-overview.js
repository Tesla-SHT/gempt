import { formatRootRunTotals } from "../../magpie_plugin/ui/app.js";
import { locale } from "../../magpie_plugin/ui/i18n.js";
import { createBeeAvatar } from "../swarm-visuals.js";
import { tr, WORKER_STATUS_LABELS } from "./i18n.js";
import {
  attentionActionSpec, clampAttentionText, formatWorkerElapsed, overviewStatusSummary,
  overviewWorkerContent, systemAttentionKey, workerVisualState,
} from "./overview.js";
import { agentPaletteIndex, groupWorkersByThreads, node, senderDisplayName } from "./board.js";
import { detectFileCollisions, renderCollisionBanner } from "./swarm-collisions.js";

const bi = (zh, en, ...args) => (locale() === "en" ? en : zh).replace(/\{(\d+)\}/g, (_, i) => args[i] ?? "");

export function overviewProgress(roster, done = new Set(), view) {
  const workers = roster.filter(worker => !worker.killed && worker.state !== "killed"
    && worker.name !== "coordinator" && !["coordinator", "narrator", "monitor"].includes(worker.role));
  const active = [];
  for (const worker of workers) {
    const state = workerVisualState(worker);
    const complete = worker.is_done ?? (state === "finished" || worker.state === "finished" || worker.status === "finished"
      || (done.has(worker.name) && !["failed", "cancelled"].includes(state)));
    if (complete) done.add(worker.name);
    else {
      done.delete(worker.name);
      if (worker.is_active ?? ["working", "waiting_reply"].includes(state)) active.push(worker);
    }
  }
  const tasks = Array.isArray(view?.workstreams) ? view.workstreams.filter(task => task?.id || task?.title) : [];
  const total = tasks.length || workers.length;
  const completed = tasks.length ? tasks.filter(task => task.done === true || ["done", "finished", "completed"].includes(task.state ?? task.status)).length
    : workers.filter(worker => done.has(worker.name)).length;
  return { workers, active, total, completed };
}

function progressRing(completed, total) {
  const ring = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  ring.setAttribute("viewBox", "0 0 48 48");
  ring.setAttribute("class", "sw-task-ring");
  ring.setAttribute("role", "img");
  ring.setAttribute("aria-label", tr("已完成 {0}/{1}", completed, total));
  const percent = total ? Math.round(completed / total * 100) : 0;
  for (const kind of ["track", "progress"]) {
    const circle = document.createElementNS(ring.namespaceURI, "circle");
    circle.setAttribute("cx", "24");
    circle.setAttribute("cy", "24");
    circle.setAttribute("r", "20");
    circle.setAttribute("class", kind);
    if (kind === "progress") {
      circle.setAttribute("pathLength", "100");
      circle.setAttribute("stroke-dasharray", `${total ? completed / total * 100 : 0} 100`);
      circle.setAttribute("transform", "rotate(-90 24 24)");
    }
    ring.append(circle);
  }
  const text = document.createElementNS(ring.namespaceURI, "text");
  text.setAttribute("x", "24");
  text.setAttribute("y", "28");
  text.setAttribute("text-anchor", "middle");
  text.textContent = `${percent}%`;
  ring.append(text);
  return ring;
}

export function swarmOverview(ctx) {
  let progressPanel;

  function renderProgress({ active, completed, total }) {
    const summary = node("section", "", "sw-progress-summary");
    summary.dataset.swarm = ctx.selectedSwarmId;
    if (total) {
      const caption = node("div", "", "sw-progress-caption");
      caption.append(node("strong", tr("已完成 {0}/{1}", completed, total)), node("span", tr("运行中 {0}", active.length)));
      summary.append(progressRing(completed, total), caption);
    }
    const members = node("div", "", "sw-member-shortcuts");
    for (const member of ctx.overview.roster) {
      if (member.killed || member.state === "killed") continue;
      const button = node("button", "", "sw-bee-filter");
      button.type = "button";
      button.dataset.agent = member.name;
      button.title = bi("查看 @{0} 的消息", "Show posts by @{0}", member.name);
      button.setAttribute("aria-label", button.title);
      button.append(createBeeAvatar(member.name, member.state), node("span", member.name));
      button.onclick = () => ctx.showMemberPosts(member.name);
      members.append(button);
    }
    summary.append(members);
    if (active.length) {
      const runs = node("div", "", "sw-active-runs");
      for (const worker of active) {
        const { state, title, body } = overviewWorkerContent(worker);
        const card = node("button", "", "sw-active-run");
        card.type = "button";
        card.dataset.agent = worker.name;
        card.dataset.state = state;
        card.onclick = ctx.memberJump(worker) || (() => ctx.showMemberPosts(worker.name));
        const meta = [tr(WORKER_STATUS_LABELS[state] || "运行中"), worker.model, formatWorkerElapsed(worker.elapsed_sec)].filter(Boolean);
        card.append(node("strong", title || worker.name), node("span", meta.join(" · ")));
        if (body) card.append(node("span", body, "sw-run-detail"));
        card.title = ["@" + worker.name, body].filter(Boolean).join("\n");
        runs.append(card);
      }
      summary.append(runs);
    }
    return summary;
  }

  function worktreeKey(worker) {
    return worker?.run_id || worker?.worktree_path || "";
  }

  async function runAttentionAction(action, alert) {
    if (!action) return;
    if (action.id === "inspect" && action.runId) {
      ctx.navigate("live", { id: action.runId, focus: true });
      return;
    }
    if (action.id === "approve" && action.runId) {
      try {
        await ctx.transport.live("approve", { run_id: action.runId, decision: "approve_once" });
        ctx.showToast?.(bi("已批准任务 {0}", "Approved run {0}", action.actor || action.runId.slice(0, 8)));
        ctx.poller?.noteActivity?.();
        void ctx.refresh({ silent: true });
      } catch (error) {
        ctx.handleWriteError(error);
      }
      return;
    }
    if (action.id === "wake" && action.actor && ctx.selectedSwarmId) {
      try {
        await ctx.transport.swarm("post", {
          swarm_id: ctx.selectedSwarmId,
          channel: "main",
          text: `@${action.actor} [wake] Please report progress or continue.`,
        });
        ctx.showToast?.(bi("已唤醒 @{0}", "Woke @{0}", action.actor));
        ctx.poller?.noteActivity?.();
        void ctx.refresh({ silent: true });
      } catch (error) {
        ctx.handleWriteError(error);
      }
      return;
    }
    if (action.id === "reply") {
      if (alert?.kind === "waiting_gemini" && action.runId && ctx.boardReadOnly()) {
        ctx.navigate("live", { id: action.runId, focus: true });
        return;
      }
      if (action.actor && !ctx.boardReadOnly()) {
        ctx.setSubtab("board");
        ctx.insertMention(action.actor);
      } else if (action.runId) {
        ctx.navigate("live", { id: action.runId, focus: true });
      }
    }
  }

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
    const wtKey = worktreeKey(worker);
    if (worker.worktree_path && wtKey) {
      const state = ctx.worktreeState(wtKey);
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
      if (state.diff || state.diffLoading || state.diffError || state.confirm || state.confirmDiscard
        || state.applyResult || state.applyError || state.checkResult || state.conflictInfo) {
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
      progressPanel?.remove();
      delete container.dataset.key;
      shotsCard.hidden = true;
      return;
    }

    ctx.renderNarrator();
    const done = new Set([...ctx.overview.pinned, ...ctx.boardBySeq.values()]
      .filter(message => /(?:^|\s)\[done\](?:\s|$)/i.test(message.text || ""))
      .map(message => message.from_agent));
    for (const worker of ctx.overview.roster) ctx.markImplicitFinished(worker, done);
    const progress = overviewProgress(ctx.overview.roster, done, ctx.narratorLastGood ?? ctx.overview.view?.json ?? ctx.overview.view);
    const collisions = detectFileCollisions(ctx.overview.roster, ctx.worktreeStates);
    const overviewKey = JSON.stringify([locale(), ctx.selectedSwarmId, ctx.overview.roster, ctx.overview.swarm.threads,
      ctx.overview.screenshots, ctx.overview.system_attention, [...done], [...ctx.expandedOverviewHistory], [...ctx.dismissedAttention],
      [...ctx.expandedAttention], ctx.historyAttentionExpanded, collisions, progress.completed, progress.total,
      [...ctx.worktreeStates.entries()].map(([k, v]) => [k, v.diffLoading, v.diffError, v.diffExpanded, v.applying, v.checking,
        v.discarding, v.confirm, v.confirmDiscard, v.applyResult, v.applyError, v.checkResult, v.threeWay, v.exportBranch,
        v.commentFile, v.commentPosting, v.conflictInfo, v.diff?.files, v.selectedFiles ? [...v.selectedFiles] : null,
        v.expandedFiles ? [...v.expandedFiles] : null])]);
    if (container.dataset.key === overviewKey) return;
    container.dataset.key = overviewKey;
    renderAttention();

    const groups = groupWorkersByThreads(ctx.overview.swarm.threads, progress.workers);

    const cards = [];
    const collisionBanner = renderCollisionBanner(collisions, {
      onSelectWorker: (w) => {
        const target = ctx.overview.roster.find((member) => member.name === w.name);
        if (target?.run_id) ctx.navigate("live", { id: target.run_id, focus: true });
        else if (target?.name && !ctx.boardReadOnly()) {
          ctx.setSubtab("board");
          ctx.insertMention(target.name);
        }
      },
    });
    if (collisionBanner) cards.push(collisionBanner);
    const previous = progressPanel?.dataset.swarm === ctx.selectedSwarmId ? progressPanel : null;
    const focused = previous?.contains(document.activeElement) && document.activeElement;
    const shortcutsScroll = previous?.querySelector(".sw-member-shortcuts")?.scrollLeft || 0;
    const runsScroll = previous?.querySelector(".sw-active-runs")?.scrollLeft || 0;
    progressPanel?.remove();
    if (progress.total || ctx.overview.roster.some(member => !member.killed && member.state !== "killed")) {
      progressPanel = renderProgress(progress);
      ctx.$("swarm-narrator").before(progressPanel);
      progressPanel.querySelector(".sw-member-shortcuts").scrollLeft = shortcutsScroll;
      const runs = progressPanel.querySelector(".sw-active-runs");
      if (runs) runs.scrollLeft = runsScroll;
      if (focused) [...progressPanel.querySelectorAll("button")].find(button => button.className === focused.className
        && button.dataset.agent === focused.dataset.agent)?.focus({ preventScroll: true });
    }

    for (const group of groups) {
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
      cards.push(card);
    }
    container.replaceChildren(...cards);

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
    const labelForKind = (kind) => {
      if (kind === "waiting_approval") return bi("等待审批", "Awaiting approval");
      const known = { error: "错误", quota: "配额暂停", stuck: "工位无更新", stall: "协作停滞", waiting_gemini: "等待回复" };
      return tr(known[kind] || "需要关注");
    };
    const actionLabel = (spec) => {
      if (spec.id === "approve") return bi("批准", "Approve");
      if (spec.id === "reply") return tr("回复");
      if (spec.id === "inspect") return tr("查看实时流");
      if (spec.id === "wake") return bi("唤醒 @{0}", "Wake @{0}", spec.actor);
      return spec.id;
    };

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
      titleRow.append(node("strong", labelForKind(alert.kind)),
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

        const specs = attentionActionSpec(alert, worker, { boardReadOnly: ctx.boardReadOnly() });
        if (specs.length) {
          const actionsBar = node("div", "", "sw-alert-actions");
          for (const spec of specs) {
            const btn = node("button", actionLabel(spec), `${spec.tone === "primary" ? "btn-primary" : "btn-ghost"} sw-alert-action`);
            btn.type = "button";
            btn.dataset.attentionAction = spec.id;
            btn.onclick = (event) => {
              event.stopPropagation();
              btn.disabled = true;
              void runAttentionAction(spec, alert).finally(() => { btn.disabled = false; });
            };
            actionsBar.append(btn);
          }
          row.append(actionsBar);
        }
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
