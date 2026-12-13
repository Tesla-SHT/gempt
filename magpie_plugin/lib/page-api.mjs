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

import { LIVE_OPERATIONS, runLiveOperation } from '../../core/live-service.mjs';
import { interruptRun } from '../../core/runs.mjs';
import { SWARM_OPERATIONS, runSwarmOperation } from '../../core/swarm-service.mjs';
import { installAgy } from '../../core/agy-install.mjs';
import { loadWorktreeHandlers } from './worktree-api.mjs';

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
  const worktreeRoute = /^\/api\/runs\/([^/]+)\/(worktree-diff|worktree-apply)$/.exec(rawPath);
  if (worktreeRoute) {
    const [, id, action] = worktreeRoute;
    const expectedMethod = action === 'worktree-diff' ? 'GET' : 'POST';
    if (method !== expectedMethod) return reply(405, { error: 'method not allowed' });
    if (method === 'POST' && opaqueWriteBlocked) return reply(403, { error: 'invalid origin' });
    const handlers = await loadWorktreeHandlers({ sessionsDir, env: options.env });
    const result = action === 'worktree-diff' ? await handlers.diff(id) : await handlers.apply(id, await readBody());
    return reply(result.status, result.body);
  }
  const live = /^\/api\/live\/(runs|stream|steer|interrupt|reply)$/.exec(pathname)?.[1];
  if (live) {
    const read = live === 'runs' || live === 'stream';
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
    : /^\/api\/swarm\/(list|overview|board|post|action|raw|snapshot|messages|frame|feedback)$/.exec(pathname)?.[1];
  if (swarmOp) {
    const read = !['post', 'action', 'feedback'].includes(swarmOp);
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
