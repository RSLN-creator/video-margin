'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { modelCost, speechCost } = require('../pricing');

test('分别计算缓存命中、未命中和输出，不猜测缺失的计量', () => {
  assert.deepEqual(modelCost('deepseek-flash', {
    prompt_cache_hit_tokens: 1e6, prompt_cache_miss_tokens: 1e6, completion_tokens: 1e6,
  }), { hit: [0.003, 0.006], miss: [0.15, 0.30], output: [0.60, 1.20] });
  assert.equal(modelCost('deepseek-v4-pro', { completion_tokens: 12 }).miss, null);
  assert.equal(modelCost('unknown', { completion_tokens: 12 }), null);
});

test('语音价格按毫秒和字符分别估算', () => {
  assert.deepEqual(speechCost('asr', 3600_000), [0.058, 0.116]);
  assert.deepEqual(speechCost('tts', 10_000), [0.225, 0.45]);
  assert.equal(speechCost('asr', null), null);
});
