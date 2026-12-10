'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const PipelineCoordinator = require('../application/pipeline-coordinator').PipelineCoordinator;
const { createCourseSemanticTimelineStore } = require('../infrastructure/course-semantic-timeline-store');

function makeJob(overrides = {}) {
  return {
    schemaVersion: 2,
    jobId: 'job-timeline-1',
    courseId: 'bilibili:BV1xx411c7mD',
    sessionId: 'session-p2',
    segmentId: 'segment-1',
    status: 'committed',
    targetPath: '课程/模拟电子技术.md',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_100,
    media: {
      provider: 'bilibili',
      sourceKey: 'bilibili:BV1xx411c7mD#p2',
      videoId: 'BV1xx411c7mD',
      pageId: 'p2',
      durationMs: 600_000,
    },
    evidence: {
      bundle: {
        range: { startMs: 10_000, endMs: 20_000 },
        subtitles: [{
          id: 'sub-001-10000',
          startMs: 10_000,
          endMs: 11_000,
          sourceStartMs: 9_500,
          sourceEndMs: 11_500,
          text: '共射极放大电路的电压增益',
        }],
        transcripts: [{
          id: 'asr-11500-14000',
          startMs: 11_500,
          endMs: 14_000,
          text: '负载电阻影响电压增益',
          source: 'asr',
        }],
        frames: [],
      },
    },
    draft: {
      section: { action: 'continue', sectionId: 'sec-amplifier' },
      markdown: '正文',
      evidenceRefs: ['sub-001-10000'],
      contextDelta: {
        concepts: [{
          name: '共射极放大电路',
          definitionSummary: '利用晶体管实现电压放大',
          evidenceRefs: ['sub-001-10000', 'asr-11500-14000'],
        }],
      },
    },
    contextSectionPath: ['第三章 放大电路'],
    ...overrides,
  };
}

function makeStore() {
  const files = new Map();
  const store = createCourseSemanticTimelineStore({
    read: async (courseId) => files.get(courseId) ?? null,
    write: async (courseId, text) => { files.set(courseId, text); },
  });
  return { store, files };
}

test('recordSemanticTimeline writes verified rows once and records a recovery marker', async () => {
  const { store } = makeStore();
  const patches = [];
  const coordinator = Object.create(PipelineCoordinator.prototype);
  coordinator.semanticTimelineStore = store;
  coordinator.jobStore = {
    patch: async (jobId, fields) => { patches.push({ jobId, fields }); },
  };

  const current = makeJob();
  const first = await coordinator.recordSemanticTimeline(current, current.draft);
  const retry = await coordinator.recordSemanticTimeline(current, current.draft);
  assert.equal(first.appended, 1);
  assert.equal(first.rejected, 0);
  assert.equal(retry.appended, 0);
  assert.equal(retry.total, 1);
  assert.equal(patches.length, 2);
  assert.ok(Number.isSafeInteger(patches[0].fields.semanticTimelineRecordedAtMs));
  assert.equal(patches[0].fields.semanticTimelineRejectedCount, 0);

  const entries = await store.all({
    courseId: 'bilibili:BV1xx411c7mD',
    targetPath: '课程/模拟电子技术.md',
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].startMs, 9_500);
  assert.equal(entries[0].endMs, 14_000);
  assert.equal(entries[0].pageId, 'p2');
});

test('recordSemanticTimeline persists a rejection marker but never fabricates invalid refs', async () => {
  const { store } = makeStore();
  const patches = [];
  const coordinator = Object.create(PipelineCoordinator.prototype);
  coordinator.semanticTimelineStore = store;
  coordinator.jobStore = {
    patch: async (_jobId, fields) => { patches.push(fields); },
  };
  const current = makeJob({
    draft: {
      section: { action: 'continue', sectionId: 'sec-amplifier' },
      markdown: '正文',
      evidenceRefs: ['sub-001-10000'],
      contextDelta: {
        concepts: [{ name: '虚构概念', evidenceRefs: ['invented-evidence-id'] }],
      },
    },
  });

  const result = await coordinator.recordSemanticTimeline(current, current.draft);
  assert.equal(result.appended, 0);
  assert.equal(result.rejected, 1);
  assert.equal(patches[0].semanticTimelineRejectedCount, 1);
  assert.equal((await store.all({ courseId: 'bilibili:BV1xx411c7mD' })).length, 0);
});

test('backfill only processes committed jobs for the exact course and target note', async () => {
  const { store } = makeStore();
  const jobs = [
    makeJob({ jobId: 'committed-match' }),
    makeJob({ jobId: 'queued', status: 'queued' }),
    makeJob({ jobId: 'other-note', targetPath: '课程/另一篇.md' }),
    makeJob({
      jobId: 'other-course',
      courseId: 'bilibili:BVOTHER12345',
      media: {
        provider: 'bilibili',
        sourceKey: 'bilibili:BVOTHER12345#p2',
        videoId: 'BVOTHER12345',
        pageId: 'p2',
        durationMs: 600_000,
      },
    }),
    makeJob({ jobId: 'already-recorded', semanticTimelineRecordedAtMs: 1_700_000_000_000 }),
  ];
  const patched = [];
  const coordinator = Object.create(PipelineCoordinator.prototype);
  coordinator.semanticTimelineStore = store;
  coordinator.jobStore = {
    all: async () => jobs,
    patch: async (jobId, fields) => { patched.push({ jobId, fields }); },
  };

  const result = await coordinator.backfillSemanticTimeline({
    courseId: 'bilibili:BV1xx411c7mD',
    targetPath: '课程/模拟电子技术.md',
  });
  assert.equal(result.scanned, 1);
  assert.equal(result.appended, 1);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(patched.map((row) => row.jobId), ['committed-match']);
});

test('COMMITTING recovery replays semantic timeline append before confirming COMMITTED', async () => {
  const { digest } = require('../application/pipeline-coordinator');
  const order = [];
  const coordinator = Object.create(PipelineCoordinator.prototype);
  coordinator.notes = { read: async () => '# note already committed' };
  coordinator.recordSemanticTimeline = async (job, draft) => {
    order.push('semantic-timeline');
    assert.equal(draft.contextDelta.concepts[0].name, '共射极放大电路');
    return { appended: 0 };
  };
  coordinator.recordCoverage = async () => { order.push('coverage'); };
  coordinator.transitionOrThrow = async (_jobId, status) => {
    order.push('status:' + status);
    return { status };
  };
  coordinator.emit = () => {};
  coordinator.stateErrors = [];

  const current = makeJob({
    status: 'committing',
    expectedNoteDigest: digest('# note already committed'),
  });
  const result = await coordinator.acknowledgeCommitted(current);

  assert.equal(result.ok, true);
  assert.equal(result.status, 'committed');
  assert.ok(order.indexOf('semantic-timeline') < order.indexOf('coverage'));
  assert.ok(order.indexOf('coverage') < order.indexOf('status:committed'));
});

function commitHarness({ failTimeline = false } = {}) {
  const order = [];
  const coordinator = Object.create(PipelineCoordinator.prototype);
  coordinator.jobStore = { get: async () => null };
  coordinator.stateErrors = [];
  coordinator.emit = () => {};
  coordinator.interruptKind = () => null;
  coordinator.enrichVisuals = async (_job, draft) => draft;
  coordinator.sanitizeDraftEmbeds = async (draft) => draft;
  coordinator.recordPostSanitizationVisualDiagnostics = async () => {};
  coordinator.recordCommittedNoteVisualDiagnostics = async () => {};
  coordinator.recordSemanticTimeline = async () => {
    order.push('semantic-timeline');
    if (failTimeline) throw new Error('timeline disk full');
  };
  coordinator.recordCoverage = async () => { order.push('coverage'); };
  coordinator.notes = {
    commit: async () => { order.push('markdown-commit'); },
  };
  coordinator.assembler = {
    existingSections: () => [],
    normalizeSection: (draft) => draft,
    assembleBlock: () => 'assembled',
    mergeIntoNote: (raw) => raw + '\nassembled',
    validateAssembly: () => ({ ok: true }),
  };
  coordinator.transitionOrThrow = async (_jobId, status) => {
    order.push('status:' + status);
    return { status };
  };
  return { coordinator, order };
}

test('semantic timeline is committed after Markdown and before coverage/COMMITTED', async () => {
  const { coordinator, order } = commitHarness();
  const result = await coordinator.commitDraft(
    makeJob({ status: 'generated' }),
    makeJob().draft,
    { rawSnapshot: '# Existing note' },
  );
  assert.equal(result.ok, true);
  assert.ok(order.indexOf('markdown-commit') < order.indexOf('semantic-timeline'));
  assert.ok(order.indexOf('semantic-timeline') < order.indexOf('coverage'));
  assert.ok(order.indexOf('coverage') < order.indexOf('status:committed'));
});

test('timeline write failure leaves a recoverable COMMITTING task and does not confirm coverage', async () => {
  const { coordinator, order } = commitHarness({ failTimeline: true });
  const result = await coordinator.commitDraft(
    makeJob({ status: 'generated' }),
    makeJob().draft,
    { rawSnapshot: '# Existing note' },
  );
  assert.equal(result.ok, false);
  assert.equal(result.status, 'committing');
  assert.equal(result.recoverable, true);
  assert.equal(result.noteCommitted, true);
  assert.ok(order.includes('markdown-commit'));
  assert.ok(order.includes('semantic-timeline'));
  assert.ok(!order.includes('coverage'));
  assert.ok(!order.includes('status:committed'));
});
