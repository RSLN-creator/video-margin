'use strict';

/**
 * 数字兜底：正文里的年份/计数必须在证据里出现过，否则**正文内联标记**并追加待核实。
 * 为什么不是只贴文末标签：GPT 评审指出"只标记不纠错"接近形式主义，
 * 读者仍会把原句的确定性结论当事实。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { findNumbers, evidenceHas, annotateUnsupportedNumbers } = require('../domain/number-guard');

test('只挑有单位的计数与年份，不碰裸数字与公式', () => {
  const md = '两年共 6 道题，2024 年考过；公式 $R=2U/I$ 和代码 `x=3` 不算。';
  const raws = findNumbers(md).map((item) => item.raw);
  assert.ok(raws.includes('两年'));
  assert.ok(raws.includes('6道'));
  assert.ok(raws.includes('2024'));
  assert.ok(!raws.some((raw) => raw === '2U' || raw === '3'));
});

test('证据里有才算出处：年份比对四位数，计数比对数字本身', () => {
  const items = findNumbers('两年共 6 道题，2024 年考过');
  const evidence = '2024 年 12 月考的，一次三套';
  const byRaw = Object.fromEntries(items.map((item) => [item.raw, item]));
  assert.equal(evidenceHas(evidence, byRaw['2024']), true);
  assert.equal(evidenceHas(evidence, byRaw['两年']), false);
  assert.equal(evidenceHas(evidence, byRaw['6道']), false);
});

test('没有出处时正文加内联标记，同时追加待核实', () => {
  const draft = { markdown: '两年共 6 道题。', uncertainClaims: [] };
  const result = annotateUnsupportedNumbers(draft, '2024 年 12 月考过议论文');
  assert.match(result.draft.markdown, /两年〔未核实〕/, '中文计数要就地标记');
  assert.match(result.draft.markdown, /6 道〔未核实〕/, '数字与单位之间有空格也要标到');
  assert.ok(result.added >= 2);
  assert.ok(result.draft.uncertainClaims.every((row) => Array.isArray(row.evidenceRefs)));
});

test('证据覆盖时不标记、不追加', () => {
  const draft = { markdown: '四个场次，每个三套。', uncertainClaims: [] };
  const before = draft.markdown;
  const result = annotateUnsupportedNumbers(draft, '四个场次 每个三套');
  assert.equal(result.added, 0);
  assert.equal(result.draft.markdown, before);
  assert.equal(result.draft.uncertainClaims.length, 0);
});
