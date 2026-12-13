const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED']);
const TRANSIENT_MESSAGES = [
  /\b(?:502|503|EOF|overloaded)\b/i,
  /concurrency(?:[ _-]+limit)?[ _-]+reached/i,
  /connection\s+lost\s+mid-reply/i,
  /socket\s+hang\s+up/i,
];
const PERMANENT_MESSAGES = [
  /invalid_request_error/i,
  /user[-_ ]?cancelled/i,
  /user[-_ ]?canceled/i,
  /timeout[-_ ]?exceeded/i,
  /timed?\s*out/i,
  /timeout/i,
];

function errorChain(error) {
  const chain = [];
  const seen = new Set();
  for (let current = error; current != null && !seen.has(current); current = current.cause) {
    seen.add(current);
    chain.push(current);
  }
  return chain;
}

function statusOf(error) {
  const status = error?.status ?? error?.statusCode ?? error?.response?.status ?? error?.response?.statusCode;
  const number = Number(status);
  return Number.isInteger(number) ? number : null;
}

export function authErrorStatus(error) {
  for (const entry of errorChain(error)) {
    const status = statusOf(entry);
    if (status === 401 || status === 403) return status;
    const match = /\b(401|403)\b/.exec(String(entry?.message || entry));
    if (match) return Number(match[1]);
  }
  return null;
}

export function isTransientTransportError(error) {
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return false;
  const chain = errorChain(error);
  if (chain.some((entry) => entry?.name === 'AbortError' || entry?.code === 'ABORT_ERR')) return false;
  if (authErrorStatus(error) || chain.some((entry) => statusOf(entry) === 400)) return false;
  if (chain.some((entry) => TRANSIENT_CODES.has(entry?.code))) return true;
  if (chain.some((entry) => {
    const text = `${entry?.code || ''} ${entry?.type || ''} ${entry?.message || entry || ''}`;
    return PERMANENT_MESSAGES.some((pattern) => pattern.test(text));
  })) return false;
  if (chain.some((entry) => [502, 503, 504].includes(statusOf(entry)))) return true;
  return chain.some((entry) => {
    const text = `${entry?.code || ''} ${entry?.message || entry || ''}`;
    return TRANSIENT_MESSAGES.some((pattern) => pattern.test(text));
  });
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason?.name === 'AbortError') return reason;
  return Object.assign(new Error(typeof reason === 'string' ? reason : 'Transport retry aborted.'), { name: 'AbortError', code: 'ABORT_ERR' });
}

function backoffDelay(attempt, { baseDelayMs, maxDelayMs, jitter }) {
  const exponential = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
  const fraction = typeof jitter === 'function' ? jitter() : jitter;
  return Math.max(0, Math.round(exponential * (0.5 + 0.5 * fraction)));
}

function waitForBackoff(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function withTransportRetry(fn, {
  retries = 2,
  baseDelayMs = 100,
  maxDelayMs = 5_000,
  jitter = Math.random,
  signal,
} = /** @type {Record<string, any>} */ ({})) {
  if (typeof fn !== 'function') throw new TypeError('withTransportRetry requires a function.');
  if (!Number.isSafeInteger(retries) || retries < 0) throw new RangeError('retries must be a non-negative integer.');
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0 || !Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
    throw new RangeError('Retry delays must be finite non-negative numbers.');
  }
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) throw abortError(signal);
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= retries || !isTransientTransportError(error)) throw error;
      await waitForBackoff(backoffDelay(attempt, { baseDelayMs, maxDelayMs, jitter }), signal);
    }
  }
}
