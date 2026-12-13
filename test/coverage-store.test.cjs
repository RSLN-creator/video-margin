'use strict';

/**
 * Coverage-index persistence: versioning, rollback protection, idempotency, and no silent fallback on read failure.
 *
 * The most damaging failure here is losing previously covered records, which would cause an entire course to be rewritten.
 * A disk-read failure must therefore surface as an error, not be treated as an empty index.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createCoverageStore, COVERAGE_SCHEMA_VERSION } = require('../infrastructure/coverage-store');

const MEDIA = { sourceKey: 'bilibili:BV1Jc6TYoEzQ#p3' };
const NOTE = 'Video Notes/电磁场 P3.md';

function memStore(initial = null) {
  let disk = initial;
  const writes = [];
  const store = createCoverageStore({
    read: async () => disk,
    write: async (text) => { disk = text; writes.push(text); },
  });
  return { store, writes, disk: () => disk };
}

test('空存储时 find 返回 new', async () => {
  const { store } = memStore();
  const d = await store.find({ segment: { media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 } } });
  assert.equal(d.status, 'new');
});

test('append 后 find 能判重，且记录落盘', async () => {
  const { store, writes, disk } = memStore();
  await store.append({ media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 }, jobId: 'j1' });
  assert.equal(writes.length, 1, '必须写盘');
  const parsed = JSON.parse(disk());
  assert.equal(parsed.schemaVersion, COVERAGE_SCHEMA_VERSION);
  assert.equal(parsed.records.length, 1);

  const d = await store.find({ segment: { media: MEDIA, targetPath: NOTE, range: { startMs: 100, endMs: 30100 } } });
  assert.equal(d.status, 'covered');
});

test('同一 jobId 重复 append 是幂等的，不重复写盘', async () => {
  const { store, writes } = memStore();
  await store.append({ media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 }, jobId: 'j1' });
  await store.append({ media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 }, jobId: 'j1' });
  assert.equal(writes.length, 1, '第二次不应再写文件');
  const all = await store.all();
  assert.equal(all.length, 1);
});

test('同一个媒体 Job 写入不同目标笔记时，各自建立覆盖记录', async () => {
  const { store, writes } = memStore();
  await store.append({
    media: MEDIA, targetPath: NOTE,
    range: { startMs: 0, endMs: 30000 }, jobId: 'same-media-job',
  });
  await store.append({
    media: MEDIA, targetPath: 'Video Notes/电磁场复习.md',
    range: { startMs: 0, endMs: 30000 }, jobId: 'same-media-job',
  });
  assert.equal(writes.length, 2,
    '幂等身份必须同时包含 coverageKey，不能让一篇笔记的写入阻止另一篇笔记认账');
  assert.equal((await store.all()).length, 2);
});

test('结构损坏的 records 不得静默降级为空覆盖索引', async () => {
  for (const records of [
    undefined,
    null,
    {},
    [{ key: `${MEDIA.sourceKey}::${NOTE}`, startMs: 0, endMs: 30000 }],
    [{ key: `${MEDIA.sourceKey}::${NOTE}`, startMs: -1, endMs: 30000, jobId: 'bad-range' }],
    [{ key: `${MEDIA.sourceKey}::${NOTE}`, startMs: 0, endMs: 30000, jobId: '' }],
  ]) {
    const { store } = memStore(JSON.stringify({ schemaVersion: 1, records }));
    await assert.rejects(
      () => store.find({ segment: { media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 } } }),
      /coverage\.json/,
    );
  }
});

test('首次并发读取与 appendMany 共用同一个磁盘快照，不回退新缓存', async () => {
  let disk = null;
  let reads = 0;
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  const store = createCoverageStore({
    read: async () => {
      reads += 1;
      await gate;
      return disk;
    },
    write: async (text) => { disk = text; },
  });

  const initialRead = store.all();
  const append = store.append({
    media: MEDIA, targetPath: NOTE,
    range: { startMs: 0, endMs: 10000 }, jobId: 'concurrent-first-read',
  });
  await Promise.resolve();
  assert.equal(reads, 1, 'initial readers and writers must share one in-flight read');
  releaseRead();
  assert.deepEqual(await initialRead, []);
  await append;
  assert.equal(reads, 1, 'a slower second stale read must not be started');
  assert.equal((await store.all()).length, 1,
    'the cache must still contain the just-persisted record');
  assert.equal(JSON.parse(disk).records.length, 1);
});

test('clear waits for the shared initial read and cannot be undone by its late completion', async () => {
  let disk = JSON.stringify({
    schemaVersion: COVERAGE_SCHEMA_VERSION,
    records: [{
      key: `${MEDIA.sourceKey}::${NOTE}`,
      startMs: 0, endMs: 10000, jobId: 'old', committedAtMs: 1,
    }],
  });
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  const store = createCoverageStore({
    read: async () => { await gate; return disk; },
    write: async (text) => { disk = text; },
  });
  const readBeforeClear = store.all();
  const clear = store.clear();
  releaseRead();
  assert.equal((await readBeforeClear).length, 1);
  await clear;
  assert.equal((await store.all()).length, 0);
  assert.equal(JSON.parse(disk).records.length, 0);
});

test('appendMany 原子写入：一条批次持久化失败时不留下部分覆盖记录', async () => {
  let disk = null;
  let failNextWrite = true;
  const store = createCoverageStore({
    read: async () => disk,
    write: async (text) => {
      if (failNextWrite) {
        failNextWrite = false;
        throw new Error('simulated disk failure');
      }
      disk = text;
    },
  });
  const entries = [
    {
      media: MEDIA, targetPath: NOTE,
      range: { startMs: 0, endMs: 10000 },
      jobId: 'parent:coverage:0-10000', parentJobId: 'parent',
    },
    {
      media: MEDIA, targetPath: NOTE,
      range: { startMs: 20000, endMs: 30000 },
      jobId: 'parent:coverage:20000-30000', parentJobId: 'parent',
    },
  ];
  await assert.rejects(store.appendMany(entries), /simulated disk failure/);
  assert.equal(disk, null, '失败批次不得在磁盘上留下第一条记录');
  assert.equal((await store.all()).length, 0, '内存缓存也不得提前提交部分状态');

  const retried = await store.appendMany(entries);
  assert.equal(retried.appended, true);
  assert.equal((await store.all()).length, 2);
  assert.equal(JSON.parse(disk).records[1].parentJobId, 'parent');
});

test('appendMany 同一批次重复写入幂等，不多写磁盘', async () => {
  const { store, writes } = memStore();
  const entries = [
    { media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 10000 }, jobId: 'j:0-10' },
    { media: MEDIA, targetPath: NOTE, range: { startMs: 20000, endMs: 30000 }, jobId: 'j:20-30' },
  ];
  await store.appendMany(entries);
  await store.appendMany(entries);
  assert.equal(writes.length, 1);
  assert.equal((await store.all()).length, 2);
});

test('高版本拒绝载入，不降级', async () => {
  const { store } = memStore(JSON.stringify({ schemaVersion: 99, records: [] }));
  await assert.rejects(
    () => store.find({ segment: { media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 } } }),
    /schemaVersion=99/,
  );
});

test('读盘损坏时报错，不能当成空索引', async () => {
  const { store } = memStore('{ 不是合法 JSON');
  await assert.rejects(
    () => store.find({ segment: { media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 } } }),
    /无法解析/,
  );
});

test('未知字段不影响读取（前向兼容）', async () => {
  const { store } = memStore(JSON.stringify({
    schemaVersion: 1,
    records: [{ key: `${MEDIA.sourceKey}::${NOTE}`, startMs: 0, endMs: 30000, jobId: 'old', futureField: 'x' }],
    unknownTop: 1,
  }));
  const d = await store.find({ segment: { media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 } } });
  assert.equal(d.status, 'covered', '旧账本必须能读');
});

test('clear 清空后不再判重', async () => {
  const { store } = memStore();
  await store.append({ media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 }, jobId: 'j1' });
  await store.clear();
  const d = await store.find({ segment: { media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 } } });
  assert.equal(d.status, 'new');
});

test('rangesFor 只列同课程同笔记的区间', async () => {
  const { store } = memStore();
  await store.append({ media: MEDIA, targetPath: NOTE, range: { startMs: 0, endMs: 30000 }, jobId: 'a' });
  await store.append({
    media: { sourceKey: 'bilibili:BV1Jc6TYoEzQ#p5' }, targetPath: NOTE,
    range: { startMs: 0, endMs: 30000 }, jobId: 'b',
  });
  const r = await store.rangesFor({ media: MEDIA, targetPath: NOTE });
  assert.equal(r.length, 1);
  assert.equal(r[0].jobId, 'a');
});
