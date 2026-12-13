'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PipelineCoordinator } = require('../application/pipeline-coordinator');

test('noteSpendCny prices adapter camelCase usage instead of reporting zero', async () => {
  const fake = {
    jobStore: {
      all: async () => [{
        targetPath: 'Video Notes/模电/第1课.md',
        model: 'deepseek-flash',
        actualUsage: {
          promptTokens: 1_000_000,
          completionTokens: 1_000_000,
          promptCacheHitTokens: 0,
          promptCacheMissTokens: 1_000_000,
        },
      }],
    },
  };
  const spend = await PipelineCoordinator.prototype.noteSpendCny.call(fake, 'Video Notes/模电/第1课.md');
  // 1M miss prompt + 1M output at the higher CNY rate, rounded to a loose bound.
  assert.ok(spend > 4, `expected nonzero spend, got ${spend}`);
  assert.equal(await PipelineCoordinator.prototype.noteSpendCny.call(fake, 'other.md'), 0);
});
