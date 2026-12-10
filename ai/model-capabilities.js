'use strict';

const DEFAULT_PERCENT = 100;
const MIN_PERCENT = 10;
const MAX_PERCENT = 100;

function normalizePercent(value, fallback = DEFAULT_PERCENT) {
  if (value === null || value === undefined || value === '') return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(MIN_PERCENT, Math.min(MAX_PERCENT, Math.round(numeric)));
}

function positiveInteger(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function stringArray(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()) : [];
}

function normalizeModelMetadata(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const effort = raw.effort && typeof raw.effort === 'object' ? raw.effort : {};
  return {
    id: raw.id.trim(),
    name: typeof raw.name === 'string' ? raw.name : raw.id.trim(),
    ownedBy: typeof raw.owned_by === 'string' ? raw.owned_by : null,
    contextWindow: positiveInteger(raw.context_window),
    maxOutputTokens: positiveInteger(raw.max_output_tokens),
    inputModalities: Array.isArray(raw.input_modalities) ? stringArray(raw.input_modalities) : null,
    outputModalities: Array.isArray(raw.output_modalities) ? stringArray(raw.output_modalities) : null,
    supportedEffortLevels: Array.isArray(effort.supported_levels) ? stringArray(effort.supported_levels) : null,
    defaultEffortLevel: typeof effort.default_level === 'string' ? effort.default_level : null,
    apiCapabilities: raw.api_capabilities && typeof raw.api_capabilities === 'object' ? raw.api_capabilities : null,
  };
}

function normalizeModelCatalogResponse(payload) {
  if (!payload || payload.object !== 'list' || !Array.isArray(payload.data)) {
    throw new Error('DeepSeek /models 返回结构无效：缺少 object=list 或 data 数组');
  }
  const models = payload.data.map(normalizeModelMetadata).filter(Boolean);
  if (models.length === 0) throw new Error('DeepSeek /models 未返回可用模型');
  return models;
}

function findModelMetadata(catalog, modelId) {
  const models = Array.isArray(catalog) ? catalog : [];
  return models.find((item) => item?.id === modelId) || null;
}

const EFFORT_LABELS = Object.freeze({
  low: 'low — 轻',
  medium: 'medium — 中',
  high: 'high — 标准',
  max: 'max — 最深',
});

/**
 * Resolve reasoning choices without guessing provider capabilities.
 *
 * - "none" is always available because it disables reasoning.
 * - A known supported_levels array is authoritative.
 * - Missing metadata preserves only the current saved value (marked unverified by
 *   the caller); it does not expose a guessed static list.
 * - When a known model no longer supports the saved value, normalize to its
 *   declared default, then first supported level, then "none".
 */
function resolveReasoningEffort(metadata, currentEffort = 'none') {
  const current = typeof currentEffort === 'string' && currentEffort.trim()
    ? currentEffort.trim()
    : 'none';
  const rawLevels = metadata?.supportedEffortLevels;
  const known = Array.isArray(rawLevels);
  const levels = known
    ? [...new Set(rawLevels.filter((level) => typeof level === 'string' && level.trim())
      .map((level) => level.trim())
      .filter((level) => level !== 'none'))]
    : [];
  const defaultLevel = typeof metadata?.defaultEffortLevel === 'string'
    ? metadata.defaultEffortLevel.trim()
    : '';
  const fallback = levels.includes(defaultLevel) ? defaultLevel : (levels[0] || 'none');

  if (!known) {
    const options = [{ id: 'none', label: 'none — 关闭思考' }];
    if (current !== 'none') {
      options.push({
        id: current,
        label: `${current} — 当前保存值（官方能力未验证）`,
      });
    }
    return {
      known: false,
      options,
      value: current,
      corrected: false,
      supportedLevels: null,
    };
  }

  const options = [
    { id: 'none', label: 'none — 关闭思考' },
    ...levels.map((level) => ({
      id: level,
      label: EFFORT_LABELS[level] || `${level} — 官方支持`,
    })),
  ];
  const value = current === 'none' || levels.includes(current) ? current : fallback;
  return {
    known: true,
    options,
    value,
    corrected: value !== current,
    supportedLevels: levels,
  };
}

/**
 * Input capacity is conservatively derived while reserving the provider's full
 * single-response output ceiling. Percentages scale the official input/output
 * allowances. When live metadata is complete, the model chooses response length
 * within those limits; the task profile is used only as an offline fallback.
 */
function calculateModelBudgets({
  metadata,
  inputPercent = DEFAULT_PERCENT,
  outputPercent = DEFAULT_PERCENT,
  taskOutputCap = null,
} = {}) {
  const inputPct = normalizePercent(inputPercent);
  const outputPct = normalizePercent(outputPercent);
  const contextWindow = positiveInteger(metadata?.contextWindow ?? metadata?.context_window);
  const providerOutputLimit = positiveInteger(metadata?.maxOutputTokens ?? metadata?.max_output_tokens);

  if (!contextWindow || !providerOutputLimit) {
    const taskCap = positiveInteger(taskOutputCap);
    const outputTokens = taskCap ? Math.max(1, Math.floor(taskCap * outputPct / 100)) : null;
    return {
      available: false,
      inputPercent: inputPct,
      outputPercent: outputPct,
      contextWindow: null,
      providerOutputLimit: null,
      providerInputCapacity: null,
      maxInputTokens: null,
      maxOutputTokens: outputTokens,
      preferredOutputTokens: null,
      taskOutputCap: taskCap,
      source: 'task-profile-fallback',
    };
  }

  // The output percentage reserves only the output budget actually selected.
  // Remaining context becomes the input capacity; both sliders at 100% consume
  // the whole model window without exceeding it, while lowering output frees room
  // for additional input instead of leaving that capacity artificially unused.
  const percentageOutput = Math.max(1, Math.floor(providerOutputLimit * outputPct / 100));
  const maxOutputTokens = Math.min(percentageOutput, contextWindow);
  const providerInputCapacity = Math.max(0, contextWindow - maxOutputTokens);
  const configuredInput = Math.floor(providerInputCapacity * inputPct / 100);
  const taskCap = positiveInteger(taskOutputCap);
  // With live provider metadata the hard ceiling is authoritative; no fixed
  // task-length target is imposed. The model chooses its actual response length.
  const preferredOutputTokens = null;
  const maxInputTokens = Math.min(configuredInput, Math.max(0, contextWindow - maxOutputTokens));

  return {
    available: true,
    inputPercent: inputPct,
    outputPercent: outputPct,
    contextWindow,
    providerOutputLimit,
    providerInputCapacity,
    maxInputTokens,
    maxOutputTokens,
    preferredOutputTokens,
    taskOutputCap: taskCap,
    source: 'deepseek-model-catalog',
  };
}

/**
 * Rough, intentionally conservative preflight estimate. It is not a tokenizer
 * and must never be presented as an exact token count. The server usage field
 * remains authoritative after the request. Image estimate uses DeepSeek's
 * documented upper bound of 1,024 tokens per image.
 */
function estimateInputTokens({ text = '', imageCount = 0, safetyFactor = 1.2 } = {}) {
  const value = String(text || '');
  let chineseCharacters = 0;
  let otherCharacters = 0;
  for (const character of value) {
    if (/\p{Script=Han}/u.test(character)) chineseCharacters += 1;
    else otherCharacters += 1;
  }
  // DeepSeek's published rough ratios: Chinese character ≈ 0.6 token,
  // English/other character ≈ 0.3 token. Add a visible safety factor because
  // this is not the provider tokenizer and punctuation/code may vary.
  const baselineTextTokens = (chineseCharacters * 0.6) + (otherCharacters * 0.3);
  const factor = Number.isFinite(Number(safetyFactor))
    ? Math.max(1, Math.min(2, Number(safetyFactor)))
    : 1.2;
  const textEstimate = Math.ceil(baselineTextTokens * factor);
  const images = Math.max(0, Math.floor(Number(imageCount) || 0));
  return {
    estimatedTextTokens: textEstimate,
    baselineTextTokens: Math.ceil(baselineTextTokens),
    textSafetyFactor: factor,
    estimatedImageTokens: images * 1024,
    estimatedTotalTokens: textEstimate + images * 1024,
    imageCount: images,
    method: 'deepseek-character-ratio-heuristic-not-tokenizer',
  };
}

module.exports = {
  DEFAULT_PERCENT,
  MIN_PERCENT,
  MAX_PERCENT,
  normalizePercent,
  normalizeModelMetadata,
  normalizeModelCatalogResponse,
  findModelMetadata,
  resolveReasoningEffort,
  calculateModelBudgets,
  estimateInputTokens,
};
