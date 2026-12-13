'use strict';

/**
 * Numeric safeguards: years and counts in the body must appear in the evidence; otherwise add an **inline body marker** and append a verification item.
 * Why not append a note only at the end: a GPT review pointed out that marking an unsupported claim without correcting it is largely formalistic,
 * because readers may still interpret the original definitive statement as fact.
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
