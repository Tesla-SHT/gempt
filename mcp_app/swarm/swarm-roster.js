import { formatRootRunTotals, orderRunFamily } from "../../magpie_plugin/ui/app.js";
import { memberGroups } from "../swarm-view-state.js";
import { createBeeAvatar } from "../swarm-visuals.js";
import { errorText, locale } from "../../magpie_plugin/ui/i18n.js";
import { bindFormSubmit } from "../../magpie_plugin/ui/form.js";
import { tr, WORKER_STATUS_LABELS } from "./i18n.js";
import { agentPaletteIndex, node } from "./board.js";

const bi = (zh, en, ...args) => (locale() === "en" ? en : zh).replace(/\{(\d+)\}/g, (_, i) => args[i] ?? "");
const CUSTOM_MODEL_SENTINEL = "__custom__";

export function normalizeModelCatalog(payload) {
  const raw = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.magpie?.models)
          ? payload.magpie.models
          : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim() : String(item?.id || item?.name || "").trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function swarmRoster(ctx) {
  async function loadAvailableModels() {
    if (ctx.modelsLoaded || ctx.modelsLoading) return ctx.availableModels || [];
    ctx.modelsLoading = true;
    try {
      let models = [];
      try {
        const res = await ctx.transport.listActivity?.("models", {});
        models = normalizeModelCatalog(res);
      } catch {
        /* Fallback to overview/state Magpie catalog when /api/models is unavailable. */
      }
      if (!models.length && typeof ctx.transport.getSummary === "function") {
        try {
          models = normalizeModelCatalog(await ctx.transport.getSummary());
        } catch { /* ignore */ }
      }
      if (!models.length && typeof ctx.transport.getState === "function") {
        try {
          models = normalizeModelCatalog(await ctx.transport.getState());
        } catch { /* ignore */ }
      }
      ctx.availableModels = models;
      ctx.modelsLoaded = true;
      if (ctx.subtab === "members") renderMembers();
      return models;
    } finally {
      ctx.modelsLoading = false;
    }
  }

  function ensureModelsDatalist(models) {
    let list = ctx.$("swarm-models-datalist");
    if (!list) {
      list = document.createElement("datalist");
      list.id = "swarm-models-datalist";
      ctx.panel?.append(list);
    }
    const key = JSON.stringify(models);
    if (list.dataset.key !== key) {
      list.dataset.key = key;
      list.replaceChildren(...models.map((m) => new Option(m, m)));
    }
    return list;
  }

  function buildModelPicker({ currentModel = "", allowAuto = false, disabled = false } = {}) {
    const catalog = [...new Set([...(ctx.availableModels || []), ...(currentModel ? [currentModel] : [])])];
    ensureModelsDatalist(catalog);
    const wrap = node("span", "", "sw-tool-row");
    const select = node("select", "", "sw-model-select");
    select.setAttribute("aria-label", tr("模型名称"));
    select.disabled = disabled;

    if (allowAuto) select.append(new Option(bi("默认模型", "Auto / default"), ""));
    for (const model of catalog) select.append(new Option(model, model));
    select.append(new Option(bi("自定义模型…", "Custom model…"), CUSTOM_MODEL_SENTINEL));

    const custom = node("input", "", "sw-model-custom");
    custom.type = "text";
    custom.setAttribute("list", "swarm-models-datalist");
    custom.placeholder = tr("模型名称");
    custom.setAttribute("aria-label", tr("模型名称"));
    custom.disabled = disabled;

    if (currentModel && catalog.includes(currentModel)) {
      select.value = currentModel;
      custom.hidden = true;
    } else if (!allowAuto && !catalog.length) {
      select.value = CUSTOM_MODEL_SENTINEL;
      custom.hidden = false;
    } else {
      select.value = allowAuto ? "" : (catalog[0] || CUSTOM_MODEL_SENTINEL);
      custom.hidden = select.value !== CUSTOM_MODEL_SENTINEL;
    }

    select.onchange = () => {
      const isCustom = select.value === CUSTOM_MODEL_SENTINEL;
      custom.hidden = !isCustom;
      if (isCustom) custom.focus();
    };
    wrap.append(select, custom);
    return {
      el: wrap,
      value: () => (select.value === CUSTOM_MODEL_SENTINEL ? custom.value.trim() : select.value.trim()),
      reset: () => {
        select.value = allowAuto ? "" : (catalog[0] || CUSTOM_MODEL_SENTINEL);
        custom.value = "";
        custom.hidden = select.value !== CUSTOM_MODEL_SENTINEL;
      },
    };
  }

  function renderAddWorkerCard() {
    if (ctx.boardReadOnly() || !ctx.selectedSwarmId) return null;
    const panel = node("details", "", "sw-add-worker-panel");
    panel.open = Boolean(ctx.addWorkerOpen);
    panel.ontoggle = () => {
      ctx.addWorkerOpen = panel.open;
      if (panel.open && !ctx.modelsLoaded) void loadAvailableModels();
    };
    panel.append(node("summary", bi("+ 添加工位", "+ Add Worker")));

    const form = node("form", "", "sw-add-worker-form");
    const grid = node("div", "", "sw-add-worker-grid");

    const nameField = node("label", bi("工位名称", "Name"));
    const nameInput = node("input");
    nameInput.type = "text";
    nameInput.required = true;
    nameInput.maxLength = 24;
    nameInput.pattern = "[a-z0-9][a-z0-9_-]{0,23}";
    nameInput.placeholder = "worker-name";
    nameField.append(nameInput);

    const roleField = node("label", bi("角色", "Role"));
    const roleSelect = node("select");
    for (const role of ["worker", "scout", "verifier", "integrator", "narrator", "monitor"]) {
      roleSelect.append(new Option(role, role));
    }
    roleField.append(roleSelect);

    const wsField = node("label", bi("工作区模式", "Workspace"));
    const wsSelect = node("select");
    for (const [val, label] of [["inherit", "inherit"], ["share", "share (worktree)"], ["branch", "branch"]]) {
      wsSelect.append(new Option(label, val));
    }
    wsField.append(wsSelect);

    const modelField = node("label", tr("模型"));
    const modelPicker = buildModelPicker({ allowAuto: true, disabled: Boolean(ctx.addingWorker) });
    modelField.append(modelPicker.el);

    grid.append(nameField, roleField, wsField, modelField);

    const briefField = node("label", bi("任务说明", "Brief"));
    const briefInput = node("textarea");
    briefInput.rows = 2;
    briefInput.required = true;
    briefInput.placeholder = bi("说明该工位负责的文件范围与完成标准…", "Describe what this worker owns and what done looks like…");
    briefField.append(briefInput);

    const row = node("div", "", "sw-tool-row");
    const submit = node("button", ctx.addingWorker ? tr("发送中…") : bi("创建工位", "Add Worker"), "btn-primary swarm-action-btn");
    submit.type = "submit";
    submit.disabled = Boolean(ctx.addingWorker);
    row.append(submit);

    form.append(grid, briefField, row);
    bindFormSubmit(form, submit, async () => {
      const name = nameInput.value.trim();
      const brief = briefInput.value.trim();
      if (!name || !brief || ctx.addingWorker || !ctx.selectedSwarmId) return;
      const model = modelPicker.value();
      const payload = {
        swarm_id: ctx.selectedSwarmId,
        name,
        brief,
        role: roleSelect.value || "worker",
        workspace: wsSelect.value || "inherit",
        ...(model ? { model } : {}),
      };
      ctx.addingWorker = true;
      submit.disabled = true;
      try {
        await ctx.transport.swarm("add", payload);
        form.reset();
        modelPicker.reset();
        ctx.addWorkerOpen = false;
        panel.open = false;
        ctx.showToast?.(bi("已添加工位 @{0}", "Added worker @{0}", name));
        ctx.poller?.noteActivity?.();
        await ctx.refresh({ silent: true });
      } catch (error) {
        ctx.handleWriteError(error);
      } finally {
        ctx.addingWorker = false;
        submit.disabled = false;
        renderMembers();
      }
    });

    panel.append(form);
    return panel;
  }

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
    const state = worker.telemetry?.state === "waiting_gemini" || worker.telemetry?.state === "waiting_approval"
      ? "waiting_reply" : worker.state;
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
      li.onclick = event => { if (!event.target.closest("button,summary,a,input,select,textarea")) jump(); };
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
      const picker = buildModelPicker({ currentModel: worker.model || "", allowAuto: false, disabled: Boolean(ctx.busyWorkerAction) });
      const submit = node("button", tr("切换模型"), "btn-ghost");
      submit.disabled = Boolean(ctx.busyWorkerAction);
      form.append(picker.el, submit);
      form.onclick = event => event.stopPropagation();
      bindFormSubmit(form, submit, () => {
        const chosen = picker.value();
        if (chosen) void runWorkerAction("model", worker.name, { model: chosen });
      });
      const menu = node("details");
      menu.ontoggle = () => { if (menu.open && !ctx.modelsLoaded) void loadAvailableModels(); };
      menu.append(node("summary", tr("模型")), form);
      actions.append(menu);
    }
    li.append(main, actions);
    return li;
  }

  function renderMembers() {
    if (!ctx.modelsLoaded && !ctx.modelsLoading) void loadAvailableModels();
    const root = ctx.$("swarm-members");
    const visible = ctx.overview.roster.filter((worker) => ctx.showKilled || worker.state !== "killed");
    const children = new Set(visible.filter((worker) => worker.parent_run_id).map((worker) => worker.run_id));
    const roots = new Set(visible.filter((worker) => !worker.parent_run_id).map((worker) => worker.run_id));
    const nested = visible.filter((worker) => children.has(worker.run_id) && roots.has(worker.parent_run_id));
    const grouped = memberGroups(ctx.overview.roster.filter((worker) => !nested.includes(worker)));
    const hasKilled = ctx.overview.roster.some((worker) => worker.killed || worker.state === "killed");
    const toggle = ctx.$("swarm-show-killed");
    toggle.parentElement.hidden = !hasKilled;
    const key = JSON.stringify([locale(), grouped, nested, ctx.overview.self, ctx.showKilled, ctx.pendingConfirm,
      ctx.busyWorkerAction, ctx.opaqueWriteBlocked, ctx.availableModels || [], Boolean(ctx.addWorkerOpen), Boolean(ctx.addingWorker)]);
    if (root.dataset.key === key) return;
    if (!ctx.busyWorkerAction && !ctx.addingWorker && root.contains(document.activeElement)
      && document.activeElement.matches?.("input, textarea, select")
      && document.activeElement.closest(".sw-model-form, .sw-add-worker-panel")) return;
    root.dataset.key = key;
    const nodes = [];
    const addCard = renderAddWorkerCard();
    if (addCard) nodes.push(addCard);
    for (const [state, rows] of Object.entries(grouped)) {
      if (!rows.length || (state === "killed" && !ctx.showKilled)) continue;
      const section = node("section", "", "sw-member-group");
      section.dataset.state = state;
      const names = { active: "运行中", waiting: "待命", killed: "已终止" };
      section.append(node("h2", tr(names[state]) + " · " + rows.length));
      const list = node("ul", "", "swarm-worker-list");
      const rowIds = new Set(rows.map((worker) => worker.run_id));
      list.append(...orderRunFamily([...rows, ...nested.filter((worker) => rowIds.has(worker.parent_run_id))]).map(renderWorkerRow));
      section.append(list);
      nodes.push(section);
    }
    root.replaceChildren(...nodes);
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
      ctx.poller?.noteActivity?.();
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

  return { loadAvailableModels, renderWorkerRow, renderMembers, runWorkerAction, submitTitle };
}
