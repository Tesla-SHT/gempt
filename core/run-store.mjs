import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSessionsDir } from './config.mjs';
import { openDatabaseSync } from './sqlite.mjs';

const SCHEMA_VERSION = 1;
const RUN_ID_RE = /^[a-f0-9]{32}$/;
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  host_conversation_id TEXT,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  root_run_id TEXT,
  parent_run_id TEXT,
  session_id TEXT,
  state_json TEXT NOT NULL,
  mtime_ms REAL,
  size INTEGER,
  dev INTEGER,
  ino INTEGER,
  ctime_ms REAL
);
CREATE INDEX IF NOT EXISTS idx_runs_host_conversation_id ON runs(host_conversation_id);
CREATE INDEX IF NOT EXISTS idx_runs_state ON runs(state);
CREATE INDEX IF NOT EXISTS idx_runs_updated_at ON runs(updated_at);
CREATE INDEX IF NOT EXISTS idx_runs_created_at ON runs(created_at);
CREATE INDEX IF NOT EXISTS idx_runs_root_run_id ON runs(root_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_parent_run_id ON runs(parent_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_session_id ON runs(session_id);
CREATE INDEX IF NOT EXISTS idx_runs_host_state_updated ON runs(host_conversation_id, state, updated_at);
`;

const disabled = () => {
  const disable = String(process.env.GEMPT_DISABLE_RUN_INDEX ?? '').trim().toLowerCase();
  if (disable) return ['1', 'true', 'yes', 'on'].includes(disable);
  return ['0', 'false', 'off', 'no'].includes(String(process.env.GEMPT_RUN_INDEX ?? '').trim().toLowerCase());
};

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
  return { id: row.run_id, record, stat, mtime: stat?.mtimeMs ?? Date.parse(row.updated_at),
    updated_at: row.updated_at, created_at: row.created_at };
}

function upsertRow(conn, record, stat, { onlyIfMissing = false } = /** @type {Record<string, any>} */ ({})) {
  if (!RUN_ID_RE.test(record?.run_id || '') || typeof record.state !== 'string') return null;
  const times = indexTimes(record, stat);
  const values = [
    record.run_id, record.host_conversation_id ?? null, record.state, times.updated_at, times.created_at,
    record.root_run_id ?? null, record.parent_run_id ?? null, record.session_id ?? null, JSON.stringify(record),
    stat?.mtimeMs ?? null, stat?.size ?? null, stat?.dev ?? null, stat?.ino ?? null, stat?.ctimeMs ?? null,
  ];
  const conflict = onlyIfMissing ? 'ON CONFLICT(run_id) DO NOTHING' : `ON CONFLICT(run_id) DO UPDATE SET
    host_conversation_id=excluded.host_conversation_id, state=excluded.state, updated_at=excluded.updated_at,
    created_at=excluded.created_at, root_run_id=excluded.root_run_id, parent_run_id=excluded.parent_run_id,
    session_id=excluded.session_id, state_json=excluded.state_json, mtime_ms=excluded.mtime_ms,
    size=excluded.size, dev=excluded.dev, ino=excluded.ino, ctime_ms=excluded.ctime_ms`;
  conn.run(`INSERT INTO runs (run_id, host_conversation_id, state, updated_at, created_at, root_run_id,
    parent_run_id, session_id, state_json, mtime_ms, size, dev, ino, ctime_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ${conflict}`, ...values);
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
      db.exec(SCHEMA_SQL);
      if (shouldBackfill && version < SCHEMA_VERSION) backfill(db, resolved);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    };
    if (Number(db.get('PRAGMA user_version')?.user_version || 0) < SCHEMA_VERSION
        || !db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'")) {
      db.transaction(initialize);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function openRunStore(sessionsDir, options) {
  return openRunStoreSync(sessionsDir, options);
}

export function withRunStoreSync(sessionsDir, fn, existingDb) {
  if (existingDb) return fn(existingDb);
  const db = openRunStoreSync(sessionsDir);
  if (!db) return null;
  try { return fn(db); } finally { db.close(); }
}

export async function withRunStore(sessionsDir, fn, existingDb) {
  if (existingDb) return fn(existingDb);
  const db = await openRunStore(sessionsDir);
  if (!db) return null;
  try { return await fn(db); } finally { db.close(); }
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

export function readIndexedRunEntry(runId, { sessionsDir, db } = /** @type {Record<string, any>} */ ({})) {
  if (disabled() || !RUN_ID_RE.test(runId || '')) return null;
  return withRunStoreSync(sessionsDir, (conn) => rowEntry(conn.get('SELECT * FROM runs WHERE run_id=?', runId)), db);
}

export function readIndexedRun(runId, options = /** @type {Record<string, any>} */ ({})) {
  return readIndexedRunEntry(runId, options)?.record ?? null;
}

export function listIndexedRunEntries({ sessionsDir, db, includeState = true } = /** @type {Record<string, any>} */ ({})) {
  if (disabled()) return null;
  const columns = includeState ? '*' : `run_id, updated_at, created_at, mtime_ms, size, dev, ino, ctime_ms`;
  return withRunStoreSync(sessionsDir, (conn) => conn
    .all(`SELECT ${columns} FROM runs ORDER BY updated_at DESC, rowid DESC`)
    .map((row) => rowEntry(row, includeState)).filter(Boolean), db);
}

export function listIndexedRuns(options = /** @type {Record<string, any>} */ ({})) {
  const { sessionsDir, db, hostConversationId, hostConversationIds, state, states, rootRunId,
    parentRunId, sessionId, updatedSince, limit } = options;
  if (disabled()) return null;
  const where = [], params = [];
  if (hostConversationId !== undefined) { where.push('host_conversation_id=?'); params.push(hostConversationId ?? null); }
  if (Array.isArray(hostConversationIds)) {
    if (!hostConversationIds.length) return [];
    where.push(`host_conversation_id IN (${hostConversationIds.map(() => '?').join(',')})`);
    params.push(...hostConversationIds);
  }
  const wantedStates = states ?? (state !== undefined ? [state] : null);
  if (wantedStates) {
    if (!wantedStates.length) return [];
    where.push(`state IN (${wantedStates.map(() => '?').join(',')})`);
    params.push(...wantedStates);
  }
  if (rootRunId !== undefined) { where.push('root_run_id=?'); params.push(rootRunId ?? null); }
  if (parentRunId !== undefined) { where.push('parent_run_id=?'); params.push(parentRunId ?? null); }
  if (sessionId !== undefined) { where.push('session_id=?'); params.push(sessionId ?? null); }
  if (updatedSince !== undefined) { where.push('updated_at>=?'); params.push(iso(updatedSince, updatedSince)); }
  let sql = 'SELECT * FROM runs';
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY updated_at DESC, rowid DESC';
  if (limit !== undefined) { sql += ' LIMIT ?'; params.push(Math.max(0, Math.floor(Number(limit) || 0))); }
  return withRunStoreSync(sessionsDir, (conn) => conn.all(sql, ...params)
    .map((row) => rowEntry(row, true)?.record).filter(Boolean), db);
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
