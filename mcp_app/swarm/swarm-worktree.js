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

export function swarmWorktree(ctx) {
function worktreeState(runId) {
    let state = ctx.worktreeStates.get(runId);
    if (!state) {
      state = { diffLoading: false, diff: null, diffError: "", diffExpanded: false,
        applying: false, confirm: false, applyResult: "", applyError: "" };
      ctx.worktreeStates.set(runId, state);
    }
    return state;
  }

async function loadWorktreeDiff(worker) {
    const path = worktreeActionPath(worker.run_id, "diff").replace(/^\.\/api\//, "");
    if (!path) return;
    const state = worktreeState(worker.run_id), version = ctx.selectionVersion;
    state.diffLoading = true; state.diffError = "";
    ctx.renderOverview();
    try {
      const data = await ctx.transport.listActivity(path, {});
      if (version !== ctx.selectionVersion) return;
      state.diff = data; state.diffExpanded = true;
    } catch (error) {
      if (version === ctx.selectionVersion) state.diffError = errorText(error.message);
    } finally {
      if (version === ctx.selectionVersion) { state.diffLoading = false; ctx.renderOverview(); }
    }
  }

function worktreeApplyMessage(data = {}) {
    if (data.message) return String(data.message);
    if (data.applied === false && data.changed === false) return tr("无变更");
    if (data.applied) return tr("已应用");
    return tr("应用完成");
  }

async function applyWorktreeNow(worker) {
    const path = worktreeActionPath(worker.run_id, "apply").replace(/^\.\/api\//, "");
    if (!path) return;
    const state = worktreeState(worker.run_id), version = ctx.selectionVersion;
    state.applying = true; state.confirm = false; state.applyError = ""; state.applyResult = "";
    ctx.renderOverview();
    try {
      const data = await ctx.transport.listActivity(path, {}, { body: {} });
      if (version !== ctx.selectionVersion) return;
      state.applyResult = worktreeApplyMessage(data);
    } catch (error) {
      if (version === ctx.selectionVersion) state.applyError = tr("应用失败") + ": " + errorText(error.message);
    } finally {
      if (version === ctx.selectionVersion) { state.applying = false; ctx.renderOverview(); }
    }
  }

function renderWorktreePanel(worker, state) {
    const panel = node("div", "", "sw-worktree-panel");
    if (state.diffLoading) panel.append(node("span", tr("正在加载…"), "sw-worktree-status"));
    if (state.diffError) panel.append(node("span", state.diffError, "sw-worktree-error"));
    if (state.diff) {
      panel.append(node("strong", worktreeDiffStat(state.diff), "sw-worktree-stat"));
      const preview = boundedDiffPreview(state.diff.diff);
      if (preview.text) {
        const details = node("details", "", "sw-worktree-diff");
        details.open = state.diffExpanded;
        details.ontoggle = () => { state.diffExpanded = details.open; };
        details.append(node("summary", tr("Diff 预览")));
        const pre = node("pre", preview.text + (preview.truncated ? "\n…" : ""));
        details.append(pre);
        panel.append(details);
      }
    }
    if (state.confirm) {
      const confirm = node("div", "", "sw-worktree-confirm");
      confirm.append(node("span", tr("确认将 worktree 变更应用到源工作区？")));
      const yes = node("button", tr("确认应用"), "btn-danger swarm-action-btn");
      yes.type = "button"; yes.disabled = state.applying;
      yes.onclick = () => void applyWorktreeNow(worker);
      const no = node("button", tr("取消"), "btn-ghost swarm-action-btn");
      no.type = "button"; no.disabled = state.applying;
      no.onclick = () => { state.confirm = false; ctx.renderOverview(); };
      confirm.append(yes, no); panel.append(confirm);
    }
    if (state.applyResult) panel.append(node("span", state.applyResult, "sw-worktree-success"));
    if (state.applyError) panel.append(node("span", state.applyError, "sw-worktree-error"));
    return panel;
  }

  return { worktreeState, loadWorktreeDiff, worktreeApplyMessage, applyWorktreeNow, renderWorktreePanel };
}
