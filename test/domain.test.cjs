'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { MediaTimeline, mergeRange, coveragePercent, totalMs } = require('../domain/media-timeline');
const { evaluateCompletion, toFrontmatterFields, localDateString, reviewDueFrom } = require('../domain/completion-policy');

const WATCH_STATUS = require('../contracts').WATCH_STATUS;
const NOTE_STATUS = require('../contracts').NOTE_STATUS;
const LEARNING_STATUS = require('../contracts').LEARNING_STATUS;

test('区间合并取并集，重叠部分不重复计算', () => {
  let ranges = [];
  ranges = mergeRange(ranges, 0, 10000);
  ranges = mergeRange(ranges, 5000, 15000);
  assert.deepEqual(ranges, [{ startMs: 0, endMs: 15000 }]);
  assert.equal(totalMs(ranges), 15000);
});

test('分离区间不合并', () => {
  let ranges = [];
  ranges = mergeRange(ranges, 0, 5000);
  ranges = mergeRange(ranges, 10000, 15000);
  assert.deepEqual(ranges, [{ startMs: 0, endMs: 5000 }, { startMs: 10000, endMs: 15000 }]);
  assert.equal(totalMs(ranges), 10000);
});

test('覆盖率是并集比例，不是首尾差——拖进度条不能刷覆盖率', () => {
  const ranges = [{ startMs: 0, endMs: 600000 }, { startMs: 2400000, endMs: 3000000 }];
  const duration = 3600000;
  // The first-to-last span is 3,000,000 / 3,600,000 = 83%, while the union covers only 1,200,000 / 3,600,000 = 33%.
  assert.equal(coveragePercent(ranges, duration), 33.33);
});

test('durationMs 为 0 时覆盖率为 0，不产生 NaN 或 Infinity', () => {
  assert.equal(coveragePercent([{ startMs: 0, endMs: 1000 }], 0), 0);
  assert.equal(coveragePercent([], 1000), 0);
});

test('正常推进累积观看时间', () => {
  const t = new MediaTimeline({ durationMs: 60000 });
  t.setFingerprint('a');
  t.push({ tMs: 0, playing: true, wallClockMs: 0 });
  t.push({ tMs: 1000, playing: true, wallClockMs: 1000 });
  t.push({ tMs: 2000, playing: true, wallClockMs: 2000 });
  assert.equal(totalMs(t.watched), 2000);
});

test('跳播不记录跨越的那一段', () => {
  const t = new MediaTimeline({ durationMs: 3600000 });
  t.setFingerprint('a');
  t.push({ tMs: 0, playing: true, wallClockMs: 0 });
  t.push({ tMs: 1000, playing: true, wallClockMs: 1000 });
  // A seek from 1 second to 40 minutes.
  const result = t.push({ tMs: 2400000, playing: true, wallClockMs: 2000 });
  assert.equal(result.seeked, true);
  assert.equal(totalMs(t.watched), 1000);
});

test('seeking 标记本身即切断，不累积', () => {
  const t = new MediaTimeline({ durationMs: 60000 });
  t.setFingerprint('a');
  t.push({ tMs: 0, playing: true, wallClockMs: 0 });
  const r = t.push({ tMs: 500, playing: true, seeking: true, wallClockMs: 500 });
  assert.equal(r.seeked, true);
  assert.equal(totalMs(t.watched), 0);
});

test('暂停不累积观看时间', () => {
  const t = new MediaTimeline({ durationMs: 60000 });
  t.setFingerprint('a');
  t.push({ tMs: 0, playing: true, wallClockMs: 0 });
  t.push({ tMs: 1000, playing: false, wallClockMs: 1000 });
  t.push({ tMs: 1000, playing: false, wallClockMs: 2000 });
  assert.equal(totalMs(t.watched), 0);
});

test('切换媒体指纹清空已观看区间', () => {
  const t = new MediaTimeline({ durationMs: 60000 });
  t.setFingerprint('part-1');
  t.push({ tMs: 0, playing: true, wallClockMs: 0 });
  t.push({ tMs: 30000, playing: true, wallClockMs: 30000 });
  assert.ok(totalMs(t.watched) > 0);
  assert.equal(t.setFingerprint('part-2'), true);
  assert.equal(totalMs(t.watched), 0);
});

test('自然结束与跳播结束可区分', () => {
  const natural = new MediaTimeline({ durationMs: 60000 });
  natural.setFingerprint('a');
  natural.push({ tMs: 59000, playing: true, wallClockMs: 0 });
  natural.push({ tMs: 60000, playing: true, ended: true, wallClockMs: 1000 });
  assert.equal(natural.snapshot().naturallyEnded, true);

  const dragged = new MediaTimeline({ durationMs: 3600000 });
  dragged.setFingerprint('a');
  dragged.push({ tMs: 0, playing: true, wallClockMs: 0 });
  dragged.push({ tMs: 3599000, playing: true, seeking: true, wallClockMs: 500 });
  dragged.push({ tMs: 3600000, playing: true, ended: true, wallClockMs: 1000 });
  assert.equal(dragged.snapshot().naturallyEnded, false);
});

test('快照可恢复，恢复后继续累积', () => {
  const a = new MediaTimeline({ durationMs: 60000 });
  a.setFingerprint('x');
  a.push({ tMs: 0, playing: true, wallClockMs: 0 });
  a.push({ tMs: 5000, playing: true, wallClockMs: 5000 });

  const b = new MediaTimeline();
  b.restore(a.snapshot());
  assert.equal(totalMs(b.watched), 5000);
  assert.equal(b.durationMs, 60000);
});

test('损坏的区间在恢复时被过滤，不抛错', () => {
  const t = new MediaTimeline();
  t.restore({ durationMs: 1000, watched: [{ startMs: 0, endMs: 500 }, { startMs: 'x' }, null] });
  assert.deepEqual(t.watched, [{ startMs: 0, endMs: 500 }]);
});

test('完成策略：覆盖率达标但非自然结束只算主要内容已观看', () => {
  const r = evaluateCompletion({
    durationMs: 3600000,
    watchedRanges: [{ startMs: 0, endMs: 3500000 }],
    naturallyEnded: false,
    pendingJobs: 0,
    failedJobs: 0,
    totalJobs: 10,
  });
  assert.equal(r.watchStatus, WATCH_STATUS.MAIN_CONTENT);
  assert.equal(r.courseCompleted, false);
});

test('完成策略：覆盖率不足即使自然结束也不算完成', () => {
  const r = evaluateCompletion({
    durationMs: 3600000,
    watchedRanges: [{ startMs: 0, endMs: 1800000 }],
    naturallyEnded: true,
    pendingJobs: 0,
    failedJobs: 0,
    totalJobs: 5,
  });
  assert.equal(r.watchStatus, WATCH_STATUS.PARTIAL);
  assert.equal(r.courseCompleted, false);
});

test('完成策略：有待处理任务时笔记未完成', () => {
  const r = evaluateCompletion({
    durationMs: 1000,
    watchedRanges: [{ startMs: 0, endMs: 1000 }],
    naturallyEnded: true,
    pendingJobs: 2,
    failedJobs: 0,
    totalJobs: 10,
  });
  assert.equal(r.noteStatus, NOTE_STATUS.PENDING);
  assert.equal(r.courseCompleted, false);
});

test('完成策略：有失败任务时笔记状态为 failed，不标完成', () => {
  const r = evaluateCompletion({
    durationMs: 1000,
    watchedRanges: [{ startMs: 0, endMs: 1000 }],
    naturallyEnded: true,
    pendingJobs: 0,
    failedJobs: 1,
    totalJobs: 10,
  });
  assert.equal(r.noteStatus, NOTE_STATUS.FAILED);
  assert.equal(r.courseCompleted, false);
});

test('完成策略：全部满足才完成，且学习状态仍为未复习', () => {
  const r = evaluateCompletion({
    durationMs: 1000,
    watchedRanges: [{ startMs: 0, endMs: 1000 }],
    naturallyEnded: true,
    pendingJobs: 0,
    failedJobs: 0,
    totalJobs: 10,
    reviewed: false,
  });
  assert.equal(r.courseCompleted, true);
  assert.equal(r.learningStatus, LEARNING_STATUS.NOT_REVIEWED);
});

test('frontmatter 写真实覆盖率，不写 progress:100', () => {
  const r = evaluateCompletion({
    durationMs: 3600000,
    watchedRanges: [{ startMs: 0, endMs: 3240000 }],
    naturallyEnded: true,
    pendingJobs: 0,
    failedJobs: 0,
    totalJobs: 80,
  });
  const fm = toFrontmatterFields(r);
  assert.equal(fm.watch_coverage, 90);
  assert.equal(fm.course_status, 'completed');
  assert.equal(fm.notes_status, NOTE_STATUS.COMPLETE);
  assert.equal(fm.learning_status, LEARNING_STATUS.NOT_REVIEWED);
  assert.equal(Object.hasOwn(fm, 'progress'), false);
});


test('ended 帧 playing=false 时仍计入最后一段连续播放，跳播结尾不计入', () => {
  const normal = new MediaTimeline({ durationMs: 10_000 });
  normal.setFingerprint('course:normal');
  normal.push({ tMs: 0, playing: true, wallClockMs: 0 });
  normal.push({ tMs: 8_400, playing: true, wallClockMs: 8_400 });
  const ended = normal.push({ tMs: 10_000, playing: false, ended: true, wallClockMs: 10_000 });
  assert.equal(ended.ended, true);
  assert.equal(normal.coverage(), 100);
  assert.equal(normal.snapshot().naturallyEnded, true);

  const sought = new MediaTimeline({ durationMs: 10_000 });
  sought.setFingerprint('course:sought');
  sought.push({ tMs: 0, playing: true, wallClockMs: 0 });
  sought.push({ tMs: 8_000, playing: true, wallClockMs: 8_000 });
  sought.push({ tMs: 9_900, playing: false, seeking: true, wallClockMs: 8_100 });
  sought.push({ tMs: 10_000, playing: false, ended: true, wallClockMs: 8_200 });
  assert.equal(sought.snapshot().naturallyEnded, false);
  assert.equal(sought.coverage(), 80);
});

test('MediaTimeline 记录首个播放采样时间，并在换媒体时重置且可恢复', () => {
  const timeline = new MediaTimeline();
  assert.equal(timeline.snapshot().startedWallClockMs, null);
  timeline.setFingerprint('course:first');
  timeline.durationMs = 60_000;
  timeline.push({ tMs: 0, playing: true, wallClockMs: 1_000 });
  timeline.push({ tMs: 1_000, playing: true, wallClockMs: 2_000 });
  assert.equal(timeline.snapshot().startedWallClockMs, 1_000);

  const restored = new MediaTimeline();
  restored.restore(timeline.snapshot());
  assert.equal(restored.snapshot().startedWallClockMs, 1_000);

  restored.setFingerprint('course:second');
  assert.equal(restored.snapshot().startedWallClockMs, null);
});

test('reviewDueFrom 使用本地日历日且处理无效时间', () => {
  const start = new Date(2026, 11, 31, 23, 30).getTime();
  assert.equal(localDateString(start), '2026-12-31');
  assert.equal(reviewDueFrom(start, 1), '2027-01-01');
  assert.equal(reviewDueFrom(start, 3), '2027-01-03');
  assert.match(localDateString(Number.NaN), /^\d{4}-\d{2}-\d{2}$/);
});
