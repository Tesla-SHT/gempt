/**
 * Configurable model pricing table (USD per 1M tokens) and cost/savings helpers.
 * Zero external dependencies; supports config overrides via `cfg.pricing.models`,
 * `cfg.pricing`, `cfg.economist.pricing`, or direct pricing maps.
 */

export const DEFAULT_FALLBACK_PRICE = Object.freeze({
  input: 2.5,
  cached_input: 0.25,
  output: 10.0,
});

export const DEFAULT_MODEL_PRICING = Object.freeze({
  'codex/gpt-6.3-astra': Object.freeze({ input: 5.0, cached_input: 0.5, output: 20.0 }),
  'codex/gpt-6.2-astra': Object.freeze({ input: 5.0, cached_input: 0.5, output: 20.0 }),
  'openai/gpt-6-astra': Object.freeze({ input: 5.0, cached_input: 0.5, output: 20.0 }),
  'codex/gpt-6.2-sol': Object.freeze({ input: 2.0, cached_input: 0.2, output: 8.0 }),
  'openai/gpt-6.1-sol': Object.freeze({ input: 2.0, cached_input: 0.2, output: 8.0 }),
  'claude/opus': Object.freeze({ input: 15.0, cached_input: 1.5, output: 75.0 }),
  'claude/sonnet': Object.freeze({ input: 3.0, cached_input: 0.3, output: 15.0 }),
  'claude/haiku': Object.freeze({ input: 0.8, cached_input: 0.08, output: 4.0 }),
  'gemini/gemini-2.5-pro': Object.freeze({ input: 1.25, cached_input: 0.3125, output: 10.0 }),
  'gemini/gemini-2.5-flash': Object.freeze({ input: 0.15, cached_input: 0.0375, output: 0.6 }),
  'auto/deepseek-v4.1-flash': Object.freeze({ input: 0.15, cached_input: 0.03, output: 0.6 }),
});

const FAMILY_PRICING_RULES = [
  { pattern: /free|chore/, price: Object.freeze({ input: 0.0, cached_input: 0.0, output: 0.0 }), key: 'family:free' },
  { pattern: /astra/, price: Object.freeze({ input: 5.0, cached_input: 0.5, output: 20.0 }), key: 'family:astra' },
  { pattern: /\bsol\b|gpt-6\.[12]-sol|-sol\b/, price: Object.freeze({ input: 2.0, cached_input: 0.2, output: 8.0 }), key: 'family:sol' },
  { pattern: /opus/, price: Object.freeze({ input: 15.0, cached_input: 1.5, output: 75.0 }), key: 'family:opus' },
  { pattern: /sonnet/, price: Object.freeze({ input: 3.0, cached_input: 0.3, output: 15.0 }), key: 'family:sonnet' },
  { pattern: /haiku/, price: Object.freeze({ input: 0.8, cached_input: 0.08, output: 4.0 }), key: 'family:haiku' },
  { pattern: /deepseek|flash|mini/, price: Object.freeze({ input: 0.15, cached_input: 0.03, output: 0.6 }), key: 'family:flash' },
  { pattern: /gemini.*pro/, price: Object.freeze({ input: 1.25, cached_input: 0.3125, output: 10.0 }), key: 'family:gemini-pro' },
  { pattern: /\bstep\b|stepcode/, price: Object.freeze({ input: 0.5, cached_input: 0.1, output: 2.0 }), key: 'family:step' },
  { pattern: /gpt-5|gpt-4o|\bo3\b|\bo4\b/, price: Object.freeze({ input: 2.5, cached_input: 0.25, output: 10.0 }), key: 'family:gpt' },
];

export function modelUnitWeight(modelId) {
  const lower = String(modelId || '').trim().toLowerCase();
  if (!lower) return 0.75;
  if (lower.includes('astra')) return 1.0;
  if (lower.includes('sol')) return 0.45;
  if (lower.includes('deepseek') || lower.includes('flash') || lower.includes('chore') || lower.includes('free')) return 0.05;
  return 0.75;
}

function normalizePriceEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = Number(raw.input ?? raw.input_per_1m ?? raw.input_usd_per_1m);
  const output = Number(raw.output ?? raw.output_per_1m ?? raw.output_usd_per_1m);
  if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) return null;
  const rawCached = raw.cached_input ?? raw.cached_input_per_1m ?? raw.cached_usd_per_1m;
  const cached = rawCached == null ? Number((input * 0.1).toFixed(6)) : Number(rawCached);
  if (!Number.isFinite(cached) || cached < 0) return null;
  return { input, cached_input: cached, output };
}

function extractOverrideMap(pricingConfig) {
  if (!pricingConfig || typeof pricingConfig !== 'object' || Array.isArray(pricingConfig)) return null;
  if (pricingConfig.models && typeof pricingConfig.models === 'object' && !Array.isArray(pricingConfig.models)) {
    return pricingConfig.models;
  }
  if (pricingConfig.pricing && typeof pricingConfig.pricing === 'object') {
    return extractOverrideMap(pricingConfig.pricing);
  }
  if (pricingConfig.economist?.pricing && typeof pricingConfig.economist.pricing === 'object') {
    return extractOverrideMap(pricingConfig.economist.pricing);
  }
  return pricingConfig;
}

function matchOverrideTable(lower, bare, overrides) {
  if (!overrides || typeof overrides !== 'object') return null;
  const entries = [];
  for (const [rawKey, rawVal] of Object.entries(overrides)) {
    const key = String(rawKey || '').trim().toLowerCase();
    const price = normalizePriceEntry(rawVal);
    if (key && price) entries.push([key, price]);
  }
  if (!entries.length) return null;
  for (const [key, price] of entries) {
    if (key === lower) return { ...price, matched_key: key, source: 'override' };
  }
  if (bare && bare !== lower) {
    for (const [key, price] of entries) {
      if (key === bare) return { ...price, matched_key: key, source: 'override' };
    }
  }
  let best = null;
  for (const [key, price] of entries) {
    const cleanPattern = key.endsWith('*') ? key.slice(0, -1) : key;
    if (!cleanPattern) continue;
    const matched = key.endsWith('*')
      ? (lower.startsWith(cleanPattern) || bare.startsWith(cleanPattern))
      : (lower.includes(cleanPattern) || (bare && bare.includes(cleanPattern)));
    if (matched && (!best || cleanPattern.length > best.len)) {
      best = { len: cleanPattern.length, price, key };
    }
  }
  return best ? { ...best.price, matched_key: best.key, source: 'override' } : null;
}

export function resolveModelPricing(modelId, pricingConfig = null) {
  const lower = String(modelId || '').trim().toLowerCase();
  const slash = lower.indexOf('/');
  const bare = slash >= 0 ? lower.slice(slash + 1) : lower;

  const overrides = extractOverrideMap(pricingConfig);
  const overrideMatch = lower ? matchOverrideTable(lower, bare, overrides) : null;
  if (overrideMatch) return overrideMatch;

  if (lower && Object.hasOwn(DEFAULT_MODEL_PRICING, lower)) {
    return { ...DEFAULT_MODEL_PRICING[lower], matched_key: lower, source: 'default' };
  }
  if (bare && bare !== lower) {
    for (const [key, price] of Object.entries(DEFAULT_MODEL_PRICING)) {
      const keyBare = key.includes('/') ? key.slice(key.indexOf('/') + 1) : key;
      if (keyBare === bare) return { ...price, matched_key: key, source: 'default' };
    }
  }
  if (lower) {
    for (const rule of FAMILY_PRICING_RULES) {
      if (rule.pattern.test(lower)) return { ...rule.price, matched_key: rule.key, source: 'family' };
    }
  }
  return { ...DEFAULT_FALLBACK_PRICE, matched_key: 'default', source: 'fallback' };
}

export function roundUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Number(num.toFixed(6));
}

export function estimateUsageCostUsd(usage, modelId, pricingConfig = null) {
  if (!usage || typeof usage !== 'object') return 0;
  const inputTotal = Math.max(0, Number(usage.input_tokens ?? usage.actual_input_tokens ?? 0) || 0);
  const cachedInput = Math.min(inputTotal, Math.max(0, Number(usage.cached_input_tokens ?? usage.actual_cached_tokens ?? 0) || 0));
  const freshInput = Math.max(0, inputTotal - cachedInput);
  const outputTokens = Math.max(0, Number(usage.output_tokens ?? usage.actual_output_tokens ?? 0) || 0);
  if (inputTotal === 0 && outputTokens === 0) return 0;
  const price = resolveModelPricing(modelId, pricingConfig);
  const usd = (freshInput * price.input + cachedInput * price.cached_input + outputTokens * price.output) / 1_000_000;
  return roundUsd(usd);
}

export function estimateWeightedTokensUsd(weightedTokens, anchorModelId, pricingConfig = null) {
  const tokens = Number(weightedTokens);
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  const weight = modelUnitWeight(anchorModelId);
  const price = resolveModelPricing(anchorModelId, pricingConfig);
  const unscaledTokens = weight > 0 ? tokens / weight : tokens;
  return roundUsd((unscaledTokens * price.input) / 1_000_000);
}

export function estimateTelemetryRowUsd(row, pricingConfig = null) {
  if (!row || typeof row !== 'object') {
    return { baseline_cost_usd: 0, est_cost_usd: 0, est_savings_usd: 0 };
  }
  const requestedModel = row.requested_model || row.selected_model || '';
  const executedModel = row.selected_model || row.requested_model || '';
  const hasActual = row.actual_input_tokens != null && Number.isFinite(Number(row.actual_input_tokens));
  if (hasActual) {
    const actualInput = Math.max(0, Number(row.actual_input_tokens) || 0);
    const actualCached = Math.max(0, Number(row.actual_cached_tokens) || 0);
    const actualOutput = Math.max(0, Number(row.actual_output_tokens) || 0);
    const actualCostUsd = estimateUsageCostUsd(
      { input_tokens: actualInput, cached_input_tokens: actualCached, output_tokens: actualOutput },
      executedModel,
      pricingConfig,
    );
    const baselineUsd = estimateUsageCostUsd(
      { input_tokens: actualInput, cached_input_tokens: 0, output_tokens: actualOutput },
      requestedModel,
      pricingConfig,
    );
    const savingsUsd = roundUsd(Math.max(0, baselineUsd - actualCostUsd));
    return {
      baseline_cost_usd: baselineUsd,
      est_cost_usd: actualCostUsd,
      est_savings_usd: savingsUsd,
    };
  }
  const baselineCostUsd = estimateWeightedTokensUsd(row.baseline_fresh_cost, requestedModel, pricingConfig);
  const estCostUsd = estimateWeightedTokensUsd(row.chosen_est_cost, requestedModel, pricingConfig);
  const estSavingsUsd = estimateWeightedTokensUsd(row.est_savings_tokens, requestedModel, pricingConfig);
  return {
    baseline_cost_usd: baselineCostUsd,
    est_cost_usd: estCostUsd,
    est_savings_usd: estSavingsUsd,
  };
}
