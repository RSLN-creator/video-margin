'use strict';
const PRICING_URL = 'https://api-docs.deepseek.com/quick_start/pricing';
// Official USD rates checked 2026-12-01. Holiday billing and promotion eligibility are server-side.
const MODEL_RATES = {
  'deepseek-flash': [[0.003, 0.006], [0.15, 0.30], [0.60, 1.20]],
  'deepseek-v4-pro': [[0.022, 0.044], [0.66, 1.32], [1.98, 3.96]],
};
const number = (value) => Number.isFinite(value) && value >= 0 ? value : null;
function price(quantity, rates, unit) {
  return number(quantity) === null ? null : rates.map((rate) => quantity * rate / unit);
}
function modelCost(model, usage) {
  if (!Object.hasOwn(MODEL_RATES, model) || !usage) return null;
  const [hit, miss, output] = MODEL_RATES[model];
  // The provider adapter stores camelCase keys; the raw API uses snake_case.
  // Accept both, and treat uncached prompt tokens as misses so a legacy/partial
  // usage record cannot silently price the request at zero.
  const hitTokens = number(usage.prompt_cache_hit_tokens ?? usage.promptCacheHitTokens ?? 0);
  const explicitMiss = number(usage.prompt_cache_miss_tokens ?? usage.promptCacheMissTokens);
  const promptTokens = number(usage.prompt_tokens ?? usage.promptTokens);
  const missTokens = explicitMiss ?? (promptTokens !== null && hitTokens !== null
    ? Math.max(0, promptTokens - hitTokens)
    : null);
  return {
    hit: price(hitTokens, hit, 1e6),
    miss: price(missTokens, miss, 1e6),
    output: price(usage.completion_tokens ?? usage.completionTokens, output, 1e6),
  };
}
function speechCost(kind, quantity) {
  return kind === 'asr' ? price(quantity, [0.058, 0.116], 3.6e6) : price(quantity, [0.225, 0.45], 1e4);
}
module.exports = { PRICING_URL, modelCost, speechCost };
