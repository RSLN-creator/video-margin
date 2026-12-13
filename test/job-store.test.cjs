'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { JobStore, assertSerializable, JOB_SCHEMA_VERSION } = require('../infrastructure/job-store');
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
    // A queued job must have a target note. Supply a default here so the test can focus on queue behavior.
    // The valid form of an unbound target is covered by dedicated tests in `contracts` and `integration`.
    targetPath: '课程/数字逻辑.md',
    nowMs: 0,
    ...overrides,
  });
}

/** In-memory filesystem that simulates atomic writes and backups. */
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
  await store.enqueue(makeJob('job-1')); // a duplicate does not overwrite

  const reopened = new JobStore(fs);
  const all = await reopened.all();
  assert.equal(all.length, 1);
  assert.equal(all[0].jobId, 'job-1');
  assert.equal(all[0].status, JOB_STATUS.CAPTURED);
});

test('summary 只暴露最新已提交目标与时间，并在同一次读取中返回队列计数', async () => {
  const fs = memoryFs();
  const store = new JobStore(fs);
  await store.enqueue(makeJob('job-old', { targetPath: '课程/旧课.md', startMs: 0, endMs: 45000, nowMs: 0 }));
  await store.enqueue(makeJob('job-new', { targetPath: '课程/新课.md', startMs: 45000, endMs: 90000, nowMs: 0 }));
  await store.enqueue(makeJob('job-pending', { targetPath: '课程/待处理.md', startMs: 90000, endMs: 135000, nowMs: 0 }));

  const commit = async (jobId, baseMs) => {
    const steps = [
      JOB_STATUS.PERSISTED,
      JOB_STATUS.QUEUED,
      JOB_STATUS.GENERATING,
      JOB_STATUS.GENERATED,
      JOB_STATUS.COMMITTING,
      JOB_STATUS.COMMITTED,
    ];
    for (let index = 0; index < steps.length; index += 1) {
      await store.transition(jobId, steps[index], { updatedAtMs: baseMs + index + 1 });
    }
  };
  await commit('job-old', 100);
  await commit('job-new', 200);

  const summary = await store.summary();
  assert.deepEqual(summary.counts, {
    total: 3, pending: 1, blocked: 0, cancelled: 0, failed: 0, committed: 2,
  });
  assert.deepEqual(summary.latestCommitted, {
    targetPath: '课程/新课.md',
    updatedAtMs: 206,
  });
  assert.deepEqual(Object.keys(summary.latestCommitted).sort(), ['targetPath', 'updatedAtMs']);
});

test('空账本的 summary 明确返回 null 最近写入', async () => {
  const store = new JobStore(memoryFs());
  const summary = await store.summary();
  assert.equal(summary.latestCommitted, null);
  assert.equal(summary.counts.total, 0);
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
  // The job ledger has its own schema version, independent of the runtime version in `contracts`.
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.migratedFromVersion, 1);
  assert.equal(fs.state.backups, 1, '迁移前必须备份');
  // Note-commit state belongs in `note-ledger.json`. Do not duplicate that content here; retain only a warning.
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
  // If the schema is older and no migration path exists, reject it explicitly; do not guess.
  // A schema newer than the current version follows the rollback-protection branch, covered by a dedicated test below.
  const fs = memoryFs(JSON.stringify({ schemaVersion: 0, jobs: {} }));
  const store = new JobStore(fs);
  await assert.rejects(() => store.load(), /不支持的任务账本版本/);
});

/* ------------------------------------------------------------------ */
/* Schema compatibility: additive changes only, preserve unknown fields, reject newer versions */
/* ------------------------------------------------------------------ */

test('更高版本的账本拒绝载入，且文件不被重写——这是回退保护', async () => {
  const text = JSON.stringify({ schemaVersion: JOB_SCHEMA_VERSION + 1, jobs: { a: { jobId: 'a' } }, order: ['a'] });
  const fs = memoryFs(text);
  const store = new JobStore(fs);
  await assert.rejects(() => store.load(), /高于本插件支持/);
  // If older code attempts a best-effort parse, it may discard new fields and write the old shape back, silently erasing newer state.
  assert.equal(fs.state.text, text, '拒绝读取时文件必须保持原样');
  assert.equal(fs.state.writes, 0, '不得发生任何写入');
});

test('未知状态不崩溃也不改写，只记录告警', async () => {
  const text = JSON.stringify({
    schemaVersion: JOB_SCHEMA_VERSION,
    jobs: { a: { jobId: 'a', status: 'future-status-from-newer-plugin' } },
    order: ['a'],
  });
  const fs = memoryFs(text);
  const store = new JobStore(fs);
  const jobs = await store.all();
  assert.equal(jobs.length, 1, '未知状态不影响读取');
  assert.equal(jobs[0].status, 'future-status-from-newer-plugin', '状态原样保留，不猜测替换');
  assert.equal(store.dataWarnings?.unknownStatus?.[0]?.jobId, 'a', '必须留下可诊断的告警');
  assert.equal(fs.state.writes, 0, '读不写：不得因为看不懂就重写');
});

test('未知字段在字段更新后原样保留，不被白名单裁剪', async () => {
  const text = JSON.stringify({
    schemaVersion: JOB_SCHEMA_VERSION,
    futureTopLevel: { keep: true },
    jobs: {
      a: {
        ...makeJob('a'),
        futureJobField: 'must-survive',
      },
    },
    order: ['a'],
  });
  const fs = memoryFs(text);
  const store = new JobStore(fs);
  await store.patch('a', { updatedAtMs: 5 });
  const persisted = JSON.parse(fs.state.text);
  assert.equal(persisted.jobs.a.futureJobField, 'must-survive', '任务级未知字段必须保留');
  assert.equal(persisted.futureTopLevel?.keep, true, '顶层未知字段必须保留');
  assert.equal(persisted.schemaVersion, JOB_SCHEMA_VERSION, '版本号不因字段更新而变');
});

test('patch 只能改字段，不能绕过状态机改状态', async () => {
  const fs = memoryFs();
  const store = new JobStore(fs);
  await store.enqueue(makeJob('a'));
  await assert.rejects(() => store.patch('a', { status: JOB_STATUS.QUEUED }), /patch 不允许改状态/);
  assert.equal((await store.get('a')).status, JOB_STATUS.CAPTURED);
});

test('patch 后仍走完整校验：缺目标路径的任务推不进 queued', async () => {
  const fs = memoryFs();
  const store = new JobStore(fs);
  // A target path may be absent during capture, but state-dependent required-field validation rejects the job when it enters the queue.
  await store.enqueue(makeJob('a', { targetPath: null }));
  await store.transition('a', JOB_STATUS.PERSISTED);
  await assert.rejects(
    () => store.transition('a', JOB_STATUS.QUEUED),
    /targetPath 必须是非空字符串/,
  );
  assert.equal((await store.get('a')).status, JOB_STATUS.PERSISTED, '失败后停在原状态，不谎报入队');
});

test('patch 补上目标路径后即可合法入队', async () => {
  const fs = memoryFs();
  const store = new JobStore(fs);
  await store.enqueue(makeJob('a', { targetPath: null }));
  await store.transition('a', JOB_STATUS.PERSISTED);
  const patched = await store.patch('a', { targetPath: '课程/数字逻辑.md' });
  assert.equal(patched.status, JOB_STATUS.PERSISTED, 'patch 不改状态');
  const queued = await store.transition('a', JOB_STATUS.QUEUED);
  assert.equal(queued.targetPath, '课程/数字逻辑.md');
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
