import { tr } from '../magpie_plugin/ui/i18n.js';

export const ACTIVE_RUN_STATES = new Set(['queued', 'running', 'waiting_gemini', 'waiting_approval']);
export const TERMINAL_RUN_STATES = new Set(['finished', 'failed', 'interrupted', 'cancelled', 'canceled', 'stopped', 'timed_out']);
export const RETRYABLE_RUN_STATES = new Set(['failed', 'interrupted', 'cancelled', 'canceled', 'stopped', 'timed_out', 'outcome_unknown']);
export const NEEDS_ACTION_STATES = new Set(['waiting_gemini', 'waiting_approval']);

export const STATE_FILTER_DEFS = [
  { id: 'all', label: '全部' },
  { id: 'active', label: 'Active' },
  { id: 'needs_action', label: 'Needs action' },
  { id: 'failed', label: '失败' },
  { id: 'worktree', label: 'Worktree' },
];

export function isTerminalRunState(state) {
  return TERMINAL_RUN_STATES.has(String(state || '').toLowerCase());
}

export function isActiveRunState(state) {
  return ACTIVE_RUN_STATES.has(String(state || '').toLowerCase());
}

export function isRetryableRunState(state) {
  return RETRYABLE_RUN_STATES.has(String(state || '').toLowerCase());
}

export function computeDetailPollDelay({ runState, hasSnapshot = false, sseOpen = false } = {}) {
  if (hasSnapshot && isTerminalRunState(runState)) return null;
  if (!hasSnapshot) return 1000;
  if (isActiveRunState(runState)) return sseOpen ? 10_000 : 1200;
  // Unconfirmed or unknown non-terminal state: slow poll with backoff
  return sseOpen ? 15_000 : 5000;
}

export function computeListPollDelay({ hasActiveRuns = false, sseOpen = false, idleStreak = 0 } = {}) {
  if (sseOpen) return hasActiveRuns ? 15_000 : 30_000;
  if (hasActiveRuns) return 2500;
  const step = Math.min(4, Math.max(0, Number(idleStreak) || 0));
  return Math.min(20_000, 4000 * (2 ** step));
}

export function runRunnerName(run) {
  if (!run || typeof run !== 'object') return '';
  const raw = run.runner || run.cli || run.runtime?.runner || run.runtime?.cli || run.backend || '';
  return String(raw).trim().toLowerCase();
}

export function runNeedsAction(run) {
  if (!run || typeof run !== 'object') return false;
  return NEEDS_ACTION_STATES.has(run.state)
    || (isActiveRunState(run.state) && Boolean(run.pending_approval || run.pending_tool_call))
    || Boolean(run.remote_turn_unconfirmed);
}

function sessionRuns(item) {
  if (!item) return [];
  if (Array.isArray(item.runs) && item.runs.length) return item.runs;
  if (item.latest) return [item.latest];
  return [item];
}

function primaryRun(item) {
  return item?.latest ?? item;
}

export function matchesStateFacet(item, stateFilter = 'all') {
  if (!stateFilter || stateFilter === 'all') return true;
  const latest = primaryRun(item);
  const all = sessionRuns(item);
  if (stateFilter === 'active') return all.some((run) => isActiveRunState(run?.state));
  if (stateFilter === 'needs_action') return all.some((run) => runNeedsAction(run));
  if (stateFilter === 'failed') return RETRYABLE_RUN_STATES.has(latest?.state) || latest?.state === 'failed';
  if (stateFilter === 'worktree') return all.some((run) => Boolean(run?.worktree_path));
  return true;
}

export function matchesRunnerFacet(item, runner = '') {
  const target = String(runner || '').trim().toLowerCase();
  if (!target || target === 'all') return true;
  return sessionRuns(item).some((run) => runRunnerName(run) === target);
}

export function matchesQueryText(item, query = '') {
  const raw = String(query || '').trim().toLowerCase();
  if (!raw) return true;
  const tokens = raw.split(/\s+/).filter(Boolean);
  const haystack = sessionRuns(item).flatMap((run) => [
    run?.title,
    run?.goal,
    run?.run_id,
    run?.session_id,
    run?.cwd,
    run?.source_cwd,
    run?.worktree_path,
    run?.workspace_name,
    run?.model,
    run?.tier,
    runRunnerName(run),
  ]).filter(Boolean).join(' ').toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function matchesLiveFilter(item, filterState = {}) {
  return matchesStateFacet(item, filterState.state || 'all')
    && matchesRunnerFacet(item, filterState.runner || '')
    && matchesQueryText(item, filterState.query || '');
}

export function filterLiveSessions(sessions, filterState = {}) {
  if (!Array.isArray(sessions)) return [];
  return sessions.filter((session) => matchesLiveFilter(session, filterState));
}

export function collectRunners(runs = []) {
  const set = new Set();
  for (const run of Array.isArray(runs) ? runs : []) {
    const name = runRunnerName(run);
    if (name) set.add(name);
  }
  return [...set].sort();
}

export function countStateFacets(sessions = [], filterState = {}) {
  const counts = {};
  for (const def of STATE_FILTER_DEFS) {
    counts[def.id] = sessions.filter((session) =>
      matchesRunnerFacet(session, filterState.runner || '')
      && matchesQueryText(session, filterState.query || '')
      && matchesStateFacet(session, def.id),
    ).length;
  }
  return counts;
}

function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function mountLiveFilters({ container, onChange } = {}) {
  const state = { query: '', state: 'all', runner: '' };
  let lastSessions = [];
  let lastRunners = [];

  if (!container) {
    return {
      getState: () => ({ ...state }),
      setState(next) { Object.assign(state, next); onChange?.({ ...state }); },
      reset() { state.query = ''; state.state = 'all'; state.runner = ''; onChange?.({ ...state }); },
      focusSearch() {},
      updateFacets() {},
      renderLanguage() {},
    };
  }

  const searchRow = el('div', '', 'live-filter-search-row');
  const searchInput = el('input', '', 'steer-input live-search-input');
  searchInput.id = 'live-search';
  searchInput.type = 'search';
  searchInput.autocomplete = 'off';
  const clearBtn = el('button', '×', 'btn-ghost live-search-clear');
  clearBtn.type = 'button';
  clearBtn.hidden = true;
  searchRow.append(searchInput, clearBtn);

  const stateRow = el('div', '', 'live-filter-pills');
  stateRow.setAttribute('role', 'group');

  const runnerRow = el('div', '', 'live-filter-runners');
  runnerRow.setAttribute('role', 'group');
  runnerRow.hidden = true;

  container.replaceChildren(searchRow, stateRow, runnerRow);

  function notify() {
    clearBtn.hidden = !state.query;
    onChange?.({ ...state });
  }

  function renderPills() {
    const counts = countStateFacets(lastSessions, state);
    stateRow.setAttribute('aria-label', tr('筛选'));
    stateRow.replaceChildren(...STATE_FILTER_DEFS.map((def) => {
      const btn = el('button', '', 'btn-ghost live-filter-pill');
      btn.type = 'button';
      btn.dataset.stateFilter = def.id;
      btn.setAttribute('aria-pressed', String(state.state === def.id));
      const label = tr(def.label);
      const count = counts[def.id] || 0;
      btn.append(el('span', label));
      if (count > 0 || def.id === 'all') {
        btn.append(el('span', String(count), 'live-filter-count'));
      }
      btn.addEventListener('click', () => {
        if (state.state === def.id) return;
        state.state = def.id;
        renderPills();
        notify();
      });
      return btn;
    }));
  }

  function renderRunners() {
    if (!lastRunners.length) {
      runnerRow.hidden = true;
      runnerRow.replaceChildren();
      return;
    }
    runnerRow.hidden = false;
    runnerRow.setAttribute('aria-label', tr('执行 CLI'));
    const chips = [{ id: '', label: tr('全部') }, ...lastRunners.map((name) => ({ id: name, label: name }))];
    runnerRow.replaceChildren(...chips.map((chip) => {
      const btn = el('button', chip.label, 'btn-ghost live-runner-chip');
      btn.type = 'button';
      btn.dataset.runner = chip.id;
      btn.setAttribute('aria-pressed', String(state.runner === chip.id));
      btn.addEventListener('click', () => {
        if (state.runner === chip.id) return;
        state.runner = chip.id;
        renderRunners();
        renderPills();
        notify();
      });
      return btn;
    }));
  }

  function renderLanguage() {
    searchInput.placeholder = tr('Search tasks, ID, cwd, model… (/)');
    searchInput.setAttribute('aria-label', tr('Search tasks'));
    clearBtn.title = tr('Clear search');
    clearBtn.setAttribute('aria-label', tr('Clear search'));
    renderPills();
    renderRunners();
  }

  searchInput.addEventListener('input', () => {
    state.query = searchInput.value;
    renderPills();
    notify();
  });

  clearBtn.addEventListener('click', () => {
    state.query = '';
    searchInput.value = '';
    renderPills();
    notify();
    searchInput.focus();
  });

  renderLanguage();

  return {
    getState: () => ({ ...state }),
    setState(partial = {}) {
      if (partial.query !== undefined) {
        state.query = String(partial.query);
        searchInput.value = state.query;
      }
      if (partial.state !== undefined) state.state = String(partial.state || 'all');
      if (partial.runner !== undefined) state.runner = String(partial.runner || '');
      renderPills();
      renderRunners();
      notify();
    },
    reset() {
      state.query = '';
      state.state = 'all';
      state.runner = '';
      searchInput.value = '';
      renderPills();
      renderRunners();
      notify();
    },
    focusSearch() {
      searchInput.focus();
      searchInput.select?.();
    },
    updateFacets(sessions = [], runs = []) {
      lastSessions = Array.isArray(sessions) ? sessions : [];
      const nextRunners = collectRunners(runs);
      const changedRunners = JSON.stringify(nextRunners) !== JSON.stringify(lastRunners);
      lastRunners = nextRunners;
      if (state.runner && !lastRunners.includes(state.runner)) state.runner = '';
      renderPills();
      if (changedRunners || !runnerRow.childElementCount) renderRunners();
    },
    renderLanguage,
  };
}
