import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { resolveHomeDir } from '../bundle-paths.mjs';
import { withLockSync } from '../state.mjs';

const STATES = new Set(['closed', 'open', 'half-open']);
export const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 60_000;
export const MIN_QUOTA_COOLDOWN_MS = 5_000;
export const MAX_QUOTA_COOLDOWN_MS = 24 * 60 * 60_000;
const QUOTA_ERROR_RE = /usage limit|rate[_\s-]?limit|too many requests|insufficient_quota|quota[_\s-]?(?:exceeded|exhausted|limit)|upgrade to pro|\b429\b/i;
const ACCOUNT_QUOTA_ERROR_RE = /upgrade to pro|purchase more credits|chatgpt\.com\/settings\/usage|account[_\s-]+(?:quota|usage)[_\s-]?limit/i;

export function isAccountLevelQuotaError(error) {
  const msg = errorMessage(error);
  return Boolean(msg && ACCOUNT_QUOTA_ERROR_RE.test(msg));
}

function normalizeKey(key) {
  if (key && typeof key === 'object') key = key.key ?? key.cli ?? key.runner ?? key.id;
  return String(key ?? 'default').trim() || 'default';
}

function emptyEntry() {
  return {
    state: 'closed',
    consecutiveFailures: 0,
    openedAt: null,
    lastFailureAt: null,
    lastError: null,
    cooldownMs: null,
    reason: null,
    poolSig: null,
  };
}

function normalizeEntry(value) {
  if (!value || !STATES.has(value.state)) return null;
  return {
    ...emptyEntry(),
    ...value,
    state: value.state,
    consecutiveFailures: Number.isSafeInteger(value.consecutiveFailures) && value.consecutiveFailures >= 0 ? value.consecutiveFailures : 0,
    openedAt: Number.isFinite(value.openedAt) ? value.openedAt : null,
    lastFailureAt: Number.isFinite(value.lastFailureAt) ? value.lastFailureAt : null,
    lastError: typeof value.lastError === 'string' ? value.lastError : null,
    cooldownMs: Number.isFinite(value.cooldownMs) && value.cooldownMs >= 0 ? value.cooldownMs : null,
    reason: typeof value.reason === 'string' ? value.reason : null,
    poolSig: typeof value.poolSig === 'string' ? value.poolSig : null,
  };
}

function defaultMagpieLoginsPath(env = process.env) {
  const dir = String(env?.MAGPIE_CONFIG_DIR || '').trim() || join(resolveHomeDir(env), '.config', 'magpie');
  return join(dir, 'logins.json');
}

function statSignature(filePath) {
  if (!filePath) return null;
  const st = statSync(filePath, { throwIfNoEntry: false });
  return st ? `${st.mtimeMs}:${st.size}:${st.ino}` : 'absent';
}

/**
 * Subscription pools where multiple model IDs draw from the exact same account quota.
 * Failing over between two models in the same pool after a usage-limit error will immediately
 * hit the same limit again.
 */
export function subscriptionQuotaPoolOf(modelId) {
  const clean = String(modelId || '').trim().toLowerCase();
  if (!clean) return null;
  const prefix = clean.split('/')[0];
  if (prefix === 'codex') return 'codex_subscription';
  if (prefix === 'claude' || prefix === 'anthropic-sub') return 'claude_subscription';
  if (prefix === 'gemini' || prefix === 'antigravity') return 'gemini_subscription';
  return null;
}

export function sharesSubscriptionQuotaPool(modelA, modelB) {
  const poolA = subscriptionQuotaPoolOf(modelA);
  const poolB = subscriptionQuotaPoolOf(modelB);
  return Boolean(poolA && poolB && poolA === poolB);
}

function errorMessage(error) {
  if (error == null) return null;
  if (typeof error === 'string') return error;
  return String(error.message || error);
}

function readHeaderValue(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  if (typeof headers.get === 'function') return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

function parseDurationStringMs(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const units = {
    ms: 1, millisecond: 1, milliseconds: 1,
    s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
    m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
    h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
    d: 86_400_000, day: 86_400_000, days: 86_400_000,
  };
  let total = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/gi;
  for (let m; (m = re.exec(text));) {
    const val = Number(m[1]);
    const mult = units[m[2].toLowerCase()];
    if (Number.isFinite(val) && mult) {
      total += val * mult;
      matched = true;
    }
  }
  return matched && total > 0 ? Math.round(total) : null;
}

function parseRetryAfterValueMs(raw, nowMs) {
  if (raw == null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e11 ? Math.round(raw - nowMs) : Math.round(raw * 1000);
  }
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const num = Number(text);
    if (!Number.isFinite(num) || num <= 0) return null;
    if (num >= 1e12) return Math.round(num - nowMs);
    if (num >= 1e9) return Math.round(num * 1000 - nowMs);
    return Math.round(num * 1000);
  }
  const dur = parseDurationStringMs(text);
  if (dur != null) return dur;
  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) {
    const delta = parsed - nowMs;
    return delta > 0 ? Math.round(delta) : null;
  }
  return null;
}

function parseClockTimeDeltaMs(hoursRaw, minsRaw, secsRaw, ampmRaw, tzRaw, nowMs) {
  let hours = Number(hoursRaw);
  const mins = Number(minsRaw || 0);
  const secs = Number(secsRaw || 0);
  if (!Number.isInteger(hours) || !Number.isInteger(mins) || !Number.isInteger(secs)) return null;
  if (mins < 0 || mins > 59 || secs < 0 || secs > 59) return null;
  const ampm = ampmRaw ? ampmRaw.toLowerCase() : '';
  if (ampm) {
    if (hours < 1 || hours > 12) return null;
    if (ampm === 'am') hours = hours === 12 ? 0 : hours;
    else if (ampm === 'pm') hours = hours === 12 ? 12 : hours + 12;
  } else if (hours < 0 || hours > 23) {
    return null;
  }
  const isUtc = typeof tzRaw === 'string' && /^(?:utc|gmt|z)$/i.test(tzRaw.trim());
  let targetMs;
  if (isUtc) {
    const base = new Date(nowMs);
    targetMs = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hours, mins, secs, 0);
  } else {
    const target = new Date(nowMs);
    target.setHours(hours, mins, secs, 0);
    targetMs = target.getTime();
  }
  if (targetMs <= nowMs) targetMs += 86_400_000;
  return Math.round(targetMs - nowMs);
}

function clampCooldownMs(ms, minMs, maxMs) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.max(minMs, Math.min(maxMs, Math.round(ms)));
}

export function parseQuotaCooldownMs(error, {
  nowMs = Date.now(),
  defaultMs = DEFAULT_QUOTA_COOLDOWN_MS,
  minMs = MIN_QUOTA_COOLDOWN_MS,
  maxMs = MAX_QUOTA_COOLDOWN_MS,
} = /** @type {Record<string, any>} */ ({})) {
  const finish = (candidate) => clampCooldownMs(candidate, minMs, maxMs);

  // 1. Structured error properties / HTTP headers
  if (error && typeof error === 'object') {
    if (Number.isFinite(Number(error.retryAfterMs)) && Number(error.retryAfterMs) > 0) {
      return finish(Number(error.retryAfterMs)) ?? defaultMs;
    }
    for (const field of [error.retryAfter, error.retry_after, error.resetAt, error.reset_at, error.resets_at]) {
      const parsed = parseRetryAfterValueMs(field, nowMs);
      const clamped = finish(parsed);
      if (clamped != null) return clamped;
    }
    const headers = error.headers || error.response?.headers;
    if (headers) {
      for (const name of ['retry-after', 'x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens', 'x-ratelimit-reset']) {
        const parsed = parseRetryAfterValueMs(readHeaderValue(headers, name), nowMs);
        const clamped = finish(parsed);
        if (clamped != null) return clamped;
      }
    }
  }

  const msg = errorMessage(error);
  if (!msg) return defaultMs;

  // 2. Explicit Retry-After header embedded in message text
  const retryHeader = msg.match(/retry[-_\s]?after\s*[:=]\s*([^\r\n;]+)/i);
  if (retryHeader?.[1]) {
    const parsed = parseRetryAfterValueMs(retryHeader[1].replace(/[.,)\]]+$/, '').trim(), nowMs);
    const clamped = finish(parsed);
    if (clamped != null) return clamped;
  }

  // 3. Explicit ISO-8601 timestamp (e.g. "try again at 2026-12-13T22:46:00Z")
  const isoMatch = msg.match(/\b(\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}|\s*(?:UTC|GMT))?)\b/i);
  if (isoMatch?.[1]) {
    const normalizedIso = isoMatch[1].replace(/\s+(UTC|GMT)$/i, 'Z').replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T');
    const parsed = Date.parse(normalizedIso);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      const clamped = finish(parsed - nowMs);
      if (clamped != null) return clamped;
    }
  }

  // 4. Full date + clock time (e.g. "try again at Dec 13, 2026 10:46 PM UTC")
  const fullDateMatch = msg.match(/(?:try again|retry|resets?|available|until|after)\s+(?:at\s+|on\s+)?([A-Z][a-z]{2,8}\s+\d{1,2},?\s+\d{4}(?:,?\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)?(?:\s*(?:UTC|GMT))?)/i);
  if (fullDateMatch?.[1]) {
    const parsed = Date.parse(fullDateMatch[1]);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      const clamped = finish(parsed - nowMs);
      if (clamped != null) return clamped;
    }
  }

  // 5. Relative duration hints (e.g. "try again in 15 minutes", "resets in 2h 30m", "wait 45s")
  const relMatch = msg.match(/(?:try again|retry|resets?|available|wait|cooldown|back)\s+(?:in\s+|for\s+|after\s+)?((?:\d+(?:\.\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b(?:[\s,]+(?:and\s+)?)?)+)/i);
  if (relMatch?.[1]) {
    const dur = parseDurationStringMs(relMatch[1]);
    const clamped = finish(dur);
    if (clamped != null) return clamped;
  }

  // 6. Time-of-day hints (e.g. "try again at 10:46 PM", "resets at 22:46 UTC")
  const timeMatch = msg.match(/(?:try again|retry|resets?|available|until|after)\s+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?(?:\s*(UTC|GMT|Z)\b)?/i);
  if (timeMatch) {
    const delta = parseClockTimeDeltaMs(timeMatch[1], timeMatch[2], timeMatch[3], timeMatch[4], timeMatch[5], nowMs);
    const clamped = finish(delta);
    if (clamped != null) return clamped;
  }

  // 7. Epoch reset timestamp (e.g. "reset_at=1765665960")
  const epochMatch = msg.match(/(?:reset(?:s|_at)?|retry_at)\s*[:=]\s*(\d{10,13})\b/i);
  if (epochMatch?.[1]) {
    const parsed = parseRetryAfterValueMs(epochMatch[1], nowMs);
    const clamped = finish(parsed);
    if (clamped != null) return clamped;
  }

  return defaultMs;
}

export function isQuotaLimitError(error) {
  const msg = errorMessage(error);
  if (!msg) return false;
  if (Number(error?.status) === 429) return true;
  return QUOTA_ERROR_RE.test(msg);
}

function readEntriesFromFile(stateFile, { strict = false } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (strict) throw error;
    return null;
  }
  const entries = parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : parsed;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    if (strict) throw new Error('Invalid circuit breaker state file.');
    return null;
  }
  const out = new Map();
  for (const [rawKey, value] of Object.entries(entries)) {
    const norm = normalizeEntry(value);
    if (norm) out.set(normalizeKey(rawKey), norm);
  }
  return out;
}

export class CircuitBreaker {
  constructor({
    failureThreshold = 3,
    threshold,
    cooldownMs = 60_000,
    cooldownSec,
    now = Date.now,
    stateFile = null,
    magpieLoginsPath = null,
    poolSignatureFn = null,
  } = /** @type {Record<string, any>} */ ({})) {
    failureThreshold = threshold ?? failureThreshold;
    cooldownMs = cooldownSec == null ? cooldownMs : Number(cooldownSec) * 1000;
    if (!Number.isSafeInteger(failureThreshold) || failureThreshold < 1) throw new Error('failureThreshold must be a positive integer.');
    if (!Number.isFinite(cooldownMs) || cooldownMs < 0) throw new Error('cooldownMs must be a non-negative number.');
    if (typeof now !== 'function') throw new Error('now must be a function.');
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.stateFile = stateFile ? resolve(String(stateFile)) : null;
    this.magpieLoginsPath = magpieLoginsPath ? resolve(String(magpieLoginsPath)) : (this.stateFile ? defaultMagpieLoginsPath() : null);
    this.poolSignatureFn = typeof poolSignatureFn === 'function'
      ? poolSignatureFn
      : () => statSignature(this.magpieLoginsPath);
    this._lastStatSig = null;
    this._holdingLock = false;
    this.entries = new Map();
    if (this.stateFile) this._load({ strict: true });
  }

  _currentPoolSig() {
    try {
      const sig = this.poolSignatureFn?.();
      return typeof sig === 'string' && sig ? sig : null;
    } catch {
      return null;
    }
  }

  _statSig() {
    if (!this.stateFile) return null;
    const st = statSync(this.stateFile, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}:${st.ino}` : null;
  }

  _load({ strict = false } = {}) {
    if (!this.stateFile) return;
    const loaded = readEntriesFromFile(this.stateFile, { strict });
    if (loaded === null) {
      if (!statSync(this.stateFile, { throwIfNoEntry: false })) this._lastStatSig = null;
      return;
    }
    this.entries.clear();
    for (const [key, entry] of loaded.entries()) this.entries.set(key, entry);
    this._lastStatSig = this._statSig();
  }

  _reloadIfChanged() {
    if (!this.stateFile) return;
    const sig = this._statSig();
    if (sig !== this._lastStatSig) {
      if (sig === null) {
        this.entries.clear();
        this._lastStatSig = null;
      } else {
        this._load({ strict: false });
      }
    }
  }

  _withStateLock(operation) {
    if (!this.stateFile || this._holdingLock) return operation();
    const dir = dirname(this.stateFile);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return withLockSync(`${this.stateFile}.lock`, () => {
      this._holdingLock = true;
      try {
        return operation();
      } finally {
        this._holdingLock = false;
      }
    }, { attempts: 120, delayMs: 15, staleMs: 30_000 });
  }

  _writeEntriesUnlocked(entriesMap) {
    const dir = dirname(this.stateFile);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entries = Object.fromEntries([...entriesMap.entries()].map(([key, entry]) => [key, entry]));
    const tmp = `${this.stateFile}.tmp.${process.pid}.${randomUUID()}`;
    try {
      writeFileSync(tmp, `${JSON.stringify({ version: 1, entries })}\n`, { mode: 0o600 });
      renameSync(tmp, this.stateFile);
      this._lastStatSig = this._statSig();
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  _persist({ dirtyKeys = null, deletedKeys = null } = /** @type {Record<string, any>} */ ({})) {
    if (!this.stateFile) return;
    this._withStateLock(() => {
      const disk = readEntriesFromFile(this.stateFile, { strict: false });
      const merged = new Map(disk || []);
      const dirtySet = dirtyKeys ? new Set(dirtyKeys) : null;
      const deletedSet = deletedKeys ? new Set(deletedKeys) : null;
      if (deletedSet) {
        for (const k of deletedSet) merged.delete(k);
      }
      for (const [key, entry] of this.entries.entries()) {
        if (deletedSet?.has(key)) continue;
        if (!dirtySet || dirtySet.has(key) || !merged.has(key)) {
          merged.set(key, entry);
        }
      }
      this.entries.clear();
      for (const [key, entry] of merged.entries()) this.entries.set(key, entry);
      this._writeEntriesUnlocked(merged);
    });
  }

  _entry(key) {
    this._reloadIfChanged();
    const normalized = normalizeKey(key);
    let entry = this.entries.get(normalized);
    if (!entry) {
      entry = emptyEntry();
      this.entries.set(normalized, entry);
    }
    return { normalized, entry };
  }

  _effectiveCooldownMs(entry) {
    return Number.isFinite(entry.cooldownMs) && entry.cooldownMs >= 0 ? entry.cooldownMs : this.cooldownMs;
  }

  _refresh(entry, key = null) {
    if (entry.state === 'open' && entry.reason === 'quota_limit' && entry.poolSig) {
      const livePoolSig = this._currentPoolSig();
      if (livePoolSig && livePoolSig !== entry.poolSig) {
        entry.state = 'half-open';
        entry.poolSig = livePoolSig;
        this._persist(key ? { dirtyKeys: [key] } : {});
        return entry.state;
      }
    }
    const cooldown = this._effectiveCooldownMs(entry);
    if (entry.state === 'open' && entry.openedAt != null && this.now() - entry.openedAt >= cooldown) {
      entry.state = 'half-open';
      this._persist(key ? { dirtyKeys: [key] } : {});
    }
    return entry.state;
  }

  recordSuccess(key) {
    const normalized = normalizeKey(key);
    return this._withStateLock(() => {
      if (this.stateFile) this._load({ strict: false });
      let entry = this.entries.get(normalized);
      if (!entry) {
        entry = emptyEntry();
        this.entries.set(normalized, entry);
      }
      entry.state = 'closed';
      entry.consecutiveFailures = 0;
      entry.openedAt = null;
      entry.lastFailureAt = null;
      entry.lastError = null;
      entry.cooldownMs = null;
      entry.reason = null;
      entry.poolSig = null;
      this._persist({ dirtyKeys: [normalized] });
      return entry.state;
    });
  }

  recordFailure(key, error, { cooldownMs = null, reason = 'failure', immediate = false } = /** @type {Record<string, any>} */ ({})) {
    const normalized = normalizeKey(key);
    return this._withStateLock(() => {
      if (this.stateFile) this._load({ strict: false });
      let entry = this.entries.get(normalized);
      if (!entry) {
        entry = emptyEntry();
        this.entries.set(normalized, entry);
      }
      const timestamp = this.now();
      entry.consecutiveFailures += 1;
      entry.lastFailureAt = timestamp;
      entry.lastError = errorMessage(error);
      if (immediate || entry.state === 'half-open' || entry.consecutiveFailures >= this.failureThreshold) {
        entry.state = 'open';
        entry.openedAt = timestamp;
        entry.cooldownMs = Number.isFinite(cooldownMs) && cooldownMs >= 0 ? cooldownMs : null;
        entry.reason = typeof reason === 'string' ? reason : 'failure';
        entry.poolSig = entry.reason === 'quota_limit' ? this._currentPoolSig() : null;
      }
      this._persist({ dirtyKeys: [normalized] });
      return this._refresh(entry, normalized);
    });
  }

  recordQuotaLimit(key, error, { cooldownMs = null } = /** @type {Record<string, any>} */ ({})) {
    const effectiveCooldown = cooldownMs != null && Number.isFinite(cooldownMs) && cooldownMs >= 0
      ? cooldownMs
      : parseQuotaCooldownMs(error, { nowMs: this.now(), defaultMs: DEFAULT_QUOTA_COOLDOWN_MS });
    return this.recordFailure(key, error, { cooldownMs: effectiveCooldown, reason: 'quota_limit', immediate: true });
  }

  remainingCooldownMs(key) {
    const { normalized, entry } = this._entry(key);
    if (this._refresh(entry, normalized) !== 'open' || entry.openedAt == null) return 0;
    return Math.max(0, this._effectiveCooldownMs(entry) - (this.now() - entry.openedAt));
  }

  isOpen(key) {
    const { normalized, entry } = this._entry(key);
    return this._refresh(entry, normalized) === 'open';
  }

  getState(key) {
    const { normalized, entry } = this._entry(key);
    return this._refresh(entry, normalized);
  }

  reset(key) {
    const normalized = normalizeKey(key);
    return this._withStateLock(() => {
      if (this.stateFile) this._load({ strict: false });
      const deleted = this.entries.delete(normalized);
      if (deleted) this._persist({ deletedKeys: [normalized] });
      return deleted;
    });
  }

  resetQuotaCooldowns() {
    return this._withStateLock(() => {
      if (this.stateFile) this._load({ strict: false });
      const removed = [];
      for (const [key, entry] of this.entries.entries()) {
        if (entry?.reason === 'quota_limit' || entry?.state === 'open') {
          this.entries.delete(key);
          removed.push(key);
        }
      }
      if (removed.length) this._persist({ deletedKeys: removed });
      return removed;
    });
  }

  listOpenEntries() {
    this._reloadIfChanged();
    const out = [];
    for (const [key, entry] of [...this.entries.entries()]) {
      const state = this._refresh(entry, key);
      if (state === 'open') {
        const remainMs = entry.openedAt != null
          ? Math.max(0, this._effectiveCooldownMs(entry) - (this.now() - entry.openedAt))
          : 0;
        out.push({ key, ...entry, remaining_ms: remainMs });
      }
    }
    return out;
  }

  snapshot(key) {
    const { normalized, entry } = this._entry(key);
    this._refresh(entry, normalized);
    return { ...entry };
  }
}

const defaultBreaker = new CircuitBreaker();
const sharedBreakers = new Map();

export function getDefaultBreaker() {
  return defaultBreaker;
}

export function getSharedBreaker(sessionsDir, options = /** @type {Record<string, any>} */ ({})) {
  if (!sessionsDir) return defaultBreaker;
  const stateFile = resolve(join(String(sessionsDir), 'circuit-breaker.json'));
  const cached = sharedBreakers.get(stateFile);
  if (cached) return cached;
  const breaker = new CircuitBreaker({ ...options, stateFile });
  sharedBreakers.set(stateFile, breaker);
  return breaker;
}

export function modelBreakerKey(modelId) {
  return `model:${String(modelId || '').trim().toLowerCase()}`;
}

export function recordSuccess(key) {
  return defaultBreaker.recordSuccess(key);
}

export function recordFailure(key, error) {
  return defaultBreaker.recordFailure(key, error);
}

export function isOpen(key) {
  return defaultBreaker.isOpen(key);
}

export function getState(key) {
  return defaultBreaker.getState(key);
}

export function reset(key) {
  return defaultBreaker.reset(key);
}
