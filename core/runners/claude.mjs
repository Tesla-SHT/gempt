import { scheduleTimeout } from '../timeout.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import {
  buildRunnerBaseEnv,
  cliSupportsFlag,
  findExecutable,
  resolveExecutableInvocation,
  terminateProcessTree,
} from './detect.mjs';
import {
  createBoardMcpConfigFile,
  createRunJournal,
  TurnInterrupted,
  isRunInterruptRequested,
  markRunInterruptRequested,
} from './journal.mjs';

const liveControls = new Map();

function closeClaudeControl(control) {
  if (!control) return;
  liveControls.delete(control.runId);
  if (control.stdin && !control.stdin.destroyed) control.stdin.end();
  if (control.server?.listening) control.server.close();
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
    .map((b) => String(b.text || ''))
    .join('');
}

export const claudeRunner = {
  id: 'claude',
  label: 'Claude Code',
  binaryNames: ['claude'],
  envVars: ['CLAUDE_CLI_PATH', 'CLAUDE_BIN'],
  installHint: 'npm install -g @anthropic-ai/claude-code',
  capabilities: Object.freeze({
    persistent: false,
    steer: false,
    askGemini: false,
    boardMcp: true,
    osSandbox: false,
    resume: true,
    fork: true,
    interrupt: true,
    readOnly: 'plan_mode',
    effort: true,
    reconcile: false,
    structuredOutput: true,
    usage: true,
  }),

  detect(cfg = {}, env = process.env, opts = {}) {
    const configured = String(cfg?.execution?.cli_paths?.claude || '').trim();
    const resolvedPath = findExecutable({
      configuredPath: configured,
      envVars: this.envVars,
      binaryNames: this.binaryNames,
      env,
      ...opts,
    });
    const autoDetectedPath = configured
      ? findExecutable({ envVars: this.envVars, binaryNames: this.binaryNames, env, ...opts })
      : resolvedPath;
    return {
      id: this.id,
      label: this.label,
      available: Boolean(resolvedPath),
      path: resolvedPath,
      configured_path: configured,
      auto_detected_path: autoDetectedPath,
      binary_names: [...this.binaryNames],
      install_hint: this.installHint,
      capabilities: { ...this.capabilities },
    };
  },

  async runTurn(ctx) {
    const {
      cliPath,
      env = process.env,
      runFile,
      sessionId,
      onIdentity,
      prompt,
      cwd,
      model,
      sandbox = 'workspace-write',
      threadId,
      gatewayUrl,
      apiKey,
      timeoutSec = null,
      sessionsDir,
      configPath,
      swarmId,
      swarmAgent,
    } = ctx;

    const journal = createRunJournal({
      runFile,
      sessionId,
      cli: this.id,
      model,
      sandbox,
      timeoutSec,
      threadId: ctx.nativeFork ? null : threadId,
      onIdentity,
    });

    const permissionMode = sandbox === 'read-only' ? 'plan' : 'acceptEdits';
    const invocation = resolveExecutableInvocation(cliPath, {
      env,
      npmEntryRelative: 'node_modules/@anthropic-ai/claude-code/cli.js',
    });
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', permissionMode,
    ];
    if (model) args.push('--model', model);
    const level = String(ctx.effort || '').toLowerCase();
    const supports = (flag) => cliSupportsFlag(cliPath, flag, [], { cwd, env });
    const canSetEffort = supports(/--effort\b/);
    const appliedEffort = canSetEffort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(level) ? level : null;
    if (appliedEffort) args.push('--effort', appliedEffort);
    const canFork = supports(/--resume\b/) && supports(/--fork-session\b/);
    const duplex = supports(/--input-format\b/) && env.GEMPT_CLAUDE_FORCE_ONESHOT !== '1';
    if (duplex) args.push('--input-format', 'stream-json');
    const fork = canFork && ctx.nativeFork;
    const meta = journal.setRuntimeMeta({
      transport: 'cli', appliedEffort, appliedReadOnly: sandbox === 'read-only' ? 'plan_mode' : null,
      forkMode: journal.record.fork_mode ?? null,
      runtimeCapabilities: {
        ...this.capabilities, persistent: duplex, steer: duplex, effort: canSetEffort, fork: canFork,
      },
    });
    if (ctx.nativeFork && !fork) {
      meta.forkMode = 'summary_fallback';
      journal.setRuntimeMeta(meta);
      await ctx.onForkMode?.('summary_fallback');
    }
    if (fork) {
      args.push('--resume', fork.id, '--fork-session');
    } else if (!ctx.nativeFork && threadId && !String(threadId).startsWith('claude-')) {
      args.push('--resume', String(threadId));
    } else if (!ctx.nativeFork && ctx.runnerSessionId) {
      args.push('--resume', String(ctx.runnerSessionId));
    }

    const mcpConfigPath = createBoardMcpConfigFile({
      runDir: journal.directory,
      swarmId,
      swarmAgent,
      sessionsDir,
      configPath,
      env,
    });
    if (mcpConfigPath) {
      args.push('--mcp-config', mcpConfigPath, '--allowedTools', 'mcp__gempt_board__*');
    }

    const childEnv = buildRunnerBaseEnv({
      env,
      gatewayUrl,
      apiKey,
      swarmId,
      swarmAgent,
      sessionsDir,
      configPath,
      extra: {
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
    });

    let control;
    let controlToken;
    let controlUrl;
    if (duplex) {
      controlToken = randomBytes(24).toString('hex');
      control = { runId: journal.record.run_id, server: null, stdin: null };
      control.server = createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/steer') {
          res.writeHead(404).end();
          return;
        }
        if (req.headers.authorization !== `Bearer ${controlToken}`) {
          res.writeHead(401).end();
          return;
        }
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const { message } = JSON.parse(body || '{}');
            if (typeof message !== 'string' || !message.trim() || !control.stdin || control.stdin.destroyed) {
              res.writeHead(400).end();
              return;
            }
            control.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: message } })}\n`);
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
          } catch {
            res.writeHead(400).end();
          }
        });
      });
      await new Promise((resolve, reject) => {
        control.server.once('error', reject);
        control.server.listen(0, '127.0.0.1', resolve);
      });
      controlUrl = `http://127.0.0.1:${control.server.address().port}`;
      liveControls.set(control.runId, control);
    }

    const child = spawn(invocation.command, invocation.buildArgs(args), {
      cwd,
      env: childEnv,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...invocation.options,
    });
    journal.setRunnerPid(child.pid);
    if (control) {
      control.stdin = child.stdin;
      journal.setIdentity(journal.getThreadId(), undefined, { control_url: controlUrl, control_token: controlToken });
    }

    let timedOut = false;
    let stderr = '';
    let resultText = '';
    let resultIsError = false;
    let assistantStarted = false;
    let forkRecorded;
    let msgCounter = 0;
    const toolNames = new Map();

    const timer = scheduleTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
    }, timeoutSec);

    child.stderr?.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });

    const handleEvent = (ev) => {
      if (!ev || typeof ev !== 'object') return;
      if (typeof ev.session_id === 'string' && ev.session_id.trim()) {
        const id = ev.session_id.trim();
        if (fork && id !== fork.id && journal.record.fork_mode !== 'native') {
          meta.forkMode = 'native';
          journal.setRuntimeMeta(meta);
          forkRecorded = ctx.onForkMode?.('native');
          forkRecorded?.catch(() => {});
        }
        if (id !== fork?.id) journal.setIdentity(id);
      }
      if (ev.type === 'assistant' || ev.type === 'stream_event' || ev.type === 'user') assistantStarted = true;
      if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta') {
        const delta = ev.event.delta;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          journal.appendDelta('claude-stream', delta.text);
        } else if (delta?.type === 'thinking_delta') {
          journal.recordReasoning(`reason-${++msgCounter}`, delta.thinking);
        }
        return;
      }
      if (ev.type === 'assistant' && ev.message) {
        const content = Array.isArray(ev.message.content) ? ev.message.content : [];
        const textParts = [];
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text);
          } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
            journal.recordReasoning(`reason-${++msgCounter}`, block.thinking);
          } else if (block.type === 'tool_use') {
            const toolId = String(block.id || `tool-${++msgCounter}`);
            const name = String(block.name || '');
            toolNames.set(toolId, name);
            const input = block.input && typeof block.input === 'object' ? block.input : {};
            if (name === 'Bash' || name === 'bash' || name === 'run_command') {
              journal.recordCommand(toolId, String(input.command || input.cmd || ''), null, '');
            } else if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(name)) {
              const target = input.file_path || input.path || input.notebook_path;
              if (target) journal.recordFiles(toolId, [target]);
            }
          }
        }
        const joined = textParts.join('\n').trim();
        if (joined) {
          journal.completeMessage(ev.message.id || `claude-msg-${++msgCounter}`, joined);
        }
        if (ev.message.usage) journal.recordUsage(ev.message.usage, ev.message.id);
        return;
      }
      if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
        for (const block of ev.message.content) {
          if (block?.type === 'tool_result' && block.tool_use_id) {
            const name = toolNames.get(block.tool_use_id);
            if (name === 'Bash' || name === 'bash' || name === 'run_command') {
              const outText = extractTextBlocks(block.content);
              journal.recordCommand(block.tool_use_id, undefined, block.is_error ? 1 : 0, outText);
            }
          }
        }
        return;
      }
      if (ev.type === 'result') {
        if (ev.usage) journal.recordUsage(ev.usage);
        if (typeof ev.result === 'string' && ev.result.trim()) {
          resultText = ev.result.trim();
        }
        if (ev.is_error) resultIsError = true;
        if (duplex && control.stdin && !control.stdin.destroyed) control.stdin.end();
      }
    };

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const rlClosed = new Promise((r) => rl.once('close', r));
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        handleEvent(JSON.parse(trimmed));
      } catch {
        journal.appendDelta('claude-raw', `${trimmed}\n`);
      }
    });

    child.stdin.on('error', () => {});
    if (duplex) {
      child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: String(fork?.prompt ?? prompt) } })}\n`);
    } else {
      child.stdin.end(String(fork?.prompt ?? prompt));
    }

    const exitResult = await new Promise((resolveExit, rejectExit) => {
      child.once('error', (err) => {
        rl.close();
        rejectExit(err);
      });
      child.once('close', (code, signal) => resolveExit({ code, signal }));
    }).finally(() => {
      timer?.();
      closeClaudeControl(control);
    });
    await rlClosed;
    await forkRecorded;

    if (isRunInterruptRequested(journal.directory)) {
      journal.finish('interrupted', 'Claude turn interrupted.');
      throw new TurnInterrupted('Claude turn interrupted.');
    }
    if (timedOut) {
      const msg = `Claude turn timed out after ${timeoutSec}s.`;
      journal.finish('failed', msg);
      throw new Error(msg);
    }
    if (exitResult.code !== 0 || resultIsError) {
      const detail = resultText || stderr.trim() || `Claude exited with code ${exitResult.code ?? exitResult.signal}`;
      if (fork && !assistantStarted && exitResult.code !== null) {
        journal.setRuntimeMeta({ forkMode: 'summary_fallback' });
        await ctx.onForkMode?.('summary_fallback');
        return this.runTurn({ ...ctx, nativeFork: null, threadId: null, runnerSessionId: null });
      }
      journal.finish('failed', detail);
      throw new Error(detail);
    }

    if (fork && !journal.getRunnerSessionId()) {
      const msg = 'Claude did not return a new forked session ID.';
      journal.finish('failed', msg);
      throw new Error(msg);
    }
    const finalText = journal.getText() || resultText;
    if (!finalText) {
      journal.finish('failed', 'Claude finished without an assistant message.');
      throw new Error('Claude finished without an assistant message.');
    }
    if (!journal.getText() && resultText) {
      journal.completeMessage('claude-final', resultText);
    }
    journal.finish('completed');

    return {
      ...meta,
      threadId: journal.getThreadId(),
      runnerSessionId: journal.getRunnerSessionId(),
      turnId: journal.getTurnId(),
      sandbox,
      text: finalText,
      elapsedSec: journal.getElapsedSec(),
      commands: journal.getCommands(),
      usage: journal.getUsage(),
    };
  },

  async steer(record, message) {
    const meta = record?.runner_meta || {};
    if (!meta.control_url || !meta.control_token) {
      throw Object.assign(new Error(`Claude run ${record?.run_id} has no live duplex control channel.`), { status: 409 });
    }
    const response = await fetch(`${meta.control_url}/steer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${meta.control_token}` },
      body: JSON.stringify({ message: String(message) }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error(`Claude steer failed (${response.status}).`), { status: response.status === 401 ? 409 : 503 });
    }
    await response.body?.cancel();
    return { ok: true, run_id: record.run_id, session_id: record.session_id, cli: this.id };
  },

  async interrupt(record, { runDir } = {}) {
    closeClaudeControl(liveControls.get(record?.run_id));
    if (runDir) markRunInterruptRequested(runDir);
    terminateProcessTree(record.runner_pid || record.pid);
    return { ok: true, run_id: record.run_id, session_id: record.session_id, cli: this.id };
  },
};
