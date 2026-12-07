'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { JobStore, assertSerializable } = require('../infrastructure/job-store');
const { JOB_STATUS, createJob, createMediaFingerprint, SCHEMA_VERSION } = require('../contracts');

const media = createMediaFingerprint({ provider: 'bilibili', sourceKey: 'bilibili:BV1#p1', durationMs: 3600000 });

function makeJob(id, overrides = {}) {
  return createJob({
    jobId: id,
    courseId: 'course-1',
    sessionId: 'session-1',
    segmentId: `seg:bilibili:BV1#p1:${overrides.startMs ?? 0}-${overrides.endMs ?? 45000}`,
    media,
    range: { startMs: overrides.startMs ?? 0, endMs: overrides.endMs ?? 45000 },
    evidence: { subtitles: 3, frames: 2 },
    nowMs: 0,
  });
}

/** 内存文件系统：模拟原子写与备份。 */
function memoryFs(initial = null) {
  const state = { text: initial, writes: 0, backups: 0 };
  return {
    state,
    read: async () => state.text,
    write: async (text) => { state.text = text; state.writes += 1; },
    backup: async () => { state.backups += 1; },
  };
}

test('不可序列化的任务被拒绝——Promise/DOM/函数一律拦下', () => {
  assert.throws(() => assertSerializable({ a: Promise.resolve() }), /Promise/);
  assert.throws(() => assertSerializable({ a: () => {} }), /函数/);
  assert.throws(() => assertSerializable({ a: { nodeType: 1, nodeName: 'DIV' } }), /DOM/);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => assertSerializable(cyclic), /循环引用/);
  assert.doesNotThrow(() => assertSerializable({ a: 1, b: ['x'], c: { d: null } }));
});

test('任务落盘后可重新载入，重复 enqueue 幂等', async () => {
  const fs = memoryFs();
  const store = new JobStore(fs);
  const job = makeJob('job-1');
  await store.enqueue(job);
  await store.enqueue(makeJob('job-1')); // 重复不覆盖

  const reopened = new JobStore(fs);
  const all = await reopened.all();
  assert.equal(all.length, 1);
  assert.equal(all[0].jobId, 'job-1');
  assert.equal(all[0].status, JOB_STATUS.CAPTURED);
});

test('状态机迁移写入后被持久化，非法迁移抛错', async () => {
  const fs = memoryFs();
  const store = new JobStore(fs);
  await store.enqueue(makeJob('job-1'));
  await store.transition('job-1', JOB_STATUS.PERSISTED);
  const reopened = new JobStore(fs);
  const job = await reopened.get('job-1');
  assert.equal(job.status, JOB_STATUS.PERSISTED);

  await assert.rejects(() => reopened.transition('job-1', JOB_STATUS.COMMITTED), /状态迁移被拒绝/);
});

test('损坏的账本抛错，绝不用空账本覆盖', async () => {
  const fs = memoryFs('{ 不是 JSON');
  const store = new JobStore(fs);
  await assert.rejects(() => store.all(), /任务账本损坏，拒绝覆盖/);
  assert.equal(fs.state.text, '{ 不是 JSON');
  assert.equal(fs.state.writes, 0);
});

test('v1 账本迁移到独立 schema 版本，先备份且不搬运 notes', async () => {
  const v1 = JSON.stringify({ version: 1, notes: { 'a.md': { segments: { s1: true } } } });
  const fs = memoryFs(v1);
  const store = new JobStore(fs);
  const data = await store.load();
  // 任务账本有自己的 schema 版本，与 contracts 的运行时版本解耦
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.migratedFromVersion, 1);
  assert.equal(fs.state.backups, 1, '迁移前必须备份');
  // 笔记提交状态归 note-ledger.json，这里不复制内容，只留警示
  assert.equal(Object.hasOwn(data, 'notes'), false, '不得把 notes 搬进任务账本');
  assert.equal(data.containsLegacyNotes, true);
});

test('迁移不产生 notes 字段——旧 NoteLedger 读自己的文件不会被 v2 结构破坏', async () => {
  const v1 = JSON.stringify({ version: 1, notes: { 'a.md': { blocks: ['x'] } } });
  const fs = memoryFs(v1);
  const store = new JobStore(fs);
  await store.load();
  const written = JSON.parse(fs.state.text);
  assert.equal(Object.hasOwn(written, 'notes'), false);
  assert.equal(written.containsLegacyNotes, true);
});

test('不支持的版本拒绝载入', async () => {
  const fs = memoryFs(JSON.stringify({ schemaVersion: 99, jobs: {} }));
  const store = new JobStore(fs);
  await assert.rejects(() => store.load(), /不支持的任务账本版本/);
});

test('统计待处理与失败数量，committed 不计入 pending', async () => {
  const fs = memoryFs();
  const store = new JobStore(fs);
  await store.enqueue(makeJob('a'));
  await store.enqueue(makeJob('b', { startMs: 45000, endMs: 90000 }));
  await store.transition('a', JOB_STATUS.PERSISTED);
  await store.transition('a', JOB_STATUS.QUEUED);
  await store.transition('a', JOB_STATUS.GENERATING);
  await store.transition('a', JOB_STATUS.GENERATED);
  await store.transition('a', JOB_STATUS.COMMITTING);
  await store.transition('a', JOB_STATUS.COMMITTED);
  await store.transition('b', JOB_STATUS.FAILED);

  const counts = await store.counts();
  assert.equal(counts.total, 2);
  assert.equal(counts.committed, 1);
  assert.equal(counts.failed, 1);
  assert.equal(counts.pending, 0);
});

test('failed 任务不出现在 outstanding，也不会被静默删除', async () => {
  const fs = memoryFs();
  const store = new JobStore(fs);
  await store.enqueue(makeJob('a'));
  await store.transition('a', JOB_STATUS.FAILED);
  const outstanding = await store.outstanding();
  const failed = await store.failed();
  assert.equal(outstanding.length, 0);
  assert.equal(failed.length, 1);
  assert.equal((await store.all()).length, 1);
});

test('prune 只清理过期的 committed，未提交任务保留', async () => {
  const fs = memoryFs();
  const store = new JobStore(fs);
  await store.enqueue(makeJob('done'));
  for (const s of [JOB_STATUS.PERSISTED, JOB_STATUS.QUEUED, JOB_STATUS.GENERATING, JOB_STATUS.GENERATED, JOB_STATUS.COMMITTING, JOB_STATUS.COMMITTED]) {
    await store.transition('done', s, { updatedAtMs: 0 });
  }
  await store.enqueue(makeJob('pending', { startMs: 45000, endMs: 90000 }));
  const result = await store.prune({ keepMs: 1000, nowMs: 10000 });
  assert.equal(result.removed, 1);
  const all = await store.all();
  assert.deepEqual(all.map((j) => j.jobId), ['pending']);
});
