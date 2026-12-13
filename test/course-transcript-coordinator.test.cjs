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

test('archives original subtitle media times rather than task-clipped boundaries', async () => {
  const { createCourseTranscriptStore } = require('../infrastructure/course-transcript-store');
  let raw = null;
  const store = createCourseTranscriptStore({
    read: async () => raw,
    write: async (_courseId, text) => { raw = text; },
  });
  const coordinator = makeCoordinator(store);
  const clipped = {
    subtitles: [{
      startMs: 18_000,
      endMs: 20_000,
      sourceStartMs: 18_000,
      sourceEndMs: 22_000,
      text: '跨片段完整字幕',
    }],
    transcripts: [],
  };
  await coordinator.persistCourseTranscriptArchive(makeJob(), clipped);
  const [entry] = await store.all({ courseId: 'bilibili:BV1xx411c7mD' });
  assert.equal(entry.startMs, 18_000);
  assert.equal(entry.endMs, 22_000);
});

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

test('generateAndCommit durably archives evidence before the model generation call', async () => {
  const order = [];
  let archivedInput;
  let archiveQuery;
  let promptArgs;
  const jobPatches = [];
  const historicalRow = {
    courseId: 'bilibili:BV1xx411c7mD',
    targetPath: '课程/模拟电子技术.md',
    sourceKey: 'bilibili:BV1xx411c7mD#p1',
    provider: 'bilibili',
    videoId: 'BV1xx411c7mD',
    pageId: 'p1',
    evidenceType: 'subtitle',
    source: 'subtitle',
    startMs: 1_000,
    endMs: 9_000,
    text: '电流源的输出电阻与负载有关',
  };
  const coordinator = makeCoordinator({
    appendMany: async (input) => {
      order.push('archive');
      archivedInput = input;
      return { appended: 2, total: 2 };
    },
    all: async (query) => {
      order.push('retrieve');
      archiveQuery = query;
      return [historicalRow];
    },
  });
  const job = makeJob({
    attempts: 0,
    createdAtMs: 1_700_000_000_000,
    evidence: { bundle: { ...bundle } },
  });
  coordinator.notes = { read: async () => '# 课程笔记\n' };
  coordinator.jobStore = { patch: async (_jobId, patch) => { jobPatches.push(patch); } };
  coordinator.stateErrors = [];
  coordinator.cancelRequested = new Set();
  coordinator.abort = new AbortController();
  coordinator.generating = 0;
  coordinator.emit = () => {};
  coordinator.transitionOrThrow = async (_jobId, _status, patch) => ({ ...job, ...patch });
  coordinator.assembler = { existingSections: () => [] };
  coordinator.context = {
    rebuildFromMarkdown: () => ({}),
    buildContextView: () => '历史章节摘要',
  };
  coordinator.prompt = {
    PROMPT_VERSION: 'test',
    DEFAULT_OUTPUT_LANGUAGE: 'zh-CN',
    buildUserMessage: (args) => {
      promptArgs = args;
      return 'message';
    },
    normalizePreference: (value) => String(value ?? ''),
    normalizeOutputLanguage: (value) => String(value || 'zh-CN'),
    preferenceHash: () => 'hash',
  };
  coordinator.evidence = { buildSequence: () => 'direct evidence' };
  coordinator.model = { name: 'test-model' };
  coordinator.generateWithRetry = async () => {
    order.push('generate');
    return {
      ok: true,
      draft: { markdown: 'draft' },
      preference: '',
      outputLanguage: 'zh-CN',
      requestParams: {},
    };
  };
  coordinator.commitDraft = async () => ({ ok: true, status: 'committed' });

  const result = await coordinator.generateAndCommit(job, {
    ...bundle,
    range: { startMs: 10_000, endMs: 20_000 },
    incrementalRanges: [{ startMs: 10_000, endMs: 20_000 }],
  });

  assert.deepEqual(order, ['archive', 'retrieve', 'generate']);
  assert.deepEqual(archiveQuery, {
    courseId: 'bilibili:BV1xx411c7mD',
    targetPath: '课程/模拟电子技术.md',
  });
  assert.equal(archivedInput.courseId, 'bilibili:BV1xx411c7mD');
  // The full strategy now carries the complete note plus the whole history transcript,
  // and this ordering is the cache-friendly behavior contract.
  assert.equal(promptArgs.courseNoteContext, '# 课程笔记\n');
  assert.match(promptArgs.historicalTranscript, /电流源的输出电阻与负载有关/);
  assert.match(promptArgs.contextView, /历史章节摘要/);
  assert.match(promptArgs.historicalEvidence, /P1 00:01–00:09/);
  assert.match(promptArgs.historicalEvidence, /电流源的输出电阻与负载有关/);
  assert.match(promptArgs.sequence, /direct evidence/);
  const retrievalPatch = jobPatches.find((patch) => patch.transcriptRetrieval);
  assert.ok(retrievalPatch, '检索摘要必须写进 JobStore 以便事后复盘');
  assert.equal(retrievalPatch.transcriptRetrieval.selected, 1);
  assert.equal(retrievalPatch.transcriptRetrieval.source, 'course-transcript-archive');
  assert.equal(archivedInput.subtitles.length, 1);
  assert.equal(archivedInput.transcripts.length, 1);
  assert.deepEqual(result, { ok: true, status: 'committed' });
  assert.equal(coordinator.generating, 0);
});

test('generateAndCommit never calls the model when the durable transcript archive fails', async () => {
  const blocked = [];
  const coordinator = makeCoordinator({
    appendMany: async () => { throw new Error('archive disk failure'); },
  }, blocked);
  const job = makeJob({
    attempts: 0,
    createdAtMs: 1_700_000_000_000,
    evidence: { bundle: { ...bundle } },
  });
  let modelCalls = 0;
  coordinator.notes = { read: async () => '# 课程笔记\n' };
  coordinator.jobStore = { patch: async () => {} };
  coordinator.stateErrors = [];
  coordinator.generating = 0;
  coordinator.emit = () => {};
  coordinator.generateWithRetry = async () => { modelCalls += 1; return { ok: true }; };

  const result = await coordinator.generateAndCommit(job, {
    ...bundle,
    range: { startMs: 10_000, endMs: 20_000 },
    incrementalRanges: [{ startMs: 10_000, endMs: 20_000 }],
  });

  assert.equal(result.blocked, true);
  assert.equal(modelCalls, 0, '档案未持久化时不得消耗模型额度');
  assert.equal(blocked.length, 1);
  assert.match(blocked[0][2], /archive disk failure/);
  assert.equal(coordinator.generating, 0);
});

test('tests and compatibility callers without a configured archive remain non-breaking', async () => {
  const coordinator = makeCoordinator(null);
  assert.deepEqual(
    await coordinator.persistCourseTranscriptArchive(makeJob(), bundle),
    { ok: true, skipped: true },
  );
});
