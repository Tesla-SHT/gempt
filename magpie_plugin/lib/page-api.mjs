import { changeProfile } from '../../core/config.mjs';
import { RATIO_RANGES } from './token-ratio.mjs';
import {
  ECONOMICS_RANGES,
  getDispatchActivity,
  initSubscriptionConfig,
  isActivityId,
  listDispatchActivity,
  probeGatewaySettings,
  resetSettings,
  readState,
  readOverview,
  readRoutingSummary,
  readPageMagpieStatus,
  currentRunState,
  readEconomics,
  readRatio,
  setDefaultTier,
  updateSettings,
} from './backend.mjs';

import { LIVE_OPERATIONS, readRunCached, runLiveOperation } from '../../core/live-service.mjs';
import { interruptRun, stateEntries } from '../../core/runs.mjs';
import { resolvePath, withinPath } from '../../core/state.mjs';
import { SWARM_OPERATIONS, runSwarmOperation } from '../../core/swarm-service.mjs';
import { installAgy } from '../../core/agy-install.mjs';
import { loadWorktreeHandlers } from './worktree-api.mjs';

function parseScopeList(value) {
  if (Array.isArray(value)) {
    const cleaned = value.filter((item) => typeof item === 'string' && item.trim()).map((item) => resolvePath(item.trim()));
    return cleaned.length ? cleaned : null;
  }
  if (typeof value === 'string' && value.trim()) return [resolvePath(value.trim())];
  return null;
}

function effectiveWorktreeScope(requestedScope, options) {
  const serverRoots = parseScopeList(options.workspaceScope ?? options.workspaceRoots ?? (options.root ? [options.root] : null));
  const reqRoots = parseScopeList(requestedScope);
  if (!serverRoots) return reqRoots;
  if (!reqRoots) return serverRoots;
  // Never allow client-supplied workspaceScope to widen beyond server workspace roots.
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const narrowed = reqRoots.filter((cand) => serverRoots.some((root) => withinPath(fold(cand), fold(root))));
  return narrowed.length ? narrowed : serverRoots;
}

function resolveWorktreeRunId({ run_id, worktree_path }, sessionsDir) {
  if (typeof run_id === 'string' && run_id.trim()) return { id: run_id.trim(), missing: false };
  if (typeof worktree_path === 'string' && worktree_path.trim()) {
    const target = resolvePath(worktree_path.trim());
    const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    for (const entry of stateEntries(sessionsDir)) {
      try {
        const record = readRunCached(entry.id, sessionsDir, { stat: entry.stat, readonly: true });
        if (record?.worktree_path && fold(resolvePath(record.worktree_path)) === fold(target)) {
          return { id: record.run_id, missing: false };
        }
      } catch { /* Skip unreadable entries. */ }
    }
    return { id: null, missing: true };
  }
  return { id: null, missing: false };
}

function parseWorktreeDiffQuery(searchParams) {
  const opts = /** @type {Record<string, any>} */ ({});
  const file = searchParams.get('file');
  if (file) opts.file = file;
  const files = searchParams.getAll('files').flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
  if (files.length) opts.files = files;
  const offset = searchParams.get('offset');
  if (offset !== null && offset !== '') opts.offset = Number(offset);
  const limit = searchParams.get('limit');
  if (limit !== null && limit !== '') opts.limit = Number(limit);
  const maxPatchBytes = searchParams.get('maxPatchBytes');
  if (maxPatchBytes !== null && maxPatchBytes !== '') opts.maxPatchBytes = Number(maxPatchBytes);
  return opts;
}

export async function dispatchPageApi({ method, url, rawPath = url.pathname, readBody, opaqueOrigin, sidecarWriteAuthorized }, options) {
  const pathname = url.pathname;
  const { configPath, sessionsDir, magpieConfigDir, antigravityPluginDir,
    execEnabled, mcpToolsEnabled, appServer, probeTimeoutMs, agyBinDir } = options;
  const reply = (status, body, type = 'application/json; charset=utf-8') => ({ status, body, type });
  if (options.sidecarJson && method === 'POST' && !sidecarWriteAuthorized) {
    return reply(403, { error: 'invalid origin' });
  }
  const opaqueWriteBlocked = opaqueOrigin && !options.sidecarJson;
  // Validate the raw segment before URL normalization can collapse dot paths.
  const activity = /^\/api\/(requests|sessions)(?:\/(.*))?$/.exec(rawPath);
  if (activity && method === 'GET') {
    const [, kind, encodedId] = activity;
    if (encodedId === undefined) {
      const result = await listDispatchActivity(kind, url.searchParams, sessionsDir, magpieConfigDir, configPath);
      return reply(200, result, typeof result === 'string' ? 'text/csv; charset=utf-8' : undefined);
    }
    let id;
    try { id = decodeURIComponent(encodedId); } catch { /* Invalid percent encoding. */ }
    if (!id || !isActivityId(kind, id)) return reply(400, { error: 'invalid activity id' });
    const result = await getDispatchActivity(kind, id, sessionsDir, magpieConfigDir, configPath);
    return result ? reply(200, result) : reply(404, { error: 'not found' });
  }
  const worktreeRoute = /^\/api\/runs\/([^/]+)\/(worktree-diff|worktree-apply|worktree-discard)$/.exec(rawPath);
  if (worktreeRoute) {
    const [, id, action] = worktreeRoute;
    const expectedMethod = action === 'worktree-diff' ? 'GET' : 'POST';
    if (method !== expectedMethod) return reply(405, { error: 'method not allowed' });
    if (method === 'POST' && opaqueWriteBlocked) return reply(403, { error: 'invalid origin' });
    const body = method === 'POST' ? await readBody() : null;
    const scope = effectiveWorktreeScope(
      method === 'POST' ? body?.workspaceScope : url.searchParams.get('workspaceScope'),
      options,
    );
    const handlers = await loadWorktreeHandlers({ sessionsDir, configPath: options.configPath, env: options.env, ...(scope ? { workspaceScope: scope } : {}) });
    let result;
    if (action === 'worktree-diff') {
      result = await handlers.diff(id, parseWorktreeDiffQuery(url.searchParams));
    } else if (action === 'worktree-apply') {
      result = await handlers.apply(id, {
        ...(body && typeof body === 'object' ? body : {}),
        check: body?.check === true,
        files: body?.files,
        threeWay: body?.threeWay === true,
        exportBranch: body?.exportBranch,
      });
    } else {
      result = await handlers.discard(id, {
        ...(body && typeof body === 'object' ? body : {}),
        allowActive: body?.allowActive === true || body?.force === true,
      });
    }
    return reply(result.status, result.body);
  }
  const unifiedWorktree = /^\/api\/worktree\/(diff|apply|discard)$/.exec(pathname)?.[1];
  if (unifiedWorktree) {
    const expectedMethod = unifiedWorktree === 'diff' ? 'GET' : 'POST';
    if (method !== expectedMethod) return reply(405, { error: 'method not allowed' });
    if (method === 'POST' && opaqueWriteBlocked) return reply(403, { error: 'invalid origin' });
    const body = method === 'POST' ? await readBody() : null;
    const lookup = method === 'GET'
      ? { run_id: url.searchParams.get('run_id'), worktree_path: url.searchParams.get('worktree_path') }
      : { run_id: body?.run_id, worktree_path: body?.worktree_path };
    const resolved = resolveWorktreeRunId(lookup, sessionsDir);
    if (!resolved.id) {
      return reply(
        resolved.missing ? 404 : 400,
        { ok: false, error: resolved.missing ? 'No run found for worktree_path.' : 'run_id or worktree_path is required.', code: resolved.missing ? 'worktree_not_found' : 'invalid_run_id' },
      );
    }
    const scope = effectiveWorktreeScope(
      method === 'POST' ? body?.workspaceScope : url.searchParams.get('workspaceScope'),
      options,
    );
    const handlers = await loadWorktreeHandlers({ sessionsDir, configPath: options.configPath, env: options.env, ...(scope ? { workspaceScope: scope } : {}) });
    let result;
    if (unifiedWorktree === 'diff') {
      result = await handlers.diff(resolved.id, parseWorktreeDiffQuery(url.searchParams));
    } else if (unifiedWorktree === 'apply') {
      result = await handlers.apply(resolved.id, {
        ...(body && typeof body === 'object' ? body : {}),
        check: body?.check === true,
        files: body?.files,
        threeWay: body?.threeWay === true,
        exportBranch: body?.exportBranch,
      });
    } else {
      result = await handlers.discard(resolved.id, {
        ...(body && typeof body === 'object' ? body : {}),
        allowActive: body?.allowActive === true || body?.force === true,
      });
    }
    return reply(result.status, result.body);
  }
  if (pathname === '/api/live/events' || pathname === '/api/swarm/events') {
    if (method !== 'GET') return reply(405, { error: 'method not allowed' });
    return reply(200, { ok: true, sse: false, channel: pathname === '/api/swarm/events' ? 'swarm' : 'live', ts: Date.now() });
  }
  const live = /^\/api\/live\/(runs|stream|checkpoint-diff|steer|interrupt|reply|approve|rollback|retry)$/.exec(pathname)?.[1];
  if (live) {
    const read = live === 'runs' || live === 'stream' || live === 'checkpoint-diff';
    if (method !== (read ? 'GET' : 'POST')) return reply(405, { error: 'method not allowed' });
    if (!read && opaqueWriteBlocked) return reply(403, { error: 'invalid origin' });
    const args = read ? Object.fromEntries([...url.searchParams].map(([key, value]) => {
      const field = Object.hasOwn(LIVE_OPERATIONS[live].properties, key) && LIVE_OPERATIONS[live].properties[key];
      return [key, field?.type === 'integer' && /^\d+$/.test(value) ? Number(value)
        : field?.type === 'boolean' && ['true', 'false'].includes(value) ? value === 'true' : value];
    })) : await readBody();
    if (live === 'runs') {
      args.scope ??= options.conversationId === undefined ? 'all' : 'session';
      args.limit ??= 50;
    }
    const data = await runLiveOperation(live, args, options);
    return reply(200, data);
  }
  const swarmOp = pathname === '/api/swarm' ? 'snapshot' : pathname === '/api/frame' ? 'frame'
    : /^\/api\/swarm\/(list|overview|board|post|add|action|raw|snapshot|messages|frame|feedback)$/.exec(pathname)?.[1];
  if (swarmOp) {
    const read = !['post', 'add', 'action', 'feedback'].includes(swarmOp);
    if (method !== (read ? 'GET' : 'POST')) return reply(405, { error: 'method not allowed' });
    if (!read && opaqueWriteBlocked) return reply(403, { error: 'invalid origin' });
    const args = read ? Object.fromEntries([...url.searchParams].map(([key, value]) => {
      const field = Object.hasOwn(SWARM_OPERATIONS[swarmOp].properties, key) && SWARM_OPERATIONS[swarmOp].properties[key];
      return [key, field?.type === 'integer' && /^\d+$/.test(value) ? Number(value)
        : field?.type === 'boolean' && ['true', 'false', '1', '0'].includes(value) ? ['true', '1'].includes(value) : value];
    })) : await readBody();
    if (swarmOp === 'list') {
      args.scope ??= options.conversationId === undefined ? 'all' : 'session';
    }
    const data = await runSwarmOperation(swarmOp, args, options);
    return swarmOp === 'frame' && data.bytes ? reply(200, data.bytes, data.mime) : reply(200, data);
  }
  const policyRoute = ['/api/summary', '/api/overview', '/api/state', '/api/token-ratio', '/api/economics', '/api/settings', '/api/tier', '/api/profiles'].includes(pathname);
  function requestedScope(value) {
    if (value == null) return options.conversationId ? 'conversation' : 'global';
    if (value === 'global' || (value === 'conversation' && options.conversationId)) return value;
    return null;
  }
  if (policyRoute && method === 'GET') {
    if (!options.sidecarJson && !options.conversationId) options = { ...options, conversationId: url.searchParams.get('conversationId') || null };
    const scope = requestedScope(url.searchParams.get('scope'));
    if (!scope) return reply(400, { error: 'Invalid or unbound settings scope.' });
    options = { ...options, scope };
  }
  if (method === 'GET') {
    if (pathname === '/api/summary') return reply(200, readRoutingSummary(options));
    if (pathname === '/api/magpie-status') {
      return reply(200, await readPageMagpieStatus({ ...options, force: url.searchParams.get('force') === '1' }));
    }
    if (pathname === '/api/models') {
      const status = await readPageMagpieStatus({ ...options, force: url.searchParams.get('force') === '1' });
      return reply(200, {
        ok: true,
        reachable: Boolean(status.reachable),
        models: Array.isArray(status.models) ? status.models : [],
        codex_models: Array.isArray(status.codex_models) ? status.codex_models : [],
        openai_models: Array.isArray(status.openai_models) ? status.openai_models : [],
      });
    }
    if (pathname === '/api/active-runs') return reply(200, await currentRunState(options));
    if (pathname === '/api/overview') return reply(200, await readOverview(options));
    if (pathname === '/api/token-ratio') {
      const range = url.searchParams.get('range') ?? '24h';
      if (!RATIO_RANGES.includes(range)) return reply(400, { error: 'invalid range' });
      return reply(200, await readRatio({ ...options, range }));
    }
    if (pathname === '/api/economics') {
      const range = url.searchParams.get('range') ?? '7d';
      if (!ECONOMICS_RANGES.includes(range)) return reply(400, { error: 'invalid range' });
      const rawLimit = url.searchParams.get('limit');
      let limit = 25;
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit) || Number(rawLimit) > 200) return reply(400, { error: 'invalid limit' });
        limit = Number(rawLimit);
      }
      return reply(200, readEconomics({ ...options, range, limit }));
    }
  }
  if (method === 'POST' && pathname === '/api/install-agy') {
    if (opaqueOrigin) return reply(403, { error: 'invalid origin' });
    return reply(200, await installAgy({ target: antigravityPluginDir, binDir: agyBinDir }));
  }
  if (method === 'POST' && pathname === '/api/app-server/restart') {
    if (opaqueWriteBlocked) return reply(403, { error: 'invalid origin' });
    if (!appServer) return reply(503, { error: 'shared Codex app-server management is disabled' });
    const body = await readBody();
    const result = await appServer.restart({ force: body?.force === true });
    return reply(result.status || (result.ok ? 200 : 500), result);
  }
  const interrupt = /^\/api\/runs\/(.*?)\/interrupt$/.exec(rawPath);
  if (method === 'POST' && interrupt) {
    if (opaqueWriteBlocked) return reply(403, { error: 'invalid origin' });
    const id = interrupt[1];
    if (id.length !== 32 || !/^[a-f0-9]+$/.test(id)) return reply(400, { error: 'invalid run_id' });
    if (appServer) return reply(200, await appServer.interruptRun(id, sessionsDir));
    return reply(200, await interruptRun(id, { configPath, sessionsDir, env: options.env, connect: options.connect }));
  }
  if (method === 'GET' && pathname === '/api/state') {
    const ratioRange = url.searchParams.get('ratio_range') ?? '24h';
    if (!RATIO_RANGES.includes(ratioRange)) {
      return reply(400, { error: 'invalid ratio_range' });
    }
    if (url.searchParams.get('probe') === '1' && appServer) {
      await appServer.ensureRunning({ probe: true });
    }
    const state = await readState({
      configPath,
      sessionsDir,
      magpieConfigDir,
      antigravityPluginDir,
      agyBinDir,
      execEnabled,
      mcpToolsEnabled,
      appServer,
      ratioRange,
      probeTimeoutMs,
      env: options.env, conversationId: options.conversationId, scope: options.scope,
    });
    return reply(200, state);
  }
  if (method === 'POST' && pathname === '/api/init') {
    const result = await initSubscriptionConfig({ configPath, magpieConfigDir, probeTimeoutMs });
    return reply(result.status, result);
  }
  if (method === 'POST' && (pathname === '/api/probe-gateway' || pathname === '/api/reset-settings')) {
    const body = await readBody();
    const result = pathname === '/api/probe-gateway' ? await probeGatewaySettings(body, options) : resetSettings(body, options);
    return reply(result.status, result);
  }
  if (method === 'POST' && ['/api/tier', '/api/settings', '/api/profiles'].includes(pathname)) {
    const body = await readBody();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'Invalid settings.' });
    const { scope: requested, conversationId, ...settings } = body;
    if (conversationId != null && (typeof conversationId !== 'string' || options.sidecarJson && options.conversationId !== conversationId)) {
      return reply(400, { error: 'Invalid conversation binding.' });
    }
    if (!options.sidecarJson && !options.conversationId) options = { ...options, conversationId };
    const scope = requestedScope(requested);
    if (!scope) return reply(400, { error: 'Invalid or unbound settings scope.' });
    const target = { configPath, magpieConfigDir, probeTimeoutMs, conversationId: options.conversationId, scope };
    let result;
    if (pathname === '/api/profiles') result = changeProfile(settings, target);
    else if (pathname === '/api/tier' && scope === 'global') result = setDefaultTier(settings.tier, target);
    else result = await updateSettings(pathname === '/api/tier' ? { default_tier: settings.tier } : settings, target);
    return reply(result.status, result);
  }
  return reply(404, { error: 'not found' });
}
