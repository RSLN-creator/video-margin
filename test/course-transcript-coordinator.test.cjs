'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const coordinatorModule = require('../application/pipeline-coordinator');
const PipelineCoordinator = coordinatorModule.PipelineCoordinator || coordinatorModule;

function makeCoordinator(transcriptStore, blockCalls = []) {
  const coordinator = Object.create(PipelineCoordinator.prototype);
  coordinator.transcriptStore = transcriptStore;
  coordinator.block = async (...args) => {
    blockCalls.push(args);
    return { ok: false, blocked: true, jobId: args[0], reason: args[1], message: args[2] };
  };
  return coordinator;
}

function makeJob(overrides = {}) {
  return {
    jobId: 'job-p1-segment-3',
    courseId: 'bilibili:BV1xx411c7mD',
    targetPath: '课程/模拟电子技术.md',
    sessionId: 'session-p1',
    segmentId: 'segment-3',
    media: {
      provider: 'bilibili',
      sourceKey: 'bilibili:BV1xx411c7mD#p1',
      videoId: 'BV1xx411c7mD',
      pageId: 'p1',
    },
    ...overrides,
  };
}

const bundle = {
  subtitles: [{ startMs: 10_000, endMs: 12_000, text: '电流源的输出电阻' }],
  transcripts: [{ startMs: 11_000, endMs: 13_000, text: '电流源可以提高稳定性', source: 'whisper' }],
};

test('archives effective subtitle and ASR evidence with stable course and part identity', async () => {
  let received;
  const coordinator = makeCoordinator({
    appendMany: async (input) => {
      received = input;
      return { appended: 2, total: 18 };
    },
  });
  const job = makeJob();
  const result = await coordinator.persistCourseTranscriptArchive(job, bundle);

  assert.equal(result.ok, true);
  assert.equal(result.appended, 2);
  assert.equal(received.courseId, 'bilibili:BV1xx411c7mD');
  assert.equal(received.targetPath, '课程/模拟电子技术.md');
  assert.equal(received.media.sourceKey, 'bilibili:BV1xx411c7mD#p1');
  assert.equal(received.media.pageId, 'p1');
  assert.equal(received.jobId, job.jobId);
  assert.equal(received.sessionId, job.sessionId);
  assert.equal(received.segmentId, job.segmentId);
  assert.deepEqual(received.subtitles, bundle.subtitles);
  assert.deepEqual(received.transcripts, bundle.transcripts);
  assert.ok(Number.isSafeInteger(received.capturedAtMs));
});

test('normalizes legacy queued per-part course IDs from the stable Bilibili media identity', async () => {
  let received;
  const coordinator = makeCoordinator({
    appendMany: async (input) => {
      received = input;
      return { appended: 2, total: 2 };
    },
  });
  const job = makeJob({ courseId: 'bilibili:BV1xx411c7mD#p1' });
  await coordinator.persistCourseTranscriptArchive(job, bundle);
  assert.equal(received.courseId, 'bilibili:BV1xx411c7mD');
});

test('archive write failure blocks generation instead of discarding historical evidence', async () => {
  const blocked = [];
  const coordinator = makeCoordinator({
    appendMany: async () => { throw new Error('disk full'); },
  }, blocked);
  const result = await coordinator.persistCourseTranscriptArchive(makeJob(), bundle);

  assert.equal(result.ok, false);
  assert.equal(result.blocked, true);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0][0], 'job-p1-segment-3');
  assert.equal(blocked[0][1], 'transcript-archive');
  assert.match(blocked[0][2], /disk full/);
});

test('missing course or target identity is blocked without writing a partial archive row', async () => {
  let writes = 0;
  const blocked = [];
  const coordinator = makeCoordinator({
    appendMany: async () => { writes += 1; },
  }, blocked);
  const result = await coordinator.persistCourseTranscriptArchive(
    makeJob({ courseId: null, targetPath: null }),
    bundle,
  );

  assert.equal(result.ok, false);
  assert.equal(writes, 0);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0][1], 'transcript-archive');
});

test('empty subtitle and ASR bundles do not create empty archive revisions', async () => {
  let writes = 0;
  const coordinator = makeCoordinator({
    appendMany: async () => { writes += 1; },
  });
  const result = await coordinator.persistCourseTranscriptArchive(makeJob(), {
    subtitles: [],
    transcripts: [],
  });
  assert.deepEqual(result, { ok: true, appended: 0, total: 0 });
  assert.equal(writes, 0);
});

test('tests and compatibility callers without a configured archive remain non-breaking', async () => {
  const coordinator = makeCoordinator(null);
  assert.deepEqual(
    await coordinator.persistCourseTranscriptArchive(makeJob(), bundle),
    { ok: true, skipped: true },
  );
});
