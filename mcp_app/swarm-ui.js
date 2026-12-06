import { mountSwarm as mountSwarmImpl } from './swarm/swarm-controller.js';
import { buildNarratorSrcdoc, frameDataUrl } from "./narrator-bootstrap.js";
import { isImplicitFinishedWorker, partitionOverviewWorkers, splitSystemAttention } from './swarm/overview.js';

export {
  clampAttentionText, compareOverviewWorkers, formatWorkerElapsed, isImplicitFinishedWorker,
  isOverviewWorkerActive, overviewStatusSummary, overviewWorkerContent, overviewWorkerTimestamp,
  partitionOverviewWorkers, splitSystemAttention, systemAttentionKey, workerVisualState,
} from './swarm/overview.js';
export { boundedDiffPreview, worktreeActionPath, worktreeDiffStat } from './swarm/worktree.js';
export { compactSwarmView, groupWorkersByThreads, tokenizeBoardText } from './swarm/board.js';

const OVERVIEW_HISTORY_CLASS = "sw-overview-history";

function markImplicitFinished(worker, done) {
  if (isImplicitFinishedWorker(worker)) done.add(worker.name);
}

function overviewSections(group) {
  return partitionOverviewWorkers(group.workers);
}

function overviewAttention(overview, dismissed) {
  return splitSystemAttention(overview.system_attention || [], dismissed);
}

function markWorktreeDiff(diff) {
  diff.dataset.worktreeAction = "diff";
}

function markWorktreeApply(apply) {
  apply.dataset.worktreeAction = "apply";
}

export function mountSwarm(options) {
  return mountSwarmImpl(options, {
    buildNarratorSrcdoc,
    frameDataUrl,
    markImplicitFinished,
    overviewSections,
    overviewAttention,
    OVERVIEW_HISTORY_CLASS,
    markWorktreeDiff,
    markWorktreeApply,
  });
}
