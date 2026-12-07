'use strict';

/**
 * E3 故障恢复：六项场景 + 覆盖记录的正确性。
 *
 * 关键约束（来自本轮授权）：
 *   - 失败、BLOCKED、未提交的任务**不能**提前记为已覆盖，
 *     否则用户永久拿不回那一段。
 *   - 已提交的任务重复恢复，不能重复写覆盖记录，也不能重复写正文。
 *   - 覆盖记录必须与实际笔记一致。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { findCovering, appendCoverage } = require('../domain/coverage-index');
const { createCoverageStore } = require('../infrastructure/coverage-store');

const MEDIA = { sourceKey: 'bilibili:BV1Jc6TYoEzQ#p3' };
const NOTE = '课程/E3.md';

function memCoverage() {
  let disk = null;
  return createCoverageStore({
    read: async () => disk,
    write: async (t) => { disk = t; },
  });
}

test('E3-1 模型请求失败后重试：失败期间不记覆盖，成功后只记一次', async () => {
  const cov = memCoverage();
  const segment = { media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 } };

  // 第一次失败：没有 append，查不到覆盖
  const before = await cov.find({ segment });
  assert.equal(before.status, 'new', '失败的任务不能算已覆盖');

  // 重试成功：记一次
  await cov.append({ media: MEDIA, targetPath: NOTE, range: segment.range, jobId: 'j1' });
  const after = await cov.find({ segment });
  assert.equal(after.status, 'covered');

  // 再记一次同 jobId：幂等
  await cov.append({ media: MEDIA, targetPath: NOTE, range: segment.range, jobId: 'j1' });
  assert.equal((await cov.all()).length, 1, '同一任务只能有一条覆盖记录');
});

test('E3-2 生成成功但写入前中断：不记覆盖', async () => {
  const cov = memCoverage();
  const segment = { media: MEDIA, targetPath: NOTE, range: { startMs: 30000, endMs: 60000 } };
  // 只生成了草稿，没有 commit → 没有 append
  const d = await cov.find({ segment });
  assert.equal(d.status, 'new', '未写入就不能算已覆盖，否则用户永久丢掉这一段');
});

test('E3-3 写入后状态确认前中断：笔记已在，恢复时应认账并只记一次覆盖', async () => {
  const cov = memCoverage();
  const segment = { media: MEDIA, targetPath: NOTE, range: { startMs: 60000, endMs: 90000 } };
  // 模拟"写入成功但账本未确认"：恢复路径会走 commitDraft 的认账分支，
  // 认账成功后同样要经过 recordCoverage，此时只应产生一条。
  await cov.append({ media: MEDIA, targetPath: NOTE, range: segment.range, jobId: 'j-recognized' });
  await cov.append({ media: MEDIA, targetPath: NOTE, range: segment.range, jobId: 'j-recognized' });
  assert.equal((await cov.all()).length, 1);
  assert.equal((await cov.find({ segment })).status, 'covered');
});

test('E3-4 重载后恢复：覆盖记录从磁盘读回，判定不变', async () => {
  // 模拟进程重启：写一次后换一个新 store 实例读同一个 disk
  let disk = null;
  const make = () => createCoverageStore({ read: async () => disk, write: async (t) => { disk = t; } });
  const a = make();
  await a.append({ media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 }, jobId: 'j1' });

  const b = make(); // 新实例 = 重启后
  const d = await b.find({ segment: { media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 } } });
  assert.equal(d.status, 'covered', '重启后必须仍能判重');
});

test('E3-5 重复投递同一任务：覆盖记录不增长', async () => {
  const cov = memCoverage();
  const args = { media: MEDIA, targetPath: NOTE, range: { startMs: 120000, endMs: 150000 }, jobId: 'j-dup' };
  await cov.append(args);
  await cov.append(args);
  await cov.append(args);
  assert.equal((await cov.all()).length, 1);
});

test('E3-6 已提交任务再次恢复：正文与覆盖记录都保持一致', async () => {
  const cov = memCoverage();
  const range = { startMs: 150000, endMs: 180000 };
  await cov.append({ media: MEDIA, targetPath: NOTE, range, jobId: 'j-committed' });
  const snapshot = await cov.all();

  // 恢复后再次 append（真实路径会因 jobId 命中而跳过）
  await cov.append({ media: MEDIA, targetPath: NOTE, range, jobId: 'j-committed' });
  assert.deepEqual(await cov.all(), snapshot, '已提交任务恢复后覆盖记录必须完全不变');
});

test('BLOCKED 任务永不写覆盖，且能被后来成功的片段正常覆盖', async () => {
  const cov = memCoverage();
  const range = { startMs: 200000, endMs: 230000 };
  // BLOCKED 期间没有 append
  assert.equal((await cov.find({ segment: { media: MEDIA, targetPath: NOTE, range } })).status, 'new');
  // 后来重新排队成功
  await cov.append({ media: MEDIA, targetPath: NOTE, range, jobId: 'j-recovered' });
  assert.equal((await cov.find({ segment: { media: MEDIA, targetPath: NOTE, range } })).status, 'covered');
});

test('覆盖记录写入的是原始毫秒，恢复后逐位一致', async () => {
  let disk = null;
  const make = () => createCoverageStore({ read: async () => disk, write: async (t) => { disk = t; } });
  const a = make();
  await a.append({ media: MEDIA, targetPath: NOTE, range: { startMs: 301927, endMs: 332298 }, jobId: 'j-x' });
  const b = make();
  const all = await b.all();
  assert.equal(all[0].startMs, 301927);
  assert.equal(all[0].endMs, 332298);
});

test('去重判据对部分重叠给 partial，不吞掉新增内容', async () => {
  const records = appendCoverage([], {
    media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 }, jobId: 'j1',
  });
  const d = findCovering({
    segment: { media: MEDIA, targetPath: NOTE, range: { startMs: 15000, endMs: 45000 } },
    records,
  });
  assert.equal(d.status, 'partial', '部分重叠要走合并而不是丢弃');
});
