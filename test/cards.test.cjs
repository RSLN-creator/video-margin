'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  renderCards, validateCards, buildCardsFile, sanitizeCardText, deservesOutputCard, MAX_CARDS_PER_COURSE,
} = require('../note/cards');

const units = [
  {
    kind: 'concept',
    name: '与运算',
    definition: '两者都为 1 时结果为 1',
    conditions: '二值逻辑',
    derivation: '由真值表可得',
    atMs: 120000,
  },
  {
    kind: 'formula',
    name: 'Y = A·B',
    expression: '$Y = A\\cdot B$',
    conditions: '两个输入',
    atMs: 130000,
  },
  {
    kind: 'example',
    name: '交集例题',
    question: '求 A∩B',
    steps: '先画文氏图',
    atMs: 140000,
  },
  {
    kind: 'concept',
    name: '补集',
    definition: '不属于该集合的元素',
    atMs: 150000,
  },
];

test('记忆卡每单元一张，输出卡只在有推导/条件/例题时出', () => {
  const { cards } = renderCards(units, { deck: '数字逻辑' });
  const recall = cards.filter((c) => c.kind === 'recall');
  const output = cards.filter((c) => c.kind === 'output');
  assert.equal(recall.length, 4, '四个单元四张记忆卡');
  // 与运算有推导、公式有条件、例题必出；补集只有定义 → 无输出卡
  assert.equal(output.length, 3);
});

test('只讲某个定义、无条件的单元不出输出卡', () => {
  assert.equal(deservesOutputCard({ kind: 'concept', name: '补集', definition: '不属于' }), false);
  assert.equal(deservesOutputCard({ kind: 'concept', name: '与运算', conditions: '二值' }), true);
  assert.equal(deservesOutputCard({ kind: 'example', name: '例 1' }), true);
});

test('卡片数量由单元决定，不乘固定系数', () => {
  const one = renderCards([{ kind: 'concept', name: '单个概念', definition: 'x' }]);
  assert.equal(one.cards.length, 1, '一个纯定义单元只出一张');

  const two = renderCards([
    { kind: 'concept', name: 'a', definition: 'x' },
    { kind: 'concept', name: 'b', definition: 'y' },
  ]);
  assert.equal(two.cards.length, 2);
});

test('空名称单元被跳过并记录原因', () => {
  const { cards, skipped } = renderCards([{ kind: 'concept', name: '  ' }], {});
  assert.equal(cards.length, 0);
  assert.equal(skipped[0].reason, 'NO_NAME');
});

test('缺答案的单元不生成卡，不生成空背面', () => {
  const { cards, skipped } = renderCards([{ kind: 'concept', name: '无答案概念' }]);
  assert.equal(cards.length, 0);
  assert.equal(skipped[0].reason, 'EMPTY_RECALL_CARD');
});

test('卡片文本中的孤立问号被替换，避免 SR 误判分隔符', () => {
  const cleaned = sanitizeCardText('第一行\n?\n第二行');
  assert.ok(!cleaned.split('\n').some((line) => line.trim() === '?'));
  assert.ok(cleaned.includes('？'));
});

test('卡片文本折叠连续空行——SR 多行卡不允许空行', () => {
  assert.equal(sanitizeCardText('a\n\n\n\nb'), 'a\n\nb');
});

test('生成的文件带 #flashcards 牌组标签，否则 SR 不认', () => {
  const { cards } = renderCards(units, { deck: '数字逻辑' });
  const file = buildCardsFile({ cards, deck: '数字逻辑', courseTitle: '数字逻辑', notePath: 'Video Notes/数字逻辑.md' });
  assert.match(file, /^#flashcards\/数字逻辑/);
  assert.ok(file.includes('[[Video Notes/数字逻辑.md]]'));
});

test('生成后校验：分隔符数 = 卡数，无空答案', () => {
  const { cards } = renderCards(units, { deck: 'x' });
  const file = buildCardsFile({ cards, deck: 'x' });
  const result = validateCards(file, cards.length);
  assert.equal(result.ok, true, result.reasons.join('; '));
  assert.equal(result.detectedCount, cards.length);
});

test('校验能发现卡数不一致', () => {
  const { cards } = renderCards(units, { deck: 'x' });
  const file = buildCardsFile({ cards, deck: 'x' });
  const result = validateCards(file, cards.length + 3);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.includes('不一致')));
});

test('校验能发现缺少牌组标签', () => {
  const result = validateCards('# 没有标签\n\n问题\n?\n答案', 1);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.includes('#flashcards')));
});

test('超过硬上限时截断并标记', () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ kind: 'concept', name: `概念${i}`, definition: 'x' }));
  const result = renderCards(many, {});
  assert.equal(result.truncated, true);
  assert.ok(result.cards.length <= MAX_CARDS_PER_COURSE);
});

test('截断优先保留例题与公式', () => {
  const many = [
    ...Array.from({ length: 60 }, (_, i) => ({ kind: 'concept', name: `概念${i}`, definition: 'x' })),
    { kind: 'example', name: '关键例题', question: 'q', steps: 's' },
  ];
  const result = renderCards(many, {});
  assert.ok(result.cards.some((c) => c.front.includes('关键例题')));
});

test('输出卡的问题要求推导或重做，不是复述定义', () => {
  const { cards } = renderCards([{ kind: 'formula', name: 'f', expression: '$E=mc^2$', conditions: '真空' }]);
  const output = cards.find((c) => c.kind === 'output');
  assert.match(output.front, /推导|解释/);
  assert.ok(output.back.includes('真空'));
});
