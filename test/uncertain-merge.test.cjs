'use strict';

/**
 * Verify topic-based review-claim merging and limit-based summarization.
 * The regression fixture is based on a real CET note with 39 review blocks in
 * roughly 30,000 characters, where repeated callouts interrupted revision.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mergeUncertainClaims } = require('../note/uncertain-merge');

test('上限内原样返回，顺序不变', () => {
  const claims = [{ claim: 'A' }, { claim: 'B' }, { claim: 'C' }];
  assert.deepEqual(mergeUncertainClaims(claims).map((c) => c.claim), ['A', 'B', 'C']);
});

test('超过上限时同主题合并并标注数量', () => {
  const claims = Array.from({ length: 20 }, (_, i) => ({ claim: `字幕这句存疑 ${i}` }));
  const out = mergeUncertainClaims(claims, { max: 12 });
  assert.equal(out.length, 1, '同一主题应合并成一条');
  assert.match(out[0].claim, /同类共 20 处/);
});

test('主题数超过上限时压成一条汇总，不逐条铺开', () => {
  const claims = Array.from({ length: 30 }, (_, i) => ({ claim: `第${i}类问题 - 内容 ${i}` }));
  const out = mergeUncertainClaims(claims, { max: 12 });
  assert.ok(out.length <= 13, '最多保留上限 + 一条汇总');
  assert.match(out[out.length - 1].claim, /另有 \d+ 处/);
});

test('合并后保留影响与核对信息', () => {
  const claims = Array.from({ length: 15 }, () => ({ claim: '字幕存疑', impact: '影响理解', verificationHint: '回看 1:00' }));
  const out = mergeUncertainClaims(claims);
  assert.equal(out[0].impact, '影响理解');
  assert.equal(out[0].verificationHint, '回看 1:00');
});
