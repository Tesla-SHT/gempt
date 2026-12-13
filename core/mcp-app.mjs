export const LAUNCHER_URI = 'ui://gempt/launcher.html';
export const LAUNCHER_PATH = 'assets/mcp-app/launcher.html';
export const LAUNCHER_TYPE = 'text/html;profile=mcp-app';
export const LAUNCHER_META = { ui: { prefersBorder: false } };
export const LAUNCHER_TOOLS = ['gpt_run', 'gpt_swarm'];
export const SIDECAR_URI = 'sidecar://gempt/gempt_live/';

const KNOWN_TABS = new Set(['live', 'swarm', 'overview', 'requests', 'sessions']);

/**
 * @param {Record<string, any>} [options]
 */
export function buildSidecarDeepLink({ kind, run_id, swarm_id, sidecar_uri = SIDECAR_URI } = /** @type {Record<string, any>} */ ({})) {
  const base = String(sidecar_uri || SIDECAR_URI).split('#', 1)[0];
  if (swarm_id) return `${base}#swarm/${encodeURIComponent(String(swarm_id))}`;
  if (run_id && kind !== 'swarm') return `${base}#live/${encodeURIComponent(String(run_id))}`;
  if (run_id) return `${base}#live/${encodeURIComponent(String(run_id))}`;
  return base;
}

/**
 * @param {Record<string, any>} [options]
 */
export function buildLauncherFallbackCommand({ kind, run_id, swarm_id } = /** @type {Record<string, any>} */ ({})) {
  if (swarm_id || kind === 'swarm') return 'gempt watch';
  if (run_id) return `gempt logs ${String(run_id)}`;
  return 'gempt ui';
}

/**
 * @param {Record<string, any>} [fields]
 */
export function buildLauncherMetadata(fields = /** @type {Record<string, any>} */ ({})) {
  const model = typeof fields.model === 'string' && fields.model.trim() ? fields.model.trim() : '';
  const hasWorktree = Boolean(fields.has_worktree || fields.worktree_path);
  const needsReply = Boolean(fields.needs_reply || fields.state === 'waiting_gemini' || fields.pending_tool_call);
  const needsApproval = Boolean(fields.needs_approval || fields.state === 'waiting_approval' || fields.pending_approval);
  const deepLink = typeof fields.deep_link === 'string' && fields.deep_link.trim()
    ? fields.deep_link.trim()
    : buildSidecarDeepLink(fields);
  const fallbackCommand = typeof fields.fallback_command === 'string' && fields.fallback_command.trim()
    ? fields.fallback_command.trim()
    : buildLauncherFallbackCommand(fields);
  return {
    ...fields,
    sidecar_uri: fields.sidecar_uri || SIDECAR_URI,
    deep_link: deepLink,
    fallback_command: fallbackCommand,
    has_worktree: hasWorktree,
    needs_reply: needsReply,
    needs_approval: needsApproval,
    ...(model ? { model } : {}),
    created_at_ms: Number.isFinite(fields.created_at_ms) ? fields.created_at_ms : Date.now(),
  };
}

export function parseDeepLinkHash(hash = '', search = '') {
  const cleanHash = String(hash || '').replace(/^#/, '').trim();
  if (cleanHash) {
    const slash = cleanHash.indexOf('/');
    const tab = (slash < 0 ? cleanHash : cleanHash.slice(0, slash)).trim();
    const rawId = slash < 0 ? '' : cleanHash.slice(slash + 1).trim();
    if (KNOWN_TABS.has(tab)) {
      let id;
      if (rawId) {
        try { id = decodeURIComponent(rawId); } catch { id = rawId; }
      }
      return { tab, id };
    }
  }
  const params = new URLSearchParams(String(search || '').replace(/^\?/, ''));
  const runId = params.get('run');
  if (runId) return { tab: 'live', id: runId };
  const swarmId = params.get('swarm');
  if (swarmId) return { tab: 'swarm', id: swarmId };
  return null;
}

/**
 * @param {any} [loc]
 */
export function resolveDeepLinkLocation(loc = globalThis.location) {
  if (!loc) return null;
  return parseDeepLinkHash(loc.hash || '', loc.search || '');
}

/**
 * @param {any} [loc]
 * @param {any} [hist]
 */
export function syncQueryDeepLinkToHash(loc = globalThis.location, hist = globalThis.history) {
  const route = resolveDeepLinkLocation(loc);
  if (!route) return null;
  const canonicalHash = `#${route.tab}${route.id ? '/' + encodeURIComponent(route.id) : ''}`;
  if (!loc?.hash && canonicalHash && typeof hist?.replaceState === 'function') {
    try {
      const nextUrl = `${loc.pathname || ''}${loc.search || ''}${canonicalHash}`;
      hist.replaceState(null, '', nextUrl);
    } catch { /* Opaque or restricted origins may forbid history mutation. */ }
  }
  return route;
}

/**
 * @param {any} [win]
 * @param {(route: { tab: string, id?: string }) => void} [onRoute]
 */
export function bindDeepLinkHashChange(win = globalThis.window, onRoute) {
  if (!win || typeof win.addEventListener !== 'function') return () => {};
  const listener = () => {
    const route = resolveDeepLinkLocation(win.location);
    if (route) onRoute?.(route);
  };
  win.addEventListener('hashchange', listener);
  return () => win.removeEventListener?.('hashchange', listener);
}
