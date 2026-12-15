import { errorText, locale, tr } from '../magpie_plugin/ui/i18n.js';
import { enhanceComposerInput } from './composer-input.js';

function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function unquoteGitPath(raw) {
  if (!raw || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
}

function parseDiffHeaderPaths(headerLine) {
  const quoted = /^diff --git ("(?:[^"\\]|\\.)+") ("(?:[^"\\]|\\.)+")$/.exec(headerLine);
  if (quoted) {
    return {
      oldPath: unquoteGitPath(quoted[1]).replace(/^a\//, ''),
      newPath: unquoteGitPath(quoted[2]).replace(/^b\//, ''),
    };
  }
  const simple = /^diff --git a\/(.+?) b\/(.+)$/.exec(headerLine);
  if (simple) return { oldPath: simple[1], newPath: simple[2] };
  return { oldPath: '', newPath: '' };
}

export function classifyDiffLine(line = '') {
  if (line.startsWith('@@')) return 'hunk';
  if (
    line.startsWith('diff --git ')
    || line.startsWith('index ')
    || line.startsWith('--- ')
    || line.startsWith('+++ ')
    || line.startsWith('new file mode ')
    || line.startsWith('deleted file mode ')
    || line.startsWith('rename from ')
    || line.startsWith('rename to ')
    || line.startsWith('Binary files ')
    || line.startsWith('GIT binary patch')
  ) return 'meta';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'remove';
  return 'context';
}

export function parseUnifiedDiff(diffText = '') {
  if (typeof diffText !== 'string' || !diffText.trim()) return [];
  const chunks = diffText.split(/(?=^diff --git )/m).filter((chunk) => chunk.startsWith('diff --git '));
  const entries = [];
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    let { oldPath, newPath } = parseDiffHeaderPaths(lines[0] || '');
    let status = 'modified';
    let binary = false;
    let added = 0;
    let removed = 0;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith('new file mode ')) status = 'added';
      else if (line.startsWith('deleted file mode ')) status = 'deleted';
      else if (line.startsWith('rename from ')) {
        status = 'renamed';
        oldPath = unquoteGitPath(line.slice('rename from '.length).trim());
      } else if (line.startsWith('rename to ')) {
        status = 'renamed';
        newPath = unquoteGitPath(line.slice('rename to '.length).trim());
      } else if (line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) {
        binary = true;
      } else if (line.startsWith('+') && !line.startsWith('+++ ')) {
        added += 1;
      } else if (line.startsWith('-') && !line.startsWith('--- ')) {
        removed += 1;
      }
    }
    const path = newPath || oldPath;
    if (!path) continue;
    entries.push({
      path,
      ...(oldPath && oldPath !== path ? { old_path: oldPath } : {}),
      status,
      added,
      removed,
      binary,
      truncated: false,
      patch: chunk,
    });
  }
  return entries;
}

export function normalizeWorktreeFiles(data = {}) {
  const fromStructured = Array.isArray(data?.file_diffs) && data.file_diffs.length
    ? data.file_diffs.map((entry) => ({
      path: String(entry.path || ''),
      ...(entry.old_path ? { old_path: String(entry.old_path) } : {}),
      status: String(entry.status || 'modified'),
      added: Number(entry.added || 0),
      removed: Number(entry.removed || 0),
      binary: Boolean(entry.binary),
      truncated: Boolean(entry.truncated),
      patch: typeof entry.patch === 'string' ? entry.patch : '',
    })).filter((entry) => entry.path)
    : parseUnifiedDiff(data?.diff || '');

  const seen = new Set(fromStructured.map((entry) => entry.path));
  const extraFiles = [];
  for (const file of Array.isArray(data?.untracked_files) ? data.untracked_files : []) {
    if (typeof file === 'string' && file && !seen.has(file)) {
      seen.add(file);
      extraFiles.push({ path: file, status: 'untracked', added: 0, removed: 0, binary: false, truncated: false, patch: '' });
    }
  }
  for (const file of Array.isArray(data?.files) ? data.files : []) {
    if (typeof file === 'string' && file && !seen.has(file)) {
      seen.add(file);
      extraFiles.push({ path: file, status: 'modified', added: 0, removed: 0, binary: false, truncated: false, patch: '' });
    }
  }
  return [...fromStructured, ...extraFiles];
}

export function buildDiffPre(patchText = '', compact = false) {
  const pre = el('pre', '', 'wt-diff-code');
  const text = String(patchText || '');
  if (!text) {
    pre.append(el('span', tr('No patch preview available.'), 'diff-hunk wt-diff-line'));
    return pre;
  }
  const lines = text.split(/\r?\n/);
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kind = classifyDiffLine(line);
    if (compact && (kind === 'context' || kind === 'meta')) continue;
    const cls = kind === 'add' ? 'wt-diff-line diff-add'
      : kind === 'remove' ? 'wt-diff-line diff-remove'
        : kind === 'hunk' ? 'wt-diff-line diff-hunk'
          : kind === 'meta' ? 'wt-diff-line wt-diff-meta'
            : 'wt-diff-line';
    const span = el('span', line + (i < lines.length - 1 ? '\n' : ''), cls);
    fragment.append(span);
  }
  pre.append(fragment);
  return pre;
}

export function buildApplyPayload({
  runId,
  worktreePath = '',
  selectedFiles = [],
  allFiles = [],
  check = false,
  threeWay = false,
  exportBranch = '',
} = {}) {
  const payload = { run_id: runId };
  if (worktreePath) payload.worktree_path = worktreePath;
  if (check) payload.check = true;
  if (threeWay) payload.threeWay = true;
  const branch = String(exportBranch || '').trim();
  if (branch) payload.exportBranch = branch;
  const allPaths = allFiles.map((item) => (typeof item === 'string' ? item : item?.path)).filter(Boolean);
  const selected = [...new Set(selectedFiles.filter(Boolean))];
  if (selected.length > 0 && (allPaths.length === 0 || selected.length < allPaths.length)) {
    payload.files = selected;
  }
  return payload;
}

export function extractConflictInfo(error) {
  const status = Number(error?.status || error?.data?.status || 0);
  const data = error?.data && typeof error.data === 'object' ? error.data : {};
  const conflicting = Array.isArray(data.conflicting_files) ? data.conflicting_files.filter(Boolean)
    : Array.isArray(data.dirty_files) ? data.dirty_files.filter(Boolean) : [];
  if (status !== 409 && !conflicting.length && !/conflict|target_dirty/i.test(String(data.code || error?.message || ''))) {
    return null;
  }
  return {
    status: status || 409,
    code: String(data.code || 'apply_conflict'),
    message: String(data.error || error?.message || tr('Conflict while applying worktree changes.')),
    conflictingFiles: conflicting,
  };
}

export function formatInlineReviewSteer({ filePath, comment } = {}) {
  const file = String(filePath || '').trim();
  const body = String(comment || '').trim();
  if (!body) return '';
  return file ? `Review comment on \`${file}\`:\n${body}` : body;
}

function statusBadgeText(status) {
  switch (status) {
    case 'added': return 'A';
    case 'deleted': return 'D';
    case 'renamed': return 'R';
    case 'untracked': return 'U';
    default: return 'M';
  }
}

export function createWorktreeDrawer({
  container,
  transport,
  controlsReadOnly = false,
  copy,
  showToast,
  onSendSteer,
  onAfterDiscard,
} = {}) {
  const state = {
    open: false,
    run: null,
    loading: false,
    diffData: null,
    files: [],
    selectedFiles: new Set(),
    expandedFiles: new Set(),
    compact: false,
    threeWay: false,
    showBranchInput: false,
    exportBranch: '',
    busyAction: '',
    confirmDiscard: false,
    statusMessage: '',
    statusKind: 'info',
    conflicts: null,
    reviewFile: '',
    reviewComment: '',
    reviewBusy: false,
    generation: 0,
  };

  let reviewComposer = null;

  function destroyReviewComposer() {
    reviewComposer?.destroy?.();
    reviewComposer = null;
  }

  function setStatus(message = '', kind = 'info') {
    state.statusMessage = message;
    state.statusKind = kind;
  }

  function combinedSelectedPatch() {
    const chosen = state.files.filter((entry) => state.selectedFiles.has(entry.path) && entry.patch);
    if (chosen.length) return chosen.map((entry) => entry.patch).join('\n');
    return String(state.diffData?.diff || '');
  }

  async function refresh() {
    if (!state.run?.run_id) return;
    const gen = ++state.generation;
    state.loading = true;
    state.conflicts = null;
    setStatus();
    render();
    try {
      const data = await transport.worktree('diff', {
        run_id: state.run.run_id,
        ...(state.run.worktree_path ? { worktree_path: state.run.worktree_path } : {}),
      });
      if (gen !== state.generation) return;
      state.diffData = data;
      state.files = normalizeWorktreeFiles(data);
      state.selectedFiles = new Set(state.files.map((entry) => entry.path));
      if (state.files.length && state.files.length <= 5) {
        state.expandedFiles = new Set(state.files.map((entry) => entry.path));
      } else if (state.files[0]) {
        state.expandedFiles = new Set([state.files[0].path]);
      } else {
        state.expandedFiles = new Set();
      }
    } catch (error) {
      if (gen !== state.generation) return;
      setStatus(errorText(error.message), 'error');
    } finally {
      if (gen === state.generation) {
        state.loading = false;
        render();
      }
    }
  }

  async function runApply({ check = false, branch = '' } = {}) {
    if (controlsReadOnly || !state.run?.run_id || state.busyAction) return;
    const selected = [...state.selectedFiles];
    if (state.files.length > 0 && !selected.length && !branch) {
      setStatus(tr('Select at least one file to apply.'), 'error');
      render();
      return;
    }
    const gen = state.generation;
    state.busyAction = check ? 'check' : branch ? 'export' : 'apply';
    state.conflicts = null;
    setStatus(check ? tr('Running dry-run check…') : branch ? tr('Exporting branch…') : tr('Applying changes…'), 'info');
    render();
    try {
      const payload = buildApplyPayload({
        runId: state.run.run_id,
        worktreePath: state.run.worktree_path || '',
        selectedFiles: selected,
        allFiles: state.files,
        check,
        threeWay: state.threeWay,
        exportBranch: branch,
      });
      const result = await transport.worktree('apply', payload);
      if (gen !== state.generation) return;
      if (check) {
        setStatus(result?.message || tr('Dry-run check passed — clean apply.'), 'ok');
      } else if (branch) {
        setStatus(result?.message || tr('Exported to branch {0}.', result?.branch || branch), 'ok');
        state.showBranchInput = false;
        showToast?.(tr('Exported to branch {0}.', result?.branch || branch), 'info');
      } else {
        const msg = result?.message || (result?.applied === false ? tr('No changes to apply.') : tr('Worktree changes applied.'));
        setStatus(msg, 'ok');
        showToast?.(msg, 'info');
      }
    } catch (error) {
      if (gen !== state.generation) return;
      const conflict = extractConflictInfo(error);
      if (conflict) {
        state.conflicts = conflict;
        setStatus(conflict.message, 'error');
      } else {
        setStatus(errorText(error.message), 'error');
      }
    } finally {
      if (gen === state.generation) {
        state.busyAction = '';
        render();
      }
    }
  }

  async function runDiscard() {
    if (controlsReadOnly || !state.run?.run_id || state.busyAction) return;
    const gen = state.generation;
    state.busyAction = 'discard';
    state.confirmDiscard = false;
    setStatus(tr('Discarding worktree…'), 'info');
    render();
    try {
      await transport.worktree('discard', {
        run_id: state.run.run_id,
        ...(state.run.worktree_path ? { worktree_path: state.run.worktree_path } : {}),
      });
      if (gen !== state.generation) return;
      showToast?.(tr('Worktree discarded.'), 'info');
      const runId = state.run.run_id;
      close();
      onAfterDiscard?.(runId);
    } catch (error) {
      if (gen !== state.generation) return;
      setStatus(errorText(error.message), 'error');
      state.busyAction = '';
      render();
    }
  }

  async function submitInlineReview(filePath, rawComment) {
    if (controlsReadOnly || !state.run?.run_id || state.reviewBusy) return;
    const message = formatInlineReviewSteer({ filePath, comment: rawComment });
    if (!message) return;
    const gen = state.generation;
    state.reviewBusy = true;
    render();
    try {
      if (onSendSteer) await onSendSteer(state.run.run_id, message);
      else await transport.live('steer', { run_id: state.run.run_id, message });
      if (gen !== state.generation) return;
      state.reviewComment = '';
      state.reviewFile = '';
      setStatus(tr('Review comment sent as steer.'), 'ok');
      showToast?.(tr('已发送纠偏指令'), 'info');
    } catch (error) {
      if (gen !== state.generation) return;
      setStatus(errorText(error.message), 'error');
    } finally {
      if (gen === state.generation) {
        state.reviewBusy = false;
        render();
      }
    }
  }

  function renderConflictBanner() {
    if (!state.conflicts) return null;
    const box = el('section', '', 'warn-banner wt-conflict-banner');
    box.setAttribute('role', 'alert');
    const title = el('strong', tr('Apply conflict (409)'));
    const msg = el('p', state.conflicts.message);
    box.append(title, msg);
    if (state.conflicts.conflictingFiles.length) {
      const list = el('ul', '', 'wt-conflict-list');
      for (const file of state.conflicts.conflictingFiles) {
        list.append(el('li', file, 'mono'));
      }
      box.append(list);
    }
    const actions = el('div', '', 'wt-conflict-actions');
    if (state.conflicts.conflictingFiles.length) {
      const excludeBtn = el('button', tr('Exclude conflicting files'), 'btn-ghost');
      excludeBtn.type = 'button';
      excludeBtn.addEventListener('click', () => {
        for (const file of state.conflicts.conflictingFiles) state.selectedFiles.delete(file);
        state.conflicts = null;
        setStatus(tr('Excluded conflicting files from selection.'), 'info');
        render();
      });
      actions.append(excludeBtn);
    }
    if (!state.threeWay) {
      const retry3WayBtn = el('button', tr('Retry with --3way'), 'btn-primary');
      retry3WayBtn.type = 'button';
      retry3WayBtn.disabled = controlsReadOnly || Boolean(state.busyAction);
      retry3WayBtn.addEventListener('click', () => {
        state.threeWay = true;
        void runApply({ check: false });
      });
      actions.append(retry3WayBtn);
    }
    if (actions.childElementCount) box.append(actions);
    return box;
  }

  function renderFileCard(file) {
    const details = el('details', '', 'step-row wt-file-card');
    details.open = state.expandedFiles.has(file.path);
    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      if (details.open) state.expandedFiles.add(file.path);
      else state.expandedFiles.delete(file.path);
      syncFoldLabel();
    });

    const summary = el('summary', '', 'wt-file-summary');
    const checkbox = el('input', '', 'wt-file-check');
    checkbox.type = 'checkbox';
    checkbox.checked = state.selectedFiles.has(file.path);
    checkbox.setAttribute('aria-label', file.path);
    checkbox.addEventListener('click', (event) => event.stopPropagation());
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selectedFiles.add(file.path);
      else state.selectedFiles.delete(file.path);
      render();
    });

    const badge = el('span', statusBadgeText(file.status), `wt-file-status is-${file.status}`);
    const pathSpan = el('span', file.old_path ? `${file.old_path} → ${file.path}` : file.path, 'mono wt-file-path');
    pathSpan.title = file.path;

    const stats = el('span', '', 'wt-file-stats');
    if (file.added > 0) stats.append(el('span', `+${file.added}`, 'diff-add'));
    if (file.removed > 0) stats.append(el('span', `-${file.removed}`, 'diff-remove'));

    const reviewBtn = el('button', tr('Review'), 'btn-ghost wt-review-btn');
    reviewBtn.type = 'button';
    reviewBtn.disabled = controlsReadOnly;
    reviewBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      state.reviewFile = state.reviewFile === file.path ? '' : file.path;
      state.expandedFiles.add(file.path);
      render();
    });

    summary.append(checkbox, badge, pathSpan, stats, reviewBtn);
    details.append(summary);

    const body = el('div', '', 'wt-file-body');
    if (file.binary) {
      body.append(el('p', tr('Binary file changed.'), 'wt-binary-note'));
    } else {
      body.append(buildDiffPre(file.patch, state.compact));
    }

    if (state.reviewFile === file.path) {
      const reviewBox = el('div', '', 'wt-review-box');
      const label = el('label', tr('Inline review comment → Steer ({0})', file.path), 'wt-review-label');
      const textarea = el('textarea', '', 'steer-input composer-textarea wt-review-input');
      textarea.rows = 2;
      textarea.value = state.reviewComment;
      textarea.placeholder = tr('Write review feedback for this file… (Cmd/Ctrl+Enter to send)');
      textarea.disabled = controlsReadOnly || state.reviewBusy;

      const row = el('div', '', 'wt-review-actions');
      const sendBtn = el('button', state.reviewBusy ? tr('发送中…') : tr('Send steer'), 'btn-primary');
      sendBtn.type = 'button';
      sendBtn.disabled = controlsReadOnly || state.reviewBusy || !state.reviewComment.trim();
      sendBtn.addEventListener('click', () => void submitInlineReview(file.path, textarea.value));

      const cancelBtn = el('button', tr('取消'), 'btn-ghost');
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => {
        state.reviewFile = '';
        render();
      });

      destroyReviewComposer();
      reviewComposer = enhanceComposerInput(textarea, {
        enterSubmits: false,
        minHeight: 44,
        maxHeight: 140,
        isDisabled: () => controlsReadOnly || state.reviewBusy,
        onInput: (val) => {
          state.reviewComment = val;
          sendBtn.disabled = controlsReadOnly || state.reviewBusy || !val.trim();
        },
        onSubmit: (val) => void submitInlineReview(file.path, val),
      });

      row.append(sendBtn, cancelBtn);
      reviewBox.append(label, textarea, row);
      body.append(reviewBox);
    }

    details.append(body);
    return details;
  }

  let foldButton;
  function syncFoldLabel() {
    if (!foldButton) return;
    foldButton.textContent = state.expandedFiles.size
      ? (locale() === 'en' ? 'Collapse all' : '全部折叠') : (locale() === 'en' ? 'Expand all' : '全部展开');
  }

  function render() {
    if (!container) return;
    destroyReviewComposer();
    container.hidden = !state.open;
    if (!state.open || !state.run) {
      container.replaceChildren();
      return;
    }

    const panel = el('div', '', 'worktree-drawer-panel');
    const head = el('header', '', 'worktree-drawer-head');
    const titleWrap = el('div', '', 'worktree-drawer-title-wrap');
    titleWrap.append(el('h3', tr('独立 worktree'), 'worktree-drawer-title'));
    const pathText = state.diffData?.worktree || state.run.worktree_path || '';
    if (pathText) {
      const pathEl = el('span', pathText, 'mono worktree-drawer-path');
      pathEl.title = pathText;
      titleWrap.append(pathEl);
    }

    const headActions = el('div', '', 'worktree-drawer-head-actions');
    const refreshBtn = el('button', tr('Refresh'), 'btn-ghost');
    refreshBtn.type = 'button';
    refreshBtn.disabled = state.loading || Boolean(state.busyAction);
    refreshBtn.addEventListener('click', () => void refresh());

    const closeBtn = el('button', '×', 'icon-btn worktree-drawer-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', tr('关闭'));
    closeBtn.addEventListener('click', close);
    headActions.append(refreshBtn, closeBtn);
    head.append(titleWrap, headActions);

    const totalAdded = state.files.reduce((sum, item) => sum + (item.added || 0), 0);
    const totalRemoved = state.files.reduce((sum, item) => sum + (item.removed || 0), 0);
    const summaryBar = el('div', '', 'worktree-drawer-summary');
    const summaryStats = el('span', '', 'wt-file-stats');
    summaryStats.append(
      el('span', `+${totalAdded}`, 'diff-add'),
      el('span', `-${totalRemoved}`, 'diff-remove'),
    );
    summaryBar.append(
      el('span', `${state.selectedFiles.size}/${state.files.length} ${tr('files selected')}`),
      summaryStats,
    );

    const toolbar = el('div', '', 'worktree-drawer-toolbar');
    const selectAllBtn = el('button',
      state.selectedFiles.size === state.files.length && state.files.length > 0 ? tr('Select none') : tr('Select all'),
      'btn-ghost');
    selectAllBtn.type = 'button';
    selectAllBtn.disabled = !state.files.length;
    selectAllBtn.addEventListener('click', () => {
      if (state.selectedFiles.size === state.files.length) state.selectedFiles.clear();
      else state.selectedFiles = new Set(state.files.map((item) => item.path));
      render();
    });

    const threeWayLabel = el('label', '', 'wt-toggle');
    const threeWayInput = el('input');
    threeWayInput.type = 'checkbox';
    threeWayInput.checked = state.threeWay;
    threeWayInput.disabled = controlsReadOnly || Boolean(state.busyAction);
    threeWayInput.addEventListener('change', () => {
      state.threeWay = threeWayInput.checked;
    });
    threeWayLabel.append(threeWayInput, el('span', '--3way'));

    const dryRunBtn = el('button', tr('Dry-run check'), 'btn-ghost');
    dryRunBtn.type = 'button';
    dryRunBtn.disabled = controlsReadOnly || state.loading || Boolean(state.busyAction);
    dryRunBtn.addEventListener('click', () => void runApply({ check: true }));

    const applyBtn = el('button', tr('Apply'), 'btn-primary');
    applyBtn.type = 'button';
    applyBtn.disabled = controlsReadOnly || state.loading || Boolean(state.busyAction);
    applyBtn.addEventListener('click', () => void runApply({ check: false }));

    const exportBtn = el('button', tr('Export branch'), 'btn-ghost');
    exportBtn.type = 'button';
    exportBtn.disabled = controlsReadOnly || state.loading || Boolean(state.busyAction);
    exportBtn.addEventListener('click', () => {
      state.showBranchInput = !state.showBranchInput;
      if (state.showBranchInput && !state.exportBranch) {
        state.exportBranch = `gempt/${String(state.run.run_id || 'worktree').slice(0, 8)}`;
      }
      render();
    });

    const copyBtn = el('button', tr('Copy patch'), 'btn-ghost');
    copyBtn.type = 'button';
    copyBtn.disabled = state.loading || (!state.diffData?.diff && !state.files.some((f) => f.patch));
    copyBtn.addEventListener('click', () => {
      const patch = combinedSelectedPatch();
      if (patch) void copy?.(patch, tr('Patch copied.'));
    });

    const discardBtn = el('button', tr('Discard worktree'), 'btn-danger');
    discardBtn.type = 'button';
    discardBtn.disabled = controlsReadOnly || state.loading || Boolean(state.busyAction);
    discardBtn.addEventListener('click', () => {
      state.confirmDiscard = true;
      render();
    });

    toolbar.append(selectAllBtn, threeWayLabel, dryRunBtn, applyBtn, exportBtn, copyBtn, discardBtn);

    const sections = [head, summaryBar, toolbar];

    if (state.showBranchInput) {
      const branchRow = el('div', '', 'wt-branch-row');
      const branchInput = el('input', '', 'steer-input wt-branch-input');
      branchInput.type = 'text';
      branchInput.value = state.exportBranch;
      branchInput.placeholder = tr('Branch name…');
      branchInput.setAttribute('aria-label', tr('Export branch'));
      branchInput.addEventListener('input', () => { state.exportBranch = branchInput.value; });
      const goBtn = el('button', tr('确认'), 'btn-primary');
      goBtn.type = 'button';
      goBtn.disabled = controlsReadOnly || Boolean(state.busyAction);
      goBtn.addEventListener('click', () => {
        const name = branchInput.value.trim();
        if (name) void runApply({ check: false, branch: name });
      });
      const cancelBtn = el('button', tr('取消'), 'btn-ghost');
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => { state.showBranchInput = false; render(); });
      branchRow.append(branchInput, goBtn, cancelBtn);
      sections.push(branchRow);
    }

    if (state.confirmDiscard) {
      const confirmRow = el('div', '', 'warn-banner wt-discard-confirm');
      confirmRow.append(el('span', tr('Discard this worktree and remove uncommitted changes?')));
      const yesBtn = el('button', tr('Confirm discard'), 'btn-danger');
      yesBtn.type = 'button';
      yesBtn.disabled = controlsReadOnly || Boolean(state.busyAction);
      yesBtn.addEventListener('click', () => void runDiscard());
      const noBtn = el('button', tr('取消'), 'btn-ghost');
      noBtn.type = 'button';
      noBtn.addEventListener('click', () => { state.confirmDiscard = false; render(); });
      confirmRow.append(yesBtn, noBtn);
      sections.push(confirmRow);
    }

    const conflictBanner = renderConflictBanner();
    if (conflictBanner) sections.push(conflictBanner);

    if (state.statusMessage && !conflictBanner) {
      const statusEl = el('p', state.statusMessage, `notice wt-status is-${state.statusKind}`);
      statusEl.setAttribute('role', 'status');
      sections.push(statusEl);
    }

    const body = el('div', '', 'worktree-drawer-body');
    if (state.loading) {
      body.append(el('p', tr('加载中…'), 'wt-loading'));
    } else if (!state.files.length) {
      body.append(el('p', tr('No changed files in worktree.'), 'wt-empty'));
    } else {
      const fullLabel = locale() === 'en' ? 'Full context' : '完整上下文';
      const compactLabel = locale() === 'en' ? 'Compact' : '精简';
      const context = el('button', state.compact ? fullLabel : compactLabel, 'btn-ghost wt-context');
      context.type = 'button';
      context.addEventListener('click', () => {
        state.compact = !state.compact;
        render();
      });
      foldButton = el('button', '', 'btn-ghost wt-fold');
      foldButton.type = 'button';
      syncFoldLabel();
      foldButton.addEventListener('click', () => {
        const expand = !state.expandedFiles.size;
        state.expandedFiles = new Set(expand ? state.files.map((file) => file.path) : []);
        for (const card of body.children) card.open = expand;
        syncFoldLabel();
      });
      const locate = el('select', '', 'wt-locate');
      const locateLabel = locale() === 'en' ? 'Jump to file' : '定位文件';
      locate.setAttribute('aria-label', locateLabel);
      const prompt = el('option', locateLabel);
      prompt.value = '';
      locate.append(prompt);
      for (const [index, file] of state.files.entries()) {
        const option = el('option', file.path);
        option.value = String(index);
        locate.append(option);
        body.append(renderFileCard(file));
      }
      locate.addEventListener('change', () => {
        if (!locate.value) return;
        const index = Number(locate.value);
        const card = body.children[index];
        state.expandedFiles.add(state.files[index].path);
        card.open = true;
        card.children[0].focus({ preventScroll: true });
        card.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
        locate.value = '';
        syncFoldLabel();
      });
      summaryBar.append(context, foldButton, locate);
    }
    sections.push(body);
    panel.append(...sections);
    container.replaceChildren(panel);
  }

  function open(run) {
    if (!run?.worktree_path) return;
    state.open = true;
    state.run = run;
    state.confirmDiscard = false;
    state.showBranchInput = false;
    state.conflicts = null;
    state.reviewFile = '';
    state.reviewComment = '';
    render();
    void refresh();
  }

  function close() {
    if (!state.open) return;
    state.open = false;
    state.generation += 1;
    destroyReviewComposer();
    render();
  }

  return {
    open,
    close,
    refresh,
    render,
    isOpen: () => state.open,
    getState: () => ({
      open: state.open,
      runId: state.run?.run_id || null,
      files: state.files,
      selectedFiles: [...state.selectedFiles],
      threeWay: state.threeWay,
      conflicts: state.conflicts,
    }),
  };
}

export function renderLiveDiffStrip(container, run, { onOpenWorktree, makeFileChip, fileUris = {}, restrictedFiles = {}, touchedFiles = [] } = {}) {
  if (!container) return;
  const diffFiles = Array.isArray(run?.progress?.live_diff?.files) ? run.progress.live_diff.files : [];
  const merged = [];
  const seen = new Set();
  for (const item of diffFiles) {
    const path = typeof item === 'string' ? item : item?.path;
    if (!path || seen.has(path)) continue;
    seen.add(path);
    merged.push(typeof item === 'string' ? { path } : item);
  }
  for (const raw of Array.isArray(touchedFiles) ? touchedFiles : []) {
    const path = typeof raw === 'string' ? raw : raw?.path;
    if (!path || seen.has(path)) continue;
    seen.add(path);
    merged.push({ path });
  }
  if (!merged.length) {
    container.hidden = true;
    container.replaceChildren();
    delete container.dataset.key;
    return;
  }
  container.hidden = false;
  const key = JSON.stringify([run.run_id, Boolean(run.worktree_path), merged, fileUris, restrictedFiles]);
  if (container.dataset.key === key) return;
  container.dataset.key = key;

  const row = el('div', '', 'reading-column live-diff-strip-row');
  const label = el('span', tr('Live changed files ({0})', merged.length), 'live-diff-label');
  const chips = el('div', '', 'file-chips live-diff-chips');
  for (const item of merged.slice(0, 20)) {
    const path = typeof item === 'string' ? item : item?.path;
    if (!path) continue;
    const chip = makeFileChip ? makeFileChip(path, fileUris[path], restrictedFiles[path]) : el('span', path, 'file-chip');
    if (item && typeof item === 'object' && (item.added || item.removed)) {
      if (item.added) chip.append(el('span', `+${item.added}`, 'diff-add'));
      if (item.removed) chip.append(el('span', `-${item.removed}`, 'diff-remove'));
    }
    chips.append(chip);
  }
  row.append(label, chips);
  if (run.worktree_path && onOpenWorktree) {
    const btn = el('button', tr('Inspect diff'), 'btn-ghost');
    btn.type = 'button';
    btn.addEventListener('click', () => onOpenWorktree(run));
    row.append(btn);
  }
  container.replaceChildren(row);
}

export function createCheckpointPanel({
  container,
  triggerButton,
  transport,
  controlsReadOnly = false,
  showToast,
  onAfterRollback,
} = {}) {
  const state = {
    open: false,
    run: null,
    loading: false,
    busy: false,
    diffData: null,
    error: '',
    generation: 0,
  };

  function syncTrigger(run) {
    state.run = run || null;
    if (triggerButton) {
      triggerButton.hidden = !run?.turn_checkpoint_oid;
      triggerButton.disabled = controlsReadOnly || state.busy;
    }
    if (!run?.turn_checkpoint_oid && state.open) close();
  }

  async function open(run = state.run) {
    if (!run?.turn_checkpoint_oid) return;
    state.run = run;
    state.open = true;
    state.loading = true;
    state.error = '';
    state.diffData = null;
    const gen = ++state.generation;
    render();
    try {
      const data = await transport.live('checkpoint-diff', { run_id: run.run_id });
      if (gen !== state.generation) return;
      state.diffData = data;
    } catch (error) {
      if (gen !== state.generation) return;
      state.error = errorText(error.message);
    } finally {
      if (gen === state.generation) {
        state.loading = false;
        render();
      }
    }
  }

  async function confirmRollback() {
    if (controlsReadOnly || !state.run?.run_id || state.busy) return;
    const gen = state.generation;
    state.busy = true;
    state.error = '';
    render();
    try {
      const res = await transport.live('rollback', {
        run_id: state.run.run_id,
        checkpoint_oid: state.run.turn_checkpoint_oid,
      });
      if (gen !== state.generation) return;
      showToast?.(tr('Rolled back to checkpoint.'), 'info');
      close();
      onAfterRollback?.(res);
    } catch (error) {
      if (gen !== state.generation) return;
      state.error = errorText(error.message);
    } finally {
      if (gen === state.generation) {
        state.busy = false;
        render();
      }
    }
  }

  function close() {
    if (!state.open) return;
    state.open = false;
    state.generation += 1;
    render();
  }

  function render() {
    if (!container) return;
    container.hidden = !state.open;
    if (!state.open || !state.run) {
      container.replaceChildren();
      return;
    }
    const wrap = el('div', '', 'reading-column checkpoint-panel-inner');
    const head = el('div', '', 'checkpoint-panel-head');
    const oid = String(state.run.turn_checkpoint_oid || '').slice(0, 10);
    head.append(el('strong', tr('Checkpoint rollback ({0})', oid)));
    const actions = el('div', '', 'checkpoint-panel-actions');
    const confirmBtn = el('button', state.busy ? tr('发送中…') : tr('Confirm rollback'), 'btn-danger');
    confirmBtn.type = 'button';
    confirmBtn.disabled = controlsReadOnly || state.loading || state.busy;
    confirmBtn.addEventListener('click', () => void confirmRollback());
    const cancelBtn = el('button', tr('取消'), 'btn-ghost');
    cancelBtn.type = 'button';
    cancelBtn.disabled = state.busy;
    cancelBtn.addEventListener('click', close);
    actions.append(confirmBtn, cancelBtn);
    head.append(actions);
    wrap.append(head);

    if (state.loading) {
      wrap.append(el('p', tr('加载中…')));
    } else if (state.error) {
      wrap.append(el('p', state.error, 'notice'));
    } else if (state.diffData) {
      const files = Array.isArray(state.diffData.files) ? state.diffData.files : [];
      if (files.length) {
        const list = el('div', '', 'file-chips');
        for (const f of files.slice(0, 20)) list.append(el('span', String(f), 'file-chip'));
        wrap.append(list);
      }
      if (state.diffData.diff) wrap.append(buildDiffPre(state.diffData.diff));
      else wrap.append(el('p', tr('No workspace changes since checkpoint.')));
    }
    container.replaceChildren(wrap);
  }

  triggerButton?.addEventListener?.('click', () => {
    if (state.open) close();
    else void open();
  });

  return {
    syncTrigger,
    open,
    close,
    isOpen: () => state.open,
  };
}
