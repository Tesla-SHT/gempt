const actionPaths = {
  install_agy: 'install-agy',
  init: 'init',
  probe_gateway: 'probe-gateway',
  reset_settings: 'reset-settings',
  tier: 'tier',
  restart_app_server: 'app-server/restart',
  interrupt_run: ({ run_id }) => `runs/${encodeURIComponent(run_id)}/interrupt`,
};

const LIVE_GET_OPS = new Set(['runs', 'stream', 'checkpoint-diff']);
const WORKTREE_GET_OPS = new Set(['diff']);

export function createEventSubscriber(url, {
  eventName = 'message',
  onEvent,
  onStateChange,
  EventSourceCtor = globalThis.EventSource,
  disabled = false,
  baseDelayMs = 1500,
  maxDelayMs = 30_000,
  maxFailures = 4,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let source = null;
  let reconnectTimer = null;
  let closed = false;
  let failures = 0;
  let state = 'idle';

  function setState(next) {
    if (state === next) return;
    state = next;
    try { onStateChange?.(next); } catch { /* Ignore subscriber state listener errors. */ }
  }

  function clearReconnect() {
    if (reconnectTimer != null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSource() {
    if (!source) return;
    try { source.close(); } catch { /* Ignore close errors. */ }
    source = null;
  }

  function dispatchMessage(event) {
    let payload = null;
    if (typeof event?.data === 'string' && event.data.trim()) {
      try { payload = JSON.parse(event.data); } catch { payload = { raw: event.data }; }
    }
    try { onEvent?.(payload, event); } catch { /* Ignore subscriber event errors. */ }
  }

  function connect() {
    if (closed) return;
    clearReconnect();
    closeSource();
    if (disabled || typeof EventSourceCtor !== 'function') {
      setState('fallback');
      return;
    }
    setState(failures > 0 ? 'reconnecting' : 'connecting');
    try {
      source = new EventSourceCtor(url);
    } catch {
      setState('fallback');
      return;
    }
    const onOpen = () => {
      if (closed) return;
      failures = 0;
      setState('open');
    };
    const onError = () => {
      if (closed) return;
      closeSource();
      failures += 1;
      if (failures >= maxFailures) {
        setState('fallback');
        return;
      }
      setState('reconnecting');
      const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** (failures - 1)));
      reconnectTimer = setTimer(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };
    source.addEventListener?.('open', onOpen);
    source.addEventListener?.('error', onError);
    if (eventName && eventName !== 'message') {
      source.addEventListener?.(eventName, dispatchMessage);
    }
    source.addEventListener?.('message', dispatchMessage);
  }

  connect();

  return {
    getState: () => state,
    reconnect() {
      if (closed) return;
      failures = 0;
      connect();
    },
    close() {
      if (closed) return;
      closed = true;
      clearReconnect();
      closeSource();
      setState('closed');
    },
  };
}

function buildQuery(args) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(args || {})) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  return query;
}

export function createHttpTransport(apiKey, fetchPage = fetch, conversation = () => null) {
  let reloadingForAuth = false;

  async function request(path, { signal, body, csv = false, confirmSettings = false } = {}) {
    const headers = apiKey ? { 'x-gempt-key': apiKey } : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetchPage(`./api/${path}`, {
      headers, signal,
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    if (apiKey && response.status === 401 && !reloadingForAuth) {
      let shouldReload = true;
      try {
        shouldReload = Date.now() - Number(sessionStorage.getItem('gempt-auth-reload') || 0) > 3000;
        if (shouldReload) sessionStorage.setItem('gempt-auth-reload', String(Date.now()));
      } catch { /* A restricted host may disable storage. */ }
      if (shouldReload) {
        reloadingForAuth = true;
        location.reload();
      }
    }
    if (csv && response.ok) return { csv: await response.text() };
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.ok === false) {
      throw Object.assign(new Error(data?.error || `HTTP ${response.status}`), { status: response.status, data });
    }
    if (confirmSettings && data?.ok !== true) throw new Error('设置响应格式无效');
    return data;
  }

  function readPolicy(path, { scope, ...options } = {}, params = {}) {
    const query = new URLSearchParams(params);
    if (scope) query.set('scope', scope);
    const id = conversation();
    if (id) query.set('conversationId', id);
    return request(path + (query.size ? '?' + query : ''), options);
  }

  function writePolicy(path, body) {
    const id = conversation();
    return request(path, { body: id ? { ...body, conversationId: id } : body, confirmSettings: true });
  }

  const transport = {
    conversation,
    getState: options => readPolicy('overview', options),
    getSummary: options => readPolicy('summary', options),
    getModels: options => request('models', options),
    getMagpieStatus: (force) => request(`magpie-status${force ? '?force=1' : ''}`),
    getRunState: (options) => request('active-runs', options),
    getRatio: (range, options) => readPolicy('token-ratio', options, { range }),
    getEconomics: (range = '7d', options, limit) => readPolicy('economics', options, {
      range, ...(limit != null ? { limit: String(limit) } : {}),
    }),
    live(operation, args, options) {
      if (LIVE_GET_OPS.has(operation)) {
        const qs = buildQuery(args).toString();
        return request(`live/${operation}${qs ? `?${qs}` : ''}`, options);
      }
      return request(`live/${operation}`, { ...options, body: args });
    },
    async worktree(operation, args = {}, options = {}) {
      if (WORKTREE_GET_OPS.has(operation)) {
        const qs = buildQuery(args).toString();
        try {
          return await request(`worktree/${operation}${qs ? `?${qs}` : ''}`, options);
        } catch (error) {
          if (error?.status === 404 && args?.run_id) {
            return request(`runs/${encodeURIComponent(args.run_id)}/worktree-diff`, options);
          }
          throw error;
        }
      }
      try {
        return await request(`worktree/${operation}`, { ...options, body: args });
      } catch (error) {
        if (error?.status === 404 && operation === 'apply' && args?.run_id) {
          return request(`runs/${encodeURIComponent(args.run_id)}/worktree-apply`, { ...options, body: args });
        }
        throw error;
      }
    },
    subscribeEvents(channel = 'live', options = {}) {
      const opaque = typeof self !== 'undefined' && self.origin === 'null';
      const query = buildQuery({
        ...(apiKey ? { key: apiKey } : {}),
        ...(options.params || {}),
      });
      const qs = query.toString();
      const url = `./api/${encodeURIComponent(channel)}/events${qs ? `?${qs}` : ''}`;
      return createEventSubscriber(url, {
        eventName: options.eventName ?? channel,
        disabled: Boolean(options.disabled || transport.eventsDisabled || opaque),
        onEvent: options.onEvent,
        onStateChange: options.onStateChange,
        EventSourceCtor: options.EventSourceCtor,
        baseDelayMs: options.baseDelayMs,
        maxDelayMs: options.maxDelayMs,
        maxFailures: options.maxFailures,
        setTimer: options.setTimer,
        clearTimer: options.clearTimer,
      });
    },
    swarm(operation, args = {}, options) {
      if (operation === 'list' || operation === 'overview' || operation === 'board') {
        const qs = buildQuery(args).toString();
        return request(`swarm/${operation}${qs ? `?${qs}` : ''}`, options);
      }
      return request(`swarm/${operation}`, { ...options, body: args });
    },
    changeProfile: body => writePolicy('profiles', body),
    saveSettings: settings => writePolicy('settings', settings),
    runAction(action, args = {}) {
      const path = actionPaths[action];
      if (action === 'tier') return writePolicy(path, args);
      return request(typeof path === 'function' ? path(args) : path, { body: args });
    },
    listActivity(kind, query, options) {
      return request(`${kind}?${new URLSearchParams(query)}`, { ...options, csv: query.format === 'csv' });
    },
    getActivity(kind, id, options) {
      return request(`${kind}/${encodeURIComponent(id)}`, options);
    },
  };
  return transport;
}
