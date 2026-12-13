import { estimateTelemetryRowUsd, modelUnitWeight, roundUsd } from './pricing.mjs';
import { withRunStoreSync } from './run-store.mjs';
import { cacheHitRatio, normalizeUsage } from './token-usage.mjs';

const EFFORT_WEIGHTS = Object.freeze({
  none: 0.70,
  minimal: 0.70,
  low: 0.70,
  medium: 1.00,
  high: 1.45,
  xhigh: 2.10,
  max: 2.10,
  ultra: 2.10,
});

function effortWeight(effort) {
  const clean = String(effort || 'medium').trim().toLowerCase();
  return EFFORT_WEIGHTS[clean] ?? 1.0;
}

const TELEMETRY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS economist_telemetry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT UNIQUE NOT NULL,
  session_id TEXT,
  host_conversation_id TEXT,
  created_at TEXT NOT NULL,
  mode TEXT NOT NULL,
  chosen_action TEXT NOT NULL,
  applied_action TEXT NOT NULL,
  reason TEXT,
  checkpoint_run_id TEXT,
  requested_model TEXT,
  selected_model TEXT,
  requested_effort TEXT,
  selected_effort TEXT,
  baseline_fresh_cost REAL NOT NULL DEFAULT 0,
  chosen_est_cost REAL NOT NULL DEFAULT 0,
  est_savings_tokens REAL NOT NULL DEFAULT 0,
  est_savings_ratio REAL NOT NULL DEFAULT 0,
  classifier_used INTEGER NOT NULL DEFAULT 0,
  classifier_fallback INTEGER NOT NULL DEFAULT 0,
  classifier_model TEXT,
  classifier_latency_ms REAL,
  actual_input_tokens INTEGER,
  actual_cached_tokens INTEGER,
  actual_output_tokens INTEGER,
  actual_fresh_tokens INTEGER,
  actual_cache_hit_ratio REAL,
  candidates_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_econ_created_at ON economist_telemetry(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_econ_host_created ON economist_telemetry(host_conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_econ_action ON economist_telemetry(applied_action);
`;

const initializedDbs = new WeakSet();

const RANGE_HOURS = Object.freeze({ '1h': 1, '6h': 6, '24h': 24, '7d': 168, '30d': 720 });
const HOUR_MS = 3_600_000;

function emptySummary() {
  return {
    total_decisions: 0,
    by_action: { continue: 0, fork: 0, compact: 0, fresh: 0 },
    by_mode: { active: 0, shadow: 0, off: 0 },
    total_baseline_cost: 0,
    total_chosen_cost: 0,
    total_est_savings_tokens: 0,
    avg_savings_ratio: 0,
    avg_cache_hit_ratio: null,
    total_actual_cached_tokens: 0,
    total_actual_fresh_tokens: 0,
    est_cost_usd: 0,
    est_savings_usd: 0,
    total_baseline_cost_usd: 0,
    classifier_calls: 0,
    classifier_fallbacks: 0,
  };
}

function emptyAnalytics(range = '7d', hostConversationId = null) {
  return {
    range,
    host_conversation_id: hostConversationId ?? null,
    summary: emptySummary(),
    recent: [],
  };
}

function rangeSinceIso(range, nowMs = Date.now()) {
  const clean = String(range || '7d').trim().toLowerCase();
  if (clean === 'all') return null;
  if (clean === 'today') {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    return start.toISOString();
  }
  const hours = RANGE_HOURS[clean] ?? RANGE_HOURS['7d'];
  return new Date(nowMs - hours * HOUR_MS).toISOString();
}

function finiteOrZero(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export function ensureEconomistTelemetrySchema(db) {
  if (!db) return false;
  if (initializedDbs.has(db)) return true;
  db.exec(TELEMETRY_SCHEMA_SQL);
  initializedDbs.add(db);
  return true;
}

export function recordEconomistDecision(sessionsDir, decisionRecord, { db } = /** @type {Record<string, any>} */ ({})) {
  if (!decisionRecord || typeof decisionRecord !== 'object') return null;
  const runId = typeof decisionRecord.run_id === 'string' ? decisionRecord.run_id.trim() : '';
  if (!runId) return null;

  const nested = decisionRecord.decision && typeof decisionRecord.decision === 'object' ? decisionRecord.decision : {};
  const src = { ...nested, ...decisionRecord };
  const classifier = src.classifier && typeof src.classifier === 'object' ? src.classifier : {};
  const createdAt = typeof src.created_at === 'string' && src.created_at.trim()
    ? src.created_at.trim()
    : new Date().toISOString();
  const mode = String(src.mode || 'active');
  const chosenAction = String(src.chosen_action || 'fresh');
  const appliedAction = String(src.applied_action || chosenAction);
  const candidatesJson = typeof src.candidates_json === 'string'
    ? src.candidates_json
    : (Array.isArray(src.candidates) ? JSON.stringify(src.candidates) : null);

  return withRunStoreSync(sessionsDir, (conn) => {
    ensureEconomistTelemetrySchema(conn);
    conn.run(
      `INSERT INTO economist_telemetry (
        run_id, session_id, host_conversation_id, created_at, mode,
        chosen_action, applied_action, reason, checkpoint_run_id,
        requested_model, selected_model, requested_effort, selected_effort,
        baseline_fresh_cost, chosen_est_cost, est_savings_tokens, est_savings_ratio,
        classifier_used, classifier_fallback, classifier_model, classifier_latency_ms,
        candidates_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        session_id = excluded.session_id,
        host_conversation_id = excluded.host_conversation_id,
        mode = excluded.mode,
        chosen_action = excluded.chosen_action,
        applied_action = excluded.applied_action,
        reason = excluded.reason,
        checkpoint_run_id = excluded.checkpoint_run_id,
        requested_model = excluded.requested_model,
        selected_model = excluded.selected_model,
        requested_effort = excluded.requested_effort,
        selected_effort = excluded.selected_effort,
        baseline_fresh_cost = excluded.baseline_fresh_cost,
        chosen_est_cost = excluded.chosen_est_cost,
        est_savings_tokens = excluded.est_savings_tokens,
        est_savings_ratio = excluded.est_savings_ratio,
        classifier_used = excluded.classifier_used,
        classifier_fallback = excluded.classifier_fallback,
        classifier_model = excluded.classifier_model,
        classifier_latency_ms = excluded.classifier_latency_ms,
        candidates_json = excluded.candidates_json`,
      runId,
      src.session_id ?? null,
      src.host_conversation_id ?? null,
      createdAt,
      mode,
      chosenAction,
      appliedAction,
      src.reason ?? null,
      src.checkpoint_run_id ?? null,
      src.requested_model ?? null,
      src.selected_model ?? null,
      src.requested_effort ?? null,
      src.selected_effort ?? null,
      finiteOrZero(src.baseline_fresh_cost),
      finiteOrZero(src.chosen_est_cost),
      finiteOrZero(src.est_savings_tokens),
      finiteOrZero(src.est_savings_ratio),
      (src.classifier_used ?? classifier.used) ? 1 : 0,
      (src.classifier_fallback ?? classifier.fallback) ? 1 : 0,
      src.classifier_model ?? classifier.model ?? null,
      Number.isFinite(Number(src.classifier_latency_ms ?? classifier.latency_ms))
        ? Number(src.classifier_latency_ms ?? classifier.latency_ms)
        : null,
      candidatesJson,
    );
    return { ok: true, run_id: runId };
  }, db, { retryOnReset: true });
}

export function syncEconomistExecution(sessionsDir, runId, {
  executedModel = null,
  executedEffort = null,
  requestedModel = null,
  requestedEffort = null,
  reason = null,
  quotaFailover = null,
  db,
} = /** @type {Record<string, any>} */ ({})) {
  if (typeof runId !== 'string' || !runId.trim()) return null;
  const cleanId = runId.trim();
  const cleanModel = typeof executedModel === 'string' && executedModel.trim() ? executedModel.trim() : null;
  const cleanEffort = typeof executedEffort === 'string' && executedEffort.trim() ? executedEffort.trim().toLowerCase() : null;
  if (!cleanModel && !cleanEffort) return null;

  return withRunStoreSync(sessionsDir, (conn) => {
    ensureEconomistTelemetrySchema(conn);
    const row = conn.get('SELECT * FROM economist_telemetry WHERE run_id = ?', cleanId);
    if (!row) return null;

    const reqModel = (typeof requestedModel === 'string' && requestedModel.trim()) || row.requested_model || cleanModel || '';
    const reqEffort = (typeof requestedEffort === 'string' && requestedEffort.trim().toLowerCase()) || String(row.requested_effort || 'medium').toLowerCase();
    const nextModel = cleanModel || row.selected_model || reqModel;
    const nextEffort = cleanEffort || row.selected_effort || reqEffort;

    let nextChosenCost = finiteOrZero(row.chosen_est_cost);
    let nextSavingsTokens = finiteOrZero(row.est_savings_tokens);
    let nextSavingsRatio = finiteOrZero(row.est_savings_ratio);
    let nextReason = typeof reason === 'string' && reason.trim() ? reason.trim() : row.reason;

    const changedRoute = nextModel !== row.selected_model || nextEffort !== row.selected_effort;
    if (changedRoute && String(row.applied_action || 'fresh') === 'fresh') {
      const baselineCost = finiteOrZero(row.baseline_fresh_cost);
      if (nextModel === reqModel && nextEffort === reqEffort) {
        nextChosenCost = baselineCost;
        nextSavingsTokens = 0;
        nextSavingsRatio = 0;
        if (quotaFailover) nextReason = 'quota_failover';
        else if (/^fresh_(?:cheaper|lower)/i.test(String(nextReason || ''))) nextReason = 'baseline_executed';
      } else if (baselineCost > 0) {
        const reqUnit = modelUnitWeight(reqModel) * effortWeight(reqEffort);
        const execUnit = modelUnitWeight(nextModel) * effortWeight(nextEffort);
        const scale = reqUnit > 0 ? execUnit / reqUnit : 1;
        nextChosenCost = Math.round(baselineCost * scale);
        nextSavingsTokens = Math.max(0, Math.round(baselineCost - nextChosenCost));
        nextSavingsRatio = Number((nextSavingsTokens / baselineCost).toFixed(4));
        if (quotaFailover) nextReason = 'quota_failover';
      }
    }

    const res = conn.run(
      `UPDATE economist_telemetry
       SET requested_model = COALESCE(requested_model, ?),
           requested_effort = COALESCE(requested_effort, ?),
           selected_model = ?,
           selected_effort = ?,
           chosen_est_cost = ?,
           est_savings_tokens = ?,
           est_savings_ratio = ?,
           reason = ?
       WHERE run_id = ?`,
      reqModel || null,
      reqEffort || null,
      nextModel || null,
      nextEffort || null,
      nextChosenCost,
      nextSavingsTokens,
      nextSavingsRatio,
      nextReason ?? null,
      cleanId,
    );
    return res.changes > 0
      ? {
          ok: true,
          run_id: cleanId,
          selected_model: nextModel,
          selected_effort: nextEffort,
          chosen_est_cost: nextChosenCost,
          est_savings_tokens: nextSavingsTokens,
          est_savings_ratio: nextSavingsRatio,
        }
      : null;
  }, db, { retryOnReset: true });
}

export function updateEconomistActualUsage(sessionsDir, runId, usage, {
  executedModel = null,
  executedEffort = null,
  db,
} = /** @type {Record<string, any>} */ ({})) {
  if (typeof runId !== 'string' || !runId.trim() || !usage || typeof usage !== 'object') return null;
  const norm = normalizeUsage(usage);
  if (!Object.keys(norm).length) return null;

  const actualInput = Number.isSafeInteger(norm.input_tokens) ? norm.input_tokens : null;
  const actualCached = Number.isSafeInteger(norm.cached_input_tokens) ? norm.cached_input_tokens : null;
  const actualOutput = Number.isSafeInteger(norm.output_tokens) ? norm.output_tokens : null;
  const actualFresh = actualInput !== null
    ? Math.max(0, actualInput - (actualCached ?? 0)) + (actualOutput ?? 0)
    : null;
  const hitRatio = cacheHitRatio(norm);
  const cleanId = runId.trim();

  if (executedModel || executedEffort) {
    syncEconomistExecution(sessionsDir, cleanId, { executedModel, executedEffort, db });
  }

  return withRunStoreSync(sessionsDir, (conn) => {
    ensureEconomistTelemetrySchema(conn);
    const res = conn.run(
      `UPDATE economist_telemetry
       SET actual_input_tokens = ?,
           actual_cached_tokens = ?,
           actual_output_tokens = ?,
           actual_fresh_tokens = ?,
           actual_cache_hit_ratio = ?
       WHERE run_id = ?`,
      actualInput,
      actualCached,
      actualOutput,
      actualFresh,
      hitRatio,
      cleanId,
    );
    return res.changes > 0 ? { ok: true, run_id: cleanId, updated: res.changes } : null;
  }, db, { retryOnReset: true });
}

export function queryEconomistAnalytics(sessionsDir, {
  range = '7d',
  hostConversationId = null,
  limit = 25,
  nowMs = Date.now(),
  pricing = null,
  cfg = null,
  db,
} = /** @type {Record<string, any>} */ ({})) {
  const cleanRange = String(range || '7d').trim().toLowerCase() || '7d';
  const cleanLimit = Number.isFinite(Number(limit)) ? Math.max(0, Math.min(200, Math.trunc(Number(limit)))) : 25;
  const sinceIso = rangeSinceIso(cleanRange, nowMs);
  const hostFilter = typeof hostConversationId === 'string' && hostConversationId.trim() ? hostConversationId.trim() : null;
  const pricingConfig = pricing ?? cfg ?? null;

  const result = withRunStoreSync(sessionsDir, (conn) => {
    ensureEconomistTelemetrySchema(conn);
    const where = [];
    const params = [];
    if (sinceIso) {
      where.push('created_at >= ?');
      params.push(sinceIso);
    }
    if (hostFilter) {
      where.push('host_conversation_id = ?');
      params.push(hostFilter);
    }
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = conn.all(
      `SELECT * FROM economist_telemetry ${whereClause} ORDER BY created_at DESC, id DESC`,
      ...params,
    );

    const summary = emptySummary();
    let ratioSum = 0;
    let cacheRatioSum = 0;
    let cacheRatioCount = 0;
    const rowUsd = new Map();

    for (const row of rows) {
      summary.total_decisions += 1;
      const action = String(row.applied_action || 'fresh');
      if (Object.hasOwn(summary.by_action, action)) summary.by_action[action] += 1;
      const mode = String(row.mode || 'active');
      if (Object.hasOwn(summary.by_mode, mode)) summary.by_mode[mode] += 1;

      summary.total_baseline_cost += finiteOrZero(row.baseline_fresh_cost);
      summary.total_chosen_cost += finiteOrZero(row.chosen_est_cost);
      summary.total_est_savings_tokens += finiteOrZero(row.est_savings_tokens);
      ratioSum += finiteOrZero(row.est_savings_ratio);

      const usd = estimateTelemetryRowUsd(row, pricingConfig);
      rowUsd.set(row.run_id, usd);
      summary.est_cost_usd += usd.est_cost_usd;
      summary.est_savings_usd += usd.est_savings_usd;
      summary.total_baseline_cost_usd += usd.baseline_cost_usd;

      if (row.actual_cached_tokens != null) summary.total_actual_cached_tokens += Number(row.actual_cached_tokens) || 0;
      if (row.actual_fresh_tokens != null) summary.total_actual_fresh_tokens += Number(row.actual_fresh_tokens) || 0;
      if (row.actual_cache_hit_ratio != null && Number.isFinite(Number(row.actual_cache_hit_ratio))) {
        cacheRatioSum += Number(row.actual_cache_hit_ratio);
        cacheRatioCount += 1;
      }
      if (row.classifier_used || row.classifier_fallback) summary.classifier_calls += 1;
      if (row.classifier_fallback) summary.classifier_fallbacks += 1;
    }

    if (summary.total_decisions > 0) {
      summary.avg_savings_ratio = Number((ratioSum / summary.total_decisions).toFixed(4));
    }
    if (cacheRatioCount > 0) {
      summary.avg_cache_hit_ratio = Number((cacheRatioSum / cacheRatioCount).toFixed(4));
    }
    summary.total_baseline_cost = Math.round(summary.total_baseline_cost);
    summary.total_chosen_cost = Math.round(summary.total_chosen_cost);
    summary.total_est_savings_tokens = Math.round(summary.total_est_savings_tokens);
    summary.est_cost_usd = roundUsd(summary.est_cost_usd);
    summary.est_savings_usd = roundUsd(summary.est_savings_usd);
    summary.total_baseline_cost_usd = roundUsd(summary.total_baseline_cost_usd);

    const recent = cleanLimit > 0 ? rows.slice(0, cleanLimit).map((row) => {
      const usd = rowUsd.get(row.run_id) ?? { est_cost_usd: 0, est_savings_usd: 0 };
      return {
        ...row,
        est_cost_usd: usd.est_cost_usd,
        est_savings_usd: usd.est_savings_usd,
        classifier_used: Boolean(row.classifier_used),
        classifier_fallback: Boolean(row.classifier_fallback),
        candidates: parseJsonSafe(row.candidates_json) ?? [],
      };
    }) : [];

    return {
      range: cleanRange,
      host_conversation_id: hostFilter,
      summary,
      recent,
    };
  }, db, { retryOnReset: true });

  return result ?? emptyAnalytics(cleanRange, hostFilter);
}
