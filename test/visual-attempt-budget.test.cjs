'use strict';

/**
 * Tests for the visual-attempt limit.
 *
 * Enforce stopping when the budget is exhausted: the limit must be hard, not a soft suggestion to "try once more".
 * Also enforce that attempts consume quota only when they actually run; otherwise users may find the budget exhausted after configuring their credentials without making a real attempt.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  VisualAttemptBudget,
  ATTEMPT_OUTCOME,
  DEFAULT_MAX_ATTEMPTS,
  buildTextFallbackNote,
} = require('../domain/visual-attempt-budget');

test('默认上限是有限的', () => {
  assert.ok(Number.isInteger(DEFAULT_MAX_ATTEMPTS));
  assert.ok(DEFAULT_MAX_ATTEMPTS >= 1 && DEFAULT_MAX_ATTEMPTS <= 10);
});

test('新知识点允许尝试，剩余次数等于上限', () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 3 });
  const status = budget.canAttempt('topic:opamp');
  assert.equal(status.allowed, true);
  assert.equal(status.remaining, 3);
  assert.equal(status.exhausted, false);
});

test('超过上限后不再允许，并标记 exhausted', () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 2 });
  budget.record('t', { outcome: ATTEMPT_OUTCOME.TRIED, reason: 'no-result' });
  budget.record('t', { outcome: ATTEMPT_OUTCOME.TRIED, reason: 'no-result' });
  const status = budget.canAttempt('t');
  assert.equal(status.allowed, false);
  assert.equal(status.exhausted, true);
  assert.equal(status.remaining, 0);
  assert.equal(budget.shouldFallbackToText('t'), true);
});

test('成功之后不再尝试，但原因不是"配额用尽"', () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 3 });
  budget.record('t', { outcome: ATTEMPT_OUTCOME.TRIED });
  budget.record('t', { outcome: ATTEMPT_OUTCOME.SUCCEEDED });
  const status = budget.canAttempt('t');
  assert.equal(status.allowed, false);
  assert.equal(status.reason, 'already-succeeded', '已成功与配额耗尽必须能区分');
  assert.equal(status.exhausted, false);
  assert.equal(budget.shouldFallbackToText('t'), false, '已成功不该转为文字讲解');
});

test('未尝试（SKIPPED）不消耗配额', () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 2 });
  for (let i = 0; i < 10; i += 1) {
    budget.record('t', { outcome: ATTEMPT_OUTCOME.SKIPPED, reason: '未配置密钥' });
  }
  const status = budget.canAttempt('t');
  assert.equal(status.allowed, true, '没真试过就不该扣配额');
  assert.equal(status.remaining, 2);
});

test('配额按知识点独立计算，互不影响', () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 1 });
  budget.record('a', { outcome: ATTEMPT_OUTCOME.TRIED });
  assert.equal(budget.canAttempt('a').allowed, false);
  assert.equal(budget.canAttempt('b').allowed, true, '另一个知识点不该被牵连');
});

test('同一知识点跨片段共用配额（不因换片段重置）', () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 2 });
  budget.record('topic:x', { outcome: ATTEMPT_OUTCOME.TRIED });
  // Simulate a second segment requesting the same knowledge point.
  budget.record('topic:x', { outcome: ATTEMPT_OUTCOME.TRIED });
  assert.equal(budget.canAttempt('topic:x').exhausted, true);
});

test('空 topicKey 归到同一兜底桶，不会无限建条目', () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 2 });
  budget.record('', { outcome: ATTEMPT_OUTCOME.TRIED });
  budget.record(null, { outcome: ATTEMPT_OUTCOME.TRIED });
  assert.equal(budget.topics.size, 1);
  assert.equal(budget.canAttempt('').exhausted, true);
});

test('知识点数有上限，超出时淘汰最早的（防无界增长）', () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 3, maxTopics: 3 });
  for (const key of ['a', 'b', 'c', 'd']) budget.record(key, { outcome: ATTEMPT_OUTCOME.TRIED });
  assert.equal(budget.topics.size, 3);
  assert.equal(budget.topics.has('a'), false, '最早的应被淘汰');
  assert.equal(budget.topics.has('d'), true);
});

test('快照能说明每个知识点试了几次、是否放弃', () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 1 });
  budget.record('done', { outcome: ATTEMPT_OUTCOME.SUCCEEDED });
  budget.record('failed', { outcome: ATTEMPT_OUTCOME.TRIED, reason: '全部候选许可未知' });
  const snap = budget.snapshot();
  assert.equal(snap.maxAttempts, 1);
  const done = snap.topics.find((t) => t.topicKey === 'done');
  const failed = snap.topics.find((t) => t.topicKey === 'failed');
  assert.equal(done.succeeded, true);
  assert.equal(done.exhausted, false);
  assert.equal(failed.exhausted, true);
  assert.match(failed.lastReason, /许可未知/);
});

test('clear 释放全部计数', () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 1 });
  budget.record('t', { outcome: ATTEMPT_OUTCOME.TRIED });
  budget.clear();
  assert.equal(budget.canAttempt('t').allowed, true);
});

test('非法 maxAttempts 回落到默认值，不变成 0 或 NaN', () => {
  for (const bad of [0, -1, NaN, 'abc', null]) {
    const budget = new VisualAttemptBudget({ maxAttempts: bad });
    assert.equal(budget.maxAttempts, DEFAULT_MAX_ATTEMPTS, `${bad} 应回落`);
    assert.equal(budget.canAttempt('t').allowed, true);
  }
});

/* ---------------- Fall back to a text explanation ---------------- */

test('转文字讲解时说明"本来要图、为什么没有、怎么读"', () => {
  const note = buildTextFallbackNote({ topic: '电磁波极化示意图', reason: '候选图许可未知', attempts: 3 });
  assert.match(note, /电磁波极化示意图/, '要点名是什么示意');
  assert.match(note, /已尝试 3 次/, '要说清试过');
  assert.match(note, /许可未知/, '要给出原因');
  assert.match(note, /文字说明/, '要告诉读者现在是以文字代图');
  assert.equal(note.includes('![['), false, '不得留假图片引用');
});

test('没有 topic 时也给可读文案，不抛错', () => {
  const note = buildTextFallbackNote({});
  assert.ok(note.length > 0);
  assert.match(note, /此处示意/);
});

test('没有尝试次数时不编造"已尝试 N 次"', () => {
  const note = buildTextFallbackNote({ topic: 'x', attempts: 0 });
  assert.equal(note.includes('已尝试 0 次'), false, '不能写"已尝试 0 次"这种怪话');
  assert.match(note, /未能取得/);
});
