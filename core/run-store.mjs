import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSessionsDir } from './config.mjs';
import { openDatabaseSync } from './sqlite.mjs';
import { resolvePath, withinPath } from './state.mjs';

const SCHEMA_VERSION = 4;
const PUBLISH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS publish_receipts (
  receipt_id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, run_id TEXT, workflow_id TEXT, swarm_id TEXT, race_id TEXT,
  worktree_path TEXT NOT NULL, target_cwd TEXT NOT NULL, base_head_before TEXT, target_head_after TEXT,
  patch_sha256 TEXT NOT NULL, files_json TEXT NOT NULL, verify_cmd TEXT, approval_id TEXT, approval_run_id TEXT,
  approval_policy TEXT NOT NULL, authorization TEXT, status TEXT NOT NULL, verify_ok INTEGER, verify_exit_code INTEGER,
  verify_output_tail TEXT, rollback_confirmed INTEGER, rollback_error TEXT, conflict_cleaned INTEGER, cleanup_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_publish_run ON publish_receipts(run_id, created_at);
`;
const RUN_ID_RE = /^[a-f0-9]{32}$/;
const META_COLUMNS = 'run_id, host_conversation_id, state, updated_at, created_at, root_run_id, parent_run_id, session_id, mtime_ms, size, dev, CAST(ino AS REAL) AS ino, ctime_ms';
const FULL_COLUMNS = `${META_COLUMNS}, state_json`;
const BASE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  host_conversation_id TEXT,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  root_run_id TEXT,
  parent_run_id TEXT,
  session_id TEXT,
  mtime_ms REAL,
  size INTEGER,
  dev INTEGER,
  ino INTEGER,
  ctime_ms REAL,
  finished_at TEXT,
  source_cwd TEXT,
  remote_turn_unconfirmed INTEGER DEFAULT 0,
  state_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_host_conversation_id ON runs(host_conversation_id);
CREATE INDEX IF NOT EXISTS idx_runs_state ON runs(state);
CREATE INDEX IF NOT EXISTS idx_runs_updated_at ON runs(updated_at);
CREATE INDEX IF NOT EXISTS idx_runs_created_at ON runs(created_at);
CREATE INDEX IF NOT EXISTS idx_runs_root_run_id ON runs(root_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_parent_run_id ON runs(parent_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_session_id ON runs(session_id);
CREATE INDEX IF NOT EXISTS idx_runs_host_state_updated ON runs(host_conversation_id, state, updated_at);
CREATE INDEX IF NOT EXISTS idx_runs_meta_updated ON runs(updated_at DESC, run_id DESC, host_conversation_id, state, created_at, root_run_id, parent_run_id, session_id, mtime_ms, size, dev, ino, ctime_ms);
CREATE INDEX IF NOT EXISTS idx_runs_meta_host_updated ON runs(host_conversation_id, updated_at DESC, run_id DESC, state, created_at, root_run_id, parent_run_id, session_id, mtime_ms, size, dev, ino, ctime_ms);
`;
const INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_runs_host_finished ON runs(host_conversation_id, state, finished_at DESC);
DROP INDEX IF EXISTS idx_runs_state_active;
CREATE INDEX IF NOT EXISTS idx_runs_state_active ON runs(state) WHERE state IN ('queued','running','waiting_gemini','waiting_approval');
CREATE INDEX IF NOT EXISTS idx_runs_remote_unconfirmed ON runs(remote_turn_unconfirmed) WHERE remote_turn_unconfirmed = 1;
`;

const POOLED_STORES_MAX = 8;
const POOLED_IDLE_MS = 30_000;
const POOLED_TEST_IDLE_MS = 2_000;
const SYNC_CACHE_MAX = 32;
const pooledRunStores = new Map();
const syncStateCache = new Map();
const unindexedIdsByDir = new Map();
let exitHookRegistered = false;

function isTestProcess() {
  return process.execArgv.includes('--test')
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.argv.some((arg) => /(?:^|[\\/])test_[^\\/]+\.m?js$/i.test(arg));
}

function safeResolvePath(path) {
  try { return resolvePath(path); } catch { return path; }
}

function sameOrChildPath(candidate, root) {
  if (!candidate || !root) return false;
  if (process.platform === 'win32') return withinPath(candidate.toLowerCase(), root.toLowerCase());
  return withinPath(candidate, root);
}

const disabled = () => {
  const disable = String(process.env.GEMPT_DISABLE_RUN_INDEX ?? '').trim().toLowerCase();
  if (disable) return ['1', 'true', 'yes', 'on'].includes(disable);
  return ['0', 'false', 'off', 'no'].includes(String(process.env.GEMPT_RUN_INDEX ?? '').trim().toLowerCase());
};

function shouldPoolRunStore() {
  const explicit = String(process.env.GEMPT_RUN_STORE_POOL ?? '').trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(explicit)) return false;
  if (['1', 'true', 'yes', 'on'].includes(explicit)) return true;
  if (process.platform !== 'win32') return true;
  return !isTestProcess();
}

const iso = (value, fallback) => {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return fallback;
};

function indexTimes(record, stat) {
  const fallback = new Date(stat?.mtimeMs ?? Date.now()).toISOString();
  const created = iso(record.created_at, fallback);
  const updated = iso(record.progress?.updated_at, iso(record.updated_at,
    iso(record.finished_at, iso(record.started_at, created))));
  return { created_at: created, updated_at: updated };
}

function parseState(raw, runId) {
  try {
    const record = JSON.parse(raw);
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    if (record.run_id && record.run_id !== runId) return null;
    if (typeof record.state !== 'string') return null;
    return record.run_id ? record : { ...record, run_id: runId };
  } catch {
    return null;
  }
}

function rowEntry(row, includeState = true) {
  if (!row) return null;
  const record = includeState ? parseState(row.state_json, row.run_id) : null;
  if (includeState && !record) return null;
  const stat = row.mtime_ms == null ? null : {
    mtimeMs: Number(row.mtime_ms), size: Number(row.size || 0), dev: Number(row.dev || 0),
    ino: Number(row.ino || 0), ctimeMs: Number(row.ctime_ms || 0),
  };
  return {
    id: row.run_id, record, stat, mtime: stat?.mtimeMs ?? Date.parse(row.updated_at),
    updated_at: row.updated_at, created_at: row.created_at,
    host_conversation_id: row.host_conversation_id ?? record?.host_conversation_id ?? null,
    state: row.state ?? record?.state ?? null,
    root_run_id: row.root_run_id ?? record?.root_run_id ?? null,
    parent_run_id: row.parent_run_id ?? record?.parent_run_id ?? null,
    session_id: row.session_id ?? record?.session_id ?? null,
  };
}

function rowSourceCwd(record) {
  if (typeof record?.source_cwd === 'string' && record.source_cwd) return record.source_cwd;
  return typeof record?.cwd === 'string' && record.cwd ? record.cwd : null;
}

function upsertRow(conn, record, stat, { onlyIfMissing = false } = /** @type {Record<string, any>} */ ({})) {
  if (!RUN_ID_RE.test(record?.run_id || '') || typeof record.state !== 'string') return null;
  const times = indexTimes(record, stat);
  const finishedAt = record.finished_at ? iso(record.finished_at, null) : null;
  const sourceCwd = rowSourceCwd(record);
  const remoteUnconfirmed = record.remote_turn_unconfirmed ? 1 : 0;
  const values = [
    record.run_id, record.host_conversation_id ?? null, record.state, times.updated_at, times.created_at,
    record.root_run_id ?? null, record.parent_run_id ?? null, record.session_id ?? null, JSON.stringify(record),
    stat?.mtimeMs ?? null, stat?.size ?? null, stat?.dev ?? null, stat?.ino ?? null, stat?.ctimeMs ?? null,
    finishedAt, sourceCwd, remoteUnconfirmed,
  ];
  const conflict = onlyIfMissing ? 'ON CONFLICT(run_id) DO NOTHING' : `ON CONFLICT(run_id) DO UPDATE SET
    host_conversation_id=excluded.host_conversation_id, state=excluded.state, updated_at=excluded.updated_at,
    created_at=excluded.created_at, root_run_id=excluded.root_run_id, parent_run_id=excluded.parent_run_id,
    session_id=excluded.session_id, state_json=excluded.state_json, mtime_ms=excluded.mtime_ms,
    size=excluded.size, dev=excluded.dev, ino=excluded.ino, ctime_ms=excluded.ctime_ms,
    finished_at=excluded.finished_at, source_cwd=excluded.source_cwd, remote_turn_unconfirmed=excluded.remote_turn_unconfirmed`;
  conn.run(`INSERT INTO runs (run_id, host_conversation_id, state, updated_at, created_at, root_run_id,
    parent_run_id, session_id, state_json, mtime_ms, size, dev, ino, ctime_ms, finished_at, source_cwd, remote_turn_unconfirmed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ${conflict}`, ...values);
  return record.run_id;
}

function backfill(conn, sessionsDir) {
  const runs = join(sessionsDir, 'runs');
  let entries;
  try { entries = readdirSync(runs, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_ID_RE.test(entry.name)) continue;
    const file = join(runs, entry.name, 'state.json');
    let raw, stat;
    try {
      stat = statSync(file);
      raw = readFileSync(file, 'utf8');
    } catch { continue; }
    const record = parseState(raw, entry.name);
    if (record) upsertRow(conn, record, stat, { onlyIfMissing: true });
  }
}

export function resolveRunDbPath(sessionsDir) {
  return join(resolveSessionsDir(sessionsDir), 'runs.sqlite');
}

export function runStoreEnabled() {
  return !disabled();
}

export function withPublishStoreSync(sessionsDir, operation) {
  if (!disabled()) return withRunStoreSync(sessionsDir, operation, undefined, { retryOnReset: true });
  const db = openDatabaseSync(resolveRunDbPath(sessionsDir));
  try {
    db.exec(PUBLISH_SCHEMA_SQL);
    return operation(db);
  } finally {
    db.close();
  }
}

function disposePooledEntry(dbPath, entry) {
  if (!entry) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  if (pooledRunStores.get(dbPath) === entry) pooledRunStores.delete(dbPath);
  if (entry.closed) return;
  entry.closed = true;
  try { entry.db.close(); } catch { /* Ignore close errors on stale handles. */ }
}

export function getRunStorePoolSize() {
  return pooledRunStores.size;
}

export function listPooledRunStorePaths() {
  return [...pooledRunStores.keys()];
}

export function closeRunStoreCache(sessionsDir) {
  if (sessionsDir !== undefined) {
    const resolved = resolveSessionsDir(sessionsDir);
    const canonical = safeResolvePath(resolved);
    const targetDbPath = resolveRunDbPath(resolved);
    const canonicalDbPath = safeResolvePath(targetDbPath);
    for (const [dbPath, entry] of [...pooledRunStores.entries()]) {
      if (dbPath === targetDbPath
          || entry.canonicalDbPath === canonicalDbPath
          || sameOrChildPath(dbPath, resolved)
          || sameOrChildPath(entry.canonicalDbPath, canonical)) {
        disposePooledEntry(dbPath, entry);
      }
    }
    for (const key of [...syncStateCache.keys()]) {
      if (key === resolved || sameOrChildPath(key, resolved) || sameOrChildPath(safeResolvePath(key), canonical)) {
        syncStateCache.delete(key);
      }
    }
    for (const key of [...unindexedIdsByDir.keys()]) {
      if (key === resolved || sameOrChildPath(key, resolved) || sameOrChildPath(safeResolvePath(key), canonical)) {
        unindexedIdsByDir.delete(key);
      }
    }
    return;
  }
  for (const [dbPath, entry] of [...pooledRunStores.entries()]) disposePooledEntry(dbPath, entry);
  syncStateCache.clear();
  unindexedIdsByDir.clear();
}

function scheduleIdleClose(dbPath, entry) {
  if (entry.timer) clearTimeout(entry.timer);
  const idleMs = isTestProcess() ? POOLED_TEST_IDLE_MS : POOLED_IDLE_MS;
  entry.timer = setTimeout(() => disposePooledEntry(dbPath, entry), idleMs);
  entry.timer.unref?.();
}

function borrowRunStoreSync(sessionsDir) {
  if (disabled()) return null;
  const resolved = resolveSessionsDir(sessionsDir);
  const dbPath = resolveRunDbPath(resolved);
  const existing = pooledRunStores.get(dbPath);
  if (existing) {
    const stat = !existing.closed ? statSync(dbPath, { throwIfNoEntry: false }) : null;
    if (stat && stat.dev === existing.dev && stat.ino === existing.ino) {
      pooledRunStores.delete(dbPath);
      pooledRunStores.set(dbPath, existing);
      scheduleIdleClose(dbPath, existing);
      return existing.db;
    }
    disposePooledEntry(dbPath, existing);
    syncStateCache.delete(resolved);
  }
  const db = openRunStoreSync(resolved);
  if (!db) return null;
  const stat = statSync(dbPath, { throwIfNoEntry: false });
  const entry = {
    db,
    dbPath,
    canonicalDbPath: safeResolvePath(dbPath),
    dev: stat?.dev ?? null,
    ino: stat?.ino ?? null,
    timer: null,
    closed: false,
  };
  if (pooledRunStores.size >= POOLED_STORES_MAX) {
    const oldestKey = pooledRunStores.keys().next().value;
    disposePooledEntry(oldestKey, pooledRunStores.get(oldestKey));
  }
  pooledRunStores.set(dbPath, entry);
  scheduleIdleClose(dbPath, entry);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', () => closeRunStoreCache());
    process.once('beforeExit', () => closeRunStoreCache());
  }
  return db;
}

export function openRunStoreSync(sessionsDir, { backfill: shouldBackfill = true } = /** @type {Record<string, any>} */ ({})) {
  if (disabled()) return null;
  const resolved = resolveSessionsDir(sessionsDir);
  mkdirSync(resolved, { recursive: true });
  const db = openDatabaseSync(resolveRunDbPath(resolved));
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    const initialize = () => {
      const version = Number(db.get('PRAGMA user_version')?.user_version || 0);
      const table = db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'");
      if (version >= SCHEMA_VERSION && table) return;
      db.exec(BASE_SCHEMA_SQL);
      if (table) {
        const cols = new Set(db.all("PRAGMA table_info('runs')").map((c) => c.name));
        let added = false;
        if (!cols.has('finished_at')) { db.exec('ALTER TABLE runs ADD COLUMN finished_at TEXT'); added = true; }
        if (!cols.has('source_cwd')) { db.exec('ALTER TABLE runs ADD COLUMN source_cwd TEXT'); added = true; }
        if (!cols.has('remote_turn_unconfirmed')) { db.exec('ALTER TABLE runs ADD COLUMN remote_turn_unconfirmed INTEGER DEFAULT 0'); added = true; }
        if (added || version < 3) {
          for (const row of db.all('SELECT run_id, state_json FROM runs')) {
            const rec = parseState(row.state_json, row.run_id);
            if (!rec) continue;
            db.run('UPDATE runs SET finished_at=?, source_cwd=?, remote_turn_unconfirmed=? WHERE run_id=?',
              rec.finished_at ? iso(rec.finished_at, null) : null,
              rowSourceCwd(rec),
              rec.remote_turn_unconfirmed ? 1 : 0,
              row.run_id);
          }
        }
      }
      db.exec(INDEX_SQL);
      if (shouldBackfill && (!table || version < 1)) backfill(db, resolved);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    };
    if (Number(db.get('PRAGMA user_version')?.user_version || 0) < SCHEMA_VERSION
        || !db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'")) {
      db.transaction(initialize);
    }
    db.exec(PUBLISH_SCHEMA_SQL);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function openRunStore(sessionsDir, options) {
  return openRunStoreSync(sessionsDir, options);
}

export function withRunStoreSync(sessionsDir, fn, existingDb, { retryOnReset = false } = /** @type {Record<string, any>} */ ({})) {
  if (existingDb) return fn(existingDb);
  if (disabled()) return null;
  if (!shouldPoolRunStore()) {
    const db = openRunStoreSync(sessionsDir);
    if (!db) return null;
    try { return fn(db); } finally { db.close(); }
  }
  const db = borrowRunStoreSync(sessionsDir);
  if (!db) return null;
  try {
    return fn(db);
  } catch (error) {
    closeRunStoreCache(sessionsDir);
    if (!retryOnReset) throw error;
    const fresh = borrowRunStoreSync(sessionsDir);
    if (!fresh) return null;
    return fn(fresh);
  }
}

export async function withRunStore(sessionsDir, fn, existingDb, options = /** @type {Record<string, any>} */ ({})) {
  if (existingDb) return fn(existingDb);
  if (disabled()) return null;
  if (!shouldPoolRunStore()) {
    const db = await openRunStore(sessionsDir);
    if (!db) return null;
    try { return await fn(db); } finally { db.close(); }
  }
  const db = borrowRunStoreSync(sessionsDir);
  if (!db) return null;
  try {
    return await fn(db);
  } catch (error) {
    closeRunStoreCache(sessionsDir);
    if (!options?.retryOnReset) throw error;
    const fresh = borrowRunStoreSync(sessionsDir);
    if (!fresh) return null;
    return await fn(fresh);
  }
}

export function upsertRunIndex(record, { sessionsDir, db, stat } = /** @type {Record<string, any>} */ ({})) {
  if (disabled() || !RUN_ID_RE.test(record?.run_id || '')) return null;
  return withRunStoreSync(sessionsDir, (conn) => upsertRow(conn, record, stat
    ?? statSync(join(resolveSessionsDir(sessionsDir), 'runs', record.run_id, 'state.json'), { throwIfNoEntry: false })), db);
}

export function removeRunIndex(runId, { sessionsDir, db } = /** @type {Record<string, any>} */ ({})) {
  if (disabled() || !RUN_ID_RE.test(runId || '')) return false;
  return Boolean(withRunStoreSync(sessionsDir, (conn) => conn.run('DELETE FROM runs WHERE run_id=?', runId).changes, db));
}

export function readIndexedRunEntry(runId, { sessionsDir, db, includeState = true } = /** @type {Record<string, any>} */ ({})) {
  if (disabled() || !RUN_ID_RE.test(runId || '')) return null;
  const columns = includeState ? FULL_COLUMNS : META_COLUMNS;
  return withRunStoreSync(sessionsDir, (conn) => rowEntry(conn.get(`SELECT ${columns} FROM runs WHERE run_id=?`, runId), includeState), db, { retryOnReset: true });
}

export function readIndexedRun(runId, options = /** @type {Record<string, any>} */ ({})) {
  return readIndexedRunEntry(runId, options)?.record ?? null;
}

function buildRunQuery(options, columns) {
  const {
    hostConversationId, hostConversationIds, includeNullHost = false, state, states,
    rootRunId, parentRunId, sessionId, updatedSince, limit, orderActiveFirst = false,
  } = options;
  const where = [], params = [];
  if (hostConversationId !== undefined) {
    if (hostConversationId === null) where.push('host_conversation_id IS NULL');
    else { where.push('host_conversation_id=?'); params.push(hostConversationId); }
  }
  if (Array.isArray(hostConversationIds)) {
    const cleanIds = hostConversationIds.filter((value) => typeof value === 'string' && value);
    if (!cleanIds.length) {
      if (includeNullHost) where.push('host_conversation_id IS NULL');
      else return { empty: true, sql: '', params: [] };
    } else {
      const clause = `host_conversation_id IN (${cleanIds.map(() => '?').join(',')})`;
      where.push(includeNullHost ? `(${clause} OR host_conversation_id IS NULL)` : clause);
      params.push(...cleanIds);
    }
  }
  const wantedStates = states ?? (state !== undefined ? [state] : null);
  if (wantedStates) {
    if (!wantedStates.length) return { empty: true, sql: '', params: [] };
    where.push(`state IN (${wantedStates.map(() => '?').join(',')})`);
    params.push(...wantedStates);
  }
  if (rootRunId !== undefined) { where.push('root_run_id=?'); params.push(rootRunId ?? null); }
  if (parentRunId !== undefined) { where.push('parent_run_id=?'); params.push(parentRunId ?? null); }
  if (sessionId !== undefined) { where.push('session_id=?'); params.push(sessionId ?? null); }
  if (updatedSince !== undefined) { where.push('updated_at>=?'); params.push(iso(updatedSince, updatedSince)); }
  let sql = `SELECT ${columns} FROM runs`;
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += orderActiveFirst
    ? " ORDER BY CASE WHEN state IN ('queued','running','waiting_gemini','waiting_approval') THEN 0 ELSE 1 END, updated_at DESC, run_id DESC"
    : ' ORDER BY updated_at DESC, run_id DESC';
  if (limit !== undefined && Number.isFinite(Number(limit))) {
    sql += ' LIMIT ?';
    params.push(Math.max(0, Math.floor(Number(limit) || 0)));
  }
  return { empty: false, sql, params };
}

export function listIndexedRunEntries(options = /** @type {Record<string, any>} */ ({})) {
  const { sessionsDir, db, includeState = true } = options;
  if (disabled()) return null;
  const query = buildRunQuery(options, includeState ? FULL_COLUMNS : META_COLUMNS);
  if (query.empty) return [];
  return withRunStoreSync(sessionsDir, (conn) => conn
    .all(query.sql, ...query.params)
    .map((row) => rowEntry(row, includeState)).filter(Boolean), db, { retryOnReset: true });
}

export function listIndexedRuns(options = /** @type {Record<string, any>} */ ({})) {
  const entries = listIndexedRunEntries({ ...options, includeState: true });
  return entries ? entries.map((entry) => entry.record) : null;
}

export function listRecentHostRuns({ sessionsDir, db, hostConversationId, states = ['finished'], sinceIso, limit = 20 } = /** @type {Record<string, any>} */ ({})) {
  if (disabled()) return null;
  if (Array.isArray(states) && !states.length) return [];
  const where = [];
  const params = [];
  if (hostConversationId !== undefined) {
    if (hostConversationId === null) where.push('host_conversation_id IS NULL');
    else { where.push('host_conversation_id=?'); params.push(hostConversationId); }
  }
  if (Array.isArray(states)) {
    where.push(`state IN (${states.map(() => '?').join(',')})`);
    params.push(...states);
  }
  if (sinceIso !== undefined && sinceIso !== null) {
    where.push('COALESCE(finished_at, updated_at) >= ?');
    params.push(iso(sinceIso, sinceIso));
  }
  let sql = `SELECT ${FULL_COLUMNS} FROM runs`;
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY COALESCE(finished_at, updated_at) DESC, run_id DESC';
  if (limit !== undefined && Number.isFinite(Number(limit))) {
    sql += ' LIMIT ?';
    params.push(Math.max(0, Math.floor(Number(limit) || 0)));
  }
  return withRunStoreSync(sessionsDir, (conn) => conn
    .all(sql, ...params)
    .map((row) => rowEntry(row, true)?.record)
    .filter(Boolean), db, { retryOnReset: true });
}

export function listActiveRunRecords({ sessionsDir, db, includeUnconfirmed = true } = /** @type {Record<string, any>} */ ({})) {
  if (disabled()) return null;
  const sql = includeUnconfirmed
    ? `SELECT ${FULL_COLUMNS} FROM runs WHERE state IN ('queued','running','waiting_gemini','waiting_approval')
       UNION
       SELECT ${FULL_COLUMNS} FROM runs WHERE remote_turn_unconfirmed = 1
       ORDER BY updated_at DESC, run_id DESC`
    : `SELECT ${FULL_COLUMNS} FROM runs WHERE state IN ('queued','running','waiting_gemini','waiting_approval')
       ORDER BY updated_at DESC, run_id DESC`;
  return withRunStoreSync(sessionsDir, (conn) => conn
    .all(sql)
    .map((row) => rowEntry(row, true)?.record)
    .filter(Boolean), db, { retryOnReset: true });
}

export function listRecentConversationIds({ sessionsDir, db, sinceIso, untilIso } = /** @type {Record<string, any>} */ ({})) {
  if (disabled()) return null;
  const where = ["host_conversation_id IS NOT NULL", "host_conversation_id != ''"];
  const params = [];
  if (sinceIso !== undefined && sinceIso !== null) {
    where.push('updated_at >= ?');
    params.push(iso(sinceIso, sinceIso));
  }
  if (untilIso !== undefined && untilIso !== null) {
    where.push('created_at <= ?');
    params.push(iso(untilIso, untilIso));
  }
  const sql = `SELECT DISTINCT host_conversation_id FROM runs WHERE ${where.join(' AND ')}`;
  return withRunStoreSync(sessionsDir, (conn) => conn
    .all(sql, ...params)
    .map((row) => row.host_conversation_id)
    .filter((id) => typeof id === 'string' && id), db, { retryOnReset: true });
}

export function listRecentSourceCwds({ sessionsDir, db, limit = 64 } = /** @type {Record<string, any>} */ ({})) {
  if (disabled()) return null;
  const max = Math.max(0, Math.floor(Number(limit) || 64));
  const sql = `SELECT source_cwd FROM runs
    WHERE source_cwd IS NOT NULL AND source_cwd != ''
    GROUP BY source_cwd
    ORDER BY MAX(updated_at) DESC
    LIMIT ?`;
  return withRunStoreSync(sessionsDir, (conn) => conn
    .all(sql, max)
    .map((row) => row.source_cwd)
    .filter((cwd) => typeof cwd === 'string' && cwd), db, { retryOnReset: true });
}

export function syncRunIndexWithDisk(sessionsDir, { db, checkExisting = false } = /** @type {Record<string, any>} */ ({})) {
  if (disabled()) return false;
  const resolved = resolveSessionsDir(sessionsDir);
  const runsDir = join(resolved, 'runs');
  const dbPath = resolveRunDbPath(resolved);
  const dirStat = statSync(runsDir, { throwIfNoEntry: false, bigint: true });
  const dbStat = statSync(dbPath, { throwIfNoEntry: false, bigint: true });
  const dirStamp = dirStat?.isDirectory()
    ? `${dirStat.dev}:${dirStat.ino}:${dirStat.mtimeNs}:${dirStat.ctimeNs}:${dirStat.nlink}`
    : 'missing';
  const dbStamp = dbStat ? `${dbStat.dev}:${dbStat.ino}` : 'missing';
  const cached = syncStateCache.get(resolved);
  if (!checkExisting && cached && cached.dirStamp === dirStamp && cached.dbStamp === dbStamp) return true;

  const diskIds = new Set();
  if (dirStat?.isDirectory()) {
    let entries;
    try { entries = readdirSync(runsDir, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      if (entry.isDirectory() && RUN_ID_RE.test(entry.name)) diskIds.add(entry.name);
    }
  }

  let hasPendingEmptyDir = false;
  const unindexed = [];
  const synced = withRunStoreSync(resolved, (conn) => {
    const dbRows = conn.all('SELECT run_id, mtime_ms, size, CAST(ino AS REAL) AS ino FROM runs');
    const dbMap = new Map(dbRows.map((row) => [row.run_id, row]));
    const orphans = [];
    for (const id of dbMap.keys()) {
      if (!diskIds.has(id)) orphans.push(id);
    }
    const missing = [];
    for (const id of diskIds) {
      if (!dbMap.has(id)) missing.push(id);
    }
    const stale = [];
    if (checkExisting) {
      for (const [id, row] of dbMap) {
        if (!diskIds.has(id)) continue;
        const st = statSync(join(runsDir, id, 'state.json'), { throwIfNoEntry: false });
        if (!st) { orphans.push(id); continue; }
        if (st.mtimeMs !== row.mtime_ms || st.size !== row.size || st.ino !== row.ino) stale.push({ id, st });
      }
    }
    if (orphans.length || missing.length || stale.length) {
      conn.transaction(() => {
        for (const id of orphans) conn.run('DELETE FROM runs WHERE run_id=?', id);
        for (const id of missing) {
          const file = join(runsDir, id, 'state.json');
          let raw, stat;
          try {
            stat = statSync(file);
            raw = readFileSync(file, 'utf8');
          } catch {
            hasPendingEmptyDir = true;
            unindexed.push(id);
            continue;
          }
          const record = parseState(raw, id);
          if (record) upsertRow(conn, record, stat, { onlyIfMissing: true });
          else {
            hasPendingEmptyDir = true;
            unindexed.push(id);
          }
        }
        for (const { id, st } of stale) {
          try {
            const raw = readFileSync(join(runsDir, id, 'state.json'), 'utf8');
            const record = parseState(raw, id);
            if (record) upsertRow(conn, record, st);
            else {
              conn.run('DELETE FROM runs WHERE run_id=?', id);
              hasPendingEmptyDir = true;
              unindexed.push(id);
            }
          } catch { /* ignore transient read error */ }
        }
      });
    }
    return true;
  }, db, { retryOnReset: true });

  if (!synced) return false;
  unindexedIdsByDir.delete(resolved);
  if (unindexedIdsByDir.size >= SYNC_CACHE_MAX) unindexedIdsByDir.delete(unindexedIdsByDir.keys().next().value);
  unindexedIdsByDir.set(resolved, unindexed);
  if (!hasPendingEmptyDir) {
    const afterDbStat = statSync(dbPath, { throwIfNoEntry: false, bigint: true });
    const afterDbStamp = afterDbStat ? `${afterDbStat.dev}:${afterDbStat.ino}` : dbStamp;
    syncStateCache.delete(resolved);
    if (syncStateCache.size >= SYNC_CACHE_MAX) syncStateCache.delete(syncStateCache.keys().next().value);
    syncStateCache.set(resolved, { dirStamp, dbStamp: afterDbStamp });
  }
  return true;
}

export function listUnindexedRunIds(sessionsDir) {
  if (disabled()) return [];
  return unindexedIdsByDir.get(resolveSessionsDir(sessionsDir)) || [];
}

export function indexedRunEntriesCurrent(sessionsDir, entries) {
  if (!Array.isArray(entries)) return false;
  const runs = join(resolveSessionsDir(sessionsDir), 'runs');
  let directories;
  try { directories = readdirSync(runs, { withFileTypes: true }); } catch { return entries.length === 0; }
  const actual = directories.filter((entry) => entry.isDirectory());
  if (actual.length !== entries.length) return false;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  for (const directory of actual) {
    const entry = byId.get(directory.name);
    if (!entry) return false;
    const stat = statSync(join(runs, directory.name, 'state.json'), { throwIfNoEntry: false });
    if (!stat?.isFile() || !entry.stat || stat.dev !== entry.stat.dev || stat.ino !== entry.stat.ino ||
        stat.size !== entry.stat.size || stat.mtimeMs !== entry.stat.mtimeMs || stat.ctimeMs !== entry.stat.ctimeMs) return false;
  }
  return true;
}
