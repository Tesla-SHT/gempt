import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { launchDetached } from '../magpie_plugin/lib/app-server-process.mjs';
import { readJsonSafe, resolveConfigPath, resolveSessionsDir } from '../magpie_plugin/lib/backend.mjs';
import { createWorkspaceCheckpoint, rollbackWorkspaceCheckpoint } from './checkpoints.mjs';
import { checkWorkSplitDispatch, CLI_CHOICES, getWorkSplit, resolveEffectiveConfig, sessionPolicyHost, workSplitBypass } from './config.mjs';
import { createHandoffPacket, renderHandoffPacketPrompt, validateHandoffPacket } from './handoff-packet.mjs';
import { readDispatchContext } from './host-context.mjs';
import { antigravityApplicationData } from './live-service.mjs';
import { resolveNodeExecutable } from './node-executable.mjs';
import {
  ACTIVE_STATES, buildWaitCommand, dispatchRun, interruptRun,
  runCancelRequested, runDirectory, saveRun, waitForRun,
} from './runs.mjs';
import { atomicJson, isPlainObject, resolvePath, validateSessionId, withLock, withinPath } from './state.mjs';
import { isFlowModuleSource, loadFlowDefaultExport, readFlowSourceSafe, resolveNamedFlow } from './workflow-loader.mjs';
import {
  buildSchemaPromptInstruction, buildSchemaRepairPrompt, normalizeWorkflowSchema,
  parseAndValidateSchemaOutput, SchemaValidationError,
} from './workflow-schema.mjs';
import { buildWorkflowTrace, renderTraceMarkdown, renderTraceMermaid, upsertTraceInMarkdown } from './workflow-trace.mjs';
import { applyShareWorktree, diffShareWorktree, discardShareWorktree, ensureShareWorktree } from './worktrees.mjs';

export const WORKFLOW_KIND = 'workflow';
const MAX_LOG_LINES = 500;
const MAX_OUTPUT_BYTES = 128 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const workflowWorkerPath = fileURLToPath(new URL('./workflow-worker.mjs', import.meta.url));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const parallelScopeStorage = new AsyncLocalStorage();

export class WorkflowCancelledError extends Error {
  constructor(message = 'Workflow cancelled.') {
    super(message);
    this.name = 'WorkflowCancelledError';
    this.code = 'WORKFLOW_CANCELLED';
  }
}

function nowIso() {
  return new Date().toISOString();
}

function boundUtf8(text, maxBytes = MAX_OUTPUT_BYTES) {
  const str = String(text ?? '');
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  const marker = `\n...[truncated ${buf.length - maxBytes} bytes]...\n`;
  const keep = Math.max(64, maxBytes - Buffer.byteLength(marker, 'utf8'));
  let end = keep;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8') + marker;
}

function isWithinCanonical(candidate, boundary) {
  if (!boundary) return true;
  const a = process.platform === 'win32' ? resolvePath(candidate).toLowerCase() : resolvePath(candidate);
  const b = process.platform === 'win32' ? resolvePath(boundary).toLowerCase() : resolvePath(boundary);
  return withinPath(a, b);
}

export function sanitizeJsonValue(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (typeof value === 'symbol') return String(value);
  if (depth >= 12) return '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, seen, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    out[k] = sanitizeJsonValue(v, seen, depth + 1);
  }
  return out;
}

function defaultCliSupportsNativeSchema(cli) {
  const id = String(cli || '').trim().toLowerCase();
  return id === 'codex' || id === 'claude';
}

function runShellVerify(cwd, cmd, env = process.env, timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS) {
  const startedAt = Date.now();
  const shellBin = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', cmd] : ['-lc', cmd];
  const res = spawnSync(shellBin, shellArgs, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const ok = !res.error && res.status === 0;
  return {
    ok,
    cmd,
    exit_code: res.status,
    elapsed_ms: Date.now() - startedAt,
    stdout: boundUtf8(res.stdout || '', 8192),
    stderr: boundUtf8(res.stderr || '', 8192),
    error: ok ? null : (res.error ? res.error.message : `verify_cmd exited with code ${res.status}`),
  };
}

function readAntigravityTrajectory({ conversationId, env = process.env, startedBeforeMs = Date.now(), filter = /** @type {Record<string, any>} */ ({}) }) {
  if (!conversationId || !SAFE_CONVERSATION_ID_RE.test(String(conversationId))) return [];
  const appData = antigravityApplicationData(env);
  if (!appData) return [];
  const brainRoot = resolvePath(join(appData, 'brain'));
  const transcriptPath = resolvePath(join(brainRoot, String(conversationId), '.system_generated', 'logs', 'transcript.jsonl'));
  if (!isWithinCanonical(transcriptPath, brainRoot) || !existsSync(transcriptPath)) return [];
  let raw;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return [];
  }
  const typesSet = Array.isArray(filter.types) && filter.types.length ? new Set(filter.types) : null;
  const toolsSet = Array.isArray(filter.tools) && filter.tools.length ? new Set(filter.tools) : null;
  const minIndex = Number.isInteger(filter.min_index) ? filter.min_index : null;
  const maxIndex = Number.isInteger(filter.max_index) ? filter.max_index : null;
  const steps = [];
  let idx = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    const ts = parsed.timestamp ? Date.parse(parsed.timestamp) : NaN;
    if (Number.isFinite(ts) && ts > startedBeforeMs) break;
    const stepIndex = Number.isInteger(parsed.index) ? parsed.index : idx;
    idx += 1;
    const stepType = parsed.type || parsed.step_type || 'GENERIC';
    const toolName = parsed.tool || parsed.tool_name || null;
    if (minIndex !== null && stepIndex < minIndex) continue;
    if (maxIndex !== null && stepIndex > maxIndex) continue;
    if (typesSet && !typesSet.has(stepType)) continue;
    if (toolsSet && (!toolName || !toolsSet.has(toolName))) continue;
    steps.push({
      index: stepIndex,
      type: stepType,
      status: parsed.status || 'DONE',
      text: parsed.text ?? parsed.content ?? null,
      tool: toolName,
      args: parsed.args ?? parsed.arguments ?? null,
      output: typeof parsed.output === 'string' ? parsed.output.slice(0, 200_000) : (parsed.output ?? null),
    });
  }
  const last = Number.isInteger(filter.last) && filter.last > 0 ? filter.last : null;
  return last ? steps.slice(-last) : steps;
}

function defaultScriptTitle(description, scriptPath, flowName = null) {
  if (typeof description === 'string' && description.trim()) return description.trim().slice(0, 120);
  if (typeof flowName === 'string' && flowName.trim()) return `Workflow: ${flowName.trim()}`;
  if (typeof scriptPath === 'string' && scriptPath.trim()) return `Workflow: ${basename(scriptPath.trim())}`;
  return 'Cross-Harness Workflow';
}

const CLI_CHOICES_SET = new Set([...CLI_CHOICES, 'auto']);
const REFINE_VERDICT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['pass', 'revise', 'blocked'] },
    summary: { type: 'string' },
    feedback: { type: 'string' },
  },
  required: ['verdict', 'summary', 'feedback'],
  additionalProperties: false,
});

export function parseHarnessTargetSpec(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const slash = trimmed.indexOf('/');
  if (slash < 0) {
    const cli = trimmed.toLowerCase();
    return CLI_CHOICES_SET.has(cli) ? { cli, model: undefined } : null;
  }
  const cli = trimmed.slice(0, slash).toLowerCase();
  const model = trimmed.slice(slash + 1).trim();
  if (!CLI_CHOICES_SET.has(cli) || !model) return null;
  return { cli, model };
}

export function resolveWorkflowSource({ script, scriptPath, cwd, root = null, configPath = undefined, env = process.env }) {
  const hasInline = typeof script === 'string' && script.trim().length > 0;
  const hasPath = typeof scriptPath === 'string' && scriptPath.trim().length > 0;
  if (hasInline && hasPath) {
    throw new Error('Specify exactly one of `script` or `script_path`, not both.');
  }
  if (!hasInline && !hasPath) {
    throw new Error('Workflow requires either `script` (inline JS) or `script_path` (flow name or file path).');
  }
  if (hasInline) {
    return { code: script, scriptPath: null, flowName: null, isModule: false };
  }
  const resolved = resolveNamedFlow(scriptPath.trim(), { cwd, root, configPath, env });
  const code = readFlowSourceSafe(resolved.path);
  return {
    code,
    scriptPath: resolved.path,
    flowName: resolved.name,
    isModule: isFlowModuleSource(code),
  };
}

function formatScriptError(error, headerLines = 2) {
  const message = String(error?.message || error || 'Workflow script failed.');
  const stack = String(error?.stack || '');
  const match = stack.match(/<anonymous>:(\d+):(\d+)/) || stack.match(/AsyncFunction.*?:(\d+):(\d+)/);
  if (!match) return message;
  const rawLine = Number(match[1]);
  const col = Number(match[2]);
  const scriptLine = Math.max(1, rawLine - headerLines);
  return `Workflow script error at line ${scriptLine}:${col}: ${message}`;
}

/**
 * Execute a programmable cross-harness workflow script in-process.
 * Used both by `core/workflow-worker.mjs` (isolated subprocess) and directly in tests.
 */
export async function executeWorkflowScript({
  script = null,
  scriptPath = null,
  args = {},
  cwd = process.cwd(),
  root = null,
  description = '',
  workflowRunId = randomUUID().replaceAll('-', ''),
  hostConversationId = null,
  policyConversationId = undefined,
  configPath = undefined,
  sessionsDir = undefined,
  env = process.env,
  runFile = null,
  onProgress = null,
  registerCleanup = null,
  // Injectable dependencies for deterministic tests
  dispatchRunImpl = null,
  consultImpl = null,
  interruptRunImpl = null,
  worktreeOps = null,
  trajectoryImpl = null,
} = /** @type {Record<string, any>} */ ({})) {
  const resolvedRoot = root ? resolvePath(root) : null;
  const resolvedCwd = resolvePath(cwd);
  if (resolvedRoot && !isWithinCanonical(resolvedCwd, resolvedRoot)) {
    throw new Error(`Workflow cwd '${resolvedCwd}' is outside workspace root '${resolvedRoot}'.`);
  }
  const resolvedConfig = resolveConfigPath(configPath || env.GEMPT_CONFIG);
  const resolvedSessions = resolveSessionsDir(sessionsDir || env.GEMPT_SESSIONS_DIR);
  const source = resolveWorkflowSource({
    script,
    scriptPath,
    cwd: resolvedCwd,
    root: resolvedRoot,
    configPath: resolvedConfig,
    env,
  });
  const startedAtMs = Date.now();
  const shareEnv = { ...env, GEMPT_SWARM_WORKSPACE_MODE: 'share' };

  const wt = {
    ensureShareWorktree,
    diffShareWorktree,
    applyShareWorktree,
    discardShareWorktree,
    createWorkspaceCheckpoint,
    rollbackWorkspaceCheckpoint,
    ...(worktreeOps || {}),
  };

  const phases = [];
  const logs = [];
  const printBuffer = [];
  const runs = [];
  const activeRunIds = new Set();
  const ephemeralWorkspaces = new Map(); // worktreeRoot -> { sourceCwd, kept: boolean }
  let currentPhase = null;

  function emitProgress() {
    if (typeof onProgress === 'function') {
      onProgress({
        phase: currentPhase?.name || 'running',
        phases: phases.map((p) => ({ ...p, logs: [...p.logs], runs: [...p.runs] })),
        logs: [...logs],
        runs: runs.map((r) => ({ ...r })),
        updated_at: nowIso(),
      });
    }
  }

  function currentScope() {
    return parallelScopeStorage.getStore() || null;
  }

  function assertNotCancelled() {
    if (runFile && runCancelRequested(runFile)) {
      throw new WorkflowCancelledError('Workflow was cancelled.');
    }
    const scope = currentScope();
    if (scope?.controller.signal.aborted) {
      throw new WorkflowCancelledError('Parallel scope cancelled.');
    }
  }

  function findManagedWorkspace(candidatePath) {
    const resolved = resolvePath(candidatePath);
    for (const [managedRoot, meta] of ephemeralWorkspaces.entries()) {
      if (isWithinCanonical(resolved, managedRoot)) {
        return { worktreeRoot: managedRoot, ...meta };
      }
    }
    return null;
  }

  function assertAllowedPath(candidatePath, label = 'path') {
    const resolved = resolvePath(candidatePath);
    if (findManagedWorkspace(resolved)) return resolved;
    if (resolvedRoot && !isWithinCanonical(resolved, resolvedRoot)) {
      throw new Error(`${label} '${resolved}' is outside workspace root '${resolvedRoot}'.`);
    }
    return resolved;
  }

  function ensurePhase(name) {
    if (currentPhase) return currentPhase;
    currentPhase = { name: String(name || 'main'), started_at: nowIso(), logs: [], runs: [] };
    phases.push(currentPhase);
    return currentPhase;
  }

  function phase(name) {
    assertNotCancelled();
    const label = String(name || '').trim() || `phase-${phases.length + 1}`;
    currentPhase = { name: label, started_at: nowIso(), logs: [], runs: [] };
    phases.push(currentPhase);
    emitProgress();
    return label;
  }

  function log(...items) {
    const line = format(...items);
    if (logs.length < MAX_LOG_LINES) logs.push(line);
    const active = ensurePhase('main');
    if (active.logs.length < MAX_LOG_LINES) active.logs.push(line);
    emitProgress();
    return line;
  }

  function print(...items) {
    printBuffer.push(format(...items));
  }

  async function cancelRunIds(ids) {
    const fn = interruptRunImpl || interruptRun;
    const unique = [...new Set(ids)].filter(Boolean);
    await Promise.allSettled(unique.map((id) => fn(id, {
      configPath: resolvedConfig,
      sessionsDir: resolvedSessions,
      env,
    })));
  }

  function trackRun(runId, scope) {
    if (!runId) return;
    activeRunIds.add(runId);
    if (scope) scope.runs.add(runId);
  }

  function untrackRun(runId, scope) {
    if (!runId) return;
    activeRunIds.delete(runId);
    if (scope) scope.runs.delete(runId);
  }

  function cleanupWorkspacePath(worktreeRoot) {
    const meta = ephemeralWorkspaces.get(worktreeRoot);
    if (!meta || meta.kept) return;
    ephemeralWorkspaces.delete(worktreeRoot);
    try {
      wt.discardShareWorktree(worktreeRoot, meta.sourceCwd, {
        env: shareEnv,
        sessionsDir: resolvedSessions,
        allowActive: true,
      });
    } catch { /* Best-effort cleanup of ephemeral workspace. */ }
  }

  function cleanupAllEphemeralWorkspaces() {
    for (const worktreeRoot of [...ephemeralWorkspaces.keys()]) {
      cleanupWorkspacePath(worktreeRoot);
    }
  }

  if (typeof registerCleanup === 'function') {
    registerCleanup(cleanupAllEphemeralWorkspaces);
  }

  function registerWorkspace(sourceCwd, worktreeRoot) {
    if (!worktreeRoot) return;
    const key = resolvePath(worktreeRoot);
    if (!ephemeralWorkspaces.has(key)) {
      ephemeralWorkspaces.set(key, { sourceCwd: resolvePath(sourceCwd), kept: false });
    }
  }

  async function executeSingleTurn({
    cli,
    model,
    tier,
    effort,
    access,
    role,
    title,
    cwd: targetCwd,
    sessionId,
    prompt,
    schema,
    verifyCmd,
    maxVerifyRetries,
    ownedPaths,
    timeoutSec,
    onRunStarted = null,
  }) {
    assertNotCancelled();
    const scope = currentScope();
    const normalizedSchema = normalizeWorkflowSchema(schema);
    const nativeSchema = Boolean(
      normalizedSchema
      && normalizedSchema.type === 'object'
      && defaultCliSupportsNativeSchema(cli),
    );
    const promptWithSchema = normalizedSchema
      ? `${prompt}${buildSchemaPromptInstruction(normalizedSchema, { nativeEnforced: nativeSchema })}`
      : prompt;

    const runId = randomUUID().replaceAll('-', '');
    const activePhase = ensurePhase('main');
    const summaryEntry = {
      run_id: runId,
      session_id: sessionId || null,
      cli: cli || 'auto',
      role: role || null,
      title: title || role || String(prompt || '').split(/\r?\n/, 1)[0].slice(0, 80),
      phase: activePhase.name,
      state: 'running',
      started_at: nowIso(),
    };
    runs.push(summaryEntry);
    activePhase.runs.push(runId);
    trackRun(runId, scope);
    onRunStarted?.(runId);
    emitProgress();

    const managedWt = findManagedWorkspace(targetCwd);

    const dispatch = dispatchRunImpl || (async (dispatchArgs, dispatchOpts) => {
      assertNotCancelled();
      const dispatched = await dispatchRun({ ...dispatchArgs, background: true }, dispatchOpts);
      if (scope?.controller.signal.aborted || (runFile && runCancelRequested(runFile))) {
        await cancelRunIds([dispatched.run_id]);
        throw new WorkflowCancelledError(`Run ${dispatched.run_id} cancelled during dispatch.`);
      }
      const finished = await waitForRun(dispatched.run_id, {
        sessionsDir: resolvedSessions,
        configPath: resolvedConfig,
        env,
        timeoutSec: dispatchArgs.timeout_sec ?? undefined,
      });
      if (ACTIVE_STATES.has(finished.state)) {
        await cancelRunIds([dispatched.run_id]);
        throw new Error(`Run ${finished.run_id} did not reach terminal state (${finished.state}) and was interrupted.`);
      }
      if (finished.state === 'interrupted') {
        throw new WorkflowCancelledError(`Run ${finished.run_id} was interrupted.`);
      }
      if (finished.state !== 'finished' || !finished.result) {
        const err = new Error(finished.error || `Run ${finished.run_id} failed (${finished.state}).`);
        Object.assign(err, { run_id: finished.run_id, session_id: finished.session_id });
        throw err;
      }
      return {
        run_id: finished.run_id,
        session_id: finished.session_id,
        cli: finished.result.cli || finished.cli || cli || 'auto',
        model: finished.result.model || finished.model || null,
        text: finished.result.text ?? '',
        usage: finished.result.usage || null,
        cwd: finished.cwd,
        worktree_path: finished.worktree_path || null,
      };
    });

    // Omit session_id on Turn 1 unless caller explicitly supplied a pre-existing session_id.
    const dispatchArgs = {
      run_id: runId,
      goal: promptWithSchema,
      cwd: targetCwd,
      access: access || 'change',
      workspace: 'inherit',
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(cli && cli !== 'auto' ? { cli } : {}),
      ...(model ? { model } : {}),
      ...(tier ? { tier } : {}),
      ...(effort ? { effort, reasoning_effort: effort } : {}),
      ...(title || role ? { title: title || role } : {}),
      ...(verifyCmd ? { verify_cmd: verifyCmd } : {}),
      ...(Number.isInteger(maxVerifyRetries) ? { max_verify_retries: maxVerifyRetries } : {}),
      ...(Array.isArray(ownedPaths) && ownedPaths.length ? { owned_paths: ownedPaths } : {}),
      ...(timeoutSec !== undefined && timeoutSec !== null ? { timeout_sec: timeoutSec } : {}),
      ...(nativeSchema ? { output_schema: normalizedSchema } : {}),
      ...(hostConversationId ? { host_conversation_id: hostConversationId } : {}),
    };

    const dispatchOpts = {
      env,
      configPath: resolvedConfig,
      sessionsDir: resolvedSessions,
      policyConversationId,
      workflowParent: {
        runId: workflowRunId,
        workflowId: workflowRunId,
        ...(managedWt ? { worktreePath: targetCwd, sourceCwd: managedWt.sourceCwd } : {}),
      },
    };

    let rawResult;
    try {
      rawResult = await dispatch(dispatchArgs, dispatchOpts);
      summaryEntry.state = 'finished';
      summaryEntry.finished_at = nowIso();
      summaryEntry.cli = rawResult.cli || summaryEntry.cli;
      summaryEntry.model = rawResult.model || null;
      summaryEntry.session_id = rawResult.session_id || sessionId || null;
      summaryEntry.usage = rawResult.usage || null;
    } catch (error) {
      summaryEntry.state = error instanceof WorkflowCancelledError ? 'interrupted' : 'failed';
      summaryEntry.error = String(error?.message || error);
      summaryEntry.session_id = error?.session_id || summaryEntry.session_id;
      summaryEntry.finished_at = nowIso();
      throw error;
    } finally {
      untrackRun(runId, scope);
      emitProgress();
    }

    if (!normalizedSchema) {
      return { value: rawResult.text ?? '', meta: rawResult };
    }

    try {
      const parsed = parseAndValidateSchemaOutput(rawResult.text ?? '', normalizedSchema);
      return { value: parsed, meta: rawResult };
    } catch (err) {
      if (!(err instanceof SchemaValidationError)) throw err;
      // Tier 3 single-turn hot-session repair without re-running repository work.
      assertNotCancelled();
      const repairPrompt = buildSchemaRepairPrompt(normalizedSchema, err.errors, err.rawText);
      const repairRunId = randomUUID().replaceAll('-', '');
      const repairSessionId = rawResult.session_id || sessionId || undefined;
      const repairEntry = {
        run_id: repairRunId,
        session_id: repairSessionId || null,
        cli: rawResult.cli || cli || 'auto',
        role: role ? `${role} (schema repair)` : 'schema repair',
        title: `Schema repair: ${summaryEntry.title}`,
        phase: activePhase.name,
        state: 'running',
        started_at: nowIso(),
      };
      runs.push(repairEntry);
      activePhase.runs.push(repairRunId);
      trackRun(repairRunId, scope);
      onRunStarted?.(repairRunId);
      emitProgress();
      let repaired;
      try {
        // Explicitly clear output_schema so <gempt_result_json> tags do not conflict with native schema decoders.
        const repairArgs = {
          ...dispatchArgs,
          run_id: repairRunId,
          goal: repairPrompt,
          access: 'inspect',
          ...(repairSessionId ? { session_id: repairSessionId } : {}),
          verify_cmd: undefined,
          owned_paths: undefined,
          output_schema: undefined,
          title: repairEntry.title,
        };
        repaired = await dispatch(repairArgs, dispatchOpts);
        repairEntry.state = 'finished';
        repairEntry.finished_at = nowIso();
        repairEntry.model = repaired.model || rawResult.model || null;
        repairEntry.usage = repaired.usage || null;
      } catch (repairErr) {
        repairEntry.state = repairErr instanceof WorkflowCancelledError ? 'interrupted' : 'failed';
        repairEntry.error = String(repairErr?.message || repairErr);
        repairEntry.finished_at = nowIso();
        throw repairErr;
      } finally {
        untrackRun(repairRunId, scope);
        emitProgress();
      }
      const parsedRepaired = parseAndValidateSchemaOutput(repaired.text ?? '', normalizedSchema);
      return { value: parsedRepaired, meta: { ...rawResult, repaired_run_id: repairRunId, text: repaired.text } };
    }
  }

  function createHarnessHandle(specOrPrompt = {}, maybeSchemaOrOpts = undefined) {
    const parsedTarget = typeof specOrPrompt === 'string' ? parseHarnessTargetSpec(specOrPrompt) : null;
    const spec = parsedTarget
      ? {
        ...(maybeSchemaOrOpts && typeof maybeSchemaOrOpts === 'object' && !Array.isArray(maybeSchemaOrOpts) ? maybeSchemaOrOpts : {}),
        cli: parsedTarget.cli,
        ...(parsedTarget.model ? { model: parsedTarget.model } : {}),
      }
      : typeof specOrPrompt === 'string'
        ? { prompt: specOrPrompt, schema: maybeSchemaOrOpts }
        : (specOrPrompt && typeof specOrPrompt === 'object' ? { ...specOrPrompt } : {});

    const cli = typeof spec.cli === 'string' && spec.cli.trim() ? spec.cli.trim().toLowerCase() : 'auto';
    const workspaceMode = typeof spec.workspace === 'string' && spec.workspace.trim()
      ? spec.workspace.trim().toLowerCase()
      : 'inherit';
    if (!['inherit', 'share'].includes(workspaceMode)) {
      throw new Error(`Invalid harness workspace '${spec.workspace}'. Expected 'inherit' or 'share'.`);
    }
    const access = (spec.access === 'inspect' || spec.readonly === true) ? 'inspect' : 'change';
    const baseCwd = assertAllowedPath(spec.cwd ? resolve(resolvedCwd, spec.cwd) : resolvedCwd, 'Harness cwd');

    const standingPrompt = typeof spec.prompt === 'string'
      ? spec.prompt
      : (typeof spec.instructions === 'string' ? spec.instructions : '');
    const defaultSchema = spec.schema !== undefined ? normalizeWorkflowSchema(spec.schema) : null;
    const role = typeof spec.role === 'string' && spec.role.trim() ? spec.role.trim() : null;

    let mode = null; // 'oneshot' | 'stateful'
    let oneshotPromise = null;
    let turnChain = Promise.resolve();
    let sessionId = spec.session_id ? validateSessionId(spec.session_id) : null;
    let worktreeKey = null;
    let workspacePath = null;
    let workspaceRootPath = null;
    let closed = false;
    let turnCount = 0;
    let activeTurnRunId = null;
    let lastRunId = null;
    let lastResult = null;
    let lastMeta = null;

    function ensureWorkspaceReady() {
      if (workspaceMode === 'inherit') return baseCwd;
      if (workspacePath) return workspacePath;
      worktreeKey = `wf-${randomUUID().slice(0, 12)}`;
      const created = wt.ensureShareWorktree(baseCwd, worktreeKey, shareEnv);
      workspacePath = created.cwd;
      workspaceRootPath = created.worktree_root || created.cwd;
      registerWorkspace(baseCwd, workspaceRootPath);
      return workspacePath;
    }

    async function runSerializedTurn(turnPrompt, turnSchema, turnOverrides = {}) {
      if (closed) throw new Error(`Harness '${role || cli}' is already closed.`);
      const effectivePrompt = turnCount === 0 && standingPrompt && turnPrompt && turnPrompt !== standingPrompt
        ? `${standingPrompt}\n\n${turnPrompt}`
        : (turnPrompt || standingPrompt);
      if (!effectivePrompt || !String(effectivePrompt).trim()) {
        throw new Error(`Harness '${role || cli}' requires a non-empty prompt.`);
      }
      const effectiveSchema = turnSchema === null ? null : (turnSchema !== undefined ? turnSchema : defaultSchema);
      const effectiveCwd = turnOverrides.cwd
        ? assertAllowedPath(resolve(resolvedCwd, turnOverrides.cwd), 'turn cwd')
        : ensureWorkspaceReady();
      try {
        const { value, meta } = await executeSingleTurn({
          cli: turnOverrides.cli || cli,
          model: turnOverrides.model ?? spec.model,
          tier: turnOverrides.tier ?? spec.tier,
          effort: turnOverrides.effort ?? spec.effort,
          access: turnOverrides.access ?? access,
          role,
          title: turnOverrides.title ?? spec.title ?? role,
          cwd: effectiveCwd,
          sessionId: sessionId || undefined,
          prompt: String(effectivePrompt),
          schema: effectiveSchema,
          verifyCmd: turnOverrides.verify_cmd ?? spec.verify_cmd,
          maxVerifyRetries: turnOverrides.max_verify_retries ?? spec.max_verify_retries,
          ownedPaths: turnOverrides.owned_paths ?? spec.owned_paths,
          timeoutSec: turnOverrides.timeout_sec ?? spec.timeout_sec,
          onRunStarted(rid) {
            activeTurnRunId = rid;
            lastRunId = rid;
          },
        });
        turnCount += 1;
        sessionId = meta.session_id || sessionId;
        lastRunId = meta.run_id || lastRunId;
        lastResult = value;
        lastMeta = meta;
        return value;
      } catch (err) {
        if (err?.session_id && !sessionId) sessionId = err.session_id;
        if (err?.run_id) lastRunId = err.run_id;
        throw err;
      } finally {
        activeTurnRunId = null;
      }
    }

    function invokeTurn(turnPrompt, turnSchema, turnOverrides) {
      if (mode === 'oneshot') {
        throw new Error('A harness handle cannot be both awaited directly and called across turns.');
      }
      mode = 'stateful';
      if (Object.hasOwn(handle, 'then')) delete handle.then;
      const next = turnChain.then(() => runSerializedTurn(turnPrompt, turnSchema, turnOverrides));
      turnChain = next.catch(() => {});
      return next;
    }

    const handle = function harnessCall(turnPrompt, turnSchema, turnOverrides) {
      return invokeTurn(turnPrompt, turnSchema, turnOverrides);
    };

    handle.run = (turnPrompt, turnSchema, turnOverrides) => invokeTurn(turnPrompt, turnSchema, turnOverrides);
    handle.keep = () => {
      if (workspaceRootPath && ephemeralWorkspaces.has(workspaceRootPath)) {
        ephemeralWorkspaces.get(workspaceRootPath).kept = true;
      }
      return handle;
    };
    handle.close = async () => {
      closed = true;
      if (activeTurnRunId) {
        await cancelRunIds([activeTurnRunId]);
      }
      if (workspaceRootPath) cleanupWorkspacePath(workspaceRootPath);
    };

    Object.defineProperties(handle, {
      cli: { enumerable: true, get: () => cli },
      role: { enumerable: true, get: () => role },
      workspace: { enumerable: true, get: () => workspaceMode },
      worktree: { enumerable: true, get: () => workspacePath },
      cwd: { enumerable: true, get: () => workspacePath || baseCwd },
      session_id: { enumerable: true, get: () => sessionId },
      sessionId: { enumerable: true, get: () => sessionId },
      last_run_id: { enumerable: true, get: () => lastRunId },
      lastRunId: { enumerable: true, get: () => lastRunId },
      lastResult: { enumerable: true, get: () => lastResult },
      lastMeta: { enumerable: true, get: () => lastMeta },
      turnCount: { enumerable: true, get: () => turnCount },
    });

    if (standingPrompt) {
      handle.then = (onFulfilled, onRejected) => {
        if (mode === 'stateful') {
          return Promise.reject(new Error('A harness handle cannot be both called and awaited directly.'))
            .then(onFulfilled, onRejected);
        }
        mode = 'oneshot';
        if (!oneshotPromise) {
          oneshotPromise = runSerializedTurn(standingPrompt, defaultSchema);
        }
        return oneshotPromise.then(onFulfilled, onRejected);
      };
    }

    return handle;
  }

  async function ask(specOrGoal, maybeSchema = undefined) {
    assertNotCancelled();
    const spec = typeof specOrGoal === 'string'
      ? { goal: specOrGoal, schema: maybeSchema }
      : (specOrGoal && typeof specOrGoal === 'object' ? { ...specOrGoal } : {});
    if (typeof spec.goal !== 'string' || !spec.goal.trim()) {
      throw new Error('ask() requires a non-empty goal string.');
    }
    const consultCwd = assertAllowedPath(spec.cwd ? resolve(resolvedCwd, spec.cwd) : resolvedCwd, 'ask() cwd');
    const normalizedSchema = normalizeWorkflowSchema(spec.schema);
    const fullGoal = [
      spec.goal.trim(),
      spec.context ? `\n\nContext:\n${String(spec.context)}` : '',
      normalizedSchema ? buildSchemaPromptInstruction(normalizedSchema, { nativeEnforced: false }) : '',
    ].join('');

    const runConsult = consultImpl || (async (consultArgs) => {
      const { createExecutionTools } = await import('../magpie_plugin/lib/tools.mjs');
      const tools = createExecutionTools({
        configPath: resolvedConfig,
        sessionsDir: resolvedSessions,
        env,
        options: { exec: true },
        policyConversationId,
      });
      return tools.consult.execute(consultArgs);
    });

    const response = await runConsult({
      goal: fullGoal,
      cwd: consultCwd,
      ...(spec.mode ? { mode: spec.mode } : {}),
      ...(Array.isArray(spec.models) && spec.models.length ? { models: spec.models } : {}),
      ...(spec.tier ? { tier: spec.tier } : {}),
      ...(spec.effort ? { effort: spec.effort } : {}),
      ...(Array.isArray(spec.file_paths) && spec.file_paths.length ? { file_paths: spec.file_paths } : {}),
      ...(spec.session_id ? { session_id: spec.session_id } : {}),
      ...(hostConversationId ? { host_conversation_id: hostConversationId } : {}),
    });

    const text = typeof response === 'string'
      ? response
      : (response?.text ?? response?.synthesis?.summary ?? JSON.stringify(response));
    if (!normalizedSchema) {
      return typeof response === 'object' && response?.mode && response.mode !== 'consult' ? response : text;
    }
    return parseAndValidateSchemaOutput(text, normalizedSchema);
  }

  async function parallel(items, fn = null) {
    assertNotCancelled();
    if (!Array.isArray(items)) {
      throw new Error('parallel(items, fn) expects an array as the first argument.');
    }
    if (items.length === 0) return [];
    const scope = { runs: new Set(), controller: new AbortController() };
    return parallelScopeStorage.run(scope, async () => {
      try {
        const promises = items.map((item, index) => {
          try {
            const val = typeof fn === 'function' ? fn(item, index) : item;
            return Promise.resolve(val);
          } catch (err) {
            return Promise.reject(err);
          }
        });
        return await Promise.all(promises);
      } catch (error) {
        scope.controller.abort();
        if (scope.runs.size > 0) {
          await cancelRunIds([...scope.runs]);
        }
        throw error;
      }
    });
  }

  async function pipeline(items, fn) {
    assertNotCancelled();
    if (!Array.isArray(items)) {
      throw new Error('pipeline(items, fn) expects an array as the first argument.');
    }
    if (typeof fn !== 'function') {
      throw new Error('pipeline(items, fn) requires a function as the second argument.');
    }
    const out = [];
    for (let i = 0; i < items.length; i += 1) {
      assertNotCancelled();
      out.push(await fn(items[i], i));
    }
    return out;
  }

  function resolveTargetWorktree(target) {
    let raw = resolvedCwd;
    if (typeof target === 'string' && target.trim()) {
      raw = resolve(resolvedCwd, target.trim());
    } else if (target && (typeof target === 'object' || typeof target === 'function')) {
      if (target.worktree) raw = target.worktree;
      else if (target.worktree_path) raw = target.worktree_path;
      else if (target.cwd) raw = target.cwd;
    }
    return assertAllowedPath(raw, 'Target workspace');
  }

  const git = Object.freeze({
    diff(target = null, opts = {}) {
      const targetPath = resolveTargetWorktree(target);
      const isWorktree = Boolean(findManagedWorkspace(targetPath));
      let result;
      if (isWorktree) {
        result = wt.diffShareWorktree(targetPath, resolvedCwd, shareEnv, { includeUntrackedPatch: opts.include_untracked !== false });
      } else {
        const res = spawnSync('git', ['diff', '--no-ext-diff'], { cwd: targetPath, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true });
        const statRes = spawnSync('git', ['diff', '--stat'], { cwd: targetPath, env, encoding: 'utf8', windowsHide: true });
        result = { diff: res.stdout || '', stat: statRes.stdout || '', untracked_files: [], untracked_diff: '' };
      }
      const combined = [result.diff || '', result.untracked_diff || ''].filter(Boolean).join('\n');
      const boundedText = boundUtf8(combined, opts.max_bytes ?? 64 * 1024);
      return {
        ...result,
        text: boundedText,
        toString() { return boundedText; },
      };
    },
    status(target = null) {
      const targetPath = resolveTargetWorktree(target);
      const res = spawnSync('git', ['status', '--short', '--untracked-files=all'], {
        cwd: targetPath, env, encoding: 'utf8', windowsHide: true,
      });
      return String(res.stdout || '').trim();
    },
  });

  function handoff(fromNode, opts = {}) {
    const targetCwd = resolveTargetWorktree(fromNode);
    const summaryText = opts.summary
      || (typeof fromNode?.lastResult === 'string'
        ? fromNode.lastResult
        : (fromNode?.lastResult != null ? JSON.stringify(sanitizeJsonValue(fromNode.lastResult)) : ''));
    const nextSteps = Array.isArray(opts.next_steps) ? opts.next_steps.filter(Boolean).map(String) : [];
    const openRisks = [
      ...(Array.isArray(opts.open_risks) ? opts.open_risks.filter(Boolean).map(String) : []),
      ...(opts.reason ? [`Handoff reason: ${String(opts.reason)}`] : []),
    ];
    const keyDecisions = [
      ...(Array.isArray(opts.key_decisions) ? opts.key_decisions.filter(Boolean).map(String) : []),
      ...nextSteps.map((step) => `Next step: ${step}`),
    ];
    const packet = createHandoffPacket({
      cwd: targetCwd,
      goal: opts.goal || `Continue work from ${fromNode?.role || fromNode?.cli || 'previous harness'}`,
      summary: summaryText || (opts.reason ? `Previous harness ended: ${String(opts.reason)}` : ''),
      key_decisions: keyDecisions,
      open_risks: openRisks,
      from_cli: fromNode?.cli || null,
      from_model: fromNode?.lastMeta?.model || null,
      from_worker: fromNode?.role || null,
      session_id: fromNode?.sessionId || null,
      run_id: fromNode?.lastRunId || null,
    });
    const validation = validateHandoffPacket(packet, targetCwd);
    const prompt = renderHandoffPacketPrompt(packet, validation);
    return {
      packet,
      validation,
      prompt,
      toString() { return prompt; },
    };
  }

  async function merge(target, opts = {}) {
    assertNotCancelled();
    const targetPath = resolveTargetWorktree(target);
    if (targetPath === resolvedCwd) {
      return { ok: true, applied: false, note: 'Target is already the primary workspace.' };
    }
    const checkpoint = wt.createWorkspaceCheckpoint(resolvedCwd, { env });
    let applied;
    try {
      applied = wt.applyShareWorktree(targetPath, resolvedCwd, {
        env: shareEnv,
        threeWay: opts.three_way !== false,
        includeUntracked: opts.include_untracked !== false,
      });
    } catch (error) {
      if (checkpoint?.ok && checkpoint.oid) {
        try { wt.rollbackWorkspaceCheckpoint(resolvedCwd, checkpoint.oid, { env }); } catch { /* ignore */ }
      }
      throw error;
    }

    let verify = null;
    if (typeof opts.verify_cmd === 'string' && opts.verify_cmd.trim()) {
      verify = runShellVerify(resolvedCwd, opts.verify_cmd.trim(), env, opts.verify_timeout_ms ?? DEFAULT_VERIFY_TIMEOUT_MS);
      if (!verify.ok) {
        if (checkpoint?.ok && checkpoint.oid) {
          try { wt.rollbackWorkspaceCheckpoint(resolvedCwd, checkpoint.oid, { env }); } catch { /* ignore */ }
        }
        throw Object.assign(new Error(`Merge verification failed and was rolled back: ${verify.error}`), {
          code: 'MERGE_VERIFY_FAILED',
          verify,
          rolled_back_to: checkpoint?.oid || null,
        });
      }
    }

    if (opts.keep === true) {
      const managed = findManagedWorkspace(targetPath);
      if (managed && ephemeralWorkspaces.has(managed.worktreeRoot)) {
        ephemeralWorkspaces.get(managed.worktreeRoot).kept = true;
      }
    }
    return {
      ok: true,
      applied: true,
      worktree: targetPath,
      checkpoint_oid: checkpoint?.oid || null,
      details: applied,
      verify,
    };
  }

  async function trajectory(filter = {}) {
    if (typeof trajectoryImpl === 'function') {
      return trajectoryImpl(filter);
    }
    return readAntigravityTrajectory({
      conversationId: hostConversationId,
      env,
      startedBeforeMs: startedAtMs,
      filter,
    });
  }

  function coerceHarnessHandle(entry, forcedOverrides = {}) {
    if (typeof entry === 'function' && typeof entry.run === 'function') return entry;
    if (typeof entry === 'string') {
      const parsed = parseHarnessTargetSpec(entry);
      if (!parsed) throw new Error(`Invalid harness target spec '${entry}'. Expected '<cli>' or '<cli>/<model>'.`);
      return createHarnessHandle({ cli: parsed.cli, ...(parsed.model ? { model: parsed.model } : {}), ...forcedOverrides });
    }
    if (entry && typeof entry === 'object') {
      return createHarnessHandle({ ...entry, ...forcedOverrides });
    }
    throw new Error('Expected a harness handle, "<cli>/<model>" string, or harness spec object.');
  }

  function buildL0ChangeManifest(targetHandle) {
    const targetPath = resolveTargetWorktree(targetHandle);
    let statusText = '';
    let statText = '';
    try {
      statusText = boundUtf8(git.status(targetPath), 4096);
    } catch {
      statusText = '(git status unavailable)';
    }
    try {
      const diffObj = git.diff(targetPath, { max_bytes: 4096, include_untracked: false });
      statText = boundUtf8(diffObj.stat || '', 4096);
    } catch {
      statText = '(git diff unavailable)';
    }
    const authorSummary = boundUtf8(
      typeof targetHandle?.lastResult === 'string'
        ? targetHandle.lastResult
        : (targetHandle?.lastResult != null ? JSON.stringify(sanitizeJsonValue(targetHandle.lastResult)) : ''),
      4096,
    );
    return {
      cwd: targetPath,
      status: statusText || '(clean)',
      diff_stat: statText || '(no tracked diff)',
      author_summary: authorSummary || '(no author summary)',
      text: [
        '## L0 Workspace Change Manifest',
        `Workspace: ${targetPath}`,
        '### Git Status',
        statusText || '(clean)',
        '### Diff Stat',
        statText || '(no tracked diff)',
        '### Author Summary',
        authorSummary || '(none)',
      ].join('\n'),
    };
  }

  async function synthesize(firstArg, secondArg = {}) {
    assertNotCancelled();
    let promptText = '';
    let opts = /** @type {Record<string, any>} */ (secondArg && typeof secondArg === 'object' ? secondArg : {});
    let members = [];
    if (Array.isArray(firstArg)) {
      members = firstArg;
      promptText = String(opts.prompt || opts.goal || '');
    } else if (firstArg && typeof firstArg === 'object') {
      opts = firstArg;
      members = Array.isArray(opts.harnesses) ? opts.harnesses : (Array.isArray(opts.agents) ? opts.agents : []);
      promptText = String(opts.prompt || opts.goal || '');
    } else {
      promptText = String(firstArg || '');
      members = Array.isArray(opts.harnesses) ? opts.harnesses : (Array.isArray(opts.agents) ? opts.agents : []);
    }
    if (!members.length) {
      throw new Error('synthesize() requires a non-empty `harnesses` (or `agents`) array.');
    }
    if (!promptText.trim()) {
      throw new Error('synthesize() requires a non-empty prompt.');
    }
    if (opts.stage) phase(String(opts.stage));
    const proposals = await parallel(members, async (member, idx) => {
      const handle = coerceHarnessHandle(member, { access: 'inspect', workspace: 'inherit', role: `Proposal ${String.fromCharCode(65 + idx)}` });
      const text = await handle.run(promptText, null, { access: 'inspect' });
      return {
        label: `Proposal ${String.fromCharCode(65 + idx)}`,
        cli: handle.cli,
        text: typeof text === 'string' ? text : JSON.stringify(sanitizeJsonValue(text)),
      };
    });
    const anonymized = proposals
      .map((p) => `### ${p.label}\n${p.text}`)
      .join('\n\n---\n\n');
    const judgePrompt = [
      'Synthesize the strongest, verified plan/answer from these independent proposals.',
      'Resolve contradictions explicitly and highlight concrete trade-offs.',
      `Original task:\n${promptText}`,
      anonymized,
    ].join('\n\n');
    const judgeTarget = opts.judge ?? opts.synthesizer ?? null;
    let synthesized;
    if (judgeTarget) {
      const judgeHandle = coerceHarnessHandle(judgeTarget, { access: 'inspect', workspace: 'inherit', role: 'Synthesizer' });
      synthesized = await judgeHandle.run(judgePrompt, opts.schema ?? null, { access: 'inspect' });
    } else {
      synthesized = await ask({ goal: judgePrompt, schema: opts.schema });
    }
    const text = typeof synthesized === 'string' ? synthesized : JSON.stringify(sanitizeJsonValue(synthesized));
    return {
      text,
      synthesis: text,
      data: opts.schema ? synthesized : null,
      proposals,
      stage: opts.stage || currentPhase?.name || 'main',
    };
  }

  async function refine(targetHandle, opts = {}) {
    assertNotCancelled();
    if (!targetHandle || typeof targetHandle.run !== 'function') {
      throw new Error('refine() requires a stateful harness handle as the first argument.');
    }
    const evaluator = opts.evaluator;
    if (!evaluator) throw new Error('refine() requires an `evaluator` (harness handle/spec or async function).');
    const rawMaxRounds = opts.maxRounds ?? opts.max_rounds;
    const maxRounds = Number.isInteger(rawMaxRounds) && rawMaxRounds >= 1
      ? Math.min(rawMaxRounds, 10)
      : (rawMaxRounds === 0 ? 1 : 2);
    const criteria = typeof opts.criteria === 'string' && opts.criteria.trim()
      ? opts.criteria.trim()
      : 'Check for real bugs, race conditions, security flaws, and missing tests.';
    const scopeFreeze = opts.scopeFreeze !== false && opts.scope_freeze !== false;
    if (opts.stage) phase(String(opts.stage));

    const isFnEvaluator = typeof evaluator === 'function' && typeof evaluator.run !== 'function';
    const evalHandle = isFnEvaluator
      ? null
      : coerceHarnessHandle(evaluator, {
        access: 'inspect',
        workspace: 'inherit',
        cwd: targetHandle.worktree || targetHandle.cwd,
        role: 'Evaluator',
      });

    const history = [];
    let finalVerdict = 'revise';
    let finalSummary = '';
    let finalFeedback = '';

    for (let round = 1; round <= maxRounds; round += 1) {
      assertNotCancelled();
      const manifest = buildL0ChangeManifest(targetHandle);
      let evaluation;
      if (isFnEvaluator) {
        const raw = await evaluator(targetHandle, {
          round,
          stage: opts.stage || currentPhase?.name || 'refine',
          criteria,
          manifest,
        });
        const normalizedRawVerdict = typeof raw?.verdict === 'string' ? raw.verdict.trim().toLowerCase() : '';
        const verdict = (normalizedRawVerdict === 'pass' || normalizedRawVerdict === 'revise' || normalizedRawVerdict === 'blocked')
          ? normalizedRawVerdict
          : (typeof raw === 'boolean'
            ? (raw ? 'pass' : 'revise')
            : (raw?.blocked ? 'blocked' : (raw?.pass || raw?.passed ? 'pass' : 'revise')));
        evaluation = {
          verdict,
          summary: String(raw?.summary || verdict),
          feedback: String(raw?.feedback || ''),
        };
      } else {
        const freezeLine = scopeFreeze && round > 1
          ? '\n[Scope Freeze]: Round > 1 — verify prior blockers and inspect only the fix lines for regressions. Do NOT introduce new secondary nits.'
          : '';
        const evalPrompt = [
          `Review round ${round}. Criteria:\n${criteria}${freezeLine}`,
          manifest.text,
          'Inspect only the files needed to verify correctness, then return your structured verdict (`pass`, `revise`, or `blocked` for true P0 blockers only). Use an empty string for `feedback` when `verdict` is `pass`.',
        ].join('\n\n');
        evaluation = await evalHandle.run(evalPrompt, REFINE_VERDICT_SCHEMA, {
          access: 'inspect',
          cwd: targetHandle.worktree || targetHandle.cwd,
        });
      }

      finalVerdict = evaluation.verdict;
      finalSummary = evaluation.summary || '';
      finalFeedback = evaluation.feedback || '';
      history.push({ round, verdict: finalVerdict, summary: finalSummary, feedback: finalFeedback });
      log(`[refine round ${round}] verdict=${finalVerdict}: ${finalSummary}`);

      if (finalVerdict === 'pass' || finalVerdict === 'blocked') break;
      if (round >= maxRounds) break;

      const fixPrompt = [
        `Address the reviewer feedback from round ${round}:`,
        finalFeedback || finalSummary,
        'Apply minimal, verified fixes and run targeted checks.',
      ].join('\n\n');
      await targetHandle.run(fixPrompt);
    }

    // Do NOT object-spread targetHandle (preserves getters and avoids eager git diff side effects).
    return {
      handle: targetHandle,
      passed: finalVerdict === 'pass',
      blocked: finalVerdict === 'blocked',
      verdict: finalVerdict,
      rounds: history.length,
      summary: finalSummary,
      feedback: finalFeedback,
      history,
    };
  }

  function snapshotTrace() {
    const built = buildWorkflowTrace({
      workflowId: workflowRunId,
      description: defaultScriptTitle(description, source.scriptPath, source.flowName),
      startedAtMs,
      finishedAtMs: Date.now(),
      phases,
      runs,
    });
    return {
      ...built,
      mermaid() { return renderTraceMermaid(built); },
      markdown() { return renderTraceMarkdown(built); },
      upsertIn(body, opts) { return upsertTraceInMarkdown(body, built, opts); },
    };
  }

  const sandboxGlobals = {
    phase,
    log,
    print,
    harness: createHarnessHandle,
    agent: createHarnessHandle,
    ask,
    synthesize,
    refine,
    parallel,
    pipeline,
    handoff,
    merge,
    git,
    trajectory,
    trace: {
      snapshot: snapshotTrace,
      mermaid: () => snapshotTrace().mermaid(),
      markdown: () => snapshotTrace().markdown(),
      upsertIn: (body, opts) => snapshotTrace().upsertIn(body, opts),
    },
    args: Object.freeze(isPlainObject(args) ? { ...args } : {}),
    prompt: typeof args?.prompt === 'string' ? args.prompt : '',
    CWD: resolvedCwd,
    cwd: resolvedCwd,
    WORKFLOW_ID: workflowRunId,
    workflowId: workflowRunId,
    CONVERSATION_ID: hostConversationId,
    WORKSPACES: Object.freeze([resolvedCwd]),
    console: {
      log: (...items) => print(...items),
      info: (...items) => print(...items),
      warn: (...items) => print(...items),
      error: (...items) => print(...items),
    },
  };

  let returnValue;
  try {
    if (source.isModule && source.scriptPath) {
      const flowFn = await loadFlowDefaultExport(source.scriptPath);
      returnValue = await flowFn(sandboxGlobals);
    } else {
      const paramNames = Object.keys(sandboxGlobals);
      const paramValues = Object.values(sandboxGlobals);
      let fn;
      try {
        fn = new AsyncFunction(...paramNames, source.code);
      } catch (syntaxErr) {
        throw new Error(formatScriptError(syntaxErr, 2));
      }
      returnValue = await fn(...paramValues);
    }
    if (returnValue !== undefined && printBuffer.length === 0) {
      const safe = sanitizeJsonValue(returnValue);
      printBuffer.push(typeof safe === 'string' ? safe : JSON.stringify(safe, null, 2));
    }
  } catch (runtimeErr) {
    if (activeRunIds.size > 0) {
      await cancelRunIds([...activeRunIds]);
    }
    if (runtimeErr instanceof WorkflowCancelledError) throw runtimeErr;
    const formatted = formatScriptError(runtimeErr, 2);
    const wrapped = Object.assign(new Error(formatted, { cause: runtimeErr }), { code: runtimeErr?.code });
    throw wrapped;
  } finally {
    cleanupAllEphemeralWorkspaces();
  }

  const finishedAtMs = Date.now();
  const elapsedSec = Number(((finishedAtMs - startedAtMs) / 1000).toFixed(2));
  const finalTrace = buildWorkflowTrace({
    workflowId: workflowRunId,
    description: defaultScriptTitle(description, source.scriptPath, source.flowName),
    startedAtMs,
    finishedAtMs,
    phases,
    runs,
  });
  return {
    ok: true,
    workflow_id: workflowRunId,
    description: defaultScriptTitle(description, source.scriptPath, source.flowName),
    cwd: resolvedCwd,
    elapsed_sec: elapsedSec,
    logs,
    output: boundUtf8(printBuffer.join('\n')),
    result: returnValue === undefined ? null : sanitizeJsonValue(returnValue),
    phases,
    runs,
    trace: finalTrace,
  };
}

/**
 * Dispatch a managed cross-harness workflow as a first-class parent run (`kind: 'workflow'`).
 * Supports `wait_sec` (0..10s) fast synchronous return or background wakeup via `gempt-wait <run_id>`.
 */
export async function dispatchWorkflow(args = /** @type {Record<string, any>} */ ({}), {
  env = process.env,
  configPath = args.config_path,
  sessionsDir = undefined,
  root = null,
  launchDetachedImpl = launchDetached,
} = /** @type {Record<string, any>} */ ({})) {
  const config = resolveConfigPath(configPath || env.GEMPT_CONFIG);
  const sessions = resolveSessionsDir(sessionsDir || env.GEMPT_SESSIONS_DIR);
  const resolvedRoot = root ? resolvePath(root) : null;
  const resolvedCwd = args.cwd
    ? (resolvedRoot ? resolvePath(resolve(resolvedRoot, args.cwd)) : resolvePath(args.cwd))
    : (resolvedRoot || resolvePath(process.cwd()));
  if (resolvedRoot && !isWithinCanonical(resolvedCwd, resolvedRoot)) {
    throw new Error(`Workflow cwd '${resolvedCwd}' is outside workspace root '${resolvedRoot}'.`);
  }

  const source = resolveWorkflowSource({
    script: args.script,
    scriptPath: args.script_path,
    cwd: resolvedCwd,
    root: resolvedRoot,
    configPath: config,
    env,
  });
  if (!source.isModule) {
    try {
      new AsyncFunction('phase', 'log', 'print', 'harness', 'agent', 'ask', 'synthesize', 'refine',
        'parallel', 'pipeline', 'handoff', 'merge', 'git', 'trajectory', 'trace', 'args', 'prompt',
        'CWD', 'cwd', 'WORKFLOW_ID', 'workflowId', 'CONVERSATION_ID', 'WORKSPACES', 'console', source.code);
    } catch (syntaxErr) {
      throw new Error(formatScriptError(syntaxErr, 2));
    }
  }

  const context = readDispatchContext(config, resolvedCwd);
  const hostId = args.host_conversation_id?.trim() || context.conversation_id || null;
  const policyHost = sessionPolicyHost({ ...args, host_conversation_id: hostId });
  const rawCfg = readJsonSafe(config);
  const cfg = resolveEffectiveConfig(rawCfg, policyHost);
  const workSplit = getWorkSplit(cfg);
  const bypass = workSplitBypass(config, hostId, workSplit);
  const gate = checkWorkSplitDispatch(workSplit, 'gpt_swarm', { action: 'workflow' }, { bypass });
  if (!gate.allowed) throw new Error(gate.reason);

  const runId = randomUUID().replaceAll('-', '');
  const sessionId = `wf-${runId.slice(0, 12)}`;
  mkdirSync(join(sessions, 'runs'), { recursive: true });
  const directory = runDirectory(runId, sessions);
  mkdirSync(directory); // Exclusive directory creation prevents clobbering any existing run.
  const file = join(directory, 'state.json');

  const title = defaultScriptTitle(args.description || args.title, source.scriptPath, source.flowName);
  const record = {
    source: 'magpie_exec',
    kind: WORKFLOW_KIND,
    cli: WORKFLOW_KIND,
    run_id: runId,
    session_id: sessionId,
    state: 'queued',
    created_at: nowIso(),
    cwd: resolvedCwd,
    source_cwd: resolvedCwd,
    work_split: workSplit,
    access: 'change',
    title,
    goal: args.description || title,
    host_conversation_id: hostId,
    policy_conversation_id: policyHost,
    config_path: config,
    script_path: source.scriptPath,
    progress: { phase: 'queued', phases: [], logs: [], runs: [], updated_at: nowIso() },
  };
  saveRun(file, record, { sessionsDir: sessions });

  const packetPath = join(directory, 'workflow-packet.json');
  atomicJson(packetPath, {
    runId,
    sessionId,
    file,
    script: source.scriptPath ? null : source.code,
    scriptPath: source.flowName || source.scriptPath,
    args: isPlainObject(args.args) ? args.args : {},
    cwd: resolvedCwd,
    root: resolvedRoot,
    description: title,
    hostConversationId: hostId,
    policyConversationId: policyHost,
    configPath: config,
    sessionsDir: sessions,
  });

  const child = await launchDetachedImpl(resolveNodeExecutable({ env }), [workflowWorkerPath, '--packet', packetPath], {
    cwd: resolvedCwd,
    env: { ...env, GEMPT_CONFIG: config, GEMPT_SESSIONS_DIR: sessions },
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
  });
  if (!child.pid) await once(child, 'spawn');
  child.unref?.();

  await withLock(join(sessions, `${sessionId}.dispatch.lock`), () => {
    const latest = readJsonSafe(file);
    if (latest?.state === 'queued') {
      saveRun(file, { ...latest, pid: child.pid }, { sessionsDir: sessions });
    }
  }, { attempts: 80, delayMs: 25 });

  const waitSec = Number.isFinite(Number(args.wait_sec)) ? Math.max(0, Math.min(10, Number(args.wait_sec))) : 0;
  if (waitSec > 0) {
    const settled = await waitForRun(runId, { sessionsDir: sessions, configPath: config, env, timeoutSec: waitSec });
    if (!ACTIVE_STATES.has(settled.state)) {
      return {
        ok: settled.state === 'finished',
        run_id: runId,
        session_id: sessionId,
        kind: WORKFLOW_KIND,
        state: settled.state,
        title,
        ...(settled.result || {}),
        ...(settled.error ? { error: settled.error } : {}),
      };
    }
  }

  return {
    ok: true,
    run_id: runId,
    session_id: sessionId,
    kind: WORKFLOW_KIND,
    state: 'running',
    title,
    wait_command: buildWaitCommand(runId, { env, configPath: config, sessionsDir: sessions }),
  };
}
