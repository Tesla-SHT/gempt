import {
  DEFAULT_UTILITY, EFFORT_RANK, getEconomistConfig, isCodexModelId, isPairingModelId,
} from './config.mjs';
import { resolveExcludedTokens, resolveMagpieApiKey, defaultGatewayFromEnv } from './magpie.mjs';
import { estimateWeightedTokensUsd, modelUnitWeight } from './pricing.mjs';
import { getSharedBreaker, modelBreakerKey } from './runners/circuit-breaker.mjs';
import { nativeSessionId, preferredRunnerForModel, runtimeCapabilities } from './runners/registry.mjs';
import { estimateSessionContextTokens, evaluateSessionLifecycle } from './runs-io.mjs';
import { normalizeUsage, cacheHitRatio } from './token-usage.mjs';
import { samePath } from './worktrees.mjs';
import { classifyTaskEffort, isAstraModel, resolveModelEffortProfile } from '../magpie_plugin/lib/routing.mjs';
import { callChat, callResponses } from '../magpie_plugin/lib/tools/gateway.mjs';

const BETA_OUT = 5.0;
const BASE_OUTPUT_TOKENS = 2000;
const K_BASE_FRESH = 1200;
const ACTION_TIE_ORDER = Object.freeze({ continue: 0, fork: 1, compact: 2, fresh: 3 });

export const EFFORT_MULTIPLIERS = Object.freeze({
  none: 0.70,
  minimal: 0.70,
  low: 0.70,
  medium: 1.00,
  high: 1.45,
  xhigh: 2.10,
  max: 2.10,
  ultra: 2.10,
});

function modelUnitCost(modelId) {
  return modelUnitWeight(modelId);
}

function effortMultiplier(effort) {
  const clean = String(effort || 'medium').trim().toLowerCase();
  return EFFORT_MULTIPLIERS[clean] ?? 1.00;
}

function fitBytes(text, maxBytes, fromTail = false) {
  if (typeof text !== 'string' || !text) return '';
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const chars = Array.from(fromTail ? text.slice(-maxBytes) : text.slice(0, maxBytes));
  if (fromTail) chars.reverse();
  let used = 0;
  const kept = [];
  for (const ch of chars) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > maxBytes) break;
    used += b;
    kept.push(ch);
  }
  return (fromTail ? kept.reverse() : kept).join('');
}

function stripVerboseBodies(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  let cleaned = text
    .replace(/##\s*Preloaded Files[\s\S]*?(?=\n##\s|$)/gi, '## Preloaded Files\n[masked]\n')
    .replace(/```[\s\S]*?```/g, (block) => (block.length > 220 ? '[verbose output masked]' : block));
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return cleaned;
}

function extractUserGoalText(turn) {
  if (!turn || typeof turn !== 'object') return '';
  if (typeof turn.goal === 'string' && turn.goal.trim()) return turn.goal.trim();
  if (turn.role !== 'user' || typeof turn.content !== 'string') return '';
  const goalMatch = turn.content.match(/##\s*Goal\s*\n([\s\S]*?)(?=\n##\s|$)/i);
  if (goalMatch?.[1]?.trim()) return goalMatch[1].trim();
  return stripVerboseBodies(turn.content);
}

function extractAssistantFinding(turn) {
  if (!turn || typeof turn !== 'object') return '';
  const raw = turn.role === 'assistant'
    ? (typeof turn.content === 'string' ? turn.content : '')
    : (typeof turn.reply === 'string' ? turn.reply : (typeof turn.text === 'string' ? turn.text : ''));
  if (!raw || !raw.trim()) return '';
  return stripVerboseBodies(raw);
}

/**
 * Strip verbose stdout/stderr bodies and old tool outputs while preserving user goals,
 * touched/changed file paths, failed command exit codes + 120B tails, and last assistant finding.
 */
export function applyObservationMasking(priorTurns = [], commands = [], opts = /** @type {Record<string, any>} */ ({})) {
  const maxBytes = Number.isSafeInteger(opts?.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : 4096;
  const turns = Array.isArray(priorTurns) ? priorTurns : [];
  const rawCmds = [
    ...(Array.isArray(commands) ? commands : []),
    ...turns.flatMap((t) => (Array.isArray(t?.commands) ? t.commands : [])),
  ];

  const goals = [];
  const seenGoals = new Set();
  for (const turn of turns) {
    const g = extractUserGoalText(turn);
    if (!g) continue;
    const norm = g.replace(/\s+/g, ' ').trim();
    if (norm && !seenGoals.has(norm)) {
      seenGoals.add(norm);
      goals.push(fitBytes(norm, 280));
    }
  }
  const keptGoals = goals.slice(-3);

  const fileSet = new Set();
  for (const list of [
    opts?.changedFiles,
    opts?.touchedFiles,
    ...turns.map((t) => t?.changed_files),
    ...turns.map((t) => t?.touched_files),
  ]) {
    if (!Array.isArray(list)) continue;
    for (const file of list) {
      if (typeof file !== 'string') continue;
      const clean = file.trim();
      if (clean && fileSet.size < 20) fileSet.add(clean);
    }
  }

  const failedCmds = [];
  let passedCount = 0;
  for (const cmd of rawCmds) {
    if (!cmd || typeof cmd !== 'object') continue;
    const exitCode = cmd.exit_code ?? cmd.exitCode;
    const commandStr = typeof cmd.command === 'string' ? cmd.command.trim() : '';
    if (!commandStr) continue;
    if (Number.isInteger(exitCode) && exitCode !== 0) {
      const body = String(cmd.output_tail || cmd.output_excerpt || cmd.stderr || cmd.output || cmd.stdout || '').trim();
      const tail = fitBytes(body, 120, true).replace(/\s+/g, ' ').trim();
      failedCmds.push({ command: fitBytes(commandStr, 160), exit_code: exitCode, tail });
    } else {
      passedCount += 1;
    }
  }
  const keptFailed = failedCmds.slice(-4);

  let lastAssistant = '';
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const found = extractAssistantFinding(turns[i]);
    if (found) {
      lastAssistant = found;
      break;
    }
  }
  if (!lastAssistant && typeof opts?.lastMessage === 'string' && opts.lastMessage.trim()) {
    lastAssistant = stripVerboseBodies(opts.lastMessage);
  }
  const errorNote = typeof opts?.error === 'string' && opts.error.trim()
    ? fitBytes(opts.error.trim().replace(/\s+/g, ' '), 240)
    : '';

  if (!keptGoals.length && !fileSet.size && !keptFailed.length && !lastAssistant && !errorNote && !passedCount) {
    return '';
  }

  const render = ({ goalLimit, fileLimit, failedLimit, assistantLimit }) => {
    const lines = ['## Compacted Session Carryover (Observation-Masked)'];
    if (keptGoals.length) {
      lines.push(`- Prior goal(s): ${keptGoals.slice(-goalLimit).join(' | ')}`);
    }
    if (fileSet.size) {
      const files = [...fileSet].slice(0, fileLimit);
      lines.push(`- Key files: ${files.join(', ')}`);
    }
    if (passedCount > 0) {
      lines.push(`- Passed commands: ${passedCount} (stdout/stderr masked)`);
    }
    if (keptFailed.length && failedLimit > 0) {
      lines.push('- Failed commands:');
      for (const fc of keptFailed.slice(-failedLimit)) {
        lines.push(`  - \`${fc.command}\` (exit_code=${fc.exit_code})${fc.tail ? `: ${fc.tail}` : ''}`);
      }
    }
    if (errorNote) {
      lines.push(`- Prior interruption/failure: ${errorNote}`);
    }
    if (lastAssistant && assistantLimit > 0) {
      const excerpt = fitBytes(lastAssistant, assistantLimit, true).trim();
      if (excerpt) lines.push(`- Last assistant finding: ${excerpt}`);
    }
    return lines.join('\n');
  };

  let params = { goalLimit: 3, fileLimit: 16, failedLimit: 4, assistantLimit: 1400 };
  let out = render(params);
  for (const step of [
    { assistantLimit: 700 },
    { assistantLimit: 360, fileLimit: 10 },
    { assistantLimit: 180, goalLimit: 1, failedLimit: 2 },
    { assistantLimit: 0, fileLimit: 6, failedLimit: 1 },
  ]) {
    if (Buffer.byteLength(out, 'utf8') <= maxBytes) break;
    params = { ...params, ...step };
    out = render(params);
  }
  return fitBytes(out, maxBytes);
}

function getPriorFromStore(priorsBySession, sessionId) {
  if (!sessionId || !priorsBySession) return null;
  if (priorsBySession instanceof Map) return priorsBySession.get(sessionId) || null;
  if (typeof priorsBySession === 'object') return priorsBySession[sessionId] || null;
  return null;
}

function candidateTimestampMs(run) {
  if (!run || typeof run !== 'object') return 0;
  for (const raw of [run.finished_at, run.updated_at, run.started_at, run.created_at]) {
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

function extractPriorCacheHitRatio(prior, candidate) {
  const turns = Object.values(prior?.turn_details || {});
  const latestTurn = turns.at(-1);
  const rawUsage = latestTurn?.usage || candidate?.result?.usage || candidate?.progress?.token_usage || null;
  if (rawUsage && typeof rawUsage === 'object') {
    const norm = normalizeUsage(rawUsage);
    if (norm.input_tokens > 0 && norm.cached_input_tokens > 0) {
      const ratio = cacheHitRatio(norm);
      if (ratio != null && Number.isFinite(ratio)) {
        return Math.min(0.96, Math.max(0.55, ratio));
      }
    }
  }
  const direct = candidate?.result?.usage?.cache_hit_ratio ?? candidate?.progress?.cache_hit_ratio;
  if (Number.isFinite(direct) && direct > 0) {
    return Math.min(0.96, Math.max(0.55, direct));
  }
  return 0.90;
}

function checkWarmCompatibility(prior, candidate, target, { workspace, workSplit, allowUpgrade, warmTtlMs, hardContextLimit, sessionsDir, nowMs }) {
  if (!prior || !candidate) return { ok: false, reason: 'missing_prior' };
  if (prior.mode && prior.mode !== 'exec') return { ok: false, reason: 'wrong_mode' };
  if (prior.session_id && candidate.session_id && prior.session_id !== candidate.session_id) return { ok: false, reason: 'session_mismatch' };
  if (prior.worktree_path || prior.workspace === 'share') return { ok: false, reason: 'worktree_isolated' };
  if (workspace === 'share') return { ok: false, reason: 'workspace_share_requires_fork' };
  if (candidate.host_conversation_id && prior.host_conversation_id !== candidate.host_conversation_id) {
    return { ok: false, reason: 'host_mismatch' };
  }
  if (prior.cwd && candidate.cwd && !samePath(prior.cwd, candidate.cwd)) return { ok: false, reason: 'cwd_mismatch' };
  if (!nativeSessionId(prior)) return { ok: false, reason: 'missing_native_session' };
  if (runtimeCapabilities(prior).resume === false) return { ok: false, reason: 'resume_unsupported' };
  if (target) {
    if ((prior.cli || 'codex') !== (target.cli || 'codex')) return { ok: false, reason: 'cli_changed' };
    const targetModel = target.execModel || target.model;
    if (prior.model && targetModel && prior.model !== targetModel) return { ok: false, reason: 'model_changed' };
    if (prior.gateway && target.gateway && prior.gateway !== target.gateway) return { ok: false, reason: 'gateway_changed' };
  }
  const finishedMs = candidateTimestampMs(candidate);
  if (!finishedMs || nowMs - finishedMs > warmTtlMs || nowMs < finishedMs) return { ok: false, reason: 'cold_ttl_expired' };
  if (workSplit === 'assist' && (prior.access === 'change' || (!target?.unrestrictedInspect
    && (prior.sandbox !== 'read-only' || target?.sandbox !== 'read-only')))) {
    return { ok: false, reason: 'assist_sandbox_restriction' };
  }
  if (!target?.unrestrictedInspect && prior.sandbox === 'workspace-write' && target?.sandbox === 'danger-full-access') {
    return { ok: false, reason: 'sandbox_escalation_disallowed' };
  }
  if (!target?.unrestrictedInspect && prior.sandbox === 'read-only' && target?.sandbox && target.sandbox !== 'read-only' && !allowUpgrade) {
    return { ok: false, reason: 'sandbox_upgrade_disallowed' };
  }
  const turns = Object.values(prior.turn_details || {});
  if (turns.length) {
    const latest = turns.at(-1);
    if ((latest?.run_id && latest.run_id !== candidate.run_id)
      || turns.some((t) => t?.host_conversation_id && t.host_conversation_id !== candidate.host_conversation_id)) {
      return { ok: false, reason: 'turn_lineage_mismatch' };
    }
  }
  const ctxTokens = estimateSessionContextTokens(prior, candidate, sessionsDir);
  if (ctxTokens != null && ctxTokens >= hardContextLimit) return { ok: false, reason: 'hard_context_limit_exceeded' };
  return { ok: true, reason: 'warm_reuse', contextTokens: ctxTokens ?? 0 };
}

function checkForkCompatibility(prior, candidate, target, { warmTtlMs, hardContextLimit, sessionsDir, nowMs }) {
  if (!candidate) return { ok: false, reason: 'no_candidate' };
  const isRollback = candidate.state === 'failed' || candidate.state === 'interrupted';
  const ref = prior || candidate;
  const tsMs = candidateTimestampMs(candidate);
  const isHot = Boolean(tsMs && nowMs >= tsMs && nowMs - tsMs <= warmTtlMs);
  if (!isHot) return { ok: false, reason: 'cold_ttl_expired' };

  if (target) {
    const refCli = ref.cli || 'codex';
    if (ref.cli && target.cli && refCli !== target.cli) return { ok: false, reason: 'cli_changed' };
    const targetModel = target.execModel || target.model;
    if (ref.model && targetModel && ref.model !== targetModel) return { ok: false, reason: 'model_changed' };
    if (prior?.gateway && target.gateway && prior.gateway !== target.gateway) return { ok: false, reason: 'gateway_changed' };
  }

  const nativeId = nativeSessionId(prior) || nativeSessionId(candidate);
  const canNativeFork = Boolean(
    nativeId
    && runtimeCapabilities({ cli: ref.cli || target?.cli || 'codex', ...prior }).fork === true,
  );
  const hasSummaryCheckpoint = Boolean(
    prior
    || candidate.progress?.partial_evidence
    || candidate.progress?.last_message
    || candidate.error
    || (Array.isArray(candidate.result?.commands) && candidate.result.commands.length),
  );

  if (!isRollback) {
    if (!prior || !canNativeFork) return { ok: false, reason: 'native_fork_unavailable' };
    if (prior.mode && prior.mode !== 'exec') return { ok: false, reason: 'wrong_mode' };
    if (candidate.host_conversation_id && prior.host_conversation_id !== candidate.host_conversation_id) {
      return { ok: false, reason: 'host_mismatch' };
    }
  } else if (!canNativeFork && !hasSummaryCheckpoint) {
    return { ok: false, reason: 'no_rollback_checkpoint' };
  }

  const ctxTokens = estimateSessionContextTokens(prior, candidate, sessionsDir) ?? 0;
  if (ctxTokens >= hardContextLimit && !isRollback) {
    return { ok: false, reason: 'hard_context_limit_exceeded' };
  }

  return {
    ok: true,
    isRollback,
    canNativeFork,
    isHot,
    contextTokens: ctxTokens,
    checkpointType: isRollback
      ? (candidate.state === 'interrupted' ? 'interrupt_rollback' : 'failure_rollback')
      : null,
  };
}

function clampEffortForModel(modelId, desiredEffort, modelProfiles = null) {
  let eff = String(desiredEffort || 'medium').trim().toLowerCase();
  if (!Object.hasOwn(EFFORT_RANK, eff)) eff = 'medium';
  const profile = resolveModelEffortProfile(modelId, modelProfiles);
  if (profile?.min && EFFORT_RANK[eff] < EFFORT_RANK[profile.min]) eff = profile.min;
  if (profile?.max && EFFORT_RANK[eff] > EFFORT_RANK[profile.max]) eff = profile.max;
  if (isAstraModel(modelId) && EFFORT_RANK[eff] < EFFORT_RANK.medium) eff = 'medium';
  return eff;
}

function selectCheaperFreshCandidate({
  baseModel,
  baseEffort,
  baseTier,
  target,
  cfg,
  goal,
  context,
  constraints,
  access,
  fileCount,
  deltaNew,
  hasWarmCard,
  warmPriorTokens = 0,
  classifierHint,
  sharedBreaker,
}) {
  const modelProfiles = cfg?.routing_policy?.model_effort_profiles;
  const taskEffort = classifyTaskEffort({
    tier: baseTier,
    tierDefaultEffort: baseEffort,
    modelId: baseModel,
    goal,
    context,
    constraints,
    access,
    fileCount,
    modelProfiles,
  });

  const lowComplexity = classifierHint?.complexity === 'low'
    || (classifierHint?.complexity !== 'high' && (
      String(access || '').trim().toLowerCase() === 'inspect'
      || taskEffort.score <= 2
      || taskEffort.effort === 'low'
    ));

  const freshCost = (modelId, effort) => {
    const cm = modelUnitCost(modelId);
    const ee = effortMultiplier(effort);
    const pReexplore = (hasWarmCard
      ? 2000
      : (warmPriorTokens > 0 ? Math.max(6000, Math.round(warmPriorTokens * 0.25)) : 6000)) * cm;
    return cm * ee * (K_BASE_FRESH + deltaNew + BETA_OUT * BASE_OUTPUT_TOKENS) + pReexplore;
  };

  const baselineCost = freshCost(baseModel, baseEffort);
  if (!lowComplexity) {
    return {
      model: baseModel,
      effort: baseEffort,
      tier: baseTier,
      cost: baselineCost,
      baselineCost,
      downgraded: false,
      reason: 'complexity_requires_baseline',
    };
  }

  const excluded = resolveExcludedTokens(cfg || {});
  const defaultCli = String(cfg?.execution?.default_cli || 'auto').trim().toLowerCase();
  const targetCli = String(target?.cli || '').trim().toLowerCase();
  const sonnetModel = String(cfg?.tiers?.sonnet?.exec_model || cfg?.tiers?.sonnet?.consult_model || '').trim();
  const rawModels = [
    baseModel,
    ...(Array.isArray(target?.fallbackModels) ? target.fallbackModels : []),
    sonnetModel,
  ];
  const seen = new Set();
  const candidateModels = [];
  for (const m of rawModels) {
    const clean = String(m || '').trim();
    if (!clean || seen.has(clean) || !isPairingModelId(clean)) continue;
    if (excluded.some((tok) => clean.toLowerCase().includes(tok))) continue;
    if (sharedBreaker?.isOpen?.(modelBreakerKey(clean))) continue;
    if (defaultCli === 'codex' && clean !== baseModel && !isCodexModelId(clean)) continue;
    if (clean !== baseModel && targetCli && targetCli !== 'auto' && defaultCli !== 'auto' && preferredRunnerForModel(clean) !== targetCli) continue;
    seen.add(clean);
    candidateModels.push(clean);
  }

  const desiredEffort = (taskEffort.score <= 0 || String(access || '').toLowerCase() === 'inspect' || classifierHint?.complexity === 'low')
    ? 'low'
    : 'medium';

  let best = {
    model: baseModel,
    effort: baseEffort,
    tier: baseTier,
    cost: baselineCost,
    baselineCost,
    downgraded: false,
    reason: 'fresh_baseline',
  };

  for (const candModel of candidateModels) {
    let candEffort = clampEffortForModel(candModel, desiredEffort, modelProfiles);
    if (EFFORT_RANK[candEffort] > EFFORT_RANK[baseEffort]) {
      candEffort = clampEffortForModel(candModel, baseEffort, modelProfiles);
    }
    const cost = freshCost(candModel, candEffort);
    if (cost + 1e-6 < best.cost) {
      const candTier = candModel === sonnetModel && sonnetModel !== baseModel ? 'sonnet' : baseTier;
      best = {
        model: candModel,
        effort: candEffort,
        tier: candTier,
        cost,
        baselineCost,
        downgraded: candModel !== baseModel || candEffort !== baseEffort,
        reason: candModel !== baseModel ? 'fresh_cheaper_model_and_effort' : 'fresh_lower_effort',
      };
    }
  }

  return best;
}

function parseClassifierJson(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] || text).trim();
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const braceMatch = candidate.match(/\{[\s\S]*\}/);
    if (!braceMatch) return null;
    try {
      const parsed = JSON.parse(braceMatch[0]);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

export async function classifyWithUtilityModel(input = /** @type {Record<string, any>} */ ({}), deps = /** @type {Record<string, any>} */ ({})) {
  const cfg = input?.cfg || {};
  const ecoCfg = getEconomistConfig(cfg);
  const enabled = cfg?.utility?.use_as_classifier === true;
  if (!enabled || ecoCfg.enabled === false || ecoCfg.mode === 'off'
      || input?.explicitModel || input?.explicitTier || input?.explicitFamily || input?.explicitEffort) {
    return {
      enabled,
      used: false,
      fallback: false,
      model: enabled ? String(cfg?.utility?.model || DEFAULT_UTILITY.model) : null,
      latency_ms: null,
      hint: null,
    };
  }

  const model = String(cfg?.utility?.model || DEFAULT_UTILITY.model).trim() || DEFAULT_UTILITY.model;
  const timeoutMs = ecoCfg.classifier_timeout_ms || 3000;
  const apiMode = String(cfg?.utility?.api_mode || DEFAULT_UTILITY.api_mode || 'chat').trim().toLowerCase();
  const prompt = [
    'Classify this delegated software engineering task and reply with STRICT JSON only:',
    '{"complexity":"low|medium|high","route_hint":"continue|fork|compact|fresh","suggested_tier":"sonnet|opus|fable"}',
    `access=${input?.access || 'change'}`,
    `workspace=${input?.workspace || 'inherit'}`,
    `file_count=${Number(input?.fileCount) || 0}`,
    `goal=${fitBytes(String(input?.goal || '').trim(), 600)}`,
    input?.context ? `context=${fitBytes(String(input.context).trim(), 400)}` : '',
  ].filter(Boolean).join('\n');

  const messages = [{ role: 'user', content: prompt }];
  const t0 = Date.now();
  const ac = new AbortController();
  let timer;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        ac.abort(new Error(`Classifier timed out after ${timeoutMs}ms`));
        reject(new Error(`Classifier timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    const invoke = async () => {
      if (typeof deps?.classifierImpl === 'function') {
        return deps.classifierImpl({
          model,
          prompt,
          messages,
          timeoutMs,
          apiMode,
          cfg,
          signal: ac.signal,
        });
      }
      const baseUrl = String(cfg?.magpie?.base_url || defaultGatewayFromEnv()).replace(/\/+$/, '');
      const apiKey = resolveMagpieApiKey({ magpie: { ...cfg?.magpie, base_url: baseUrl } }, baseUrl);
      const caller = apiMode === 'responses'
        ? (deps?.callResponses || callResponses)
        : (deps?.callChat || callChat);
      const res = await caller({
        baseUrl,
        apiKey,
        model,
        messages,
        reasoningEffort: String(cfg?.utility?.reasoning_effort || 'low'),
        instructions: 'Output a single valid JSON object and nothing else.',
        maxOutputTokens: 128,
        timeoutSec: timeoutMs / 1000,
        signal: ac.signal,
      });
      return res?.text ?? res;
    };

    const raw = await Promise.race([invoke(), timeoutPromise]);
    const latencyMs = Date.now() - t0;
    const parsed = parseClassifierJson(raw);
    const complexity = typeof parsed?.complexity === 'string' ? parsed.complexity.trim().toLowerCase() : '';
    const routeHint = typeof parsed?.route_hint === 'string' ? parsed.route_hint.trim().toLowerCase() : '';
    const suggestedTier = typeof parsed?.suggested_tier === 'string' ? parsed.suggested_tier.trim().toLowerCase() : '';

    if (!['low', 'medium', 'high'].includes(complexity)
        || !['continue', 'fork', 'compact', 'fresh'].includes(routeHint)) {
      return {
        enabled: true,
        used: false,
        fallback: true,
        model,
        latency_ms: latencyMs,
        hint: null,
        error: 'Invalid classifier JSON payload.',
      };
    }

    const hint = {
      complexity,
      route_hint: routeHint,
      ...(['sonnet', 'opus', 'fable'].includes(suggestedTier) ? { suggested_tier: suggestedTier } : {}),
    };
    return {
      enabled: true,
      used: true,
      fallback: false,
      model,
      latency_ms: latencyMs,
      hint,
    };
  } catch (err) {
    return {
      enabled: true,
      used: false,
      fallback: true,
      model,
      latency_ms: Date.now() - t0,
      hint: null,
      error: String(err?.message || err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function scoreEconomistActions(input = /** @type {Record<string, any>} */ ({})) {
  const {
    goal = '',
    context = '',
    constraints = '',
    access = 'change',
    workspace = 'inherit',
    workSplit = 'balanced',
    allowUpgrade = true,
    explicitSessionId = false,
    explicitFresh = false,
    explicitTier = false,
    explicitFamily = false,
    explicitModel = false,
    explicitEffort = false,
    fileCount = 0,
    target = null,
    candidates = [],
    priorsBySession = null,
    cfg = {},
    sessionsDir = '',
    nowMs = Date.now(),
    hasWarmCard = false,
    sharedBreaker = null,
    classifierHint = null,
  } = input;

  const ecoCfg = getEconomistConfig(cfg);
  const warmTtlMs = ecoCfg.warm_ttl_sec * 1000;
  const compactThreshold = ecoCfg.compact_threshold_tokens;
  const hardContextLimit = ecoCfg.hard_context_limit;
  const alphaCache = ecoCfg.cache_read_discount;

  const modelProfiles = cfg?.routing_policy?.model_effort_profiles;
  const baseModel = String(target?.execModel || target?.model || cfg?.tiers?.sonnet?.exec_model || cfg?.tiers?.sonnet?.consult_model || 'codex/gpt-6.2-sol').trim();
  const rawBaseEffort = String(target?.effort || 'medium').trim().toLowerCase() || 'medium';
  const baseEffort = clampEffortForModel(baseModel, rawBaseEffort, modelProfiles);
  const baseTier = String(target?.tier || cfg?.routing_policy?.default_tier || 'sonnet').trim().toLowerCase() || 'sonnet';

  const cm = modelUnitCost(baseModel);
  const ee = effortMultiplier(baseEffort);
  const oEstBase = BASE_OUTPUT_TOKENS;
  const promptBytes = Buffer.byteLength(`${goal}\n${context}\n${constraints}`, 'utf8');
  const deltaNew = Math.max(1000, Math.ceil(promptBytes / 4) + (Number(fileCount) || 0) * 600);

  const sortedCandidates = [...(Array.isArray(candidates) ? candidates : [])]
    .sort((a, b) => candidateTimestampMs(b) - candidateTimestampMs(a));
  const matchingCandidates = sortedCandidates.filter((c) => {
    if (target?.cli && c?.cli && c.cli !== target.cli) return false;
    if (baseModel && c?.model && c.model !== baseModel) return false;
    const p = getPriorFromStore(priorsBySession, c?.session_id);
    if (target?.cli && p?.cli && p.cli !== target.cli) return false;
    if (baseModel && p?.model && p.model !== baseModel) return false;
    return true;
  });
  const latestCandidate = matchingCandidates[0] || sortedCandidates[0] || null;
  const latestFinished = matchingCandidates.find((c) => c?.state === 'finished')
    || sortedCandidates.find((c) => c?.state === 'finished')
    || null;
  let explicitPrior = null;
  if (explicitSessionId && !explicitFresh) {
    if (typeof explicitSessionId === 'string') {
      explicitPrior = getPriorFromStore(priorsBySession, explicitSessionId);
    }
    if (!explicitPrior && priorsBySession) {
      explicitPrior = priorsBySession instanceof Map
        ? priorsBySession.values().next().value || null
        : Object.values(priorsBySession)[0] || null;
    }
  }
  const latestPrior = (latestCandidate ? getPriorFromStore(priorsBySession, latestCandidate.session_id) : null) || explicitPrior;
  const finishedPrior = (latestFinished ? getPriorFromStore(priorsBySession, latestFinished.session_id) : null) || explicitPrior;

  const baselineDecision = evaluateSessionLifecycle({
    prior: finishedPrior,
    candidate: latestFinished,
    target,
    explicitSessionId: Boolean(explicitSessionId && !explicitFresh),
    explicitFresh: Boolean(explicitFresh),
    workspace,
    workSplit,
    allowUpgrade,
    sessionsDir,
    nowMs,
  });

  // 1. Evaluate `continue`
  let continueCandidate = { action: 'continue', feasible: false, est_cost: Infinity, model: baseModel, effort: baseEffort, reason: 'no_candidate' };
  let continueRunId = null;
  let continuePriorTokens = 0;
  if (explicitFresh) {
    continueCandidate.reason = 'explicit_fresh';
  } else if (explicitSessionId) {
    const resumePrior = latestPrior || finishedPrior || explicitPrior;
    const resumeCandidate = latestCandidate || latestFinished || null;
    const kPrior = estimateSessionContextTokens(resumePrior, resumeCandidate, sessionsDir) ?? 0;
    const tsMs = resumeCandidate
      ? candidateTimestampMs(resumeCandidate)
      : Date.parse(resumePrior?.updated_at || '');
    const isHotResume = baselineDecision.est_cache_hot || Boolean(Number.isFinite(tsMs) && nowMs >= tsMs && nowMs - tsMs <= warmTtlMs);
    const hHot = isHotResume ? extractPriorCacheHitRatio(resumePrior, resumeCandidate) : 0;
    const cost = cm * ee * ((alphaCache * hHot + (1 - hHot)) * kPrior + deltaNew + BETA_OUT * oEstBase)
      + Math.max(0, kPrior - compactThreshold) * 0.25 * cm;
    continueCandidate = { action: 'continue', feasible: true, est_cost: Math.round(cost), model: baseModel, effort: baseEffort, reason: baselineDecision.reason };
    continueRunId = resumeCandidate?.run_id || Object.values(resumePrior?.turn_details || {}).at(-1)?.run_id || null;
    continuePriorTokens = kPrior;
  } else if (latestCandidate && latestCandidate.state === 'finished') {
    const compat = checkWarmCompatibility(latestPrior, latestCandidate, target, {
      workspace, workSplit, allowUpgrade, warmTtlMs, hardContextLimit, sessionsDir, nowMs,
    });
    if (compat.ok) {
      const hHot = extractPriorCacheHitRatio(latestPrior, latestCandidate);
      const kPrior = compat.contextTokens;
      const cost = cm * ee * ((alphaCache * hHot + (1 - hHot)) * kPrior + deltaNew + BETA_OUT * oEstBase)
        + Math.max(0, kPrior - compactThreshold) * 0.25 * cm;
      const upgraded = latestPrior?.access === 'inspect' && target?.access === 'change';
      continueCandidate = {
        action: 'continue',
        feasible: true,
        est_cost: Math.round(cost),
        model: baseModel,
        effort: baseEffort,
        reason: upgraded ? 'warm_inspect_to_change_continue' : 'warm_reuse',
      };
      continueRunId = latestCandidate.run_id;
      continuePriorTokens = kPrior;
    } else {
      continueCandidate.reason = compat.reason;
    }
  } else if (latestCandidate) {
    continueCandidate.reason = `latest_state_${latestCandidate.state || 'unknown'}`;
  }

  // 2. Evaluate `fork` (`fork-from-checkpoint`)
  let forkCandidateMeta = { action: 'fork', feasible: false, est_cost: Infinity, model: baseModel, effort: baseEffort, reason: 'no_checkpoint' };
  let forkRunId = null;
  let forkCheckpointType = null;
  let forkTargetCandidate = null;
  let forkTargetPrior = null;
  let forkNeedsSummaryCarryover = false;

  if (explicitFresh) {
    forkCandidateMeta.reason = 'explicit_fresh';
  } else if (!explicitSessionId && latestCandidate) {
    let picked = latestCandidate;
    let pickedPrior = latestPrior;
    let compat = checkForkCompatibility(pickedPrior, picked, target, { warmTtlMs, hardContextLimit, sessionsDir, nowMs });

    // If latest failed/interrupted has no checkpoint, fall back to latest clean finished checkpoint if available
    if (!compat.ok && picked.state !== 'finished' && latestFinished) {
      const cleanCompat = checkForkCompatibility(finishedPrior, latestFinished, target, { warmTtlMs, hardContextLimit, sessionsDir, nowMs });
      if (cleanCompat.ok) {
        picked = latestFinished;
        pickedPrior = finishedPrior;
        compat = cleanCompat;
      }
    }

    if (compat.ok) {
      const hHot = compat.isHot ? extractPriorCacheHitRatio(pickedPrior, picked) : 0;
      const hFork = (compat.canNativeFork && compat.isHot) ? 0.85 * hHot : 0;
      const kCkpt = compat.canNativeFork
        ? compat.contextTokens
        : Math.min(compat.contextTokens > 0 ? compat.contextTokens * 0.18 : 1500, 4000);
      const pForkOverhead = 800 * cm;
      const pReexplore = (hasWarmCard ? 2000 : 6000) * cm;
      const salvageCredit = compat.isRollback ? pReexplore : 0;
      const rawCost = cm * ee * ((alphaCache * hFork + (1 - hFork)) * kCkpt + deltaNew + BETA_OUT * oEstBase)
        + pForkOverhead - salvageCredit;
      const cost = Math.max(0, Math.round(rawCost));

      forkCheckpointType = compat.checkpointType || (workspace === 'share' ? 'worktree_fork' : 'warm_fork');
      forkRunId = picked.run_id;
      forkTargetCandidate = picked;
      forkTargetPrior = pickedPrior;
      forkNeedsSummaryCarryover = !compat.canNativeFork || compat.isRollback;
      forkCandidateMeta = {
        action: 'fork',
        feasible: true,
        est_cost: cost,
        model: baseModel,
        effort: baseEffort,
        reason: forkCheckpointType,
      };
    } else {
      forkCandidateMeta.reason = compat.reason;
    }
  }

  // 3. Evaluate `compact` (Observation-Masking / Context Compaction)
  let compactCandidateMeta = { action: 'compact', feasible: false, est_cost: Infinity, model: baseModel, effort: baseEffort, reason: 'compact_not_needed' };
  let compactRunId = null;
  let compactTargetCandidate = null;
  let compactTargetPrior = null;
  let compactPriorTokens = 0;

  if (explicitFresh) {
    compactCandidateMeta.reason = 'explicit_fresh';
  } else if (!explicitSessionId && latestCandidate && latestPrior) {
    const kPrior = estimateSessionContextTokens(latestPrior, latestCandidate, sessionsDir) ?? 0;
    const tsMs = candidateTimestampMs(latestCandidate);
    const isHot = Boolean(tsMs && nowMs >= tsMs && nowMs - tsMs <= warmTtlMs);
    const turnCount = Array.isArray(latestPrior.turns) ? latestPrior.turns.length : Object.keys(latestPrior.turn_details || {}).length;
    const sameWorkspace = !latestPrior.cwd || !latestCandidate.cwd || samePath(latestPrior.cwd, latestCandidate.cwd);
    const sameHost = !latestCandidate.host_conversation_id || latestPrior.host_conversation_id === latestCandidate.host_conversation_id;

    const compactTrigger = (isHot ? kPrior > compactThreshold : kPrior >= compactThreshold)
      || (!isHot && kPrior >= 20_000)
      || (!continueCandidate.feasible && turnCount >= 4 && kPrior >= 30_000);
    if (sameWorkspace && sameHost && compactTrigger) {
      const kMasked = Math.min(kPrior * 0.18, 6000);
      const pCompactLoss = 1200 * cm;
      const cost = Math.round(cm * ee * (kMasked + deltaNew + BETA_OUT * oEstBase) + pCompactLoss);
      compactRunId = latestCandidate.run_id;
      compactTargetCandidate = latestCandidate;
      compactTargetPrior = latestPrior;
      compactPriorTokens = kPrior;
      compactCandidateMeta = {
        action: 'compact',
        feasible: true,
        est_cost: cost,
        model: baseModel,
        effort: baseEffort,
        reason: kPrior >= compactThreshold ? 'context_above_compact_threshold' : (!isHot ? 'cold_session_compaction' : 'multi_turn_compaction'),
      };
    }
  }

  // 4. Evaluate `fresh` (with optional cheaper model/effort tuning)
  const scopedEffortSource = cfg?.scope_meta?.sources?.['routing_policy.mcp_effort'];
  const hasScopedEffortPin = scopedEffortSource === 'conversation' || scopedEffortSource === 'profile'
    || cfg?.routing_policy?.auto_effort === false;
  const warmContinueActive = continueCandidate.feasible && continuePriorTokens <= compactThreshold;
  const warmPriorTokens = warmContinueActive
    ? continuePriorTokens
    : (compactCandidateMeta.feasible ? compactPriorTokens : 0);
  const allowTuning = !explicitModel && !explicitTier && !explicitFamily && !explicitEffort
    && !explicitSessionId && !hasScopedEffortPin && !warmContinueActive;
  const freshEval = allowTuning
    ? selectCheaperFreshCandidate({
        baseModel, baseEffort, baseTier, target, cfg, goal, context, constraints, access,
        fileCount, deltaNew, hasWarmCard, warmPriorTokens, classifierHint, sharedBreaker,
      })
    : (() => {
        const pReexplore = (hasWarmCard
          ? 2000
          : (warmPriorTokens > 0 ? Math.max(6000, Math.round(warmPriorTokens * 0.25)) : 6000)) * cm;
        const baselineCost = cm * ee * (K_BASE_FRESH + deltaNew + BETA_OUT * oEstBase) + pReexplore;
        return {
          model: baseModel,
          effort: baseEffort,
          tier: baseTier,
          cost: baselineCost,
          baselineCost,
          downgraded: false,
          reason: explicitFresh ? 'explicit_fresh' : (warmContinueActive ? 'warm_continue_preferred' : 'caller_pinned_fresh'),
        };
      })();

  const freshCandidateMeta = {
    action: 'fresh',
    feasible: true,
    est_cost: Math.round(freshEval.cost),
    model: freshEval.model,
    effort: freshEval.effort,
    reason: freshEval.reason,
  };

  const candidatesList = [continueCandidate, forkCandidateMeta, compactCandidateMeta, freshCandidateMeta];
  const baselineFreshCost = Math.round(freshEval.baselineCost);

  let winner;
  if (explicitFresh) {
    winner = freshCandidateMeta;
  } else if (explicitSessionId) {
    winner = continueCandidate;
  } else {
    const feasible = candidatesList.filter((c) => c.feasible);
    const hintAction = classifierHint?.route_hint;
    feasible.sort((a, b) => {
      if (a.est_cost !== b.est_cost) return a.est_cost - b.est_cost;
      if (hintAction && a.action === hintAction && b.action !== hintAction) return -1;
      if (hintAction && b.action === hintAction && a.action !== hintAction) return 1;
      return ACTION_TIE_ORDER[a.action] - ACTION_TIE_ORDER[b.action];
    });
    winner = feasible[0] || freshCandidateMeta;
  }

  let checkpointRunId = null;
  let checkpointType = null;
  let maskedCarryover = null;
  let selectedTier = baseTier;

  if (winner.action === 'continue') {
    checkpointRunId = continueRunId;
    checkpointType = 'warm_continue';
  } else if (winner.action === 'fork') {
    checkpointRunId = forkRunId;
    checkpointType = forkCheckpointType;
    if (forkNeedsSummaryCarryover) {
      const turns = Array.isArray(forkTargetPrior?.turns) ? forkTargetPrior.turns : [];
      const cmds = Array.isArray(forkTargetCandidate?.result?.commands)
        ? forkTargetCandidate.result.commands
        : (forkTargetCandidate?.progress?.recent_commands || []);
      const masked = applyObservationMasking(turns, cmds, {
        maxBytes: 4096,
        changedFiles: forkTargetCandidate?.changed_files || forkTargetCandidate?.result?.changed_files,
        touchedFiles: forkTargetCandidate?.progress?.touched_files || forkTargetCandidate?.result?.touched_files,
        lastMessage: forkTargetCandidate?.progress?.last_message || forkTargetCandidate?.result?.text,
        error: forkTargetCandidate?.error,
      });
      if (masked) maskedCarryover = masked;
    }
  } else if (winner.action === 'compact') {
    checkpointRunId = compactRunId;
    checkpointType = 'observation_masked_compact';
    const turns = Array.isArray(compactTargetPrior?.turns) ? compactTargetPrior.turns : [];
    const cmds = Array.isArray(compactTargetCandidate?.result?.commands)
      ? compactTargetCandidate.result.commands
      : (compactTargetCandidate?.progress?.recent_commands || []);
    const masked = applyObservationMasking(turns, cmds, {
      maxBytes: 4096,
      changedFiles: compactTargetCandidate?.changed_files || compactTargetCandidate?.result?.changed_files,
      touchedFiles: compactTargetCandidate?.progress?.touched_files || compactTargetCandidate?.result?.touched_files,
      lastMessage: compactTargetCandidate?.progress?.last_message || compactTargetCandidate?.result?.text,
      error: compactTargetCandidate?.error,
    });
    maskedCarryover = masked || '## Compacted Session Carryover\nPrior context exceeded threshold; starting clean thread.';
  } else {
    selectedTier = freshEval.tier;
  }

  const estSavingsTokens = Math.max(0, baselineFreshCost - winner.est_cost);
  const estSavingsRatio = baselineFreshCost > 0
    ? Number((estSavingsTokens / baselineFreshCost).toFixed(4))
    : 0;
  const estCostUsd = estimateWeightedTokensUsd(winner.est_cost, baseModel, cfg);
  const estSavingsUsd = estimateWeightedTokensUsd(estSavingsTokens, baseModel, cfg);

  return {
    chosen_action: winner.action,
    applied_action: winner.action,
    reason: winner.reason,
    selected_model: winner.model,
    selected_effort: winner.effort,
    selected_tier: selectedTier,
    checkpoint_run_id: checkpointRunId,
    checkpoint_type: checkpointType,
    masked_carryover: maskedCarryover,
    candidates: candidatesList,
    baseline_fresh_cost: baselineFreshCost,
    chosen_est_cost: winner.est_cost,
    est_savings_tokens: estSavingsTokens,
    est_savings_ratio: estSavingsRatio,
    est_cost_usd: estCostUsd,
    est_savings_usd: estSavingsUsd,
    baseline_decision: baselineDecision,
  };
}

export async function evaluateEconomist(input = /** @type {Record<string, any>} */ ({}), deps = /** @type {Record<string, any>} */ ({})) {
  const cfg = input?.cfg || {};
  const ecoCfg = getEconomistConfig(cfg);
  const mode = ecoCfg.enabled === false ? 'off' : ecoCfg.mode;
  const nowMs = Number.isFinite(deps?.nowMs) ? deps.nowMs : (Number.isFinite(input?.nowMs) ? input.nowMs : Date.now());
  const sharedBreaker = input?.sharedBreaker || (input?.sessionsDir ? getSharedBreaker(input.sessionsDir) : null);

  if (mode === 'off') {
    const scoredOff = scoreEconomistActions({ ...input, nowMs, sharedBreaker });
    const baseAction = scoredOff.baseline_decision?.action || 'fresh';
    const baseModel = String(input?.target?.execModel || input?.target?.model || scoredOff.selected_model || 'codex/gpt-6.2-sol').trim();
    const baseEffort = clampEffortForModel(
      baseModel,
      String(input?.target?.effort || 'medium').trim().toLowerCase() || 'medium',
      cfg?.routing_policy?.model_effort_profiles,
    );
    const baseTier = String(input?.target?.tier || cfg?.routing_policy?.default_tier || 'sonnet').trim().toLowerCase() || 'sonnet';
    return {
      mode: 'off',
      chosen_action: baseAction,
      applied_action: baseAction,
      reason: 'economist_disabled',
      selected_model: baseModel,
      selected_effort: baseEffort,
      selected_tier: baseTier,
      checkpoint_run_id: baseAction === 'fresh' ? null : (scoredOff.baseline_decision?.prior_run_id || null),
      checkpoint_type: null,
      masked_carryover: null,
      candidates: scoredOff.candidates,
      baseline_fresh_cost: scoredOff.baseline_fresh_cost,
      chosen_est_cost: scoredOff.baseline_fresh_cost,
      est_savings_tokens: 0,
      est_savings_ratio: 0,
      est_cost_usd: estimateWeightedTokensUsd(scoredOff.baseline_fresh_cost, baseModel, cfg),
      est_savings_usd: 0,
      classifier: {
        enabled: false,
        used: false,
        fallback: false,
        model: null,
        latency_ms: null,
        hint: null,
      },
    };
  }

  const classifier = await classifyWithUtilityModel(input, deps);
  const scored = scoreEconomistActions({
    ...input,
    nowMs,
    sharedBreaker,
    classifierHint: classifier.hint,
  });

  const baseAction = scored.baseline_decision?.action || 'fresh';
  const baseModel = String(input?.target?.execModel || input?.target?.model || scored.selected_model).trim();
  const baseEffort = clampEffortForModel(
    baseModel,
    String(input?.target?.effort || scored.selected_effort).trim().toLowerCase() || 'medium',
    cfg?.routing_policy?.model_effort_profiles,
  );
  const baseTier = String(input?.target?.tier || scored.selected_tier).trim().toLowerCase() || 'sonnet';

  const isShadow = mode === 'shadow';
  const appliedAction = isShadow ? baseAction : scored.chosen_action;

  return {
    mode,
    chosen_action: scored.chosen_action,
    applied_action: appliedAction,
    reason: scored.reason,
    selected_model: isShadow ? baseModel : scored.selected_model,
    selected_effort: isShadow ? baseEffort : scored.selected_effort,
    selected_tier: isShadow ? baseTier : scored.selected_tier,
    checkpoint_run_id: scored.checkpoint_run_id,
    checkpoint_type: scored.checkpoint_type,
    masked_carryover: isShadow ? null : scored.masked_carryover,
    candidates: scored.candidates,
    baseline_fresh_cost: scored.baseline_fresh_cost,
    chosen_est_cost: scored.chosen_est_cost,
    est_savings_tokens: scored.est_savings_tokens,
    est_savings_ratio: scored.est_savings_ratio,
    est_cost_usd: isShadow ? estimateWeightedTokensUsd(scored.baseline_fresh_cost, baseModel, cfg) : scored.est_cost_usd,
    est_savings_usd: scored.est_savings_usd,
    classifier,
  };
}
