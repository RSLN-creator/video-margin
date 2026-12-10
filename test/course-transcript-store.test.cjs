'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createCourseTranscriptStore, COURSE_TRANSCRIPT_SCHEMA_VERSION } =
  require('../infrastructure/course-transcript-store');

function cue(id, startMs, endMs, text, extra = {}) {
  return { id, startMs, endMs, text, ...extra };
}

function batch({
  pageId = 'p1',
  sourceKey = 'bilibili:BV1xx411c7mD#p1',
  courseId = 'bilibili:BV1xx411c7mD',
  targetPath = '课程/模拟电子技术.md',
  startMs = 0,
  text = '电流源的输出电阻',
} = {}) {
  return {
    courseId,
    targetPath,
    media: { provider: 'bilibili', sourceKey, videoId: 'BV1xx411c7mD', pageId },
    jobId: 'job-' + pageId,
    sessionId: 'session-' + pageId,
    segmentId: 'segment-' + pageId,
    capturedAtMs: 1_700_000_000_000,
    subtitles: [cue('subtitle-' + pageId, startMs, startMs + 1_000, text)],
    transcripts: [cue('asr-' + pageId, startMs, startMs + 1_200, text + '，可以提高稳定性', { source: 'whisper' })],
  };
}

function memoryStore(options = {}) {
  let raw = options.raw ?? null;
  let writes = 0;
  let reads = 0;
  const store = createCourseTranscriptStore({
    read: async (courseId) => {
      reads += 1;
      if (options.read) return options.read(courseId);
      return raw;
    },
    write: async (_courseId, value) => {
      writes += 1;
      if (options.write) return options.write(value);
      raw = value;
    },
    now: () => 1_700_000_000_000,
  });
  return {
    store,
    get raw() { return raw; },
    get reads() { return reads; },
    get writes() { return writes; },
    set raw(value) { raw = value; },
  };
}

test('archives subtitle and ASR rows with course, P-page, source and media-time identity', async () => {
  const memory = memoryStore();
  const result = await memory.store.appendMany(batch());
  assert.equal(result.appended, 2);
  const entries = await memory.store.all({ courseId: 'bilibili:BV1xx411c7mD' });
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((entry) => entry.evidenceType), ['subtitle', 'transcript']);
  assert.ok(entries.every((entry) => entry.sourceKey === 'bilibili:BV1xx411c7mD#p1'));
  assert.ok(entries.every((entry) => entry.pageId === 'p1'));
  assert.ok(entries.every((entry) => entry.videoId === 'BV1xx411c7mD'));
  assert.equal(entries[0].startMs, 0);
  assert.equal(entries[0].endMs, 1_000);
  assert.equal(entries[1].source, 'whisper');
  assert.equal(memory.store.revisionFor('bilibili:BV1xx411c7mD'), 1);
  const serialized = JSON.parse(memory.raw);
  assert.equal(serialized.schemaVersion, COURSE_TRANSCRIPT_SCHEMA_VERSION);
  assert.equal(serialized.entries.length, 2);
});

test('dedupes replayed evidence within a P-page but preserves same-time evidence from another P-page', async () => {
  const memory = memoryStore();
  await memory.store.appendMany(batch());
  const replay = await memory.store.appendMany(batch());
  assert.equal(replay.appended, 0);
  const nextPart = await memory.store.appendMany(batch({
    pageId: 'p2',
    sourceKey: 'bilibili:BV1xx411c7mD#p2',
  }));
  assert.equal(nextPart.appended, 2);
  const entries = await memory.store.all({ courseId: 'bilibili:BV1xx411c7mD' });
  assert.equal(entries.length, 4);
  assert.deepEqual(new Set(entries.map((entry) => entry.pageId)), new Set(['p1', 'p2']));
  assert.equal((await memory.store.all({ courseId: 'bilibili:BV1xx411c7mD', targetPath: '课程/另一门课.md' })).length, 0);
  assert.equal((await memory.store.all({
    courseId: 'bilibili:BV1xx411c7mD',
    targetPath: '课程/模拟电子技术.md',
  })).length, 4);
});

test('serializes concurrent appendMany calls without losing records', async () => {
  const memory = memoryStore();
  await Promise.all(Array.from({ length: 18 }, (_, index) => memory.store.appendMany(batch({
    startMs: index * 2_000,
    text: '独立时间片 ' + index,
  }))));
  const entries = await memory.store.all({ courseId: 'bilibili:BV1xx411c7mD' });
  assert.equal(entries.length, 36);
  assert.equal(memory.store.revisionFor('bilibili:BV1xx411c7mD'), 18);
});

test('single-flight initial read is shared by concurrent readers', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reads = 0;
  const store = createCourseTranscriptStore({
    read: async () => { reads += 1; await gate; return null; },
    write: async () => {},
  });
  const first = store.all({ courseId: 'bilibili:BV1xx411c7mD' });
  const second = store.all({ courseId: 'bilibili:BV1xx411c7mD' });
  await Promise.resolve();
  release();
  assert.deepEqual(await first, []);
  assert.deepEqual(await second, []);
  assert.equal(reads, 1);
});

test('corrupt and future-schema archives fail closed instead of becoming empty', async () => {
  const corrupt = memoryStore({ raw: '{not-json' });
  await assert.rejects(corrupt.store.all({ courseId: 'bilibili:BV1xx411c7mD' }), /JSON is corrupt/);
  const future = memoryStore({ raw: JSON.stringify({ schemaVersion: 2, revision: 0, entries: [] }) });
  await assert.rejects(future.store.all({ courseId: 'bilibili:BV1xx411c7mD' }), /unsupported.*schemaVersion/);
});

test('failed writes do not publish the new in-memory snapshot and can be retried', async () => {
  let raw = null;
  let failWrite = true;
  const store = createCourseTranscriptStore({
    read: async () => raw,
    write: async (_courseId, value) => {
      if (failWrite) throw new Error('disk full');
      raw = value;
    },
  });
  await assert.rejects(store.appendMany(batch()), /disk full/);
  assert.equal((await store.all({ courseId: 'bilibili:BV1xx411c7mD' })).length, 0);
  failWrite = false;
  const result = await store.appendMany(batch());
  assert.equal(result.appended, 2);
  assert.equal(JSON.parse(raw).entries.length, 2);
});

test('rejects invalid timestamps, blank evidence and malformed identities', async () => {
  const memory = memoryStore();
  await assert.rejects(memory.store.appendMany(batch({ startMs: -1 })), /non-negative safe integer/);
  const invalid = batch();
  invalid.subtitles[0].text = ' ';
  await assert.rejects(memory.store.appendMany(invalid), /non-empty string/);
  const missingIdentity = batch();
  missingIdentity.media.sourceKey = '';
  await assert.rejects(memory.store.appendMany(missingIdentity), /media.sourceKey/);
});

test('dedupes the same boundary-spanning subtitle by its original media timestamps', async () => {
  const memory = memoryStore();
  const firstWindow = batch();
  firstWindow.subtitles = [{
    startMs: 18_000,
    endMs: 20_000,
    sourceStartMs: 18_000,
    sourceEndMs: 22_000,
    text: '跨片段完整字幕',
  }];
  firstWindow.transcripts = [];
  await memory.store.appendMany(firstWindow);

  const secondWindow = batch({ startMs: 20_000 });
  secondWindow.subtitles = [{
    startMs: 20_000,
    endMs: 22_000,
    sourceStartMs: 18_000,
    sourceEndMs: 22_000,
    text: '跨片段完整字幕',
  }];
  secondWindow.transcripts = [];
  const replay = await memory.store.appendMany(secondWindow);

  assert.equal(replay.appended, 0, '同一句跨两个采集窗口不能因裁剪边界不同而重复入档');
  const [entry] = await memory.store.all({ courseId: 'bilibili:BV1xx411c7mD' });
  assert.equal(entry.startMs, 18_000);
  assert.equal(entry.endMs, 22_000);
});

test('requires course-scoped reads and rejects a shard containing another course', async () => {
  const memory = memoryStore();
  await memory.store.appendMany(batch());
  await assert.rejects(memory.store.all(), /courseId/);

  const mixed = JSON.stringify({
    schemaVersion: COURSE_TRANSCRIPT_SCHEMA_VERSION,
    revision: 1,
    entries: JSON.parse(memory.raw).entries.map((entry) => ({
      ...entry,
      courseId: 'bilibili:BVOTHER12345',
    })),
  });
  memory.raw = mixed;
  const other = createCourseTranscriptStore({
    read: async () => mixed,
    write: async () => {},
  });
  await assert.rejects(other.all({ courseId: 'bilibili:BV1xx411c7mD' }), /different courseId/);
});

test('separate course shards do not share revisions or rewrite each other', async () => {
  const written = new Map();
  const store = createCourseTranscriptStore({
    read: async (courseId) => written.get(courseId) ?? null,
    write: async (courseId, text) => { written.set(courseId, text); },
  });
  await store.appendMany(batch({ courseId: 'course-a', sourceKey: 'vault:a.mp4' }));
  await store.appendMany(batch({
    courseId: 'course-b',
    sourceKey: 'vault:b.mp4',
    pageId: 'local',
  }));
  assert.equal(written.size, 2);
  assert.equal(store.revisionFor('course-a'), 1);
  assert.equal(store.revisionFor('course-b'), 1);
  assert.equal((await store.all({ courseId: 'course-a' })).length, 2);
  assert.equal((await store.all({ courseId: 'course-b' })).length, 2);
});
