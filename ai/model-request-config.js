'use strict';

/**
 * Single source of truth for model request configuration.
 *
 * This module centralizes how much output budget a request receives, whether reasoning is enabled, and which image-detail level is used
 * in one table, and makes every caller (production follow mode, note organization, and Golden Set evaluation)
 * use the same resolver.
 *
 * Why this must be centralized (verified while investigating issue #6):
 * Before this change, three independent max_tokens values each had a different comment explaining why that value was chosen:
 * - adapters/obsidian-pipeline.js:372 -> 4000 (2.0 production path and sole note-writing entry point).
 * - main.js (note-organization/tidy path) -> 4000.
 * - ai/golden-set-runner.js and tools/ -> 4000 / 8000.
 * All three drifted together once (1200 -> 4000), making documentation that claimed production used 1200 incorrect.
 * As long as each caller owns its own value, the next budget change could update only one path again.
 *
 * Invariants:
 * - Content-generation tasks use the selected model's official input/output limits and the user's configured percentage.
 *   Probe tasks such as ping retain a tiny task-specific cap and must not request the model's full output window.
 * - Input/output capability limits come from the selected model's official /models metadata. If metadata is unavailable,
 *   explicitly fall back to the task profile; do not guess model limits or present estimates as official values.
 * - Document the source of each task's base limit (measurement, historical truncation, or task length); do not use unexplained rules of thumb.
 * - Unknown task types must fail explicitly rather than silently falling back to a default profile;
 *   silent defaults previously allowed a pipeline to use the wrong budget without reporting an error.
 */

/**
 * Task profiles.
 *
 * Value rationale (not estimates):
 * - follow 4000: the current value in the 2.0 production adapter. Historical evidence: at 1200, reasoning mode reached the limit
 *   and the note body was truncated; both failures are recorded in adapters/obsidian-pipeline.js.
 *   Increasing the limit to 4000 resolved the issue. A 45-second course segment's note body plus JSON structure is well below 4000 tokens.
 * - tidy 4000: the organization path reads and rewrites all managed entries, so its input is much larger than a single segment.
 *   Keep the same budget as follow because it produces a similarly sized rewrite rather than entirely new content.
 * - golden 4000: Golden Set evaluation returns structured scores and needs an output budget comparable to follow.
 * - goldenVisual 8000: image-based evaluation requires the model to describe visual observations item by item, producing longer output.
 *   This value comes from the existing measured configuration in tools/visual-request-live.cjs.
 *   - Judge uses 300 tokens: visual review returns short JSON, keeping its budget separate from note generation.
 * - ping 8 / 1: connectivity checks need only a minimal response; a larger budget would be wasteful.
 */
const TASK_PROFILES = Object.freeze({
  follow: Object.freeze({
    // This is an offline fallback only. When official metadata is available, the actual budget is outputBudgetPercent
    // multiplied by the model's output limit (100% by default and user-adjustable). The fallback value of 8000 is based on this measurement:
    // a real CET-4 segment used 4,340 reasoning tokens; at a 4,000-token cap, content was empty and finish_reason was length.
    maxTokens: 8000,
    thinking: null,           // The caller derives this from settings.effort; do not override it here.
    source: '离线回退档：有官方元数据时走 outputBudgetPercent，缺失时用 8000',
  }),
  tidy: Object.freeze({
    maxTokens: 4000,
    thinking: Object.freeze({ type: 'disabled' }),
    temperature: 0.2,
    source: '整理链路：输入为全篇受管条目，输出等长重写，与 follow 同档',
  }),
  golden: Object.freeze({
    maxTokens: 4000,
    thinking: null,
    source: 'Golden Set 文本评分：输出长度与单段笔记同级',
  }),
  goldenVisual: Object.freeze({
    maxTokens: 8000,
    thinking: null,
    source: 'Golden Set 带图评分：需逐项描述图中内容，输出更长（tools/visual-request-live 既有配置）',
  }),
  judge: Object.freeze({
    maxTokens: 300,
    thinking: Object.freeze({ type: 'disabled' }),
    temperature: 0,
    source: '图片相关性审核：只返回一个短 JSON 判定，不需要生成正文或推理长文',
  }),
  ping: Object.freeze({
    maxTokens: 8,
    thinking: Object.freeze({ type: 'disabled' }),
    source: '连通性探测：只需极小响应确认链路可用',
  }),
});

const TASK_NAMES = Object.freeze(Object.keys(TASK_PROFILES));
const { calculateModelBudgets, findModelMetadata } = require('./model-capabilities');

/**
 * Resolve configuration for one model request.
 *
 * @param {object} input
 * @param {string} input.task Task name; must be one of TASK_NAMES.
 * @param {object} [input.settings] User settings, which may override optional fields such as thinking.
 * @param {object} [input.overrides] Explicit overrides. Fields other than maxTokens may be overridden;
 *   callers must not define their own output budgets.
 * @returns {{task:string, maxTokens:number, inputBudgetTokens:number|null, thinking:object|null, temperature:number|null, source:string}}
 */
function resolveModelRequestConfig({ task, settings = null, overrides = null, modelMetadata = null } = {}) {
  if (!TASK_NAMES.includes(task)) {
    // Fail explicitly: silently using a default profile would recreate the defect where a new pipeline uses the wrong budget without an error.
    throw new Error(`未知的模型任务类型「${String(task)}」；可用：${TASK_NAMES.join(' / ')}`);
  }
  const profile = TASK_PROFILES[task];
  const metadata = modelMetadata || findModelMetadata(settings?.modelCatalogCache?.models, settings?.model);
  const hasOfficialBudget = Number.isSafeInteger(metadata?.contextWindow) && metadata.contextWindow > 0
    && Number.isSafeInteger(metadata?.maxOutputTokens) && metadata.maxOutputTokens > 0;
  const budgets = calculateModelBudgets({
    metadata,
    inputPercent: settings?.inputBudgetPercent,
    outputPercent: settings?.outputBudgetPercent,
    // When official metadata is available, apply the percentage to the model's full output limit; task profiles are offline/error fallbacks only.
    // Do not impose a fixed task-length target when official metadata is available; when it is missing, use only the historical safe cap.
    taskOutputCap: hasOfficialBudget ? null : profile.maxTokens,
  });

  // The official percentage determines the provider hard limit; task profiles are fallbacks only when metadata is unavailable. Do not let callers override maxTokens,
  // which would recreate undocumented budgets at individual call sites.
  if (overrides && Object.hasOwn(overrides, 'maxTokens')) {
    throw new Error('maxTokens 只能由模型预算解析层决定，不接受调用方覆盖');
  }

  const maxTokens = task === 'ping' ? profile.maxTokens : (budgets.maxOutputTokens ?? profile.maxTokens);

  const thinking = Object.hasOwn(overrides || {}, 'thinking')
    ? overrides.thinking
    : (profile.thinking ?? effortThinking(settings));

  return {
    task,
    maxTokens,
    inputBudgetTokens: budgets.maxInputTokens,
    outputBudgetTokens: maxTokens,
    preferredOutputTokens: budgets.preferredOutputTokens,
    modelContextWindow: budgets.contextWindow,
    modelBudgetSource: budgets.source,
    inputBudgetPercent: budgets.inputPercent,
    outputBudgetPercent: budgets.outputPercent,
    thinking: thinking ?? null,
    temperature: Object.hasOwn(overrides || {}, 'temperature')
      ? overrides.temperature
      : (profile.temperature ?? null),
    source: profile.source,
  };
}

/**
 * Map `settings.effort` to the `thinking` request parameter.
 *
 * Keep this consistent with the mapping in adapters/obsidian-pipeline. This is only a fallback for profiles that do not specify an effort mapping;
 * the adapter owns effort semantics and records the actual value sent for later review.
 */
function effortThinking(settings) {
  const effort = String(settings?.effort || 'none');
  if (effort === 'none') return { type: 'disabled' };
  return { type: 'enabled', budget: effort };
}

module.exports = { TASK_PROFILES, TASK_NAMES, resolveModelRequestConfig, effortThinking };
