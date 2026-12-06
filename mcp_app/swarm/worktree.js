import { tr } from './i18n.js';

export function worktreeActionPath(runId, action) {
  if (!/^[a-f0-9]{32}$/.test(String(runId || "")) || !["diff", "apply"].includes(action)) return "";
  return `./api/runs/${encodeURIComponent(runId)}/worktree-${action}`;
}

export function boundedDiffPreview(value, limit = 16000) {
  const text = String(value || "");
  if (text.length <= limit) return { text, truncated: false };
  const clipped = text.slice(0, limit + 1);
  const boundary = clipped.lastIndexOf("\n");
  return { text: text.slice(0, boundary > limit * 0.7 ? boundary : limit), truncated: true };
}

export function worktreeDiffStat(data = {}) {
  if (typeof data.stat === "string" && data.stat.trim()) return data.stat.trim();
  const files = Array.isArray(data.files) ? data.files : Array.isArray(data.changed_files) ? data.changed_files : null;
  const count = files?.length || Number(data.changed_file_count) || Number(data.file_count);
  if (count > 0) return tr("{0} 个文件", count);
  if (Array.isArray(data.untracked_files) && data.untracked_files.length) return tr("{0} 个未跟踪文件", data.untracked_files.length);
  return data.diff ? tr("Diff 预览") : tr("无变更");
}
