import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const STATES = new Set(['closed', 'open', 'half-open']);
export const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 60_000;
const QUOTA_ERROR_RE = /usage limit|rate[_\s-]?limit|too many requests|insufficient_quota|quota[_\s-]?(?:exceeded|exhausted|limit)|upgrade to pro|\b429\b/i;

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
  };
}

function errorMessage(error) {
  if (error == null) return null;
  if (typeof error === 'string') return error;
  return String(error.message || error);
}

export function isQuotaLimitError(error) {
  const msg = errorMessage(error);
  if (!msg) return false;
  if (Number(error?.status) === 429) return true;
  return QUOTA_ERROR_RE.test(msg);
}

export class CircuitBreaker {
  constructor({
    failureThreshold = 3,
    threshold,
    cooldownMs = 60_000,
    cooldownSec,
    now = Date.now,
    stateFile = null,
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
    this._lastStatSig = null;
    this.entries = new Map();
    if (this.stateFile) this._load({ strict: true });
  }

  _statSig() {
    if (!this.stateFile) return null;
    const st = statSync(this.stateFile, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}:${st.ino}` : null;
  }

  _load({ strict = false } = {}) {
    if (!this.stateFile) return;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.stateFile, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this._lastStatSig = null;
        return;
      }
      if (strict) throw error;
      return;
    }
    const entries = parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : parsed;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      if (strict) throw new Error('Invalid circuit breaker state file.');
      return;
    }
    this.entries.clear();
    for (const [rawKey, value] of Object.entries(entries)) {
      if (!value || !STATES.has(value.state)) continue;
      const entry = {
        ...emptyEntry(),
        ...value,
        state: value.state,
        consecutiveFailures: Number.isSafeInteger(value.consecutiveFailures) && value.consecutiveFailures >= 0 ? value.consecutiveFailures : 0,
        openedAt: Number.isFinite(value.openedAt) ? value.openedAt : null,
        lastFailureAt: Number.isFinite(value.lastFailureAt) ? value.lastFailureAt : null,
        lastError: typeof value.lastError === 'string' ? value.lastError : null,
        cooldownMs: Number.isFinite(value.cooldownMs) && value.cooldownMs >= 0 ? value.cooldownMs : null,
        reason: typeof value.reason === 'string' ? value.reason : null,
      };
      this.entries.set(normalizeKey(rawKey), entry);
    }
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

  _persist() {
    if (!this.stateFile) return;
    const dir = dirname(this.stateFile);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entries = Object.fromEntries([...this.entries.entries()].map(([key, entry]) => [key, entry]));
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

  _refresh(entry) {
    const cooldown = this._effectiveCooldownMs(entry);
    if (entry.state === 'open' && entry.openedAt != null && this.now() - entry.openedAt >= cooldown) {
      entry.state = 'half-open';
      this._persist();
    }
    return entry.state;
  }

  recordSuccess(key) {
    const { normalized, entry } = this._entry(key);
    entry.state = 'closed';
    entry.consecutiveFailures = 0;
    entry.openedAt = null;
    entry.lastFailureAt = null;
    entry.lastError = null;
    entry.cooldownMs = null;
    entry.reason = null;
    this._persist();
    return this.getState(normalized);
  }

  recordFailure(key, error, { cooldownMs = null, reason = 'failure', immediate = false } = /** @type {Record<string, any>} */ ({})) {
    const { normalized, entry } = this._entry(key);
    const timestamp = this.now();
    entry.consecutiveFailures += 1;
    entry.lastFailureAt = timestamp;
    entry.lastError = errorMessage(error);
    if (immediate || entry.state === 'half-open' || entry.consecutiveFailures >= this.failureThreshold) {
      entry.state = 'open';
      entry.openedAt = timestamp;
      entry.cooldownMs = Number.isFinite(cooldownMs) && cooldownMs >= 0 ? cooldownMs : null;
      entry.reason = typeof reason === 'string' ? reason : 'failure';
    }
    this._persist();
    return this.getState(normalized);
  }

  recordQuotaLimit(key, error, { cooldownMs = DEFAULT_QUOTA_COOLDOWN_MS } = /** @type {Record<string, any>} */ ({})) {
    return this.recordFailure(key, error, { cooldownMs, reason: 'quota_limit', immediate: true });
  }

  remainingCooldownMs(key) {
    const { entry } = this._entry(key);
    if (this._refresh(entry) !== 'open' || entry.openedAt == null) return 0;
    return Math.max(0, this._effectiveCooldownMs(entry) - (this.now() - entry.openedAt));
  }

  isOpen(key) {
    const { entry } = this._entry(key);
    return this._refresh(entry) === 'open';
  }

  getState(key) {
    const { entry } = this._entry(key);
    return this._refresh(entry);
  }

  reset(key) {
    this._reloadIfChanged();
    const deleted = this.entries.delete(normalizeKey(key));
    if (deleted) this._persist();
    return deleted;
  }

  snapshot(key) {
    const { entry } = this._entry(key);
    this._refresh(entry);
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
