'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const settingsSchema = fs.readFileSync(path.join(ROOT, 'ui', 'settings-schema.js'), 'utf8');
const settingsTab = fs.readFileSync(path.join(ROOT, 'ui', 'settings-tab.js'), 'utf8');
const pipelineAdapter = fs.readFileSync(path.join(ROOT, 'adapters', 'obsidian-pipeline.js'), 'utf8');
const coordinator = fs.readFileSync(path.join(ROOT, 'application', 'pipeline-coordinator.js'), 'utf8');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const requestConfig = fs.readFileSync(path.join(ROOT, 'ai', 'model-request-config.js'), 'utf8');

test('model token budgets are separate from the historical context strategy', () => {
  // P1 turned "how many prior entries to send back" into a three-tier context strategy; the token budget stays a separate dimension.
  assert.match(settingsSchema, /contextStrategy:\s*DEFAULT_CONTEXT_STRATEGY/);
  assert.match(settingsSchema, /inputBudgetPercent:\s*100/);
  assert.match(settingsSchema, /outputBudgetPercent:\s*100/);
  assert.match(settingsTab, /上下文策略/);
  assert.match(settingsTab, /输入预算比例/);
  assert.match(settingsTab, /输出预算比例/);
  assert.match(settingsTab, /setLimits\(10, 100, 1\)/);
  assert.doesNotMatch(settingsTab, /selectEl\.empty\(\)/);
  assert.doesNotMatch(settingsSchema, /contextEntries/);
});

test('production request estimates input, refuses silent evidence loss and sends the output cap', () => {
  assert.match(pipelineAdapter, /estimateInputTokens\(/);
  assert.match(pipelineAdapter, /超过输入预算/);
  assert.match(pipelineAdapter, /未自动删除证据/);
  assert.match(pipelineAdapter, /max_tokens: effectiveMaxTokens/);
  assert.match(pipelineAdapter, /自行决定实际输出长度/);
  assert.match(pipelineAdapter, /imageInputSupported === false/);
  assert.match(pipelineAdapter, /你没有看到这些画面/);
  assert.match(pipelineAdapter, /unavailableImageCount \+= 1/);
  assert.match(pipelineAdapter, /截图文件未能读取并发送/);
  assert.match(pipelineAdapter, /finalEstimate\.estimatedTotalTokens/);
  assert.match(main, /task: 'tidy', settings: this\.settings/);
  assert.match(main, /整理请求输入估算/);
  assert.match(main, /max_tokens: requestConfig\.maxTokens/);
});

test('generation Job persists selected model, budget settings, estimate method and server usage', () => {
  for (const field of [
    'model: generated.requestParams?.model',
    'outputBudgetTokens: generated.requestParams?.outputBudgetTokens',
    'preferredOutputTokens: generated.requestParams?.preferredOutputTokens',
    'inputBudgetTokens: generated.requestParams?.inputBudgetTokens',
    'inputBudgetPercent: generated.requestParams?.inputBudgetPercent',
    'outputBudgetPercent: generated.requestParams?.outputBudgetPercent',
    'estimatedInputTokens: generated.requestParams?.estimatedInputTokens',
    'inputEstimateMethod: generated.requestParams?.inputEstimateMethod',
    'actualUsage: generated.requestParams?.actualUsage',
    'omittedImageCount: generated.requestParams?.omittedImageCount',
    'unavailableImageCount: generated.requestParams?.unavailableImageCount',
    'imageInputSupported: generated.requestParams?.imageInputSupported',
    'modelCatalogFetchedAt: generated.requestParams?.modelCatalogFetchedAt',
    'modelContextWindow: generated.requestParams?.modelContextWindow',
    'modelBudgetSource: generated.requestParams?.modelBudgetSource',
    'providerOutputLimit: generated.requestParams?.providerOutputLimit',
    'providerInputModalities: generated.requestParams?.providerInputModalities',
  ]) assert.ok(coordinator.includes(field), `missing Job field: ${field}`);
});

test('connectivity probes keep their small cap even when official model metadata is cached', () => {
  assert.match(requestConfig, /task === 'ping' \? profile\.maxTokens/);
  assert.match(requestConfig, /outputBudgetTokens: maxTokens/);
});
