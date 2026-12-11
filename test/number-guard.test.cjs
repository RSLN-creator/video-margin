'use strict';

/**
 * 数字兜底：正文里的年份/计数必须在证据里出现过，否则降级为待核实。
 * 真实缺陷：同一段字幕上，模型把"四个场次×三套"算成"两年×三套=6 道"。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { findNumbers, evidenceHas, annotateUnsupportedNumbers } = require('../domain/number-guard');

test('只挑有单位的计数与年份，不碰裸数字与公式', () => {
  const md = '两年共 6 道题，2024 年考过；公式 $R=2U/I$ 和代码 `x=3` 不算。';
  const items = findNumbers(md);
  const raws = items.map((item) => item.raw);
  assert.ok(raws.includes('两年'), '中文计数应被识别');
  assert.ok(raws.includes('6道'), '数字计数应被识别');
  assert.ok(raws.includes('2024'), '年份应被识别');
  assert.ok(!raws.some((raw) => raw === '2U' || raw === '3'), '公式与代码里的数字不参与');
});

test('证据里有才算出处：年份比对四位数，计数比对数字本身', () => {
  const items = findNumbers('两年共 6 道题，2024 年考过');
  const evidence = '2024 年 12 月考的，一次三套';
  const byRaw = Object.fromEntries(items.map((item) => [item.raw, item]));
  assert.equal(evidenceHas(evidence, byRaw['2024']), true);
  assert.equal(evidenceHas(evidence, byRaw['两年']), false);
  assert.equal(evidenceHas(evidence, byRaw['6道']), false);
});

test('没有出处的数字追加为待核实，不改正文', () => {
  const draft = { markdown: '两年共 6 道题。', uncertainClaims: [] };
  const result = annotateUnsupportedNumbers(draft, '2024 年 12 月考过议论文');
  assert.equal(result.draft.markdown, draft.markdown, '正文一个字都不能改');
  assert.ok(result.added >= 2, '两个数字都应被标记');
  assert.ok(result.draft.uncertainClaims.every((row) => Array.isArray(row.evidenceRefs)));
});

test('证据覆盖时不追加任何条目', () => {
  const draft = { markdown: '四个场次，每个三套。', uncertainClaims: [] };
  const result = annotateUnsupportedNumbers(draft, '四个场次 每个三套');
  assert.equal(result.added, 0);
  assert.equal(result.draft.uncertainClaims.length, 0);
});
