import { errorText, locale } from "../../magpie_plugin/ui/i18n.js";
import { tr } from "./i18n.js";
import {
  buildWorktreeApplyPayload, extractConflictFiles, formatInlineSteerComment,
  parseUnifiedFileDiffs, worktreeActionPath, worktreeDiffStat,
} from "./worktree.js";
import { node } from "./board.js";
import { detectFileCollisions, renderCollisionBanner } from "./swarm-collisions.js";

const bi = (zh, en, ...args) => (locale() === "en" ? en : zh).replace(/\{(\d+)\}/g, (_, i) => args[i] ?? "");

const STATUS_BADGES = {
  added: "A",
  untracked: "?",
  deleted: "D",
  renamed: "R",
  modified: "M",
};

export function swarmWorktree(ctx) {
  function wtKey(worker) {
    return worker?.run_id || worker?.worktree_path || "";
  }

  function worktreeState(key) {
    let state = ctx.worktreeStates.get(key);
    if (!state) {
      state = {
        diffLoading: false,
        diff: null,
        diffError: "",
        diffExpanded: false,
        selectedFiles: null,
        expandedFiles: new Set(),
        threeWay: false,
        exportBranch: "",
        checking: false,
        checkResult: "",
        applying: false,
        confirm: false,
        applyResult: "",
        applyError: "",
        conflictInfo: null,
        discarding: false,
        confirmDiscard: false,
        commentFile: null,
        commentDraft: "",
        commentPosting: false,
      };
      ctx.worktreeStates.set(key, state);
    }
    return state;
  }

  async function requestWorktreeApi(worker, action, { query = {}, body } = {}) {
    const hasPath = Boolean(worker?.worktree_path);
    const legacyPath = worktreeActionPath(worker?.run_id, action).replace(/^\.\/api\//, "");
    if (hasPath) {
      try {
        if (action === "diff") {
          return await ctx.transport.listActivity("worktree/diff", {
            worktree_path: worker.worktree_path,
            ...(worker.run_id ? { run_id: worker.run_id } : {}),
            ...query,
          });
        }
        return await ctx.transport.listActivity(`worktree/${action}`, {}, {
          body: {
            worktree_path: worker.worktree_path,
            ...(worker.run_id ? { run_id: worker.run_id } : {}),
            ...(body || {}),
          },
        });
      } catch (error) {
        if ((error?.status === 404 || error?.status === 405) && legacyPath) {
          return action === "diff"
            ? ctx.transport.listActivity(legacyPath, query)
            : ctx.transport.listActivity(legacyPath, {}, { body: body || {} });
        }
        throw error;
      }
    }
    if (!legacyPath) throw new Error("Worktree target unavailable");
    return action === "diff"
      ? ctx.transport.listActivity(legacyPath, query)
      : ctx.transport.listActivity(legacyPath, {}, { body: body || {} });
  }

  async function loadWorktreeDiff(worker) {
    const key = wtKey(worker);
    if (!key) return;
    const state = worktreeState(key), version = ctx.selectionVersion;
    state.diffLoading = true; state.diffError = ""; state.conflictInfo = null;
    ctx.renderOverview();
    try {
      const data = await requestWorktreeApi(worker, "diff");
      if (version !== ctx.selectionVersion) return;
      state.diff = data;
      state.diffExpanded = true;
      const entries = parseUnifiedFileDiffs(data);
      state.selectedFiles = new Set(entries.map((entry) => entry.path));
      if (entries.length <= 3) {
        for (const entry of entries) state.expandedFiles.add(entry.path);
      }
    } catch (error) {
      if (version === ctx.selectionVersion) state.diffError = errorText(error.message);
    } finally {
      if (version === ctx.selectionVersion) { state.diffLoading = false; ctx.renderOverview(); }
    }
  }

  function worktreeApplyMessage(data = {}) {
    if (data.message) return String(data.message);
    if (data.branch) return bi("已导出分支 {0}", "Exported branch {0}", data.branch);
    if (data.applied === false && data.changed === false) return tr("无变更");
    if (data.applied) return tr("已应用");
    return tr("应用完成");
  }

  function currentApplyPayload(worker, state, { check = false } = {}) {
    const entries = state.diff ? parseUnifiedFileDiffs(state.diff) : [];
    const allFiles = entries.map((e) => e.path);
    const selectedFiles = state.selectedFiles ? [...state.selectedFiles] : null;
    return buildWorktreeApplyPayload({
      worktreePath: worker.worktree_path || "",
      check,
      selectedFiles,
      allFiles,
      threeWay: state.threeWay,
      exportBranch: check ? "" : state.exportBranch,
    });
  }

  async function checkWorktreeNow(worker) {
    const key = wtKey(worker);
    if (!key) return;
    const state = worktreeState(key), version = ctx.selectionVersion;
    state.checking = true; state.applyError = ""; state.checkResult = ""; state.conflictInfo = null;
    ctx.renderOverview();
    try {
      const payload = currentApplyPayload(worker, state, { check: true });
      const data = await requestWorktreeApi(worker, "apply", { body: payload });
      if (version !== ctx.selectionVersion) return;
      state.checkResult = data.message || bi("预检通过，可安全应用", "Dry-run passed — ready to apply");
    } catch (error) {
      if (version === ctx.selectionVersion) {
        state.conflictInfo = extractConflictFiles(error);
        state.applyError = bi("预检失败", "Dry-run failed") + ": " + errorText(error.message);
      }
    } finally {
      if (version === ctx.selectionVersion) { state.checking = false; ctx.renderOverview(); }
    }
  }

  async function applyWorktreeNow(worker) {
    const key = wtKey(worker);
    if (!key) return;
    const state = worktreeState(key), version = ctx.selectionVersion;
    state.applying = true; state.confirm = false; state.applyError = ""; state.applyResult = ""; state.conflictInfo = null;
    ctx.renderOverview();
    try {
      const payload = currentApplyPayload(worker, state, { check: false });
      const data = await requestWorktreeApi(worker, "apply", { body: payload });
      if (version !== ctx.selectionVersion) return;
      state.applyResult = worktreeApplyMessage(data);
      ctx.showToast?.(state.applyResult);
    } catch (error) {
      if (version === ctx.selectionVersion) {
        state.conflictInfo = extractConflictFiles(error);
        state.applyError = tr("应用失败") + ": " + errorText(error.message);
      }
    } finally {
      if (version === ctx.selectionVersion) { state.applying = false; ctx.renderOverview(); }
    }
  }

  async function discardWorktreeNow(worker) {
    const key = wtKey(worker);
    if (!key) return;
    const state = worktreeState(key), version = ctx.selectionVersion;
    state.discarding = true; state.confirmDiscard = false; state.applyError = ""; state.applyResult = "";
    ctx.renderOverview();
    try {
      await requestWorktreeApi(worker, "discard", { body: { force: false } });
      if (version !== ctx.selectionVersion) return;
      state.diff = null;
      state.selectedFiles = null;
      state.conflictInfo = null;
      state.applyResult = bi("已丢弃 worktree", "Worktree discarded");
      ctx.showToast?.(state.applyResult);
      void ctx.refresh({ silent: true });
    } catch (error) {
      if (version === ctx.selectionVersion) {
        state.applyError = bi("丢弃失败", "Discard failed") + ": " + errorText(error.message);
      }
    } finally {
      if (version === ctx.selectionVersion) { state.discarding = false; ctx.renderOverview(); }
    }
  }

  async function postInlineComment(worker, filePath, comment) {
    const key = wtKey(worker);
    if (!key || !ctx.selectedSwarmId || ctx.boardReadOnly()) return;
    const text = formatInlineSteerComment({ workerName: worker.name, filePath, comment });
    if (!text) return;
    const state = worktreeState(key), version = ctx.selectionVersion;
    state.commentPosting = true;
    ctx.renderOverview();
    try {
      await ctx.transport.swarm("post", { swarm_id: ctx.selectedSwarmId, channel: "main", text });
      if (version !== ctx.selectionVersion) return;
      state.commentFile = null;
      state.commentDraft = "";
      ctx.showToast?.(bi("已向 @{0} 发送评审意见", "Posted review request to @{0}", worker.name));
      ctx.poller?.noteActivity?.();
      void ctx.refresh({ silent: true });
    } catch (error) {
      if (version === ctx.selectionVersion) ctx.handleWriteError(error);
    } finally {
      if (version === ctx.selectionVersion) { state.commentPosting = false; ctx.renderOverview(); }
    }
  }

  function renderWorktreePanel(worker, state) {
    const panel = node("div", "", "sw-worktree-panel");
    const readOnly = Boolean(ctx.opaqueWriteBlocked);
    const busy = state.applying || state.checking || state.discarding;

    if (state.diffLoading) panel.append(node("span", tr("加载中…"), "sw-worktree-status"));
    if (state.diffError) panel.append(node("span", state.diffError, "sw-worktree-error"));

    const allCollisions = detectFileCollisions(ctx.overview?.roster || [], ctx.worktreeStates);
    const workerCollisions = allCollisions.filter((c) => c.workers.some((w) => w.name === worker.name));
    if (workerCollisions.length) {
      const colBanner = renderCollisionBanner(workerCollisions, {
        title: bi("与其他工位存在重叠文件", "Overlaps with other workers"),
      });
      if (colBanner) panel.append(colBanner);
    }
    const collidingPaths = new Set(workerCollisions.map((c) => c.path));

    if (state.diff) {
      const entries = parseUnifiedFileDiffs(state.diff);
      if (!state.selectedFiles) state.selectedFiles = new Set(entries.map((e) => e.path));
      const selectedCount = entries.filter((e) => state.selectedFiles.has(e.path)).length;

      const statRow = node("div", "", "sw-wt-toolbar");
      statRow.append(node("strong", worktreeDiffStat(state.diff), "sw-worktree-stat"));

      if (entries.length > 1) {
        const selectAllBtn = node("button",
          selectedCount === entries.length ? bi("全不选", "Select none") : bi("全选", "Select all"),
          "btn-ghost swarm-action-btn");
        selectAllBtn.type = "button";
        selectAllBtn.onclick = () => {
          state.selectedFiles = selectedCount === entries.length
            ? new Set()
            : new Set(entries.map((e) => e.path));
          ctx.renderOverview();
        };
        statRow.append(selectAllBtn);
      }

      const dryRunBtn = node("button", state.checking ? "…" : bi("预检", "Dry-run"), "btn-ghost swarm-action-btn");
      dryRunBtn.type = "button";
      dryRunBtn.dataset.worktreeAction = "check";
      dryRunBtn.disabled = readOnly || busy || (entries.length > 0 && selectedCount === 0);
      dryRunBtn.onclick = () => void checkWorktreeNow(worker);
      statRow.append(dryRunBtn);

      const threeWayLabel = node("label", "", "sw-wt-check-label");
      const threeWayBox = node("input");
      threeWayBox.type = "checkbox";
      threeWayBox.checked = Boolean(state.threeWay);
      threeWayBox.onchange = () => { state.threeWay = threeWayBox.checked; ctx.renderOverview(); };
      threeWayLabel.append(threeWayBox, node("span", "--3way"));
      statRow.append(threeWayLabel);

      const branchInput = node("input", "", "sw-wt-branch-input mono");
      branchInput.type = "text";
      branchInput.value = state.exportBranch || "";
      branchInput.placeholder = bi("导出分支（可选）", "Export branch (opt)");
      branchInput.setAttribute("aria-label", bi("导出分支名", "Export branch name"));
      branchInput.oninput = () => { state.exportBranch = branchInput.value; };
      statRow.append(branchInput);

      const applyBtn = node("button",
        state.exportBranch?.trim()
          ? bi("导出分支", "Export Branch")
          : selectedCount < entries.length && entries.length > 0
            ? bi("应用所选 ({0}/{1})", "Apply ({0}/{1})", selectedCount, entries.length)
            : bi("应用变更", "Apply"),
        "btn-primary swarm-action-btn");
      applyBtn.type = "button";
      applyBtn.disabled = readOnly || busy || (entries.length > 0 && selectedCount === 0);
      applyBtn.onclick = () => { state.confirm = true; ctx.renderOverview(); };
      statRow.append(applyBtn);

      const discardBtn = node("button", bi("丢弃 Worktree", "Discard"), "btn-danger swarm-action-btn");
      discardBtn.type = "button";
      discardBtn.dataset.worktreeAction = "discard";
      discardBtn.disabled = readOnly || busy;
      discardBtn.onclick = () => { state.confirmDiscard = true; ctx.renderOverview(); };
      statRow.append(discardBtn);

      panel.append(statRow);

      if (state.conflictInfo) {
        const banner = node("div", "", "sw-wt-conflict-banner");
        banner.setAttribute("role", "alert");
        banner.append(node("strong", bi("409 冲突：目标工作区存在未提交冲突文件", "409 Conflict: overlapping uncommitted changes")));
        if (state.conflictInfo.conflictingFiles.length) {
          const chips = node("div", "", "sw-wt-conflict-files");
          for (const file of state.conflictInfo.conflictingFiles) {
            chips.append(node("code", file, "sw-wt-conflict-chip mono"));
          }
          banner.append(chips);
        }
        const actions = node("div", "", "sw-tool-row");
        if (state.conflictInfo.conflictingFiles.length && state.selectedFiles) {
          const excludeBtn = node("button", bi("排除冲突文件", "Exclude conflicting files"), "btn-ghost swarm-action-btn");
          excludeBtn.type = "button";
          excludeBtn.onclick = () => {
            for (const f of state.conflictInfo.conflictingFiles) state.selectedFiles.delete(f);
            state.conflictInfo = null;
            state.applyError = "";
            ctx.renderOverview();
          };
          actions.append(excludeBtn);
        }
        if (!state.threeWay) {
          const try3Way = node("button", bi("开启 --3way 重试", "Enable --3way"), "btn-ghost swarm-action-btn");
          try3Way.type = "button";
          try3Way.onclick = () => {
            state.threeWay = true;
            state.conflictInfo = null;
            state.applyError = "";
            ctx.renderOverview();
          };
          actions.append(try3Way);
        }
        if (actions.childNodes.length) banner.append(actions);
        panel.append(banner);
      }

      if (entries.length) {
        const list = node("div", "", "sw-wt-file-list");
        for (const entry of entries) {
          const details = node("details", "", "sw-wt-file");
          details.open = state.expandedFiles.has(entry.path);
          details.ontoggle = () => {
            if (details.open) state.expandedFiles.add(entry.path);
            else state.expandedFiles.delete(entry.path);
          };
          const summary = node("summary", "", "sw-wt-file-head");
          const check = node("input");
          check.type = "checkbox";
          check.checked = state.selectedFiles.has(entry.path);
          check.setAttribute("aria-label", entry.path);
          check.onclick = (event) => event.stopPropagation();
          check.onchange = () => {
            if (check.checked) state.selectedFiles.add(entry.path);
            else state.selectedFiles.delete(entry.path);
            ctx.renderOverview();
          };
          const badge = node("span", STATUS_BADGES[entry.status] || "M", "sw-wt-status-badge mono");
          badge.dataset.status = entry.status;
          const pathEl = node("span", entry.old_path ? `${entry.old_path} → ${entry.path}` : entry.path, "sw-wt-file-path mono");
          summary.append(check, badge, pathEl);
          if (entry.added > 0) summary.append(node("span", `+${entry.added}`, "sw-wt-add mono"));
          if (entry.removed > 0) summary.append(node("span", `-${entry.removed}`, "sw-wt-del mono"));
          if (collidingPaths.has(entry.path)) {
            const colPill = node("span", bi("重叠", "Overlap"), "sw-wt-conflict-chip");
            summary.append(colPill);
          }
          if (!ctx.boardReadOnly() && ctx.selectedSwarmId) {
            const commentBtn = node("button", bi("评审", "Comment"), "btn-ghost swarm-action-btn");
            commentBtn.type = "button";
            commentBtn.dataset.worktreeAction = "comment";
            commentBtn.onclick = (event) => {
              event.preventDefault();
              event.stopPropagation();
              state.commentFile = state.commentFile === entry.path ? null : entry.path;
              state.expandedFiles.add(entry.path);
              ctx.renderOverview();
            };
            summary.append(commentBtn);
          }
          details.append(summary);

          if (state.commentFile === entry.path) {
            const box = node("div", "", "sw-wt-comment-box");
            const input = node("input", "", "sw-wt-comment-input");
            input.type = "text";
            input.value = state.commentDraft || "";
            input.placeholder = bi("向 @{0} 发送针对 {1} 的修改要求…", "Ask @{0} to fix {1}…", worker.name, entry.path);
            input.setAttribute("aria-label", input.placeholder);
            input.oninput = () => { state.commentDraft = input.value; };
            input.onkeydown = (event) => {
              if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                if (input.value.trim()) void postInlineComment(worker, entry.path, input.value);
              }
            };
            const send = node("button", bi("发给 @{0}", "Post @{0}", worker.name), "btn-primary swarm-action-btn");
            send.type = "button";
            send.disabled = state.commentPosting;
            send.onclick = () => { if (input.value.trim()) void postInlineComment(worker, entry.path, input.value); };
            const cancel = node("button", tr("取消"), "btn-ghost swarm-action-btn");
            cancel.type = "button";
            cancel.onclick = () => { state.commentFile = null; state.commentDraft = ""; ctx.renderOverview(); };
            box.append(input, send, cancel);
            details.append(box);
          }

          if (entry.binary) {
            details.append(node("div", bi("二进制文件变更", "Binary file changed"), "sw-wt-diff"));
          } else if (entry.lines.length) {
            const diffEl = node("div", "", "sw-wt-diff");
            for (const line of entry.lines) {
              diffEl.append(node("span", line.text || " ", `sw-wt-line diff-${line.type}`));
            }
            if (entry.truncated) {
              diffEl.append(node("span", bi("… 差异已截断", "… diff truncated"), "sw-wt-line diff-meta"));
            }
            details.append(diffEl);
          } else if (entry.status === "untracked") {
            details.append(node("div", bi("未跟踪新文件（尚未包含 patch 内容）", "Untracked file"), "sw-wt-diff"));
          }
          list.append(details);
        }
        panel.append(list);
      }
    }

    if (state.confirm) {
      const confirm = node("div", "", "sw-worktree-confirm");
      confirm.append(node("span", state.exportBranch?.trim()
        ? bi("确认导出到分支 {0}？", "Export worktree changes to branch {0}?", state.exportBranch.trim())
        : tr("确认将 worktree 变更应用到源工作区？")));
      const yes = node("button", tr("确认应用"), "btn-danger swarm-action-btn");
      yes.type = "button"; yes.disabled = state.applying;
      yes.onclick = () => void applyWorktreeNow(worker);
      const no = node("button", tr("取消"), "btn-ghost swarm-action-btn");
      no.type = "button"; no.disabled = state.applying;
      no.onclick = () => { state.confirm = false; ctx.renderOverview(); };
      confirm.append(yes, no); panel.append(confirm);
    }

    if (state.confirmDiscard) {
      const confirm = node("div", "", "sw-worktree-confirm");
      confirm.append(node("span", bi("确认永久丢弃此 worktree 及未应用变更？", "Permanently discard this worktree and its unapplied changes?")));
      const yes = node("button", bi("确认丢弃", "Confirm discard"), "btn-danger swarm-action-btn");
      yes.type = "button"; yes.disabled = state.discarding;
      yes.onclick = () => void discardWorktreeNow(worker);
      const no = node("button", tr("取消"), "btn-ghost swarm-action-btn");
      no.type = "button"; no.disabled = state.discarding;
      no.onclick = () => { state.confirmDiscard = false; ctx.renderOverview(); };
      confirm.append(yes, no); panel.append(confirm);
    }

    if (state.checkResult) panel.append(node("span", state.checkResult, "sw-worktree-status"));
    if (state.applyResult) panel.append(node("span", state.applyResult, "sw-worktree-success"));
    if (state.applyError) panel.append(node("span", state.applyError, "sw-worktree-error"));
    return panel;
  }

  return {
    worktreeState, loadWorktreeDiff, worktreeApplyMessage, checkWorktreeNow,
    applyWorktreeNow, discardWorktreeNow, postInlineComment, renderWorktreePanel,
  };
}
