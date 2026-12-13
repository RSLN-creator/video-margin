'use strict';

/**
 * Course-coverage deduplication: positive and negative cases.
 *
 * This is an easy place to make mistakes: overly broad deduplication loses content; overly narrow deduplication writes duplicates.
 * Verify every positive case (must deduplicate) and negative case (must not deduplicate).
 *
 * Thresholds are based on measurements: overlap across repeated runs at the same logical position was 95.75%–100%; see `docs/p2-replay-measurement.md`.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  overlapRatio, isAdjacent, findCovering, appendCoverage, coveredRanges, DEFAULT_THRESHOLD,
  uncoveredMs, uncoveredRanges, MAX_UNCOVERED_MS, IN_FLIGHT_JOB_STATUSES, findInFlightCovering,
} = require('../domain/coverage-index');

const MEDIA = { sourceKey: 'bilibili:BV1Jc6TYoEzQ#p3' };
const NOTE = 'Video Notes/电磁场 P3.md';

const seg = (startMs, endMs, over = {}) => ({
  media: over.media ?? MEDIA,
  targetPath: over.targetPath ?? NOTE,
  range: { startMs, endMs },
});

const rec = (startMs, endMs, over = {}) => ({
  key: `${(over.media ?? MEDIA).sourceKey}::${over.targetPath ?? NOTE}`,
  startMs,
  endMs,
  jobId: over.jobId ?? `job-${startMs}-${endMs}`,
  committedAtMs: over.committedAtMs ?? 0,
});

test('重叠率用 min(duration) 归一，短段落在长段内即为 1', () => {
  assert.equal(overlapRatio({ startMs: 0, endMs: 30000 }, { startMs: 0, endMs: 30000 }), 1);
  // Full containment: the shorter segment is covered by the longer one.
  assert.equal(overlapRatio({ startMs: 10000, endMs: 20000 }, { startMs: 0, endMs: 30000 }), 1);
  // Adjacent intervals do not overlap.
  assert.equal(overlapRatio({ startMs: 0, endMs: 30000 }, { startMs: 30000, endMs: 60000 }), 0);
  // Fifty-percent overlap.
  assert.equal(overlapRatio({ startMs: 0, endMs: 30000 }, { startMs: 15000, endMs: 45000 }), 0.5);
});

test('重叠率对非法输入返回 0，不抛错', () => {
  assert.equal(overlapRatio(null, { startMs: 0, endMs: 1 }), 0);
  assert.equal(overlapRatio({ startMs: NaN, endMs: 1 }, { startMs: 0, endMs: 1 }), 0);
  assert.equal(overlapRatio({ startMs: 5, endMs: 5 }, { startMs: 0, endMs: 1 }), 0, '零长度不算重叠');
});

test('相邻段判定：间隔 1s 内算连续', () => {
  assert.equal(isAdjacent({ startMs: 0, endMs: 30000 }, { startMs: 30000, endMs: 60000 }), true);
  assert.equal(isAdjacent({ startMs: 0, endMs: 30000 }, { startMs: 30500, endMs: 60000 }), true);
  assert.equal(isAdjacent({ startMs: 0, endMs: 30000 }, { startMs: 60000, endMs: 90000 }), false);
});

test('正样本：同一段重播（抖动 ±2s）必须判为已覆盖', () => {
  // Measured P95 jitter was 2,299 ms; use a worst-case fixture here.
  const records = [rec(300000, 330000)];
  for (const drift of [-2000, -1000, 0, 500, 1000, 2000]) {
    const d = findCovering({ segment: seg(300000 + drift, 330000 + drift), records });
    assert.equal(d.status, 'covered', `抖动 ${drift}ms 应判已覆盖，实得 ${d.status} (${d.ratio})`);
  }
});

test('正样本：完全包含的短段也必须判为已覆盖', () => {
  const records = [rec(300000, 360000)];
  const d = findCovering({ segment: seg(310000, 340000), records });
  assert.equal(d.status, 'covered');
  assert.equal(d.ratio, 1);
});

test('反样本：相邻但不重叠的两段不能判重', () => {
  const records = [rec(300000, 330000)];
  const d = findCovering({ segment: seg(330000, 360000), records });
  assert.equal(d.status, 'new', '相邻段是连续播放的正常切分，不是重复');
});

test('反样本：不同分P不能判重', () => {
  const records = [rec(300000, 330000)];
  const d = findCovering({
    segment: seg(300000, 330000, { media: { sourceKey: 'bilibili:BV1Jc6TYoEzQ#p5' } }),
    records,
  });
  assert.equal(d.status, 'new');
});

test('反样本：不同目标笔记不能判重', () => {
  const records = [rec(300000, 330000)];
  const d = findCovering({
    segment: seg(300000, 330000, { targetPath: 'Video Notes/另一门课.md' }),
    records,
  });
  assert.equal(d.status, 'new');
});

test('反样本：不同视频（不同 bvid）不能判重', () => {
  const records = [rec(300000, 330000)];
  const d = findCovering({
    segment: seg(300000, 330000, { media: { sourceKey: 'bilibili:BV1mL4y1H7oc#p3' } }),
    records,
  });
  assert.equal(d.status, 'new');
});

test('未覆盖区间按覆盖记录并集合并，返回精确连续时间片', () => {
  const range = { startMs: 0, endMs: 100000 };
  const records = [
    rec(20000, 40000),
    rec(35000, 60000),
    rec(70000, 80000),
    rec(100000, 120000),
    rec(-10000, 5000),
  ];
  assert.deepEqual(uncoveredRanges(range, records), [
    { startMs: 5000, endMs: 20000 },
    { startMs: 60000, endMs: 70000 },
    { startMs: 80000, endMs: 100000 },
  ]);
  assert.equal(uncoveredMs(range, records), 45000);
});

test('多条已提交时间片的并集完整覆盖目标区间时判 covered', () => {
  const records = [rec(0, 30000), rec(30000, 60000)];
  const decision = findCovering({ segment: seg(10000, 50000), records });
  assert.equal(decision.status, 'covered');
  assert.equal(decision.uncoveredMs, 0);
  assert.deepEqual(decision.uncoveredRanges, []);

  const exactPartition = findCovering({ segment: seg(0, 60000), records });
  assert.equal(exactPartition.status, 'covered',
    '两条首尾相接的记录共同覆盖整段时，不得被当作新片段');
  assert.deepEqual(exactPartition.uncoveredRanges, []);
});

test('非法或零长度区间不产生增量时间片', () => {
  assert.deepEqual(uncoveredRanges(null, [rec(0, 100)]), []);
  assert.deepEqual(uncoveredRanges({ startMs: 10, endMs: 10 }, [rec(0, 20)]), []);
  assert.deepEqual(uncoveredRanges({ startMs: 20, endMs: 10 }, []), []);
});

test('部分重叠判 partial，保留新增内容而不是丢弃', () => {
  const records = [rec(300000, 330000)];
  // Only half overlaps.
  const d = findCovering({ segment: seg(315000, 345000), records });
  assert.equal(d.status, 'partial');
  assert.ok(d.ratio > 0 && d.ratio < DEFAULT_THRESHOLD);
});

test('缺 media 或 targetPath 时不判重，宁可重复也不误判', () => {
  const records = [rec(300000, 330000)];
  const a = findCovering({ segment: { media: {}, targetPath: NOTE, range: { startMs: 300000, endMs: 330000 } }, records });
  assert.equal(a.status, 'new');
  const b = findCovering({ segment: { media: MEDIA, targetPath: '', range: { startMs: 300000, endMs: 330000 } }, records });
  assert.equal(b.status, 'new');
});

test('没有记录时一律 new', () => {
  const d = findCovering({ segment: seg(0, 30000), records: [] });
  assert.equal(d.status, 'new');
});

test('appendCoverage 同一 jobId 幂等', () => {
  const base = [{ ...rec(0, 30000, { jobId: 'j1' }) }];
  const next = appendCoverage(base, {
    media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 }, jobId: 'j1',
  });
  assert.equal(next.length, 1, '同一任务重复提交不得产生第二条记录');
});

test('appendCoverage 写入原始毫秒，不做任何取整或改写', () => {
  const next = appendCoverage([], {
    media: MEDIA, targetPath: NOTE, range: { startMs: 301927, endMs: 332298 }, jobId: 'j2', committedAtMs: 123,
  });
  assert.equal(next[0].startMs, 301927);
  assert.equal(next[0].endMs, 332298);
  assert.equal(next[0].committedAtMs, 123);
});

test('appendCoverage 拒绝非法区间', () => {
  assert.throws(() => appendCoverage([], { media: MEDIA, targetPath: NOTE, range: { startMs: 5, endMs: 5 }, jobId: 'x' }), /非法/);
  assert.throws(() => appendCoverage([], { media: MEDIA, targetPath: NOTE, range: { startMs: NaN, endMs: 5 }, jobId: 'x' }), /非法/);
});

test('覆盖记录按起点排序，覆盖多个已提交段后仍能正确判重', () => {
  let records = [];
  for (const [s, e] of [[0, 30000], [30000, 60000], [60000, 90000]]) {
    records = appendCoverage(records, { media: MEDIA, targetPath: NOTE, range: { startMs: s, endMs: e }, jobId: `j-${s}` });
  }
  assert.deepEqual(records.map((r) => r.startMs), [0, 30000, 60000]);
  // Replay the second segment.
  const d = findCovering({ segment: seg(30200, 60700), records });
  assert.equal(d.status, 'covered');
});

test('失败任务不写覆盖：只有 append 调用才算，未提交就查不到', () => {
  const records = [];
  // A segment that was never appended (simulating `BLOCKED`).
  const d = findCovering({ segment: seg(300000, 330000), records });
  assert.equal(d.status, 'new', '未提交的片段不得被视为已覆盖');
});

test('coveredRanges 只返回同课程同笔记的区间', () => {
  let records = appendCoverage([], { media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 }, jobId: 'a' });
  records = appendCoverage(records, {
    media: { sourceKey: 'bilibili:BV1Jc6TYoEzQ#p5' }, targetPath: NOTE,
    range: { startMs: 0, endMs: 30000 }, jobId: 'b',
  });
  const r = coveredRanges(records, { media: MEDIA, targetPath: NOTE });
  assert.equal(r.length, 1);
  assert.equal(r[0].jobId, 'a');
});

/* ------------------------------------------------------------------------ */
/* Normalized-ratio gap: exceeding the overlap threshold does not mean there is no new content */
/* ------------------------------------------------------------------------ */
/*
 * Real-device testing exposed a flaw: overlap is `intersection / min(duration)`, a **ratio**.
 * For a 30-second window, a ratio of 0.90 can classify three seconds of new content as already covered and permanently discard it.
 * The maximum measured replay jitter was 2,382 ms, putting three seconds of new content in the same range as normal jitter.
 * The ratio alone cannot distinguish a small timing fluctuation from three seconds of additional instruction.
 * Therefore, `covered` must also require the amount of uncovered time to be sufficiently small.
 */

test('未覆盖量按并集计算，相接的多条记录不产生假缺口', () => {
  const records = [rec(0, 30000, { jobId: 'a' }), rec(30000, 60000, { jobId: 'b' })];
  assert.equal(uncoveredMs({ startMs: 0, endMs: 60000 }, records), 0, '首尾相接应视为全覆盖');
  assert.equal(uncoveredMs({ startMs: 10000, endMs: 70000 }, records), 10000, '尾部多出的 10s 是缺口');
  assert.equal(uncoveredMs({ startMs: -5000, endMs: 30000 }, records), 5000, '头部多出的 5s 是缺口');
});

test('反样本：比例达标但新增 3 秒尾部必须判 partial，不能吞掉', () => {
  // Overlap is 27,000 / 30,000 = 0.90, exactly the threshold, but the user actually added three seconds of instruction after seeking backward.
  const records = [rec(300000, 330000)];
  const d = findCovering({ segment: seg(297000, 327000), records });
  assert.equal(d.status, 'partial', '有 3 秒未覆盖内容时不能判已覆盖');
  assert.equal(d.ratio, 0.9);
  assert.ok(d.uncoveredMs > MAX_UNCOVERED_MS, `未覆盖量应超过上限，实得 ${d.uncoveredMs}`);
});

test('正样本：实测最大抖动 +2382ms 仍判 covered（阈值必须覆盖真实重播）', () => {
  // Use the measured maximum in `docs/p2-replay-measurement.md`.
  const records = [rec(300000, 330000)];
  const d = findCovering({ segment: seg(302382, 332382), records });
  assert.equal(d.status, 'covered', `未覆盖量 ${d.uncoveredMs}ms 在容差内，应判已覆盖`);
  assert.ok(d.uncoveredMs <= MAX_UNCOVERED_MS);
});

test('未覆盖量容差边界：等于上限仍判 covered，超过即 partial', () => {
  const records = [rec(300000, 330000)];
  const atLimit = findCovering({ segment: seg(300000 + MAX_UNCOVERED_MS, 330000 + MAX_UNCOVERED_MS), records });
  assert.equal(atLimit.status, 'covered', '恰好等于容差应当放行，否则真实重播会被反复写入');
  const overLimit = findCovering({ segment: seg(300000 + MAX_UNCOVERED_MS + 1, 330000 + MAX_UNCOVERED_MS + 1), records });
  assert.equal(overLimit.status, 'partial');
});

test('三条已提交段拼成的连续区间：重播整段仍判 covered', () => {
  const records = [rec(0, 30000, { jobId: 'a' }), rec(30000, 60000, { jobId: 'b' }), rec(60000, 90000, { jobId: 'c' })];
  const d = findCovering({ segment: seg(200, 89700), records });
  assert.equal(d.status, 'covered', '对齐到已覆盖并集内，未覆盖量应为 0');
  assert.equal(d.uncoveredMs, 0);
});


test('漂移后的回放命中 queued/generating 任务，不再次创建任务', () => {
  for (const status of IN_FLIGHT_JOB_STATUSES) {
    const job = {
      jobId: `active-${status}`,
      status,
      media: MEDIA,
      targetPath: NOTE,
      range: { startMs: 300000, endMs: 330000 },
    };
    const decision = findInFlightCovering({
      segment: seg(300400, 330400),
      jobs: [job],
    });
    assert.equal(decision.status, 'covered', `${status} 状态下的回放应复用在途任务`);
    assert.equal(decision.best.jobId, job.jobId);
    assert.equal(decision.best.job, job);
  }
});

test('BLOCKED / FAILED / CANCELLED 不算处理中，必须允许恢复或重新处理', () => {
  for (const status of ['blocked', 'failed', 'cancelled']) {
    const job = {
      jobId: `terminal-${status}`,
      status,
      media: MEDIA,
      targetPath: NOTE,
      range: { startMs: 300000, endMs: 330000 },
    };
    const decision = findInFlightCovering({
      segment: seg(300400, 330400),
      jobs: [job],
    });
    assert.equal(decision.status, 'new', `${status} 不得被当成已完成或正在处理`);
  }
});

test('处理中任务的部分重叠仍是 partial，不能吞掉新增课堂内容', () => {
  const job = {
    jobId: 'active-partial',
    status: 'queued',
    media: MEDIA,
    targetPath: NOTE,
    range: { startMs: 300000, endMs: 330000 },
  };
  const decision = findInFlightCovering({
    segment: seg(300000, 334000),
    jobs: [job],
  });
  assert.equal(decision.status, 'partial');
  assert.ok(decision.uncoveredMs > MAX_UNCOVERED_MS);
});

test('处理中去重仍然隔离不同视频和不同目标笔记', () => {
  const job = {
    jobId: 'active-scope',
    status: 'queued',
    media: MEDIA,
    targetPath: NOTE,
    range: { startMs: 300000, endMs: 330000 },
  };
  assert.equal(findInFlightCovering({
    segment: seg(300400, 330400, { media: { sourceKey: 'bilibili:BV-other#p3' } }),
    jobs: [job],
  }).status, 'new');
  assert.equal(findInFlightCovering({
    segment: seg(300400, 330400, { targetPath: 'Video Notes/其他课程.md' }),
    jobs: [job],
  }).status, 'new');
});
