import { findCacheKeyByNativeSession, getRunLineage, resolveLineageCacheKey, upsertRunLineage } from '../../core/swarm-bus.mjs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';

export const PROXY_PATH = '/v1/codex-proxy';
export const CACHE_PROXY_PATH = '/v1/cache-proxy';

export function createThreadCacheKeys({ sessionsDir, limit = 512, ttl = 2 * 60 * 60 * 1000, now = Date.now } = {}) {
  const entries = new Map();
  function remember(id, entry) {
    entry.updatedAt = now();
    entries.delete(id);
    entries.set(id, entry);
    if (entries.size > limit) entries.delete(entries.keys().next().value);
    return entry;
  }
  const valid = (id) => typeof id === 'string' && id.length > 0 && id.length <= 512;
  function lookup(id, model) {
    if (!valid(id) || (model != null && !valid(model))) return;
    const entry = entries.get(id);
    if (entry && now() - entry.updatedAt < ttl) {
      if (!model || !entry.model || entry.model === model) return remember(id, entry);
    } else entries.delete(id);
    const row = sessionsDir && findCacheKeyByNativeSession(id, { sessionsDir, model });
    if (row) return remember(id, { cacheKey: row.cache_group_key, model: row.model, runId: row.run_id,
      rootThreadId: row.root_thread_id || id });
  }
  function register({ threadId, parentThreadId, swarmId, model, runId, resume, cli = 'codex', protocol = 'openai-responses' }) {
    if (!valid(threadId) || cli !== 'codex' || protocol !== 'openai-responses' || (runId != null && !valid(runId))
        || (model != null && !valid(model)) || (swarmId != null && !valid(swarmId))
        || (parentThreadId != null ? !valid(parentThreadId) : !resume && (!valid(swarmId) || !valid(model)))) {
      throw Object.assign(new Error('Invalid cache-key registration'), { status: 400 });
    }
    const existing = lookup(threadId, model);
    const run = sessionsDir && runId && getRunLineage(runId, { sessionsDir });
    const parent = lookup(parentThreadId);
    const compatible = parent && (!model || !parent.model || parent.model === model);
    // Older app-servers register native forks with just the two thread IDs.
    const row = { run_id: runId || existing?.runId || 'codex-thread:' + threadId,
      native_session_id: threadId, parent_native_session_id: parentThreadId,
      parent_run_id: parent?.runId, fork_mode: parentThreadId ? 'native' : undefined,
      swarm_id: swarmId, cli, protocol, model: model || parent?.model };
    row.cache_group_key = (resume && existing?.cacheKey) || (compatible && parent.cacheKey)
      || (parentThreadId && !parent && resolveLineageCacheKey({ protocol, native_session_id: parentThreadId }))
      || (run?.cli === cli && run.protocol === protocol && run.model === model && run.cache_group_key)
      || resolveLineageCacheKey(row);
    if (sessionsDir) upsertRunLineage(row, { sessionsDir });
    remember(threadId, { cacheKey: row.cache_group_key, rootThreadId: parent?.rootThreadId || parentThreadId || existing?.rootThreadId || threadId,
      model: row.model, runId: row.run_id });
  }
  return { register, lookup, get size() { return entries.size; } };
}

function endToEndHeaders(headers) {
  const result = { ...headers };
  for (const name of ['host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
    'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', ...(headers.connection || '').split(',')]) {
    delete result[name.trim().toLowerCase()];
  }
  return result;
}

function coldStartCacheKey(data, sessionId, turnMetadata) {
  if (data?.prompt_cache_key !== sessionId || data.store !== false || typeof data.model !== 'string'
      || !Array.isArray(data.input) || data.input.length < 3 || typeof data.instructions !== 'string'
      || !Array.isArray(data.tools) || data.previous_response_id != null || data.conversation != null) return;
  let turn;
  try { turn = JSON.parse(turnMetadata); } catch { return; }
  if (turn?.session_id !== sessionId || turn.thread_id !== sessionId || turn.request_kind !== 'turn'
      || turn.window_number !== 0 || typeof turn.sandbox_mode !== 'string') return;
  const prefix = data.input.slice(0, -1);
  const environment = prefix.at(-1);
  const developer = prefix.slice(0, -1);
  const context = environment?.content?.[0]?.text;
  if (data.input.at(-1)?.role !== 'user' || environment?.role !== 'user' || typeof context !== 'string'
      || !/^<environment_context>\n\s*<cwd>.+<\/cwd>/u.test(context) || !context.includes('<permission_profile ')
      || developer.some((item) => item?.role !== 'developer' || item.type !== 'message')
      || !developer.some((item) => Array.isArray(item.content)
        && item.content.some((part) => typeof part?.text === 'string' && part.text.startsWith('<permissions instructions>\n')))) return;
  return createHash('sha256').update(JSON.stringify(['gempt-codex-cold-v1', data.model, turn.sandbox_mode,
    data.instructions, data.tools, developer.map((item) => item.content), environment.content])).digest('hex');
}

export async function proxyCodexRequest(req, res, url, target, keys, prefix = PROXY_PATH) {
  const path = url.pathname.slice(prefix.length);
  const upstream = new URL(target.url + '/v1' + path + url.search);
  const headers = endToEndHeaders(req.headers);
  // Ask the gateway for raw bytes so SSE delivery does not depend on a streaming decoder.
  headers['accept-encoding'] = 'identity';
  req.setTimeout(0);
  res.setTimeout(0);
  req.socket?.setKeepAlive(true, 15_000);
  const nativeAuth = headers['x-gempt-proxy-token'];
  if (!nativeAuth || headers.authorization === 'Bearer ' + nativeAuth) delete headers.authorization;
  delete headers['x-gempt-proxy-token'];
  delete headers['x-gempt-ipc-token'];
  delete headers['x-gempt-key'];
  if (target.key && !headers.authorization && !(nativeAuth && (headers['x-api-key'] || headers['x-goog-api-key'])))
    headers.authorization = 'Bearer ' + target.key;
  let body;
  let streamRemainder = false;
  if (req.method === 'POST' && path === '/responses' && !headers['anthropic-version'] && !headers['x-api-key'] && !headers['x-goog-api-key']
      && (!headers['content-encoding'] || headers['content-encoding'] === 'identity')) {
    const sessionHeaders = ['session_id', 'session-id'];
    const identity = [...sessionHeaders, 'conversation_id', 'conversation-id', 'thread-id'].map((h) => headers[h]).filter(Boolean);
    const headerId = identity.find((id) => keys.lookup(id));
    const codexSession = headers['session-id'] || headers.session_id;
    const coldStartEligible = !headerId && prefix === PROXY_PATH && typeof codexSession === 'string'
      && headers['thread-id'] === codexSession && identity.every((id) => id === codexSession)
      && headers.originator === 'gempt' && typeof headers['x-codex-turn-metadata'] === 'string';
    const maxBytes = 64 * 1024 * 1024;
    const oversized = Number(headers['content-length']) > maxBytes;
    if (headerId || (!oversized && (coldStartEligible || !codexSession || headers['thread-id'] !== codexSession))) {
      const chunks = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        chunks.push(chunk);
        if (size > maxBytes) {
          if (headerId) throw Object.assign(new Error('Responses request too large'), { status: 413 });
          streamRemainder = true;
          break;
        }
      }
      body = Buffer.concat(chunks);
      let data;
      try {
        // Tool schemas and inputs can contain numbers beyond JavaScript's precision.
        if (!streamRemainder) data = JSON.parse(body, (_key, value, context) => typeof value === 'number' ? JSON.rawJSON(context.source) : value);
      } catch { /* Forward malformed payloads for the upstream error response. */ }
      const mapped = keys.lookup(data?.prompt_cache_key, data?.model) || keys.lookup(headerId, data?.model);
      const cacheKey = mapped?.cacheKey ?? (coldStartEligible && data
        && coldStartCacheKey(data, codexSession, headers['x-codex-turn-metadata']));
      if (cacheKey && data && typeof data === 'object' && !Array.isArray(data)) {
        data.prompt_cache_key = cacheKey;
        body = Buffer.from(JSON.stringify(data));
        headers['content-length'] = body.length;
        if (mapped) for (const h of sessionHeaders) if (headers[h]) headers[h] = mapped.cacheKey;
      }
    }
  }
  if (res.destroyed || res.writableEnded) return;
  const transport = upstream.protocol === 'https:' ? https : http;
  const request = transport.request(upstream, { method: req.method, headers });
  request.setTimeout(0);
  request.setSocketKeepAlive(true, 15_000);
  res.once('close', () => {
    if (!res.writableEnded) request.destroy();
  });
  req.once('error', (err) => request.destroy(err));
  const response = new Promise((resolve, reject) => {
    request.once('response', resolve);
    request.once('error', reject);
  });
  if (body && !streamRemainder) request.end(body);
  else {
    if (body) request.write(body);
    req.pipe(request);
  }
  let incoming;
  try { incoming = await response; }
  catch (err) { throw Object.assign(err, { status: 502 }); }
  const responseHeaders = endToEndHeaders(incoming.headers);
  if (/^text\/event-stream\s*(?:;|$)/i.test(responseHeaders['content-type'] || '')) {
    responseHeaders['x-accel-buffering'] = 'no';
    responseHeaders['cache-control'] = [responseHeaders['cache-control'], 'no-cache, no-transform'].filter(Boolean).join(', ');
  }
  res.writeHead(incoming.statusCode, responseHeaders);
  res.flushHeaders();
  await pipeline(incoming, res);
}
