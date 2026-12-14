'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  RECORD_INTERVAL_PRESETS, normalizeRecordInterval, nextRecordInterval,
  shortStatusLabel, statusClickable, preflightView, failureView, manualActionForStatus,
} = require('../ui/course-flow-model');

test('record interval uses one preset domain everywhere and migrates legacy values', () => {
  assert.deepEqual([...RECORD_INTERVAL_PRESETS], [15, 30, 45, 60, 90, 120]);
  assert.equal(normalizeRecordInterval(undefined), 45);
  assert.equal(normalizeRecordInterval(50), 45);
  assert.equal(normalizeRecordInterval(83), 90);
  assert.equal(normalizeRecordInterval(300), 120);
  assert.equal(nextRecordInterval(120), 15);
  assert.equal(nextRecordInterval(45), 60);
});

test('short status vocabulary stays terse and only meaningful states are clickable', () => {
  assert.equal(shortStatusLabel({ phase: 'preparing' }), '准备中');
  assert.equal(shortStatusLabel({ phase: 'following' }), '跟随中');
  assert.equal(shortStatusLabel({ phase: 'following', budgetDegraded: true }), '仅存证');
  assert.equal(shortStatusLabel({ phase: 'error' }), '整理未完成');
  assert.equal(shortStatusLabel({ phase: 'pending_confirm' }), '待确认');
  assert.equal(shortStatusLabel({ phase: 'pending_update' }), '待更新');
  assert.equal(shortStatusLabel({ phase: 'finalized' }), '已保存');
  assert.equal(statusClickable({ phase: 'following' }), false);
  assert.equal(statusClickable({ phase: 'following', budgetDegraded: true }), true);
  assert.equal(statusClickable({ phase: 'error' }), true);
});

test('preflight card shows split estimates, default cap, and one confirm action', () => {
  const view = preflightView({ estimate: { currency: 'CNY', low: 0.5, high: 0.9, outline: { low: 0.05, high: 0.08 }, checkpoint: { low: 0.2, high: 0.3 }, finalize: { low: 0.25, high: 0.52 } } });
  assert.equal(view.title, '预计本课 ¥0.50–¥0.90');
  assert.equal(view.capText, '默认本课上限 ¥0.90');
  assert.deepEqual(view.lines.map((line) => line.label), ['建图', '随堂记录', '最终成稿']);
  assert.equal(view.primaryAction, '开始跟随');
  assert.match(view.note, /只有点“开始跟随”后才会调用模型/);
});

test('failure cards give one plain cause and one main action without internal terms', () => {
  const budget = failureView({ stage: 'finalize', reason: 'budget' });
  assert.equal(budget.title, '已达本课预算上限');
  assert.equal(budget.primaryAction, '调整预算');
  assert.equal(budget.target, 'ai-budget');
  const failedPoints = failureView({ stage: 'finalize', reason: 'points-failed', failed: [{ pointId: 'kp-1', reason: 'timeout' }, { pointId: 'kp-2', reason: 'timeout' }] });
  assert.equal(failedPoints.title, '2 个知识点未完成');
  assert.equal(failedPoints.primaryAction, '继续整理');
  assert.doesNotMatch(JSON.stringify(failedPoints), /队|阻塞|job|task/i);
});

test('manual icon names and confirmations follow the engine state', () => {
  assert.equal(manualActionForStatus({ phase: 'following' }).label, '现在成稿');
  assert.match(manualActionForStatus({ phase: 'following' }).confirm, /结束跟随/);
  assert.equal(manualActionForStatus({ phase: 'finalizing' }).label, '取消整理');
  assert.equal(manualActionForStatus({ phase: 'pending_update' }).label, '更新成稿…');
  assert.equal(manualActionForStatus({ phase: 'finalized' }).label, '重新整理…');
  assert.match(manualActionForStatus({ phase: 'finalized', hasUserBlocks: true }).confirm, /先询问如何保留/);
});
