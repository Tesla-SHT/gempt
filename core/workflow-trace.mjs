import { roundUsd } from './pricing.mjs';
import { assessStepUsageAndCost } from './workflow-budget.mjs';

function toMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function escapeMermaidLabel(text) {
  return String(text || '')
    .replaceAll('"', "'")
    .replaceAll('`', "'")
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ')
    .replace(/[<>]/g, '')
    .trim();
}

function escapeMarkdownInline(text) {
  return String(text || '')
    .replace(/\r?\n/g, ' ')
    .replaceAll('|', '\\|')
    .replaceAll('`', "'")
    .trim();
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatUsd(usd) {
  if (!Number.isFinite(usd) || usd < 0) return 'unknown';
  return `$${usd.toFixed(4)}`;
}

function formatCostDisplay({ costUsd, costKnown, knownCostSteps, llmStepCount, unknownCount }) {
  if (llmStepCount === 0) return '$0.0000';
  if (costKnown && Number.isFinite(costUsd)) return formatUsd(costUsd);
  if (knownCostSteps === 0) return 'unknown';
  const base = Number.isFinite(costUsd) ? formatUsd(costUsd) : '$0.0000';
  return `${base}+ (partial; ${unknownCount} unknown)`;
}

function normalizePublishReceiptSummary(rawReceipt, fallbackReceiptId = null) {
  const receipt = rawReceipt && typeof rawReceipt === 'object' ? rawReceipt : null;
  const receiptId = receipt?.receipt_id || fallbackReceiptId || null;
  if (!receipt && !receiptId) return null;
  return {
    receipt_id: receiptId,
    status: receipt?.status ?? null,
    patch_sha256: receipt?.patch_sha256 ?? null,
    verify_ok: receipt?.verify_ok ?? null,
    rollback_confirmed: receipt?.rollback_confirmed ?? null,
    authorization: receipt?.authorization ?? null,
  };
}

function computeCoverage(llmCount, knownUsageCount, knownCostCount, unknownCount) {
  if (llmCount === 0 || unknownCount === 0) return 'complete';
  if (knownUsageCount === 0 && knownCostCount === 0) return 'unknown';
  return 'partial';
}

/**
 * Build structured timing + honest token/USD cost trace across workflow phases,
 * child runs, consult (`ask`) steps, and worktree `merge` steps (linked to Phase 1 publish receipts).
 */
export function buildWorkflowTrace({
  workflowId = '',
  description = '',
  startedAtMs = Date.now(),
  finishedAtMs = Date.now(),
  phases = [],
  runs = [],
  asks = [],
  merges = [],
  steps = [],
  budgetSummary = null,
  pricingConfig = null,
} = /** @type {Record<string, any>} */ ({})) {
  const totalElapsedMs = Math.max(0, finishedAtMs - startedAtMs);
  const stepsById = new Map();
  const runsById = new Map();

  let totalFreshInput = 0;
  let totalCachedInput = 0;
  let totalOutput = 0;
  let totalKnownCostUsd = 0;
  let totalLlmSteps = 0;
  let knownUsageSteps = 0;
  let knownCostSteps = 0;
  const unknownUsageSteps = [];

  const rawSteps = [];
  const seenIds = new Set();
  const pushRaw = (entry, fallbackKind, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const kind = entry.kind || fallbackKind;
    const id = entry.step_id || entry.run_id || `${kind}-${idx + 1}`;
    if (seenIds.has(id)) return;
    seenIds.add(id);
    rawSteps.push({ ...entry, kind, step_id: id });
  };

  runs.forEach((r, i) => pushRaw(r, 'run', i));
  asks.forEach((a, i) => pushRaw(a, 'ask', i));
  merges.forEach((m, i) => pushRaw(m, 'merge', i));
  steps.forEach((s, i) => pushRaw(s, s?.kind || 'run', i));

  rawSteps.sort((a, b) => {
    const am = toMs(a.started_at) ?? 0;
    const bm = toMs(b.started_at) ?? 0;
    return am - bm;
  });

  const traceSteps = [];
  const traceRuns = [];
  const traceAsks = [];
  const traceMerges = [];

  for (const raw of rawSteps) {
    const startMs = toMs(raw.started_at);
    const endMs = toMs(raw.finished_at);
    const elapsedMs = startMs !== null ? Math.max(0, (endMs ?? finishedAtMs) - startMs) : 0;

    if (raw.kind === 'merge') {
      const receipt = normalizePublishReceiptSummary(raw.publish_receipt, raw.receipt_id);
      const item = {
        step_id: raw.step_id,
        kind: 'merge',
        phase: raw.phase || 'main',
        title: raw.title || (receipt?.receipt_id ? `merge (${receipt.receipt_id})` : 'merge'),
        state: raw.state || (receipt?.status === 'verified' || receipt?.status === 'applied' ? 'finished' : 'unknown'),
        elapsed_ms: elapsedMs,
        worktree: raw.worktree || null,
        target_cwd: raw.target_cwd || null,
        applied: Boolean(raw.applied),
        receipt_id: receipt?.receipt_id || null,
        publish_receipt: receipt,
        ...(raw.error ? { error: raw.error } : {}),
      };
      stepsById.set(item.step_id, item);
      traceSteps.push(item);
      traceMerges.push(item);
      continue;
    }

    const assessed = assessStepUsageAndCost({
      usage: raw.usage,
      model: raw.model,
      cli: raw.cli || (raw.kind === 'ask' ? 'consult' : 'auto'),
      cost_usd: raw.cost_usd,
      pricingConfig,
    });
    totalLlmSteps += 1;
    if (assessed.usage_known) {
      knownUsageSteps += 1;
      totalFreshInput += assessed.fresh_input_tokens;
      totalCachedInput += assessed.cached_input_tokens;
      totalOutput += assessed.output_tokens;
    }
    if (assessed.cost_known) {
      knownCostSteps += 1;
      totalKnownCostUsd += assessed.cost_usd ?? 0;
    }
    if (!assessed.usage_known || !assessed.cost_known) {
      unknownUsageSteps.push({
        step_id: raw.step_id,
        kind: raw.kind,
        phase: raw.phase || 'main',
        cli: raw.cli || (raw.kind === 'ask' ? 'consult' : 'auto'),
        model: assessed.model,
        role: raw.role || null,
        title: raw.title || raw.role || raw.cli || raw.kind,
        usage_known: assessed.usage_known,
        cost_known: assessed.cost_known,
        reason: assessed.unknown_reason || (!assessed.usage_known ? 'missing_usage' : 'unknown_pricing'),
      });
    }

    const item = {
      step_id: raw.step_id,
      ...(raw.kind === 'run' ? { run_id: raw.run_id || raw.step_id } : {}),
      kind: raw.kind,
      phase: raw.phase || 'main',
      cli: raw.cli || (raw.kind === 'ask' ? 'consult' : 'auto'),
      model: assessed.model,
      ...(raw.tier ? { tier: raw.tier } : {}),
      ...(raw.mode ? { mode: raw.mode } : {}),
      role: raw.role || null,
      title: raw.title || raw.role || raw.cli || raw.kind,
      state: raw.state || 'unknown',
      elapsed_ms: elapsedMs,
      usage_known: assessed.usage_known,
      cost_known: assessed.cost_known,
      fresh_input_tokens: assessed.usage_known ? assessed.fresh_input_tokens : null,
      cached_input_tokens: assessed.usage_known ? assessed.cached_input_tokens : null,
      output_tokens: assessed.usage_known ? assessed.output_tokens : null,
      total_tokens: assessed.total_tokens,
      cost_usd: assessed.cost_usd,
      ...(raw.error ? { error: raw.error } : {}),
    };
    stepsById.set(item.step_id, item);
    traceSteps.push(item);
    if (raw.kind === 'ask') {
      traceAsks.push(item);
    } else {
      runsById.set(item.run_id, item);
      traceRuns.push(item);
    }
  }

  const tracePhases = phases.map((phase, index) => {
    const nextPhase = phases[index + 1];
    const phaseName = phase.name || `phase-${index + 1}`;
    const pStart = toMs(phase.started_at) ?? startedAtMs;
    const pEnd = (nextPhase ? toMs(nextPhase.started_at) : null) ?? finishedAtMs;
    const phaseRuns = (phase.runs || []).map((id) => runsById.get(id)).filter(Boolean);

    const stepIdSet = new Set([
      ...(Array.isArray(phase.runs) ? phase.runs : []),
      ...(Array.isArray(phase.steps) ? phase.steps : []),
    ]);
    const phaseSteps = [];
    const addedStepIds = new Set();
    for (const id of stepIdSet) {
      const s = stepsById.get(id);
      if (s && !addedStepIds.has(s.step_id)) {
        addedStepIds.add(s.step_id);
        phaseSteps.push(s);
      }
    }
    for (const s of traceSteps) {
      if (s.phase === phaseName && !addedStepIds.has(s.step_id)) {
        addedStepIds.add(s.step_id);
        phaseSteps.push(s);
      }
    }

    const phaseLlmSteps = phaseSteps.filter((s) => s.kind !== 'merge');
    const phaseKnownUsage = phaseLlmSteps.filter((s) => s.usage_known).length;
    const phaseKnownCost = phaseLlmSteps.filter((s) => s.cost_known).length;
    const phaseUnknown = phaseLlmSteps.filter((s) => !s.usage_known || !s.cost_known).length;
    const phaseKnownCostSum = roundUsd(phaseLlmSteps.reduce((sum, s) => sum + (s.cost_known && Number.isFinite(s.cost_usd) ? s.cost_usd : 0), 0));
    const phaseCostKnown = phaseUnknown === 0;
    const phaseUsageKnown = phaseLlmSteps.every((s) => s.usage_known);
    const phaseCostUsd = phaseLlmSteps.length > 0 && phaseKnownCost === 0 ? null : phaseKnownCostSum;

    const wallMs = Math.max(0, pEnd - pStart);
    const sharePct = totalElapsedMs > 0 ? Math.round((wallMs / totalElapsedMs) * 1000) / 10 : 0;
    return {
      name: phaseName,
      elapsed_ms: wallMs,
      share_pct: sharePct,
      run_count: phaseRuns.length,
      step_count: phaseSteps.length,
      llm_step_count: phaseLlmSteps.length,
      known_cost_steps: phaseKnownCost,
      unknown_usage_step_count: phaseUnknown,
      usage_known: phaseUsageKnown,
      cost_known: phaseCostKnown,
      usage_coverage: computeCoverage(phaseLlmSteps.length, phaseKnownUsage, phaseKnownCost, phaseUnknown),
      cost_usd: phaseCostUsd,
      known_cost_usd: phaseKnownCostSum,
      runs: phaseRuns,
      steps: phaseSteps,
    };
  });

  let bottleneck = null;
  for (const p of tracePhases) {
    if (!bottleneck || p.elapsed_ms > bottleneck.elapsed_ms) {
      bottleneck = { phase: p.name, elapsed_ms: p.elapsed_ms, share_pct: p.share_pct };
    }
  }

  const missingUsageCount = unknownUsageSteps.filter((s) => s.reason === 'missing_usage').length;
  const usageKnown = missingUsageCount === 0;
  const costKnown = unknownUsageSteps.length === 0;
  const usageCoverage = computeCoverage(totalLlmSteps, knownUsageSteps, knownCostSteps, unknownUsageSteps.length);
  const roundedKnownCost = roundUsd(totalKnownCostUsd);
  const totalCostUsd = totalLlmSteps > 0 && knownCostSteps === 0 ? null : roundedKnownCost;

  return {
    workflow_id: workflowId,
    description,
    total_elapsed_ms: totalElapsedMs,
    total_cost_usd: totalCostUsd,
    known_cost_usd: roundedKnownCost,
    usage_known: usageKnown,
    cost_known: costKnown,
    usage_coverage: usageCoverage,
    unknown_usage_steps: unknownUsageSteps,
    budget_summary: budgetSummary ? { ...budgetSummary } : null,
    tokens: {
      fresh_input: totalFreshInput,
      cached_input: totalCachedInput,
      output: totalOutput,
      total_known: totalFreshInput + totalCachedInput + totalOutput,
      unknown_steps: missingUsageCount,
    },
    bottleneck,
    phases: tracePhases,
    runs: traceRuns,
    asks: traceAsks,
    merges: traceMerges,
    steps: traceSteps,
  };
}

export function renderTraceMermaid(trace) {
  const lines = ['flowchart LR'];
  const phases = Array.isArray(trace?.phases) ? trace.phases : [];
  if (!phases.length) {
    lines.push('  S["Workflow (empty)"]');
    return lines.join('\n');
  }
  let prevAnchor = null;
  phases.forEach((p, pIdx) => {
    const pNode = `P${pIdx}`;
    const phaseSteps = Array.isArray(p.steps) && p.steps.length ? p.steps : (p.runs || []);
    const countLabel = Array.isArray(p.steps) && p.steps.length !== p.run_count
      ? `${phaseSteps.length} steps`
      : `${p.run_count} runs`;
    const label = `${escapeMermaidLabel(p.name)} (${formatDurationMs(p.elapsed_ms)} · ${countLabel})`;
    lines.push(`  ${pNode}["${label}"]`);
    if (prevAnchor) lines.push(`  ${prevAnchor} --> ${pNode}`);
    prevAnchor = pNode;
    phaseSteps.forEach((s, sIdx) => {
      const sNode = `P${pIdx}_S${sIdx}`;
      let sLabel;
      if (s.kind === 'merge') {
        const status = s.publish_receipt?.status || s.state || 'merge';
        sLabel = `merge · ${escapeMermaidLabel(status)} (${formatDurationMs(s.elapsed_ms)})`;
      } else if (s.kind === 'ask') {
        sLabel = `ask · ${escapeMermaidLabel(s.model || s.tier || 'consult')} (${formatDurationMs(s.elapsed_ms)})`;
      } else {
        sLabel = `${escapeMermaidLabel(s.role || s.cli)} · ${escapeMermaidLabel(s.cli)} (${formatDurationMs(s.elapsed_ms)})`;
      }
      lines.push(`  ${sNode}["${sLabel}"]`);
      lines.push(`  ${pNode} -.-> ${sNode}`);
    });
  });
  return lines.join('\n');
}

export function renderTraceMarkdown(trace) {
  const header = `### GemPT Workflow Trace · ${escapeMarkdownInline(trace.description || trace.workflow_id || 'workflow')}`;
  const runsCount = Array.isArray(trace.runs) ? trace.runs.length : 0;
  const asksCount = Array.isArray(trace.asks) ? trace.asks.length : 0;
  const mergesCount = Array.isArray(trace.merges) ? trace.merges.length : 0;
  const llmStepCount = runsCount + asksCount;
  const unknownSteps = Array.isArray(trace.unknown_usage_steps) ? trace.unknown_usage_steps : [];
  const knownCostSteps = (Array.isArray(trace.steps) ? trace.steps : [])
    .filter((s) => s.kind !== 'merge' && s.cost_known).length;

  const estCostText = formatCostDisplay({
    costUsd: trace.known_cost_usd ?? trace.total_cost_usd,
    costKnown: trace.cost_known !== false,
    knownCostSteps: trace.steps ? knownCostSteps : (trace.total_cost_usd != null ? llmStepCount : 0),
    llmStepCount,
    unknownCount: unknownSteps.length,
  });

  const tokenText = trace.usage_coverage === 'unknown' && llmStepCount > 0
    ? `unknown (${unknownSteps.length} step(s) missing usage)`
    : `fresh_in=${trace.tokens?.fresh_input ?? 0}, cached_in=${trace.tokens?.cached_input ?? 0}, out=${trace.tokens?.output ?? 0}`
      + (trace.usage_coverage === 'partial' ? ` (partial; ${unknownSteps.length} unknown)` : '');

  const stepCounts = [
    `**Runs**: ${runsCount}`,
    ...(asksCount > 0 ? [`**Asks**: ${asksCount}`] : []),
    ...(mergesCount > 0 ? [`**Merges**: ${mergesCount}`] : []),
  ].join(' · ');

  const summaryLines = [
    `- **Total**: ${formatDurationMs(trace.total_elapsed_ms)} · ${stepCounts} · **Est. Cost**: ${estCostText}`,
    `- **Tokens**: ${tokenText}`,
    `- **Usage Coverage**: \`${trace.usage_coverage || 'complete'}\` (usage_known=${trace.usage_known !== false}, cost_known=${trace.cost_known !== false}, unknown_steps=${unknownSteps.length})`,
    trace.bottleneck ? `- **Bottleneck**: \`${escapeMarkdownInline(trace.bottleneck.phase)}\` (${formatDurationMs(trace.bottleneck.elapsed_ms)}, ${trace.bottleneck.share_pct}%)` : '',
  ];

  if (trace.budget_summary) {
    const b = trace.budget_summary;
    const capParts = [
      b.budget_usd != null ? `usd=${formatUsd(b.known_usd)}/${formatUsd(b.budget_usd)}` : null,
      b.budget_tokens != null ? `tokens=${b.known_tokens}/${b.budget_tokens}` : null,
      b.reserved_usd > 0 || b.reserved_tokens > 0 ? `reserved=${b.reserved_tokens}tok/${formatUsd(b.reserved_usd)}` : null,
    ].filter(Boolean).join(', ');
    summaryLines.push(`- **Budget**: state=\`${b.budget_state || 'ok'}\`${capParts ? ` (${capParts})` : ''}, coverage=\`${b.usage_coverage || trace.usage_coverage || 'complete'}\``);
  }

  const summary = summaryLines.filter(Boolean).join('\n');

  const rows = [
    '| Phase | Runs | Elapsed | Share | Est. Cost |',
    '| :--- | :-: | :-: | :-: | :-: |',
    ...(trace.phases || []).map((p) => {
      const pCost = formatCostDisplay({
        costUsd: p.known_cost_usd ?? p.cost_usd,
        costKnown: p.cost_known !== false,
        knownCostSteps: p.known_cost_steps ?? (p.cost_usd != null ? (p.llm_step_count ?? p.run_count ?? 0) : 0),
        llmStepCount: p.llm_step_count ?? p.run_count ?? 0,
        unknownCount: p.unknown_usage_step_count ?? 0,
      });
      return `| ${escapeMarkdownInline(p.name)} | ${p.run_count} | ${formatDurationMs(p.elapsed_ms)} | ${p.share_pct}% | ${pCost} |`;
    }),
  ].join('\n');

  const sections = [header, summary, rows];

  if (asksCount > 0) {
    const askRows = [
      '#### Consult Steps (`ask`)',
      '| Step | Phase | Model | State | Elapsed | Usage / Cost |',
      '| :--- | :--- | :--- | :-: | :-: | :-: |',
      ...trace.asks.map((a) => {
        const uc = !a.usage_known
          ? 'unknown usage'
          : (!a.cost_known ? `${a.total_tokens ?? 0} tok / unknown cost` : `${a.total_tokens ?? 0} tok / ${formatUsd(a.cost_usd)}`);
        return `| ${escapeMarkdownInline(a.title || a.step_id)} | ${escapeMarkdownInline(a.phase)} | ${escapeMarkdownInline(a.model || a.tier || 'unknown')} | ${escapeMarkdownInline(a.state)} | ${formatDurationMs(a.elapsed_ms)} | ${uc} |`;
      }),
    ].join('\n');
    sections.push(askRows);
  }

  if (mergesCount > 0) {
    const mergeRows = [
      '#### Merge Steps (`merge`)',
      '| Phase | Receipt ID | Status | Patch SHA-256 | Verify | Rollback | Auth |',
      '| :--- | :--- | :-: | :--- | :-: | :-: | :-: |',
      ...trace.merges.map((m) => {
        const pr = m.publish_receipt || {};
        const sha = pr.patch_sha256 ? String(pr.patch_sha256).slice(0, 12) : '-';
        const verifyStr = pr.verify_ok === true ? 'ok' : (pr.verify_ok === false ? 'failed' : '-');
        const rollbackStr = pr.rollback_confirmed === true ? 'confirmed' : (pr.rollback_confirmed === false ? 'failed' : '-');
        return `| ${escapeMarkdownInline(m.phase)} | ${escapeMarkdownInline(pr.receipt_id || m.receipt_id || '-')} | ${escapeMarkdownInline(pr.status || m.state || '-')} | ${escapeMarkdownInline(sha)} | ${verifyStr} | ${rollbackStr} | ${escapeMarkdownInline(pr.authorization || '-')} |`;
      }),
    ].join('\n');
    sections.push(mergeRows);
  }

  if (unknownSteps.length > 0) {
    const unkRows = [
      '#### Unknown Usage / Pricing Steps',
      ...unknownSteps.map((u) => `- \`${escapeMarkdownInline(u.step_id)}\` (${escapeMarkdownInline(u.kind)}, phase \`${escapeMarkdownInline(u.phase)}\`, model=\`${escapeMarkdownInline(u.model || 'none')}\`): ${escapeMarkdownInline(u.reason)}`),
    ].join('\n');
    sections.push(unkRows);
  }

  const mermaid = `\`\`\`mermaid\n${renderTraceMermaid(trace)}\n\`\`\``;
  sections.push('<details>\n<summary>Execution Graph (Mermaid)</summary>\n\n' + mermaid + '\n\n</details>');
  return sections.join('\n\n');
}

export function upsertTraceInMarkdown(body, trace, { anchor = 'gempt-workflow-trace' } = {}) {
  const startTag = `<!-- ${anchor}:start -->`;
  const endTag = `<!-- ${anchor}:end -->`;
  const block = `${startTag}\n${renderTraceMarkdown(trace)}\n${endTag}`;
  const text = String(body || '');
  const startIdx = text.indexOf(startTag);
  const endIdx = startIdx >= 0 ? text.indexOf(endTag, startIdx + startTag.length) : -1;
  if (startIdx >= 0 && endIdx >= 0) {
    return `${text.slice(0, startIdx)}${block}${text.slice(endIdx + endTag.length)}`;
  }
  return text.trim() ? `${text.trimEnd()}\n\n${block}\n` : `${block}\n`;
}
