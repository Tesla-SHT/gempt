import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { scheduleTimeout } from '../timeout.mjs';
import { resolveExecutableInvocation, terminateProcessTree } from './detect.mjs';

function responseError(error) {
  const cause = error instanceof Error ? error : new Error(String(error?.message || error || 'Stdio request failed.'));
  if (error && typeof error === 'object') {
    const details = /** @type {Record<string, any>} */ (error);
    if (details.code != null) Object.assign(cause, { code: details.code });
    if (details.data !== undefined) Object.assign(cause, { data: details.data });
  }
  return cause;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class StdioDuplex {
  constructor({
    cliPath,
    args = [],
    cwd,
    env = process.env,
    npmEntryRelative = '',
    spawnOptions = /** @type {Record<string, any>} */ ({}),
    onMessage,
    onMalformedLine,
    onStderr,
    onError,
    onClose,
    formatExitError,
  } = /** @type {Record<string, any>} */ ({})) {
    if (!cliPath) throw new Error('Executable path is required.');
    this.cliPath = cliPath;
    this.pending = new Map();
    this.timers = new Map();
    this.stderr = '';
    this.closed = false;
    this.exited = false;
    this._idleTimeout = null;
    this._closePromise = null;
    this._resolveExit = null;
    this._rejectExit = null;
    this._resolveReadlineClosed = null;

    const invocation = resolveExecutableInvocation(cliPath, { env, npmEntryRelative });
    this.child = spawn(invocation.command, invocation.buildArgs(args), {
      cwd,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...invocation.options,
      ...spawnOptions,
    });
    this.stdin = this.child.stdin;
    this.stdout = this.child.stdout;

    this.exitPromise = new Promise((resolve, reject) => {
      this._resolveExit = resolve;
      this._rejectExit = reject;
    });
    this.exitPromise.catch(() => {});
    /** @type {Promise<void>} */
    this.readlineClosed = new Promise((resolve) => { this._resolveReadlineClosed = resolve; });

    this.stdin?.on('error', () => {});
    this.child.stderr?.setEncoding('utf8').on('data', (chunk) => {
      this.stderr += chunk;
      onStderr?.(chunk, this.stderr);
    });

    this.readline = createInterface({ input: this.stdout, crlfDelay: Infinity });
    this.readline.once('close', () => {
      if (!this.closed && !this.exited) {
        this._rejectPending(Object.assign(new Error('connection lost mid-reply: unexpected EOF'), { code: 'ECONNRESET' }));
      }
      this._resolveReadlineClosed();
    });
    this.readline.on('line', (line) => this._handleLine(line, { onMessage, onMalformedLine }));

    this.child.once('error', (error) => {
      this._rejectPending(error);
      this.readline.close();
      this._rejectExit(error);
      onError?.(error);
    });
    this.child.once('close', (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.signal = signal;
      const exit = { code, signal, stderr: this.stderr };
      const error = formatExitError?.(exit) || new Error(this.stderr.trim() || `Stdio process exited (${signal || (code ?? 'unknown')}).`);
      this._rejectPending(error);
      this._resolveExit(exit);
      onClose?.(exit);
    });
  }

  _handleLine(line, { onMessage, onMalformedLine }) {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (this._idleTimeout) this.armTimeout('idle', this._idleTimeout.callback, this._idleTimeout.timeoutSec);
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      onMalformedLine?.(trimmed);
      return;
    }
    if (message && typeof message === 'object' && message.id != null && this.pending.has(message.id)) {
      const request = this.pending.get(message.id);
      let settled = true;
      try {
        if (request.onResponse) settled = request.onResponse(message, request) !== false;
      } catch (error) {
        this._settle(request, { error });
        onMessage?.(message);
        return;
      }
      if (settled) {
        if (message.error) this._settle(request, { error: responseError(message.error) });
        else if (Object.hasOwn(message, 'result')) this._settle(request, { value: message.result });
        else if (Object.hasOwn(message, 'data')) this._settle(request, { value: message.data });
        else this._settle(request, { value: message });
      }
    }
    onMessage?.(message);
  }

  _settle(request, { value, error } = /** @type {Record<string, any>} */ ({})) {
    if (request.settled) return;
    request.settled = true;
    request.cancelTimer?.();
    if (this.pending.get(request.id) === request) this.pending.delete(request.id);
    if (error) request.reject(error);
    else request.resolve(value);
  }

  _rejectPending(error) {
    for (const request of [...this.pending.values()]) this._settle(request, { error });
  }

  rejectPending(error) {
    this._rejectPending(error);
  }

  write(message, onWriteError) {
    if (this.closed || this.stdin?.destroyed || !this.stdin?.writable) {
      throw new Error('Stdio process input is closed.');
    }
    this.stdin.write(`${JSON.stringify(message)}\n`, onWriteError);
    return true;
  }

  end(value) {
    if (this.stdin?.destroyed || !this.stdin?.writable) return;
    if (value === undefined) this.stdin.end();
    else this.stdin.end(String(value));
  }

  request(message, { onResponse, timeoutSec = null, timeoutMessage = '' } = /** @type {Record<string, any>} */ ({})) {
    const id = message?.id;
    if (id == null) throw new Error('Stdio requests require an id.');
    return new Promise((resolve, reject) => {
      const request = { id, resolve, reject, onResponse, settled: false, cancelTimer: null };
      this.pending.set(id, request);
      if (timeoutSec > 0) {
        request.cancelTimer = this.armTimeout(`request:${id}`, () => {
          this._settle(request, { error: new Error(timeoutMessage || `Timed out waiting for stdio response ${id}.`) });
        }, timeoutSec);
      }
      try {
        this.write(message, (error) => {
          if (error) this._settle(request, { error });
        });
      } catch (error) {
        this._settle(request, { error });
      }
    });
  }

  jsonRpcRequest(method, params, options = /** @type {Record<string, any>} */ ({})) {
    const id = options.id ?? (this._jsonRpcSeq = (this._jsonRpcSeq || 0) + 1);
    return this.request({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }, options);
  }

  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  armTimeout(name, callback, timeoutSec) {
    this.clearTimer(name);
    if (!(timeoutSec > 0)) return;
    const cancel = scheduleTimeout(callback, timeoutSec);
    if (cancel) this.timers.set(name, cancel);
    return cancel;
  }

  clearTimer(name) {
    const cancel = this.timers.get(name);
    if (cancel) cancel();
    this.timers.delete(name);
  }

  setIdleTimeout(callback, timeoutSec) {
    this.clearTimer('idle');
    this._idleTimeout = timeoutSec > 0 ? { callback, timeoutSec } : null;
    if (this._idleTimeout) this.armTimeout('idle', callback, timeoutSec);
  }

  terminate() {
    if (this.exited) return false;
    return terminateProcessTree(this.child);
  }

  async waitForExit() {
    const result = await this.exitPromise;
    await this.readlineClosed;
    return result;
  }

  close({ graceMs = 1000, endStdin = true, terminate = true } = /** @type {Record<string, any>} */ ({})) {
    if (this._closePromise) return this._closePromise;
    this._closePromise = (async () => {
      this.closed = true;
      for (const name of [...this.timers.keys()]) this.clearTimer(name);
      if (endStdin) this.end();
      if (!this.exited && graceMs > 0) await Promise.race([this.exitPromise.catch(() => {}), delay(graceMs)]);
      if (!this.exited && terminate) {
        this.terminate();
        await Promise.race([this.exitPromise.catch(() => {}), delay(Math.max(1, Math.min(graceMs || 1000, 1000)))]);
      }
      this._rejectPending(new Error('Stdio process closed.'));
      this.readline.close();
      await Promise.race([this.readlineClosed, delay(1)]);
    })();
    return this._closePromise;
  }
}

export function createStdioDuplex(options) {
  return new StdioDuplex(options);
}
