'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  createCourseSemanticTimelineStore,
  COURSE_SEMANTIC_TIMELINE_SCHEMA_VERSION,
} = require('../infrastructure/course-semantic-timeline-store');

function entry({ id = 'entry-a', courseId = 'course-a', targetPath = '课程/A.md', startMs = 1000 } = {}) {
  return {
    id,
    courseId,
    targetPath,
    provider: 'bilibili',
    sourceKey: 'bilibili:BV1xx411c7mD#p2',
    videoId: 'BV1xx411c7mD',
    pageId: 'p2',
    kind: 'concept',
    label: '共射极放大电路',
    sectionPath: ['放大电路'],
    startMs,
    endMs: startMs + 1000,
    anchors: [{
      evidenceRef: 'sub-001-1000',
      evidenceType: 'subtitle',
      startMs,
      endMs: startMs + 1000,
    }],
    evidenceRefs: ['sub-001-1000'],
    jobId: 'job-a',
    sessionId: 'session-a',
    segmentId: 'segment-a',
    recordedAtMs: 1_700_000_000_000,
  };
}

function memoryStore() {
  const files = new Map();
  const store = createCourseSemanticTimelineStore({
    read: async (courseId) => files.get(courseId) ?? null,
    write: async (courseId, text) => { files.set(courseId, text); },
  });
  return { store, files };
}

test('appends per-course semantic occurrences and filters by target note', async () => {
  const { store, files } = memoryStore();
  const result = await store.appendMany({ courseId: 'course-a', entries: [entry()] });
  assert.equal(result.appended, 1);
  assert.equal(result.total, 1);
  assert.equal(store.revisionFor('course-a'), 1);
  assert.equal(JSON.parse(files.get('course-a')).schemaVersion, COURSE_SEMANTIC_TIMELINE_SCHEMA_VERSION);
  assert.equal((await store.all({ courseId: 'course-a', targetPath: '课程/A.md' })).length, 1);
  assert.equal((await store.all({ courseId: 'course-a', targetPath: '课程/B.md' })).length, 0);
});

test('append is idempotent across commit recovery and rejects identity collisions', async () => {
  const { store } = memoryStore();
  await store.appendMany({ courseId: 'course-a', entries: [entry()] });
  const retry = await store.appendMany({ courseId: 'course-a', entries: [entry()] });
  assert.equal(retry.appended, 0);
  assert.equal(retry.total, 1);
  await assert.rejects(store.appendMany({
    courseId: 'course-a',
    entries: [entry({ id: 'entry-a', startMs: 5000 })],
  }), /identity collision/);
});

test('different courses have independent shards and revisions', async () => {
  const { store, files } = memoryStore();
  await store.appendMany({ courseId: 'course-a', entries: [entry()] });
  await store.appendMany({ courseId: 'course-b', entries: [entry({ id: 'entry-b', courseId: 'course-b' })] });
  assert.equal(files.size, 2);
  assert.equal(store.revisionFor('course-a'), 1);
  assert.equal(store.revisionFor('course-b'), 1);
  assert.equal((await store.all({ courseId: 'course-a' })).length, 1);
  assert.equal((await store.all({ courseId: 'course-b' })).length, 1);
});

test('concurrent appends serialize without losing occurrences', async () => {
  const { store } = memoryStore();
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.appendMany({
    courseId: 'course-a',
    entries: [entry({ id: 'entry-' + index, startMs: index * 2000 })],
  })));
  assert.equal((await store.all({ courseId: 'course-a' })).length, 20);
  assert.equal(store.revisionFor('course-a'), 20);
});

test('corrupt/future schema and cross-course shard contamination fail closed', async () => {
  const corrupt = createCourseSemanticTimelineStore({
    read: async () => '{broken',
    write: async () => {},
  });
  await assert.rejects(corrupt.all({ courseId: 'course-a' }), /JSON is corrupt/);

  const future = createCourseSemanticTimelineStore({
    read: async () => JSON.stringify({ schemaVersion: 99, revision: 0, entries: [] }),
    write: async () => {},
  });
  await assert.rejects(future.all({ courseId: 'course-a' }), /unsupported.*schemaVersion/);

  const mixed = createCourseSemanticTimelineStore({
    read: async () => JSON.stringify({
      schemaVersion: COURSE_SEMANTIC_TIMELINE_SCHEMA_VERSION,
      revision: 1,
      entries: [entry({ courseId: 'course-b' })],
    }),
    write: async () => {},
  });
  await assert.rejects(mixed.all({ courseId: 'course-a' }), /does not match shard identity/);
});

test('rejects malformed time anchors and paths', async () => {
  const { store } = memoryStore();
  await assert.rejects(store.appendMany({
    courseId: 'course-a',
    entries: [entry({ startMs: -1 })],
  }), /non-negative safe integer/);
  await assert.rejects(store.appendMany({
    courseId: 'course-a',
    entries: [entry({ targetPath: '' })],
  }), /non-empty string/);
});

