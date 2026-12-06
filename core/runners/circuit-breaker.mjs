import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const STATES = new Set(['closed', 'open', 'half-open']);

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
  };
}

function errorMessage(error) {
  if (error == null) return null;
  if (typeof error === 'string') return error;
  return String(error.message || error);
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
    this.entries = new Map();
    if (this.stateFile) this._load();
  }

  _load() {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.stateFile, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    const entries = parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : parsed;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('Invalid circuit breaker state file.');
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
      };
      this.entries.set(normalizeKey(rawKey), entry);
    }
  }

  _persist() {
    if (!this.stateFile) return;
    mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 });
    const entries = Object.fromEntries([...this.entries.entries()].map(([key, entry]) => [key, entry]));
    writeFileSync(this.stateFile, `${JSON.stringify({ version: 1, entries })}\n`, { mode: 0o600 });
  }

  _entry(key) {
    const normalized = normalizeKey(key);
    let entry = this.entries.get(normalized);
    if (!entry) {
      entry = emptyEntry();
      this.entries.set(normalized, entry);
    }
    return { normalized, entry };
  }

  _refresh(entry) {
    if (entry.state === 'open' && entry.openedAt != null && this.now() - entry.openedAt >= this.cooldownMs) {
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
    this._persist();
    return this.getState(normalized);
  }

  recordFailure(key, error) {
    const { normalized, entry } = this._entry(key);
    const timestamp = this.now();
    entry.consecutiveFailures += 1;
    entry.lastFailureAt = timestamp;
    entry.lastError = errorMessage(error);
    if (entry.state === 'half-open' || entry.consecutiveFailures >= this.failureThreshold) {
      entry.state = 'open';
      entry.openedAt = timestamp;
    }
    this._persist();
    return this.getState(normalized);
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

export function getDefaultBreaker() {
  return defaultBreaker;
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
