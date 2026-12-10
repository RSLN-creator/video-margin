'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  normalizeModelCatalogResponse,
  findModelMetadata,
  resolveReasoningEffort,
  calculateModelBudgets,
  estimateInputTokens,
} = require('../ai/model-capabilities');
const { resolveModelRequestConfig } = require('../ai/model-request-config');

const catalog = normalizeModelCatalogResponse({
  object: 'list',
  data: [
    {
      id: 'deepseek-flash',
      name: 'DeepSeek Flash',
      owned_by: 'deepseek',
      context_window: 1048576,
      max_output_tokens: 393216,
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
      api_capabilities: { anthropic_messages: { system_prompt_update: 'in-history' } },
    },
    {
      id: 'deepseek-v4-pro',
      context_window: 1048576,
      max_output_tokens: 393216,
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
  ],
});

test('official model list normalizes input/output capability metadata without guessing missing fields', () => {
  const flash = findModelMetadata(catalog, 'deepseek-flash');
  const pro = findModelMetadata(catalog, 'deepseek-v4-pro');
  assert.equal(flash.contextWindow, 1048576);
  assert.equal(flash.apiCapabilities.anthropic_messages.system_prompt_update, 'in-history');
  assert.equal(flash.maxOutputTokens, 393216);
  assert.deepEqual(flash.inputModalities, ['text', 'image']);
  assert.deepEqual(flash.supportedEffortLevels, ['low', 'high', 'max']);
  assert.equal(pro.inputModalities.includes('image'), false);
  assert.equal(pro.supportedEffortLevels, null);
  assert.equal(findModelMetadata(catalog, 'unknown-model'), null);
});

test('model list schema failures are explicit rather than replaced with guessed defaults', () => {
  assert.throws(() => normalizeModelCatalogResponse({ data: [] }), /结构无效/);
  assert.throws(() => normalizeModelCatalogResponse({ object: 'list', data: [] }), /未返回可用模型/);
});

test('reasoning choices are limited to the selected model official levels with none always available', () => {
  const metadata = findModelMetadata(catalog, 'deepseek-flash');
  const current = resolveReasoningEffort(metadata, 'max');
  assert.equal(current.known, true);
  assert.equal(current.value, 'max');
  assert.deepEqual(current.options.map((option) => option.id), ['none', 'low', 'high', 'max']);
  assert.equal(current.options[0].label, 'none — 关闭思考');
});

test('unsupported saved reasoning falls back to official default, then first supported, then none', () => {
  const metadata = {
    supportedEffortLevels: ['low', 'high'],
    defaultEffortLevel: 'high',
  };
  const fallbackToDefault = resolveReasoningEffort(metadata, 'max');
  assert.equal(fallbackToDefault.value, 'high');
  assert.equal(fallbackToDefault.corrected, true);

  const noValidDefault = resolveReasoningEffort({
    supportedEffortLevels: ['low', 'high'],
    defaultEffortLevel: 'max',
  }, 'max');
  assert.equal(noValidDefault.value, 'low');

  const noSupportedLevels = resolveReasoningEffort({
    supportedEffortLevels: [],
    defaultEffortLevel: null,
  }, 'high');
  assert.equal(noSupportedLevels.value, 'none');
  assert.deepEqual(noSupportedLevels.options.map((option) => option.id), ['none']);
});

test('missing effort metadata preserves the saved choice as unverified without guessing other levels', () => {
  const metadata = findModelMetadata(catalog, 'deepseek-v4-pro');
  const state = resolveReasoningEffort(metadata, 'max');
  assert.equal(state.known, false);
  assert.equal(state.value, 'max');
  assert.equal(state.corrected, false);
  assert.deepEqual(state.options.map((option) => option.id), ['none', 'max']);
  assert.match(state.options[1].label, /未验证/);
});

test('100 percent input/output budgets stay within the advertised total context and provider output ceiling', () => {
  const flash = findModelMetadata(catalog, 'deepseek-flash');
  const budgets = calculateModelBudgets({ metadata: flash, taskOutputCap: 4000 });
  assert.equal(budgets.providerInputCapacity, 655360);
  assert.equal(budgets.maxInputTokens, 655360);
  assert.equal(budgets.maxOutputTokens, 393216);
  assert.equal(budgets.preferredOutputTokens, null);
  assert.ok(budgets.maxInputTokens + budgets.maxOutputTokens <= budgets.contextWindow);
});

test('input and output sliders scale independently; lowering output frees input capacity', () => {
  const flash = findModelMetadata(catalog, 'deepseek-flash');
  const full = resolveModelRequestConfig({
    task: 'follow',
    settings: { model: 'deepseek-flash', modelCatalogCache: { models: catalog }, inputBudgetPercent: 100, outputBudgetPercent: 100 },
  });
  const reduced = resolveModelRequestConfig({
    task: 'follow',
    settings: { model: 'deepseek-flash', modelCatalogCache: { models: catalog }, inputBudgetPercent: 80, outputBudgetPercent: 80 },
  });
  assert.equal(full.maxTokens, 393216);
  assert.equal(full.preferredOutputTokens, null);
  assert.equal(reduced.maxTokens, Math.floor(393216 * 0.8));
  assert.equal(reduced.preferredOutputTokens, null);
  const remainingInputCapacity = flash.contextWindow - reduced.maxTokens;
  assert.equal(reduced.inputBudgetTokens, Math.floor(remainingInputCapacity * 0.8));
  assert.ok(reduced.inputBudgetTokens + reduced.maxTokens <= flash.contextWindow);
});

test('connectivity probes preserve the tiny task ceiling with live model metadata', () => {
  const ping = resolveModelRequestConfig({
    task: 'ping',
    settings: {
      model: 'deepseek-flash',
      modelCatalogCache: { models: catalog },
      inputBudgetPercent: 100,
      outputBudgetPercent: 100,
    },
  });
  assert.equal(ping.maxTokens, 8);
  assert.equal(ping.outputBudgetTokens, 8);
});

test('missing official metadata falls back only to the existing task profile', () => {
  const budgets = calculateModelBudgets({ metadata: null, inputPercent: 80, outputPercent: 80, taskOutputCap: 4000 });
  assert.equal(budgets.available, false);
  assert.equal(budgets.maxInputTokens, null);
  assert.equal(budgets.maxOutputTokens, 3200);
  assert.equal(budgets.preferredOutputTokens, null);
  assert.equal(budgets.source, 'task-profile-fallback');
});

test('input estimation follows DeepSeek published character ratios with an explicit safety margin', () => {
  const estimate = estimateInputTokens({ text: '中文ABCD', imageCount: 2 });
  assert.equal(estimate.baselineTextTokens, 3);
  assert.equal(estimate.textSafetyFactor, 1.2);
  assert.equal(estimate.estimatedTextTokens, 3);
  assert.equal(estimate.imageCount, 2);
  assert.equal(estimate.estimatedImageTokens, 2048);
  assert.equal(estimate.method, 'deepseek-character-ratio-heuristic-not-tokenizer');
});

test('missing modality metadata stays unknown and is not silently normalized to text-only', () => {
  const partial = normalizeModelCatalogResponse({
    object: 'list',
    data: [{ id: 'custom-model', context_window: 8192, max_output_tokens: 2048 }],
  });
  assert.equal(partial[0].inputModalities, null);
  assert.equal(partial[0].outputModalities, null);
  assert.equal(partial[0].supportedEffortLevels, null);
});

test('null slider values use defaults rather than the minimum setting', () => {
  const budgets = calculateModelBudgets({ metadata: findModelMetadata(catalog, 'deepseek-flash'), inputPercent: null, outputPercent: null });
  assert.equal(budgets.inputPercent, 100);
  assert.equal(budgets.outputPercent, 100);
});
