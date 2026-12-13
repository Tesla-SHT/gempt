import { workerVisualState } from './overview.js';

const ACTIVE_VISUAL_STATES = new Set(['working', 'waiting_reply']);
export const IDLE_BACKOFF_DELAYS = [6000, 15000, 30000];
export const ACTIVE_POLL_MS = 1500;
export const EMPTY_POLL_MS = 3000;
export const SSE_HEARTBEAT_ACTIVE_MS = 15000;
export const SSE_RECONNECT_DELAY_MS = 20000;

export function hasActiveSwarmWorkers(overview, swarms = []) {
  if (overview) {
    const counts = overview.counts || {};
    if ((counts.active || 0) > 0 || (counts.working || 0) > 0 || (counts.waiting_reply || 0) > 0) return true;
    const roster = Array.isArray(overview.roster) ? overview.roster : [];
    for (const worker of roster) {
      const state = workerVisualState(worker);
      if (ACTIVE_VISUAL_STATES.has(state)) return true;
    }
    return false;
  }
  return Array.isArray(swarms) && swarms.some((item) => (item?.counts?.active || 0) > 0);
}

export function computePollDelay({
  overview = null,
  swarms = [],
  sseConnected = false,
  idleStreak = 0,
  hidden = false,
} = {}) {
  if (hidden) return null;
  const activeWorkers = hasActiveSwarmWorkers(overview, swarms);
  if (sseConnected) {
    return activeWorkers ? SSE_HEARTBEAT_ACTIVE_MS : null;
  }
  if (activeWorkers) return ACTIVE_POLL_MS;
  if (!overview) {
    return idleStreak < IDLE_BACKOFF_DELAYS.length ? EMPTY_POLL_MS * (idleStreak + 1) : null;
  }
  if (idleStreak < IDLE_BACKOFF_DELAYS.length) return IDLE_BACKOFF_DELAYS[idleStreak];
  return null;
}

function readMetaApiKey() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return '';
  return String(document.querySelector('meta[name="gempt-key"]')?.content || '').trim();
}

export function defaultSwarmSseUrl({ swarmId, scope, apiKey } = {}) {
  const params = new URLSearchParams();
  if (swarmId) params.set('swarm_id', swarmId);
  if (scope) params.set('scope', scope);
  const key = typeof apiKey === 'string' ? apiKey.trim() : readMetaApiKey();
  if (key) params.set('key', key);
  const qs = params.toString();
  return `./api/swarm/events${qs ? `?${qs}` : ''}`;
}

export function createSwarmPoller({
  getActive,
  getHidden = () => typeof document !== 'undefined' && Boolean(document.hidden),
  getOverview,
  getSwarms = () => [],
  getSwarmId = () => null,
  getScope = () => 'all',
  getApiKey = readMetaApiKey,
  canUseSse = () => typeof EventSource === 'function' && (typeof self === 'undefined' || self.origin !== 'null'),
  buildSseUrl = defaultSwarmSseUrl,
  eventSourceFactory = (url) => new EventSource(url),
  refresh,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  debounceMs = 120,
} = {}) {
  let pollTimer = null;
  let sseReconnectTimer = null;
  let sseDebounceTimer = null;
  let source = null;
  let connectedUrl = '';
  let sseConnected = false;
  let sseFailures = 0;
  let idleStreak = 0;
  let disposed = false;

  function clearPoll() {
    if (pollTimer !== null) {
      clearTimeoutFn(pollTimer);
      pollTimer = null;
    }
  }

  function closeSse() {
    if (sseDebounceTimer !== null) {
      clearTimeoutFn(sseDebounceTimer);
      sseDebounceTimer = null;
    }
    if (sseReconnectTimer !== null) {
      clearTimeoutFn(sseReconnectTimer);
      sseReconnectTimer = null;
    }
    if (source) {
      try { source.close?.(); } catch { /* ignore */ }
      source = null;
    }
    connectedUrl = '';
    sseConnected = false;
  }

  function triggerRefreshFromSse() {
    if (disposed || !getActive?.() || getHidden()) return;
    idleStreak = 0;
    if (sseDebounceTimer !== null) clearTimeoutFn(sseDebounceTimer);
    sseDebounceTimer = setTimeoutFn(() => {
      sseDebounceTimer = null;
      if (!disposed && getActive?.() && !getHidden()) void refresh({ silent: true });
    }, debounceMs);
  }

  function connectSse() {
    if (disposed || !getActive?.() || getHidden() || !canUseSse()) return;
    const nextUrl = buildSseUrl({ swarmId: getSwarmId?.(), scope: getScope?.(), apiKey: getApiKey?.() || '' });
    if (source && connectedUrl === nextUrl) return;
    if (source && connectedUrl !== nextUrl) closeSse();
    if (sseReconnectTimer !== null) {
      clearTimeoutFn(sseReconnectTimer);
      sseReconnectTimer = null;
    }
    let es;
    try {
      es = eventSourceFactory(nextUrl);
    } catch {
      sseConnected = false;
      sseFailures++;
      return;
    }
    if (!es) return;
    source = es;
    connectedUrl = nextUrl;
    const onOpen = () => {
      if (source !== es) return;
      sseConnected = true;
      sseFailures = 0;
      schedule();
    };
    const onEvent = () => {
      if (source !== es) return;
      sseConnected = true;
      sseFailures = 0;
      triggerRefreshFromSse();
    };
    const onError = () => {
      if (source !== es) return;
      sseConnected = false;
      sseFailures++;
      // Close immediately to avoid aggressive browser retry storms when endpoint is absent or 401/404.
      try { es.close?.(); } catch { /* ignore */ }
      source = null;
      schedule();
      if (!disposed && getActive?.() && !getHidden() && sseFailures <= 3) {
        sseReconnectTimer = setTimeoutFn(() => {
          sseReconnectTimer = null;
          connectSse();
        }, SSE_RECONNECT_DELAY_MS * sseFailures);
      }
    };
    if (typeof es.addEventListener === 'function') {
      es.addEventListener('open', onOpen);
      es.addEventListener('swarm', onEvent);
      es.addEventListener('message', onEvent);
      es.addEventListener('error', onError);
    } else {
      es.onopen = onOpen;
      es.onmessage = onEvent;
      es.onerror = onError;
    }
  }

  function schedule() {
    clearPoll();
    if (disposed || !getActive?.() || getHidden()) return null;
    const delay = computePollDelay({
      overview: getOverview?.() || null,
      swarms: getSwarms?.() || [],
      sseConnected,
      idleStreak,
      hidden: getHidden(),
    });
    if (delay === null) return null;
    pollTimer = setTimeoutFn(() => {
      pollTimer = null;
      if (!disposed && getActive?.() && !getHidden()) void refresh({ silent: true });
    }, delay);
    return delay;
  }

  function onRefreshComplete({ changed = false } = {}) {
    const activeWorkers = hasActiveSwarmWorkers(getOverview?.() || null, getSwarms?.() || []);
    if (activeWorkers || changed) idleStreak = 0;
    else idleStreak += 1;
    return schedule();
  }

  function noteActivity() {
    idleStreak = 0;
    if (!disposed && getActive?.() && !getHidden() && sseFailures <= 3) connectSse();
  }

  function start() {
    if (disposed) return;
    idleStreak = 0;
    connectSse();
    schedule();
  }

  function stop() {
    clearPoll();
    closeSse();
  }

  function onFocus() {
    if (disposed || !getActive?.() || getHidden()) return;
    idleStreak = 0;
    sseFailures = 0;
    connectSse();
    void refresh({ silent: true });
  }

  function onVisibilityChange() {
    if (getHidden()) {
      clearPoll();
      closeSse();
    } else if (getActive?.()) {
      idleStreak = 0;
      sseFailures = 0;
      connectSse();
      void refresh({ silent: true });
    }
  }

  function dispose() {
    disposed = true;
    stop();
  }

  function getState() {
    return {
      sseConnected,
      sseFailures,
      idleStreak,
      hasTimer: pollTimer !== null,
      hasSource: source !== null,
    };
  }

  return {
    start,
    stop,
    schedule,
    clearPoll,
    onRefreshComplete,
    noteActivity,
    onFocus,
    onVisibilityChange,
    dispose,
    getState,
  };
}
