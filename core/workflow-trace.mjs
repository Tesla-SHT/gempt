import { estimateUsageCostUsd, roundUsd } from './pricing.mjs';
import { normalizeUsage } from './token-usage.mjs';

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
  if (!Number.isFinite(usd) || usd <= 0) return '$0.0000';
  return `$${usd.toFixed(4)}`;
}

/**
 * Build structured timing + token/USD cost trace across workflow phases and child runs.
 */
export function buildWorkflowTrace({
  workflowId = '',
  description = '',
  startedAtMs = Date.now(),
  finishedAtMs = Date.now(),
  phases = [],
  runs = [],
} = /** @type {Record<string, any>} */ ({})) {
  const totalElapsedMs = Math.max(0, finishedAtMs - startedAtMs);
  const runsById = new Map();
  let totalFreshInput = 0;
  let totalCachedInput = 0;
  let totalOutput = 0;
  let totalCostUsd = 0;

  const traceRuns = runs.map((run) => {
    const startMs = toMs(run.started_at);
    const endMs = toMs(run.finished_at);
    const elapsedMs = startMs !== null ? Math.max(0, (endMs ?? finishedAtMs) - startMs) : 0;
    const usage = run.usage ? normalizeUsage(run.usage) : null;
    const freshIn = usage ? Math.max(0, (usage.input_tokens || 0) - (usage.cached_input_tokens || 0)) : 0;
    const cachedIn = usage ? (usage.cached_input_tokens || 0) : 0;
    const output = usage ? (usage.output_tokens || 0) : 0;
    const costUsd = usage ? roundUsd(estimateUsageCostUsd(usage, run.model || run.cli || '') || 0) : 0;
    totalFreshInput += freshIn;
    totalCachedInput += cachedIn;
    totalOutput += output;
    totalCostUsd += costUsd;
    const item = {
      run_id: run.run_id,
      phase: run.phase || 'main',
      cli: run.cli || 'auto',
      model: run.model || null,
      role: run.role || null,
      title: run.title || run.role || run.cli || 'run',
      state: run.state || 'unknown',
      elapsed_ms: elapsedMs,
      fresh_input_tokens: freshIn,
      cached_input_tokens: cachedIn,
      output_tokens: output,
      cost_usd: costUsd,
    };
    runsById.set(item.run_id, item);
    return item;
  });

  const tracePhases = phases.map((phase, index) => {
    const nextPhase = phases[index + 1];
    const pStart = toMs(phase.started_at) ?? startedAtMs;
    const pEnd = (nextPhase ? toMs(nextPhase.started_at) : null) ?? finishedAtMs;
    const phaseRuns = (phase.runs || []).map((id) => runsById.get(id)).filter(Boolean);
    const wallMs = Math.max(0, pEnd - pStart);
    const runCost = roundUsd(phaseRuns.reduce((sum, r) => sum + (r.cost_usd || 0), 0));
    const sharePct = totalElapsedMs > 0 ? Math.round((wallMs / totalElapsedMs) * 1000) / 10 : 0;
    return {
      name: phase.name || `phase-${index + 1}`,
      elapsed_ms: wallMs,
      share_pct: sharePct,
      run_count: phaseRuns.length,
      cost_usd: runCost,
      runs: phaseRuns,
    };
  });

  let bottleneck = null;
  for (const p of tracePhases) {
    if (!bottleneck || p.elapsed_ms > bottleneck.elapsed_ms) {
      bottleneck = { phase: p.name, elapsed_ms: p.elapsed_ms, share_pct: p.share_pct };
    }
  }

  return {
    workflow_id: workflowId,
    description,
    total_elapsed_ms: totalElapsedMs,
    total_cost_usd: roundUsd(totalCostUsd),
    tokens: {
      fresh_input: totalFreshInput,
      cached_input: totalCachedInput,
      output: totalOutput,
    },
    bottleneck,
    phases: tracePhases,
    runs: traceRuns,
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
    const label = `${escapeMermaidLabel(p.name)} (${formatDurationMs(p.elapsed_ms)} · ${p.run_count} runs)`;
    lines.push(`  ${pNode}["${label}"]`);
    if (prevAnchor) lines.push(`  ${prevAnchor} --> ${pNode}`);
    prevAnchor = pNode;
    (p.runs || []).forEach((r, rIdx) => {
      const rNode = `P${pIdx}_R${rIdx}`;
      const rLabel = `${escapeMermaidLabel(r.role || r.cli)} · ${escapeMermaidLabel(r.cli)} (${formatDurationMs(r.elapsed_ms)})`;
      lines.push(`  ${rNode}["${rLabel}"]`);
      lines.push(`  ${pNode} -.-> ${rNode}`);
    });
  });
  return lines.join('\n');
}

export function renderTraceMarkdown(trace) {
  const header = `### GemPT Workflow Trace · ${escapeMarkdownInline(trace.description || trace.workflow_id || 'workflow')}`;
  const summary = [
    `- **Total**: ${formatDurationMs(trace.total_elapsed_ms)} · **Runs**: ${trace.runs.length} · **Est. Cost**: ${formatUsd(trace.total_cost_usd)}`,
    `- **Tokens**: fresh_in=${trace.tokens.fresh_input}, cached_in=${trace.tokens.cached_input}, out=${trace.tokens.output}`,
    trace.bottleneck ? `- **Bottleneck**: \`${escapeMarkdownInline(trace.bottleneck.phase)}\` (${formatDurationMs(trace.bottleneck.elapsed_ms)}, ${trace.bottleneck.share_pct}%)` : '',
  ].filter(Boolean).join('\n');

  const rows = [
    '| Phase | Runs | Elapsed | Share | Est. Cost |',
    '| :--- | :-: | :-: | :-: | :-: |',
    ...(trace.phases || []).map((p) => `| ${escapeMarkdownInline(p.name)} | ${p.run_count} | ${formatDurationMs(p.elapsed_ms)} | ${p.share_pct}% | ${formatUsd(p.cost_usd)} |`),
  ].join('\n');

  const mermaid = `\`\`\`mermaid\n${renderTraceMermaid(trace)}\n\`\`\``;
  return [header, summary, rows, '<details>\n<summary>Execution Graph (Mermaid)</summary>\n\n' + mermaid + '\n\n</details>'].join('\n\n');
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
