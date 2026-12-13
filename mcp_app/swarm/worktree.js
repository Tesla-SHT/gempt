import { tr } from './i18n.js';

export function worktreeActionPath(runId, action) {
  if (!/^[a-f0-9]{32}$/.test(String(runId || "")) || !["diff", "apply", "discard"].includes(action)) return "";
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
  const count = files?.length || Number(data.summary?.files_changed) || Number(data.changed_file_count) || Number(data.file_count);
  if (count > 0) {
    const added = Number(data.summary?.added || 0);
    const removed = Number(data.summary?.removed || 0);
    const delta = (added || removed) ? ` (+${added} / -${removed})` : "";
    return tr("{0} 个文件", count) + delta;
  }
  if (Array.isArray(data.untracked_files) && data.untracked_files.length) return tr("{0} 个未跟踪文件", data.untracked_files.length);
  return data.diff ? tr("Diff 预览") : tr("无变更");
}

function unquoteGitPath(raw) {
  if (!raw || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
}

function parseDiffHeaderPaths(headerLine) {
  const quoted = /^diff --git ("(?:[^"\\]|\\.)+") ("(?:[^"\\]|\\.)+")$/.exec(headerLine);
  if (quoted) {
    return {
      oldPath: unquoteGitPath(quoted[1]).replace(/^a\//, ""),
      newPath: unquoteGitPath(quoted[2]).replace(/^b\//, ""),
    };
  }
  const simple = /^diff --git a\/(.+?) b\/(.+)$/.exec(headerLine);
  if (simple) return { oldPath: simple[1], newPath: simple[2] };
  return { oldPath: "", newPath: "" };
}

export function parseDiffLines(patchText, maxLines = 400) {
  const raw = String(patchText || "");
  if (!raw) return { lines: [], truncated: false, totalLines: 0 };
  const all = raw.split(/\r?\n/);
  const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : all.length;
  const sliced = all.slice(0, limit);
  const lines = sliced.map((line) => {
    let type = "ctx";
    if (line.startsWith("@@")) type = "hunk";
    else if (line.startsWith("+") && !line.startsWith("+++ ")) type = "add";
    else if (line.startsWith("-") && !line.startsWith("--- ")) type = "remove";
    else if (/^(?:diff --git |index |--- |\+\+\+ |new file mode |deleted file mode |rename |old mode |new mode |Binary files |GIT binary patch)/.test(line)) {
      type = "meta";
    }
    return { type, text: line };
  });
  return { lines, truncated: all.length > limit, totalLines: all.length };
}

export function parseUnifiedFileDiffs(data = {}, { maxLines = 400 } = {}) {
  const entries = [];
  const seen = new Set();

  if (Array.isArray(data.file_diffs) && data.file_diffs.length) {
    for (const item of data.file_diffs) {
      const path = String(item?.path || "").trim();
      if (!path || seen.has(path)) continue;
      seen.add(path);
      const parsed = parseDiffLines(item.patch || "", maxLines);
      entries.push({
        path,
        old_path: item.old_path || "",
        status: item.status || "modified",
        added: Number(item.added || 0),
        removed: Number(item.removed || 0),
        binary: Boolean(item.binary),
        truncated: Boolean(item.truncated || parsed.truncated),
        patch: String(item.patch || ""),
        lines: parsed.lines,
      });
    }
  } else if (typeof data.diff === "string" && data.diff.trim()) {
    const chunks = data.diff.split(/(?=^diff --git )/m).filter((chunk) => chunk.startsWith("diff --git "));
    for (const chunk of chunks) {
      const rawLines = chunk.split(/\r?\n/);
      let { oldPath, newPath } = parseDiffHeaderPaths(rawLines[0] || "");
      let status = "modified";
      let binary = false;
      let added = 0;
      let removed = 0;
      for (let i = 1; i < rawLines.length; i++) {
        const line = rawLines[i];
        if (line.startsWith("new file mode ")) status = "added";
        else if (line.startsWith("deleted file mode ")) status = "deleted";
        else if (line.startsWith("rename from ")) { status = "renamed"; oldPath = unquoteGitPath(line.slice(12).trim()); }
        else if (line.startsWith("rename to ")) { status = "renamed"; newPath = unquoteGitPath(line.slice(10).trim()); }
        else if (line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) binary = true;
        else if (line.startsWith("+") && !line.startsWith("+++ ")) added++;
        else if (line.startsWith("-") && !line.startsWith("--- ")) removed++;
      }
      const path = newPath || oldPath;
      if (!path || seen.has(path)) continue;
      seen.add(path);
      const parsed = parseDiffLines(chunk, maxLines);
      entries.push({
        path,
        old_path: oldPath && oldPath !== path ? oldPath : "",
        status,
        added,
        removed,
        binary,
        truncated: parsed.truncated,
        patch: chunk,
        lines: parsed.lines,
      });
    }
  }

  for (const file of Array.isArray(data.untracked_files) ? data.untracked_files : []) {
    const path = String(file || "").trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    entries.push({
      path,
      old_path: "",
      status: "untracked",
      added: 0,
      removed: 0,
      binary: false,
      truncated: false,
      patch: "",
      lines: [],
    });
  }

  for (const file of Array.isArray(data.files) ? data.files : []) {
    const path = String(typeof file === "string" ? file : file?.path || "").trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    entries.push({
      path,
      old_path: "",
      status: "modified",
      added: 0,
      removed: 0,
      binary: false,
      truncated: false,
      patch: "",
      lines: [],
    });
  }

  return entries;
}

export function buildWorktreeApplyPayload({
  worktreePath = "",
  check = false,
  selectedFiles = null,
  allFiles = null,
  threeWay = false,
  exportBranch = "",
  forceBranch = false,
} = {}) {
  const payload = {};
  if (typeof worktreePath === "string" && worktreePath.trim()) payload.worktree_path = worktreePath.trim();
  if (check) payload.check = true;
  if (threeWay) payload.threeWay = true;
  if (typeof exportBranch === "string" && exportBranch.trim()) payload.exportBranch = exportBranch.trim();
  if (forceBranch) payload.forceBranch = true;
  if (Array.isArray(selectedFiles)) {
    const clean = [...new Set(selectedFiles.map((f) => String(f || "").trim()).filter(Boolean))];
    const total = Array.isArray(allFiles) ? allFiles.length : 0;
    if (clean.length > 0 && (!total || clean.length < total)) {
      payload.files = clean;
    }
  }
  return payload;
}

export function extractConflictFiles(error) {
  if (!error) return null;
  const status = Number(error.status || error.data?.status || 0);
  const code = String(error.code || error.data?.code || "");
  const message = String(error.message || error.data?.error || "");
  const rawConflicting = Array.isArray(error.data?.conflicting_files) ? error.data.conflicting_files : [];
  const rawDirty = Array.isArray(error.data?.dirty_files) ? error.data.dirty_files : [];
  let conflictingFiles = rawConflicting.filter((f) => typeof f === "string" && f.trim());

  if (!conflictingFiles.length && message) {
    const match = /conflicting uncommitted changes in:\s*(.+?)(?:\.\s|\.$|\r?\n|$)/i.exec(message);
    if (match) {
      conflictingFiles = match[1].split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  const isConflict = status === 409
    || code === "target_dirty"
    || code === "apply_conflict"
    || conflictingFiles.length > 0
    || /conflict|target_dirty|uncommitted changes/i.test(message);

  if (!isConflict) return null;
  return {
    isConflict: true,
    code: code || (conflictingFiles.length ? "target_dirty" : "apply_conflict"),
    conflictingFiles,
    dirtyFiles: rawDirty.filter((f) => typeof f === "string" && f.trim()),
    message,
  };
}

export function formatInlineSteerComment({ workerName, filePath, comment, lineText = "" } = {}) {
  const cleanComment = String(comment || "").trim();
  if (!cleanComment) return "";
  const prefix = workerName ? `@${String(workerName).replace(/^@/, "")} ` : "";
  const location = filePath ? `\`${filePath}\`` : "";
  const snippet = lineText ? ` (\`${String(lineText).trim().slice(0, 80)}\`)` : "";
  return `${prefix}[review] ${location}${snippet}: ${cleanComment}`.trim();
}
