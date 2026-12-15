import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { launchDetached } from '../magpie_plugin/lib/app-server-process.mjs';
import { readJsonSafe, resolveConfigPath, resolveSessionsDir } from '../magpie_plugin/lib/backend.mjs';
import { createWorkspaceCheckpoint, rollbackWorkspaceCheckpoint } from './checkpoints.mjs';
import { checkWorkSplitDispatch, CLI_CHOICES, getWorkflowBudgetConfig, getWorkSplit, resolveEffectiveConfig, sessionPolicyHost, workSplitBypass } from './config.mjs';
import { createHandoffPacket, renderHandoffPacketPrompt, validateHandoffPacket } from './handoff-packet.mjs';
import { readDispatchContext } from './host-context.mjs';
import { antigravityApplicationData } from './live-service.mjs';
import { resolveNodeExecutable } from './node-executable.mjs';
import {
  ACTIVE_STATES, buildWaitCommand, dispatchRun, interruptRun,
  runCancelRequested, runDirectory, saveRun, waitForRun,
} from './runs.mjs';
import { atomicJson, isPlainObject, resolvePath, validateSessionId, withLock, withinPath } from './state.mjs';
import {
  createWorkflowBudgetTracker, normalizeWorkflowBudgetOptions, WorkflowBudgetExhaustedError,
} from './workflow-budget.mjs';
import { isFlowModuleSource, loadFlowDefaultExport, readFlowSourceSafe, resolveNamedFlow } from './workflow-loader.mjs';
import {
  buildSchemaPromptInstruction, buildSchemaRepairPrompt, normalizeWorkflowSchema,
  parseAndValidateSchemaOutput, SchemaValidationError,
} from './workflow-schema.mjs';
import { buildWorkflowTrace, renderTraceMarkdown, renderTraceMermaid, upsertTraceInMarkdown } from './workflow-trace.mjs';
import { computeWorkspaceFingerprint } from './workspace-fingerprint.mjs';
import { applyShareWorktree, diffShareWorktree, discardShareWorktree, ensureShareWorktree } from './worktrees.mjs';

export { WorkflowBudgetExhaustedError };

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
    output_tail: [res.stdout, res.stderr].filter(Boolean).join('\n').slice(-4000),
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
  onEvent = null,
  registerCleanup = null,
  budget_usd = undefined,
  budget_tokens = undefined,
  soft_threshold_ratio = undefined,
  budget = undefined,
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
  const rawCfg = readJsonSafe(resolvedConfig);
  const effectiveCfg = resolveEffectiveConfig(rawCfg, policyConversationId || hostConversationId || null);
  const budgetConfig = normalizeWorkflowBudgetOptions(
    { budget_usd, budget_tokens, soft_threshold_ratio, budget, args },
    getWorkflowBudgetConfig(effectiveCfg),
  );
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
  const asks = [];
  const merges = [];
  const events = [];
  const activeRunIds = new Set();
  const ephemeralWorkspaces = new Map(); // worktreeRoot -> { sourceCwd, kept: boolean }
  let currentPhase = null;
  let lastTouchedWorktree = null;

  function emitProgress() {
    if (typeof onProgress === 'function') {
      onProgress({
        phase: currentPhase?.name || 'running',
        phases: phases.map((p) => ({ ...p, logs: [...p.logs], runs: [...p.runs], steps: [...(p.steps || [])] })),
        logs: [...logs],
        runs: runs.map((r) => ({ ...r })),
        asks: asks.map((a) => ({ ...a })),
        merges: merges.map((m) => ({ ...m })),
        events: events.slice(-50),
        budget_summary: budgetTracker.summary(),
        updated_at: nowIso(),
      });
    }
  }

  function emitLiveEvent(type, payload = /** @type {Record<string, any>} */ ({})) {
    const event = {
      type,
      method: `workflow/${type}`,
      ts: nowIso(),
      workflow_id: workflowRunId,
      ...payload,
    };
    if (events.length < MAX_LOG_LINES) events.push(event);
    if (typeof onEvent === 'function') {
      try { onEvent(event); } catch { /* ignore observer errors */ }
    }
    if (runFile) {
      try {
        appendFileSync(join(dirname(runFile), 'events.jsonl'), `${JSON.stringify(event)}\n`, { mode: 0o600 });
      } catch { /* best-effort live event journal */ }
    }
    emitProgress();
    return event;
  }

  const budgetTracker = createWorkflowBudgetTracker({
    workflowId: workflowRunId,
    description: defaultScriptTitle(description, source.scriptPath, source.flowName),
    cwd: resolvedCwd,
    sessionsDir: resolvedSessions,
    hostConversationId,
    budget_usd: budgetConfig.budget_usd,
    budget_tokens: budgetConfig.budget_tokens,
    soft_threshold_ratio: budgetConfig.soft_threshold_ratio,
    pricingConfig: effectiveCfg,
    getStateSnapshot() {
      const snapshotCwd = (lastTouchedWorktree && existsSync(lastTouchedWorktree))
        ? lastTouchedWorktree
        : resolvedCwd;
      const completedSteps = [
        ...runs.filter((r) => r.state === 'finished').map((r) => ({ step_id: r.run_id, kind: 'run', state: r.state, phase: r.phase, role: r.role, title: r.title })),
        ...asks.filter((a) => a.state === 'finished').map((a) => ({ step_id: a.step_id, kind: 'ask', state: a.state, phase: a.phase, title: a.title })),
        ...merges.filter((m) => m.state === 'finished').map((m) => ({ step_id: m.step_id, kind: 'merge', state: m.state, phase: m.phase, title: m.receipt_id || 'merge' })),
      ];
      return {
        snapshot_cwd: snapshotCwd,
        phases: phases.map((p) => ({ name: p.name, runs: [...p.runs], steps: [...(p.steps || [])] })),
        completed_steps: completedSteps,
      };
    },
    onEvent(type, payload) {
      emitLiveEvent(type, payload);
    },
    onLog(line) {
      log(line);
    },
  });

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
    currentPhase = { name: String(name || 'main'), started_at: nowIso(), logs: [], runs: [], steps: [] };
    phases.push(currentPhase);
    return currentPhase;
  }

  function phase(name) {
    assertNotCancelled();
    const label = String(name || '').trim() || `phase-${phases.length + 1}`;
    currentPhase = { name: label, started_at: nowIso(), logs: [], runs: [], steps: [] };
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
    const stepTitle = title || role || String(prompt || '').split(/\r?\n/, 1)[0].slice(0, 80);
    const reservation = budgetTracker.reserve({
      step_id: runId,
      kind: 'run',
      phase: activePhase.name,
      cli: cli || 'auto',
      model: model || null,
      tier: tier || null,
      effort: effort || null,
      pinned_model: Boolean(model),
      pinned_tier: Boolean(tier),
      pinned_effort: Boolean(effort),
      role: role || null,
      title: stepTitle,
      prompt: promptWithSchema,
    });

    let rawResult;
    let settledBudget = false;
    let tracked = false;
    /** @type {Record<string, any> | null} */
    let summaryEntry = null;
    let dispatch;
    let dispatchArgs;
    let dispatchOpts;
    try {
      const effectiveTier = reservation.effective_tier;
      const effectiveEffort = reservation.effective_effort;

      summaryEntry = {
        run_id: runId,
        step_id: runId,
        kind: 'run',
        session_id: sessionId || null,
        cli: cli || 'auto',
        model: model || null,
        ...(effectiveTier ? { tier: effectiveTier } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        role: role || null,
        title: stepTitle,
        phase: activePhase.name,
        state: 'running',
        started_at: nowIso(),
      };
      runs.push(summaryEntry);
      activePhase.runs.push(runId);
      activePhase.steps.push(runId);
      trackRun(runId, scope);
      tracked = true;
      onRunStarted?.(runId);
      emitProgress();

      const managedWt = findManagedWorkspace(targetCwd);
      if (managedWt) lastTouchedWorktree = targetCwd;

      dispatch = dispatchRunImpl || (async (dArgs, dOpts) => {
        assertNotCancelled();
        const dispatched = await dispatchRun({ ...dArgs, background: true }, dOpts);
        if (scope?.controller.signal.aborted || (runFile && runCancelRequested(runFile))) {
          await cancelRunIds([dispatched.run_id]);
          throw new WorkflowCancelledError(`Run ${dispatched.run_id} cancelled during dispatch.`);
        }
        const finished = await waitForRun(dispatched.run_id, {
          sessionsDir: resolvedSessions,
          configPath: resolvedConfig,
          env,
          timeoutSec: dArgs.timeout_sec ?? undefined,
        });
        if (ACTIVE_STATES.has(finished.state)) {
          await cancelRunIds([dispatched.run_id]);
          throw new Error(`Run ${finished.run_id} did not reach terminal state (${finished.state}) and was interrupted.`);
        }
        const partialUsage = finished.result?.usage || finished.usage || null;
        const partialCostUsd = finished.result?.cost_usd ?? finished.cost_usd;
        const partialMeta = {
          ...(partialUsage ? { usage: partialUsage } : {}),
          ...(partialCostUsd !== undefined ? { cost_usd: partialCostUsd } : {}),
          ...(finished.result?.cli || finished.cli ? { cli: finished.result?.cli || finished.cli } : {}),
          ...(finished.result?.model || finished.model ? { model: finished.result?.model || finished.model } : {}),
        };
        if (finished.state === 'interrupted') {
          throw Object.assign(new WorkflowCancelledError(`Run ${finished.run_id} was interrupted.`), {
            run_id: finished.run_id,
            session_id: finished.session_id,
            ...partialMeta,
          });
        }
        if (finished.state !== 'finished' || !finished.result) {
          const err = new Error(finished.error || `Run ${finished.run_id} failed (${finished.state}).`);
          Object.assign(err, { run_id: finished.run_id, session_id: finished.session_id, ...partialMeta });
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
      dispatchArgs = {
        run_id: runId,
        goal: promptWithSchema,
        cwd: targetCwd,
        access: access || 'change',
        workspace: 'inherit',
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(cli && cli !== 'auto' ? { cli } : {}),
        ...(model ? { model } : {}),
        ...(effectiveTier ? { tier: effectiveTier } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort, reasoning_effort: effectiveEffort } : {}),
        ...(reservation.budget_pressure ? { budget_pressure: true } : {}),
        ...(title || role ? { title: title || role } : {}),
        ...(verifyCmd ? { verify_cmd: verifyCmd } : {}),
        ...(Number.isInteger(maxVerifyRetries) ? { max_verify_retries: maxVerifyRetries } : {}),
        ...(Array.isArray(ownedPaths) && ownedPaths.length ? { owned_paths: ownedPaths } : {}),
        ...(timeoutSec !== undefined && timeoutSec !== null ? { timeout_sec: timeoutSec } : {}),
        ...(nativeSchema ? { output_schema: normalizedSchema } : {}),
        ...(hostConversationId ? { host_conversation_id: hostConversationId } : {}),
      };

      dispatchOpts = {
        env,
        configPath: resolvedConfig,
        sessionsDir: resolvedSessions,
        policyConversationId,
        ...(scope ? { signal: scope.controller.signal } : {}),
        workflowParent: {
          runId: workflowRunId,
          workflowId: workflowRunId,
          ...(managedWt ? { worktreePath: targetCwd, sourceCwd: managedWt.sourceCwd } : {}),
        },
      };

      rawResult = await dispatch(dispatchArgs, dispatchOpts);
      summaryEntry.state = 'finished';
      summaryEntry.finished_at = nowIso();
      summaryEntry.cli = rawResult.cli || summaryEntry.cli;
      summaryEntry.model = rawResult.model || model || null;
      summaryEntry.session_id = rawResult.session_id || sessionId || null;
      summaryEntry.usage = rawResult.usage || null;
      const assessed = budgetTracker.settle(reservation.reservation_id, {
        step_id: runId,
        kind: 'run',
        phase: activePhase.name,
        cli: summaryEntry.cli,
        model: summaryEntry.model,
        role: summaryEntry.role,
        title: summaryEntry.title,
        usage: rawResult.usage || null,
        cost_usd: rawResult.cost_usd,
      });
      settledBudget = true;
      summaryEntry.usage_known = assessed.usage_known;
      summaryEntry.cost_known = assessed.cost_known;
      summaryEntry.cost_usd = assessed.cost_usd;
    } catch (error) {
      if (summaryEntry) {
        summaryEntry.state = error instanceof WorkflowCancelledError ? 'interrupted' : 'failed';
        summaryEntry.error = String(error?.message || error);
        summaryEntry.session_id = error?.session_id || summaryEntry.session_id;
        summaryEntry.finished_at = nowIso();
        if (error?.cli) summaryEntry.cli = error.cli;
        if (error?.model) summaryEntry.model = error.model;
      }
      const partialUsage = error?.result?.usage || error?.usage || null;
      const partialCostUsd = error?.result?.cost_usd ?? error?.cost_usd;
      if (!settledBudget && (partialUsage || partialCostUsd !== undefined)) {
        const assessed = budgetTracker.settle(reservation.reservation_id, {
          step_id: runId,
          kind: 'run',
          phase: activePhase.name,
          cli: summaryEntry?.cli || cli || 'auto',
          model: summaryEntry?.model || model || null,
          role: summaryEntry?.role || role || null,
          title: summaryEntry?.title || stepTitle,
          usage: partialUsage,
          cost_usd: partialCostUsd,
        });
        settledBudget = true;
        if (summaryEntry) {
          summaryEntry.usage = partialUsage;
          summaryEntry.usage_known = assessed.usage_known;
          summaryEntry.cost_known = assessed.cost_known;
          summaryEntry.cost_usd = assessed.cost_usd;
        }
      }
      throw error;
    } finally {
      if (!settledBudget) budgetTracker.release(reservation.reservation_id);
      if (tracked) untrackRun(runId, scope);
      if (summaryEntry) emitProgress();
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
      const repairTitle = `Schema repair: ${summaryEntry.title}`;
      const repairReservation = budgetTracker.reserve({
        step_id: repairRunId,
        kind: 'run',
        phase: activePhase.name,
        cli: rawResult.cli || cli || 'auto',
        model: rawResult.model || model || null,
        tier: tier || null,
        effort: effort || null,
        pinned_model: Boolean(model),
        pinned_tier: Boolean(tier),
        pinned_effort: Boolean(effort),
        role: role ? `${role} (schema repair)` : 'schema repair',
        title: repairTitle,
        prompt: repairPrompt,
      });
      let repaired;
      let settledRepair = false;
      let repairTracked = false;
      /** @type {Record<string, any> | null} */
      let repairEntry = null;
      try {
        repairEntry = {
          run_id: repairRunId,
          step_id: repairRunId,
          kind: 'run',
          session_id: repairSessionId || null,
          cli: rawResult.cli || cli || 'auto',
          model: rawResult.model || model || null,
          role: role ? `${role} (schema repair)` : 'schema repair',
          title: repairTitle,
          phase: activePhase.name,
          state: 'running',
          started_at: nowIso(),
        };
        runs.push(repairEntry);
        activePhase.runs.push(repairRunId);
        activePhase.steps.push(repairRunId);
        trackRun(repairRunId, scope);
        repairTracked = true;
        onRunStarted?.(repairRunId);
        emitProgress();
        // Explicitly clear output_schema so <gempt_result_json> tags do not conflict with native schema decoders.
        const repairArgs = {
          ...dispatchArgs,
          run_id: repairRunId,
          goal: repairPrompt,
          access: 'inspect',
          ...(repairSessionId ? { session_id: repairSessionId } : {}),
          ...(repairReservation.effective_tier ? { tier: repairReservation.effective_tier } : {}),
          ...(repairReservation.effective_effort ? { effort: repairReservation.effective_effort, reasoning_effort: repairReservation.effective_effort } : {}),
          ...(repairReservation.budget_pressure ? { budget_pressure: true } : {}),
          verify_cmd: undefined,
          owned_paths: undefined,
          output_schema: undefined,
          title: repairEntry.title,
        };
        repaired = await dispatch(repairArgs, dispatchOpts);
        repairEntry.state = 'finished';
        repairEntry.finished_at = nowIso();
        repairEntry.model = repaired.model || rawResult.model || model || null;
        repairEntry.usage = repaired.usage || null;
        const repairAssessed = budgetTracker.settle(repairReservation.reservation_id, {
          step_id: repairRunId,
          kind: 'run',
          phase: activePhase.name,
          cli: repairEntry.cli,
          model: repairEntry.model,
          role: repairEntry.role,
          title: repairEntry.title,
          usage: repaired.usage || null,
          cost_usd: repaired.cost_usd,
        });
        settledRepair = true;
        repairEntry.usage_known = repairAssessed.usage_known;
        repairEntry.cost_known = repairAssessed.cost_known;
        repairEntry.cost_usd = repairAssessed.cost_usd;
      } catch (repairErr) {
        if (repairEntry) {
          repairEntry.state = repairErr instanceof WorkflowCancelledError ? 'interrupted' : 'failed';
          repairEntry.error = String(repairErr?.message || repairErr);
          repairEntry.finished_at = nowIso();
          if (repairErr?.cli) repairEntry.cli = repairErr.cli;
          if (repairErr?.model) repairEntry.model = repairErr.model;
        }
        const partialUsage = repairErr?.result?.usage || repairErr?.usage || null;
        const partialCostUsd = repairErr?.result?.cost_usd ?? repairErr?.cost_usd;
        if (!settledRepair && (partialUsage || partialCostUsd !== undefined)) {
          const repairAssessed = budgetTracker.settle(repairReservation.reservation_id, {
            step_id: repairRunId,
            kind: 'run',
            phase: activePhase.name,
            cli: repairEntry?.cli || rawResult.cli || cli || 'auto',
            model: repairEntry?.model || rawResult.model || model || null,
            role: repairEntry?.role || (role ? `${role} (schema repair)` : 'schema repair'),
            title: repairEntry?.title || repairTitle,
            usage: partialUsage,
            cost_usd: partialCostUsd,
          });
          settledRepair = true;
          if (repairEntry) {
            repairEntry.usage = partialUsage;
            repairEntry.usage_known = repairAssessed.usage_known;
            repairEntry.cost_known = repairAssessed.cost_known;
            repairEntry.cost_usd = repairAssessed.cost_usd;
          }
        }
        throw repairErr;
      } finally {
        if (!settledRepair) budgetTracker.release(repairReservation.reservation_id);
        if (repairTracked) untrackRun(repairRunId, scope);
        if (repairEntry) emitProgress();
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
    let lastOwnedPaths = spec.owned_paths;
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
      lastOwnedPaths = turnOverrides.owned_paths ?? spec.owned_paths;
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
          ownedPaths: lastOwnedPaths,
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
      access: { enumerable: true, get: () => access },
      workspace: { enumerable: true, get: () => workspaceMode },
      worktree: { enumerable: true, get: () => workspacePath },
      cwd: { enumerable: true, get: () => workspacePath || baseCwd },
      session_id: { enumerable: true, get: () => sessionId },
      sessionId: { enumerable: true, get: () => sessionId },
      last_run_id: { enumerable: true, get: () => lastRunId },
      lastRunId: { enumerable: true, get: () => lastRunId },
      owned_paths: { get: () => lastOwnedPaths },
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

    const activePhase = ensurePhase('main');
    const askId = `ask-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const askTitle = String(spec.title || spec.goal.trim().split(/\r?\n/, 1)[0]).slice(0, 80);
    const explicitModels = Array.isArray(spec.models) && spec.models.length ? spec.models : null;
    const pinnedModel = Boolean(spec.model || explicitModels);
    const pinnedTier = Boolean(spec.tier);
    const pinnedEffort = Boolean(spec.effort);
    const scope = currentScope();
    const reservation = budgetTracker.reserve({
      step_id: askId,
      kind: 'ask',
      phase: activePhase.name,
      cli: 'consult',
      model: spec.model || explicitModels?.[0] || null,
      tier: spec.tier || null,
      effort: spec.effort || null,
      pinned_model: pinnedModel,
      pinned_tier: pinnedTier,
      pinned_effort: pinnedEffort,
      title: askTitle,
      prompt: fullGoal,
    });

    let response;
    let settledBudget = false;
    /** @type {Record<string, any> | null} */
    let askEntry = null;
    try {
      const effectiveTier = reservation.effective_tier;
      const effectiveEffort = reservation.effective_effort;

      askEntry = {
        step_id: askId,
        kind: 'ask',
        phase: activePhase.name,
        mode: spec.mode || 'consult',
        cli: 'consult',
        model: spec.model || explicitModels?.[0] || null,
        ...(effectiveTier ? { tier: effectiveTier } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        title: askTitle,
        state: 'running',
        started_at: nowIso(),
      };
      asks.push(askEntry);
      activePhase.steps.push(askId);
      emitProgress();

      const runConsult = consultImpl || (async (consultArgs, consultOpts) => {
        const { createExecutionTools } = await import('../magpie_plugin/lib/tools.mjs');
        const tools = createExecutionTools({
          configPath: resolvedConfig,
          sessionsDir: resolvedSessions,
          env,
          options: { exec: true },
          policyConversationId,
        });
        return tools.consult.execute(consultArgs, consultOpts);
      });

      assertNotCancelled();
      response = await runConsult({
        goal: fullGoal,
        cwd: consultCwd,
        ...(spec.mode ? { mode: spec.mode } : {}),
        ...(explicitModels ? { models: explicitModels } : {}),
        ...(spec.model ? { model: spec.model } : {}),
        ...(effectiveTier ? { tier: effectiveTier } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort, reasoning_effort: effectiveEffort } : {}),
        ...(reservation.budget_pressure ? { budget_pressure: true } : {}),
        ...(Array.isArray(spec.file_paths) && spec.file_paths.length ? { file_paths: spec.file_paths } : {}),
        ...(spec.session_id ? { session_id: spec.session_id } : {}),
        ...(hostConversationId ? { host_conversation_id: hostConversationId } : {}),
      }, scope ? { signal: scope.controller.signal } : {});
      askEntry.state = 'finished';
      askEntry.finished_at = nowIso();
      if (response && typeof response === 'object') {
        askEntry.model = response.served_model || response.model || askEntry.model || null;
        if (response.tier) askEntry.tier = response.tier;
        if (response.session_id) askEntry.session_id = response.session_id;
        askEntry.usage = response.usage || null;
      }
      const assessed = budgetTracker.settle(reservation.reservation_id, {
        step_id: askId,
        kind: 'ask',
        phase: activePhase.name,
        cli: 'consult',
        model: askEntry.model,
        title: askTitle,
        usage: response && typeof response === 'object' ? (response.usage || null) : null,
        cost_usd: response && typeof response === 'object' ? response.cost_usd : undefined,
      });
      settledBudget = true;
      askEntry.usage_known = assessed.usage_known;
      askEntry.cost_known = assessed.cost_known;
      askEntry.cost_usd = assessed.cost_usd;
      if (scope?.controller.signal.aborted || (runFile && runCancelRequested(runFile))) {
        throw new WorkflowCancelledError('Parallel scope cancelled.');
      }
    } catch (error) {
      if (askEntry) {
        askEntry.state = error instanceof WorkflowCancelledError ? 'interrupted' : 'failed';
        askEntry.error = String(error?.message || error);
        askEntry.finished_at = nowIso();
      }
      const partialUsage = error?.result?.usage || error?.usage || null;
      const partialCostUsd = error?.result?.cost_usd ?? error?.cost_usd;
      if (!settledBudget && (partialUsage || partialCostUsd !== undefined)) {
        const assessed = budgetTracker.settle(reservation.reservation_id, {
          step_id: askId,
          kind: 'ask',
          phase: activePhase.name,
          cli: 'consult',
          model: askEntry?.model || spec.model || explicitModels?.[0] || null,
          title: askTitle,
          usage: partialUsage,
          cost_usd: partialCostUsd,
        });
        settledBudget = true;
        if (askEntry) {
          askEntry.usage = partialUsage;
          askEntry.usage_known = assessed.usage_known;
          askEntry.cost_known = assessed.cost_known;
          askEntry.cost_usd = assessed.cost_usd;
        }
      }
      throw error;
    } finally {
      if (!settledBudget) budgetTracker.release(reservation.reservation_id);
      if (askEntry) emitProgress();
    }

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
      let promises = [];
      try {
        promises = items.map((item, index) => {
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
        await Promise.allSettled(promises);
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
    const activePhase = ensurePhase('main');
    const mergeId = `merge-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const mergeEntry = {
      step_id: mergeId,
      kind: 'merge',
      phase: activePhase.name,
      title: `merge:${target?.role || basename(targetPath)}`,
      worktree: targetPath,
      target_cwd: resolvedCwd,
      state: 'running',
      applied: false,
      started_at: nowIso(),
      receipt_id: null,
      publish_receipt: null,
    };
    merges.push(mergeEntry);
    activePhase.steps.push(mergeId);
    emitProgress();

    if (targetPath === resolvedCwd) {
      mergeEntry.state = 'finished';
      mergeEntry.finished_at = nowIso();
      emitProgress();
      return { ok: true, applied: false, note: 'Target is already the primary workspace.' };
    }
    let applied;
    try {
      applied = await wt.applyShareWorktree(targetPath, resolvedCwd, {
        env: shareEnv, sessionsDir: resolvedSessions, configPath: resolvedConfig,
        source_kind: 'workflow_merge', workflow_id: workflowRunId, run_id: target?.lastRunId,
        host_conversation_id: hostConversationId, owned_paths: target?.owned_paths ?? opts.owned_paths,
        approval_policy: opts.approval_policy, require_approval: opts.require_approval,
        threeWay: opts.three_way !== false, includeUntracked: opts.include_untracked !== false,
        verify_cmd: opts.verify_cmd,
        checkpoint: () => { assertNotCancelled(); return wt.createWorkspaceCheckpoint(resolvedCwd, { env, captureIndex: true }); },
        verify: (cmd) => runShellVerify(resolvedCwd, cmd, env, opts.verify_timeout_ms ?? DEFAULT_VERIFY_TIMEOUT_MS),
        rollback: (checkpoint) => wt.rollbackWorkspaceCheckpoint(resolvedCwd, checkpoint.oid, { env, indexOid: checkpoint.index_oid }),
      });
    } catch (error) {
      mergeEntry.state = 'failed';
      mergeEntry.finished_at = nowIso();
      mergeEntry.error = String(error?.message || error);
      mergeEntry.receipt_id = error?.receipt_id || null;
      mergeEntry.publish_receipt = error?.publish_receipt || null;
      emitProgress();
      throw error;
    }

    if (opts.keep === true) {
      const managed = findManagedWorkspace(targetPath);
      if (managed && ephemeralWorkspaces.has(managed.worktreeRoot)) {
        ephemeralWorkspaces.get(managed.worktreeRoot).kept = true;
      }
    }
    const { checkpoint_oid, verify, receipt_id, publish_receipt, ...details } = applied;
    mergeEntry.state = 'finished';
    mergeEntry.finished_at = nowIso();
    mergeEntry.applied = true;
    mergeEntry.receipt_id = receipt_id || null;
    mergeEntry.publish_receipt = publish_receipt || null;
    emitProgress();
    return {
      ok: true,
      applied: true,
      worktree: targetPath,
      checkpoint_oid: checkpoint_oid || null,
      details, verify: verify || null, receipt_id, publish_receipt,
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
    const advisories = [];
    let finalVerdict = 'revise';
    let finalSummary = '';
    let finalFeedback = '';
    const isPatchProducing = targetHandle.access !== 'inspect';
    let prevWorkspaceFp = null;
    let sameFpStreak = 0;
    let maxNoDiffStreak = 0;

    for (let round = 1; round <= maxRounds; round += 1) {
      assertNotCancelled();
      if (isPatchProducing) {
        const targetPath = targetHandle.worktree || targetHandle.cwd;
        const roundFp = computeWorkspaceFingerprint(targetPath, { env });
        if (roundFp !== null) {
          if (prevWorkspaceFp !== null && roundFp === prevWorkspaceFp) {
            sameFpStreak += 1;
            if (sameFpStreak > maxNoDiffStreak) maxNoDiffStreak = sameFpStreak;
            if (sameFpStreak >= 2) {
              const advisory = {
                type: 'refine_no_diff_streak',
                round,
                streak: sameFpStreak,
                workspace_fingerprint: roundFp,
                cwd: targetPath,
                role: targetHandle.role || null,
              };
              advisories.push(advisory);
              log(`[refine advisory] refine_no_diff_streak: workspace unchanged for ${sameFpStreak} consecutive iteration(s) at round ${round} (fp=${roundFp.slice(0, 12)})`);
              emitLiveEvent('refine_no_diff_streak', advisory);
            }
          } else {
            prevWorkspaceFp = roundFp;
            sameFpStreak = 1;
          }
        }
      }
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
      no_diff_streak: maxNoDiffStreak,
      advisories,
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
      asks,
      merges,
      budgetSummary: budgetTracker.summary(),
      pricingConfig: effectiveCfg,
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
    budget: {
      summary: () => budgetTracker.summary(),
    },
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
    const partialTrace = buildWorkflowTrace({
      workflowId: workflowRunId,
      description: defaultScriptTitle(description, source.scriptPath, source.flowName),
      startedAtMs,
      finishedAtMs: Date.now(),
      phases,
      runs,
      asks,
      merges,
      budgetSummary: budgetTracker.summary(),
      pricingConfig: effectiveCfg,
    });
    if (runtimeErr instanceof WorkflowBudgetExhaustedError || runtimeErr?.code === 'WORKFLOW_BUDGET_EXHAUSTED') {
      runtimeErr.trace = partialTrace;
      runtimeErr.events = events;
      throw runtimeErr;
    }
    const formatted = formatScriptError(runtimeErr, 2);
    const wrapped = Object.assign(new Error(formatted, { cause: runtimeErr }), {
      code: runtimeErr?.code,
      budget_summary: budgetTracker.summary(),
      trace: partialTrace,
      events,
    });
    if (runtimeErr?.publish_receipt) Object.assign(wrapped, {
      receipt_id: runtimeErr.receipt_id, publish_receipt: runtimeErr.publish_receipt,
      rollback_confirmed: runtimeErr.rollback_confirmed, rollback_error: runtimeErr.rollback_error,
    });
    throw wrapped;
  } finally {
    cleanupAllEphemeralWorkspaces();
  }

  const finishedAtMs = Date.now();
  const elapsedSec = Number(((finishedAtMs - startedAtMs) / 1000).toFixed(2));
  const budgetSummary = budgetTracker.summary();
  const finalTrace = buildWorkflowTrace({
    workflowId: workflowRunId,
    description: defaultScriptTitle(description, source.scriptPath, source.flowName),
    startedAtMs,
    finishedAtMs,
    phases,
    runs,
    asks,
    merges,
    budgetSummary,
    pricingConfig: effectiveCfg,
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
    asks,
    merges,
    events,
    budget_summary: budgetSummary,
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
        'parallel', 'pipeline', 'handoff', 'merge', 'git', 'trajectory', 'budget', 'trace', 'args', 'prompt',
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
  const budgetConfig = normalizeWorkflowBudgetOptions(args, getWorkflowBudgetConfig(cfg));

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
    ...(budgetConfig.budget_usd !== null ? { budget_usd: budgetConfig.budget_usd } : {}),
    ...(budgetConfig.budget_tokens !== null ? { budget_tokens: budgetConfig.budget_tokens } : {}),
    soft_threshold_ratio: budgetConfig.soft_threshold_ratio,
    progress: { phase: 'queued', phases: [], logs: [], runs: [], asks: [], merges: [], updated_at: nowIso() },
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
    budget_usd: budgetConfig.budget_usd,
    budget_tokens: budgetConfig.budget_tokens,
    soft_threshold_ratio: budgetConfig.soft_threshold_ratio,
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
        ...(settled.budget_summary ? { budget_summary: settled.budget_summary } : {}),
        ...(settled.handoff_packet ? { handoff_packet: settled.handoff_packet, handoff_packet_path: settled.handoff_packet_path ?? null } : {}),
        ...(settled.receipt_id ? { receipt_id: settled.receipt_id } : {}),
        ...(settled.publish_receipt ? { publish_receipt: settled.publish_receipt } : {}),
        ...(settled.trace ? { trace: settled.trace } : {}),
        ...(settled.error_code ? { error_code: settled.error_code } : {}),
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
