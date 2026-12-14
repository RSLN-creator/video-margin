'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { PipelineCoordinator } = require('../application/pipeline-coordinator');
const { StudySessionState, statusLabel } = require('../application/study-session-state');
const { JobStore } = require('../infrastructure/job-store');
const { AssetStore } = require('../infrastructure/asset-store');
const assembler = require('../note/markdown-assembler');
const contextLib = require('../domain/course-context');
const evidenceLib = require('../ai/evidence-builder');
const parserLib = require('../ai/response-parser');
const retryLib = require('../ai/retry-policy');
const promptLib = require('../ai/prompts/follow-note');
const embedSanitizer = require('../note/embed-sanitizer');
const { JOB_STATUS, BLOCK_REASON, createMediaFingerprint } = require('../contracts');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const START_NOTE = '---\nvideo: BV1xx\n---\n\n## 随堂笔记\n\n- **00:00** [跳转](x)\n\n  手写内容要保留。\n';
const NOTE_PATH = '课程/数字逻辑.md';

/**
 * In-memory vault: notes are stored by path, with separate stores for the job ledger and attachments.
 * Create a new harness with the same storage object to simulate plugin restart and instance destruction.
 */
function makeStorage(initialNote = START_NOTE) {
  return {
    notes: new Map([[NOTE_PATH, initialNote]]),
    jobText: null,
    assets: new Map(),
    writes: 0,
    /** Make the next assetStore.exists call return false to simulate a missing attachment. */
    missingAssets: new Set(),
  };
}

function makeHarness({ model = null, storage = null, noteReads = null } = {}) {
  const store = storage || makeStorage();
  const reads = noteReads || [];

  const jobStore = new JobStore({
    read: async () => store.jobText,
    write: async (text) => { store.jobText = text; },
    backup: async () => {},
  });

  const assetStore = new AssetStore({
    exists: async (path) => !store.missingAssets.has(path) && store.assets.has(path),
    mkdir: async () => {},
    writeBinary: async (path, buffer) => { store.assets.set(path, buffer); },
    usedBytes: async () => [...store.assets.values()].reduce((s, b) => s + b.length, 0),
    baseDir: 'assets',
  });

  const notes = {
    read: async (path) => {
      reads.push(path);
      const text = store.notes.get(path);
      return text === undefined ? null : text;
    },
    commit: async (job, raw, text) => {
      const path = job?.targetPath;
      if (store.notes.get(path) !== raw) throw new Error('笔记在提交前已改变');
      store.notes.set(path, text);
      store.writes += 1;
    },
  };

  const coordinator = new PipelineCoordinator({
    jobStore,
    assetStore,
    model: model || {
      name: 'fake-model',
      generate: async () => ({
        raw: JSON.stringify({
          section: { action: 'start', sectionId: 'sec-1', title: '2.1 与运算' },
          markdown: '与运算要求两者都为 1。',
          evidenceRefs: ['sub-001'],
          contextDelta: { concepts: [{ name: '与运算', definitionSummary: '两者都为 1 才为 1', evidenceRefs: ['sub-001'] }] },
        }),
        finishReason: 'stop',
      }),
    },
    assembler,
    context: contextLib,
    notes,
    evidence: evidenceLib,
    parser: parserLib,
    retry: retryLib,
    prompt: promptLib,
    sleep: async () => {},
    // The citation allowlist filter is a required dependency (S6-C); construction must fail when it is missing.
    embedSanitizer,
  });

  return {
    coordinator, jobStore, assetStore, notes, storage: store, reads,
    get note() { return store.notes.get(NOTE_PATH); },
    get writes() { return store.writes; },
  };
}

const media = createMediaFingerprint({ provider: 'bilibili', sourceKey: 'bilibili:BV1xx#p1', durationMs: 3600000 });

function ingestInput(overrides = {}) {
  return {
    jobId: 'job-1',
    courseId: 'course-1',
    sessionId: 'session-1',
    segmentId: 'seg:bilibili:BV1xx#p1:0-45000',
    media,
    targetPath: NOTE_PATH,
    range: { startMs: 0, endMs: 45000 },
    samples: [
      { t: 0, dataUrl: PNG, feature: Array(576).fill(10) },
      { t: 20000, dataUrl: PNG, feature: Array(576).fill(80) },
      { t: 45000, dataUrl: PNG, feature: Array(576).fill(90) },
    ],
    subtitles: [{ id: 'sub-001', startMs: 0, endMs: 20000, text: '与运算要求两者都为 1' }],
    nowMs: 0,
    ...overrides,
  };
}

/** Model stub that returns different responses based on the call index. */
function scriptedModel(responses) {
  const calls = [];
  return {
    name: 'scripted',
    calls,
    generate: async (request) => {
      calls.push(request);
      const next = responses[Math.min(calls.length - 1, responses.length - 1)];
      if (typeof next === 'function') return next(request, calls.length);
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

const goodDraft = (sectionId = 'sec-1', title = '2.1 与运算') => ({
  raw: JSON.stringify({
    section: { action: 'start', sectionId, title },
    markdown: '与运算要求两者都为 1。',
    evidenceRefs: ['sub-001'],
  }),
  finishReason: 'stop',
});

/* ------------------------------------------------------------------ */
/* Core pipeline                                                         */
/* ------------------------------------------------------------------ */

test('完整链路：采集 → 落盘 → 入队 → 生成 → 组装 → 提交', async () => {
  const h = makeHarness();
  const { job, bundle } = await h.coordinator.ingest(ingestInput());

  assert.equal(job.status, JOB_STATUS.QUEUED);
  assert.equal(job.targetPath, NOTE_PATH, '任务必须记录目标笔记路径');
  assert.ok(h.storage.assets.size >= 1, '截图必须已落盘');
  assert.equal(bundle.subtitles.length, 1);

  const result = await h.coordinator.process('job-1', { bundle, title: '数字逻辑' });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.status, JOB_STATUS.COMMITTED);

  const final = await h.jobStore.get('job-1');
  assert.equal(final.status, JOB_STATUS.COMMITTED);
  assert.equal(h.writes, 1, '正文只追加一次');
  assert.ok(h.note.includes('### 2.1 与运算'), '新章节标题写入');
  assert.ok(h.note.includes('手写内容要保留。'), '手写内容不变');
});

test('课程完成后可从已提交草稿恢复视觉来源与许可元数据', async () => {
  const h = makeHarness();
  const { bundle } = await h.coordinator.ingest(ingestInput());
  const visual = {
    path: bundle.frames[0].path,
    assetId: bundle.frames[0].assetId,
    visualId: 'crop:segment-1',
    source: 'external',
    kind: 'diagram',
    atMs: bundle.frames[0].atMs,
    relatedTopic: '与运算结构图',
    provenance: { pageUrl: 'https://example.org/diagram', author: 'A' },
    license: { status: 'open', licenseUrl: 'https://example.org/license' },
  };
  let visualCalls = 0;
  h.coordinator.visualBridge = {
    async enrich(_job, draft) {
      visualCalls += 1;
      return {
        draft: { ...draft, markdown: `${draft.markdown}\n\n![[${visual.path}]]`, visualAssets: [visual] },
        visual: { outcome: 'succeeded' },
      };
    },
  };

  const result = await h.coordinator.process('job-1', { bundle, title: '数字逻辑' });
  assert.equal(result.status, JOB_STATUS.COMMITTED);
  const committed = await h.jobStore.get('job-1');
  assert.equal(visualCalls, 1);
  assert.equal(committed.draft.visualAssets[0].provenance.pageUrl, 'https://example.org/diagram');
  assert.equal(committed.draft.visualAssets[0].license.licenseUrl, 'https://example.org/license');
});

test('证据顺序：字幕与截图按媒体时间交错', async () => {
  const h = makeHarness();
  const { bundle } = await h.coordinator.ingest(ingestInput());
  const seq = evidenceLib.buildSequence(bundle);
  const lines = seq.split('\n').slice(1);
  // The first line must be the subtitle at 00:00, followed by the screenshot at 00:00 or 00:20.
  assert.match(lines[0], /字幕/);
  assert.match(lines[0], /00:00\.0/);
  assert.ok(seq.includes('00:20.0'), '中间帧出现在序列中');
});

test('重复处理同一任务不重复写入（幂等）', async () => {
  const h = makeHarness();
  const { bundle } = await h.coordinator.ingest(ingestInput());
  await h.coordinator.process('job-1', { bundle });
  const afterFirst = h.note;
  const again = await h.coordinator.process('job-1', { bundle });
  assert.equal(again.ok, true);
  assert.equal(h.note, afterFirst, '第二次处理不改动笔记');
  assert.equal(h.writes, 1);
});

test('模型报错时不提交，任务保留可重试', async () => {
  let calls = 0;
  const h = makeHarness({
    model: {
      name: 'flaky',
      generate: async () => { calls += 1; throw new Error('Failed to fetch'); },
    },
  });
  const { bundle } = await h.coordinator.ingest(ingestInput());
  const result = await h.coordinator.process('job-1', { bundle });
  assert.equal(result.ok, false);
  assert.ok(calls >= 1);
  assert.equal(h.writes, 0, '失败不得写入');
  const job = await h.jobStore.get('job-1');
  // Network failures indicate temporary environment unavailability, not invalid lesson content.
  // Keep the job at BLOCKED(retry-exhausted) for manual requeue after connectivity returns rather than marking it terminal FAILED;
  // otherwise no one would resume the segment when the network recovers, causing silent content loss.
  assert.equal(job.status, JOB_STATUS.BLOCKED, `网络故障必须保留可继续，实际 ${job.status}`);
  assert.equal(job.blockReason, BLOCK_REASON.RETRY_EXHAUSTED);
  assert.equal((await h.jobStore.all()).length, 1);
});

test('模型返回截断 JSON 时拒绝写入', async () => {
  const h = makeHarness({
    model: {
      name: 'truncating',
      generate: async () => ({ raw: '{"section": {"action": "start"', finishReason: 'length' }),
    },
  });
  const { bundle } = await h.coordinator.ingest(ingestInput());
  const result = await h.coordinator.process('job-1', { bundle });
  assert.equal(result.ok, false);
  assert.equal(h.writes, 0);
});

test('模型引用不存在的证据时拒绝写入', async () => {
  const h = makeHarness({
    model: {
      name: 'hallucinating',
      generate: async () => ({
        raw: JSON.stringify({
          section: { action: 'continue', sectionId: 'sec-1' },
          markdown: '编造内容',
          evidenceRefs: ['sub-999'],
        }),
        finishReason: 'stop',
      }),
    },
  });
  const { bundle } = await h.coordinator.ingest(ingestInput());
  const result = await h.coordinator.process('job-1', { bundle });
  assert.equal(result.ok, false);
  assert.equal(h.writes, 0);
});

test('笔记在提交前被改动时拒绝覆盖', async () => {
  // The user manually edits the note during processing, after model generation but before commit.
  const h = makeHarness({
    model: {
      name: 'slow',
      generate: async () => {
        h.storage.notes.set(NOTE_PATH, `${h.note}\n用户在处理过程中新加的一行。\n`);
        return {
          raw: JSON.stringify({
            section: { action: 'start', sectionId: 'sec-1', title: '2.1 与运算' },
            markdown: '与运算要求两者都为 1。',
            evidenceRefs: ['sub-001'],
          }),
          finishReason: 'stop',
        };
      },
    },
  });
  const { bundle } = await h.coordinator.ingest(ingestInput());
  const result = await h.coordinator.process('job-1', { bundle });
  assert.equal(result.ok, false, '并发编辑必须被拦截');
  assert.match(result.reason, /已改变|写入失败/);
  assert.ok(h.note.includes('用户在处理过程中新加的一行。'), '用户的编辑必须保留');
  const job = await h.jobStore.get('job-1');
  assert.notEqual(job.status, JOB_STATUS.COMMITTED, '未提交不得标记完成');
});

/* ------------------------------------------------------------------ */
/* P0.6 failure recovery (eight core scenarios)                           */
/* ------------------------------------------------------------------ */

test('① 重启后凭磁盘恢复：不传 bundle 也能完成处理，写入正确 targetPath', async () => {
  const storage = makeStorage();
  const first = makeHarness({ storage });
  await first.coordinator.ingest(ingestInput());

  // Destroy the instances and create a new coordinator and JobStore; share only persisted storage.
  const reads = [];
  const second = makeHarness({ storage, noteReads: reads });
  const resume = await second.coordinator.resume();
  assert.equal(resume.ok, true, JSON.stringify(resume.errors));
  assert.equal(resume.resumable, 1);
  assert.equal((await second.jobStore.get('job-1')).status, JOB_STATUS.QUEUED);

  const result = await second.coordinator.process('job-1', {});
  assert.equal(result.ok, true, result.reason);
  assert.equal((await second.jobStore.get('job-1')).status, JOB_STATUS.COMMITTED);
  assert.ok(second.note.includes('### 2.1 与运算'), '重启后仍能写入正文');
  assert.ok(reads.every((path) => path === NOTE_PATH), '读写的都是任务记录里的目标路径');
  assert.equal(second.storage.notes.size, 1, '不得写入第二个文件');
});

test('② GENERATED + 已存草稿：重启后直接提交，不再调用模型', async () => {
  const storage = makeStorage();
  const model = scriptedModel([goodDraft()]);
  const first = makeHarness({ storage, model });
  await first.coordinator.ingest(ingestInput());
  // Generation succeeds but remains in generated, simulating shutdown before note writing.
  const draft = JSON.parse(goodDraft().raw);
  await first.jobStore.transition('job-1', JOB_STATUS.GENERATING, { attempts: 1 });
  await first.jobStore.transition('job-1', JOB_STATUS.GENERATED, {
    draft,
    noteBaseDigest: require('node:crypto').createHash('sha256')
      .update(START_NOTE.replace(/\r\n/g, '\n')).digest('hex'),
    targetPath: NOTE_PATH,
  });

  const second = makeHarness({ storage, model });
  const result = await second.coordinator.process('job-1', {});
  assert.equal(result.ok, true, result.reason);
  assert.equal((await second.jobStore.get('job-1')).status, JOB_STATUS.COMMITTED);
  assert.equal(model.calls.length, 0, '有草稿时绝不重新请求模型');
  assert.equal(second.writes, 1, '只写入一次');
});

test('②b GENERATED 但草稿丢失：回队列重新生成，不会卡死', async () => {
  const storage = makeStorage();
  const model = scriptedModel([goodDraft()]);
  const first = makeHarness({ storage, model });
  await first.coordinator.ingest(ingestInput());
  await first.jobStore.transition('job-1', JOB_STATUS.GENERATING, { attempts: 1 });
  // Simulate a legacy job that reached generated without a saved draft.
  await first.jobStore.transition('job-1', JOB_STATUS.GENERATED, { targetPath: NOTE_PATH });

  const second = makeHarness({ storage, model });
  const result = await second.coordinator.process('job-1', {});
  assert.equal(result.ok, true, result.reason);
  assert.equal((await second.jobStore.get('job-1')).status, JOB_STATUS.COMMITTED);
  assert.equal(model.calls.length, 1, '无草稿时才允许重新生成一次');

  // The scheduler must also be able to advance this job rather than skipping it.
  const third = makeHarness({ storage: makeStorage(), model });
  await third.coordinator.ingest(ingestInput());
  await third.jobStore.transition('job-1', JOB_STATUS.GENERATING, { attempts: 1 });
  await third.jobStore.transition('job-1', JOB_STATUS.GENERATED, {});
  const drained = await third.coordinator.drain();
  assert.equal(drained.processed, 1, 'GENERATED 任务必须被调度器选中');
  assert.equal((await third.jobStore.get('job-1')).status, JOB_STATUS.COMMITTED);
});

test('③ 模型持续截断：进入 BLOCKED，不写正文，不无限重试', async () => {
  const model = scriptedModel([{ raw: '{"section":', finishReason: 'length' }]);
  const h = makeHarness({ model });
  const { bundle } = await h.coordinator.ingest(ingestInput());

  const result = await h.coordinator.process('job-1', { bundle });
  assert.equal(result.ok, false);
  assert.equal(result.status, JOB_STATUS.BLOCKED);
  assert.equal(result.blockReason, BLOCK_REASON.TRUNCATED);
  assert.equal(h.writes, 0, '截断不得写入任何正文');

  const job = await h.jobStore.get('job-1');
  assert.equal(job.status, JOB_STATUS.BLOCKED);
  assert.deepEqual(job.range, { startMs: 0, endMs: 45000 }, '原始时间范围必须完整保留');
  assert.equal(job.evidence.bundle.subtitles.length, 1, '证据必须完整保留');

  // The automatic scheduler must not retry BLOCKED jobs.
  const before = model.calls.length;
  const drained = await h.coordinator.drain();
  assert.equal(drained.processed, 0, 'BLOCKED 任务不进入自动调度');
  assert.equal(model.calls.length, before, '不得再发起模型请求');

  // After resolving the issue, the user may requeue the job manually.
  const requeued = await h.coordinator.requeue('job-1');
  assert.equal(requeued.status, JOB_STATUS.QUEUED);
  assert.equal((await h.jobStore.get('job-1')).blockReason, null);
});

test('④ 卸载取消：模型 signal 被中断，之后不得继续提交', async () => {
  let sawAbort = false;
  const model = {
    name: 'slow',
    generate: async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      sawAbort = Boolean(request.signal?.aborted);
      return goodDraft();
    },
  };
  const h = makeHarness({ model });
  const { bundle } = await h.coordinator.ingest(ingestInput());

  const running = h.coordinator.process('job-1', { bundle });
  await new Promise((resolve) => setTimeout(resolve, 10));
  h.coordinator.dispose();
  const result = await running;

  assert.equal(sawAbort, true, 'dispose 必须真正中断在途请求');
  assert.equal(result.ok, false);
  assert.equal(h.writes, 0, '取消后不得写入笔记');
  const job = await h.jobStore.get('job-1');
  assert.equal(job.status, JOB_STATUS.QUEUED, '卸载属于中断，不是用户取消，任务保留可恢复');
});

test('⑤ 无字幕 + 截断：不抛 TypeError，不丢任务', async () => {
  const model = scriptedModel([{ raw: '{"section":', finishReason: 'length' }]);
  const h = makeHarness({ model });
  const { bundle } = await h.coordinator.ingest(ingestInput({ subtitles: [] }));

  const result = await h.coordinator.process('job-1', { bundle });
  assert.equal(result.ok, false);
  assert.equal(result.status, JOB_STATUS.BLOCKED, '无字幕课堂同样进入待处理，而不是崩溃');
  assert.equal(h.writes, 0);
  assert.equal((await h.jobStore.all()).length, 1, '任务不得消失');
  assert.equal(h.coordinator.generating, 0, '生成计数必须归零');
});

test('⑥ CAPTURED 任务经合法迁移恢复到可处理状态', async () => {
  const h = makeHarness();
  const { bundle } = await h.coordinator.ingest(ingestInput());
  // Return the job to captured to simulate shutdown after capture but before queue insertion.
  await h.jobStore.transition('job-1', JOB_STATUS.BLOCKED, { blockReason: BLOCK_REASON.EVIDENCE_MISSING });
  const captured = await h.jobStore.get('job-1');
  assert.equal(captured.status, JOB_STATUS.BLOCKED);

  const resume = await h.coordinator.resume();
  assert.equal(resume.ok, true);
  assert.equal(resume.blocked, 1, 'BLOCKED 计入 blocked，不计入 resumable');
  assert.equal((await h.jobStore.get('job-1')).status, JOB_STATUS.BLOCKED, 'BLOCKED 不会被自动拉回队列');

  await h.coordinator.requeue('job-1');
  const result = await h.coordinator.process('job-1', { bundle });
  assert.equal(result.ok, true, result.reason);
});

test('⑥b 中断态在 resume 时走完整合法迁移回到 queued', async () => {
  const h = makeHarness();
  await h.jobStore.enqueue({
    schemaVersion: 2, jobId: 'a', courseId: 'c', sessionId: 's', segmentId: 'seg:x:0-1000',
    media, targetPath: NOTE_PATH, range: { startMs: 0, endMs: 1000 }, evidence: {}, status: JOB_STATUS.CAPTURED,
    attempts: 0, createdAtMs: 0, updatedAtMs: 0, lastError: null, promptVersion: null, model: null,
  });
  const resume = await h.coordinator.resume();
  assert.equal(resume.resumable, 1);
  assert.deepEqual(resume.errors, []);
  assert.equal((await h.jobStore.get('a')).status, JOB_STATUS.QUEUED);
});

test('⑦ 恢复提交时用户已改笔记：noteBaseDigest 不一致，拒绝覆盖', async () => {
  const storage = makeStorage();
  const model = scriptedModel([goodDraft()]);
  const first = makeHarness({ storage, model });
  await first.coordinator.ingest(ingestInput());
  const draft = JSON.parse(goodDraft().raw);
  const baseDigest = require('node:crypto').createHash('sha256')
    .update(START_NOTE.replace(/\r\n/g, '\n')).digest('hex');
  await first.jobStore.transition('job-1', JOB_STATUS.GENERATING, { attempts: 1 });
  await first.jobStore.transition('job-1', JOB_STATUS.GENERATED, { draft, noteBaseDigest: baseDigest, targetPath: NOTE_PATH });

  // The user edits the note while background generation is running.
  const edited = `${START_NOTE}\n用户自己补的一段推导。\n`;
  storage.notes.set(NOTE_PATH, edited);

  const second = makeHarness({ storage, model });
  const result = await second.coordinator.process('job-1', {});
  assert.equal(result.ok, false);
  assert.equal(result.status, JOB_STATUS.BLOCKED);
  assert.equal(result.blockReason, BLOCK_REASON.NOTE_CONFLICT);
  assert.equal(second.writes, 0, '不得覆盖用户编辑');
  assert.equal(storage.notes.get(NOTE_PATH), edited, '用户正文保持原样');
  assert.equal((await second.jobStore.get('job-1')).draft !== null, true, '草稿保留，供人工核对');
});

test('⑧ 存储失败：不得报告恢复或提交成功', async () => {
  const h = makeHarness({ model: scriptedModel([goodDraft()]) });
  const { bundle } = await h.coordinator.ingest(ingestInput());

  const original = h.jobStore.transition.bind(h.jobStore);
  h.jobStore.transition = async (jobId, to, patch) => {
    if (to === JOB_STATUS.COMMITTED) throw new Error('磁盘已满（测试注入）');
    return original(jobId, to, patch);
  };

  await assert.rejects(
    () => h.coordinator.process('job-1', { bundle }),
    /任务状态写入失败.*磁盘已满/,
    '提交状态写不进磁盘必须抛出，不能假装成功',
  );
  assert.equal((await h.jobStore.get('job-1')).status, JOB_STATUS.COMMITTING, '任务保留在原状态，未被谎报完成');
  assert.equal(h.writes, 1, '正文可能已写，但绝不标记 committed');

  // Use a job that genuinely requires migration to verify that write failures during resume count as errors rather than resumable jobs:
  // committing deliberately is not rolled back; process must reconcile it, so it cannot be used to test migration failure.
  const second = makeHarness({ model: scriptedModel([goodDraft()]) });
  await second.jobStore.enqueue({
    schemaVersion: 2, jobId: 'r1', courseId: 'c', sessionId: 's', segmentId: 'seg:x:0-1000',
    media, targetPath: NOTE_PATH, range: { startMs: 0, endMs: 1000 }, evidence: {}, status: JOB_STATUS.GENERATING,
    attempts: 0, createdAtMs: 0, updatedAtMs: 0, lastError: null, promptVersion: null, model: null,
  });
  second.jobStore.transition = async () => { throw new Error('磁盘已满（测试注入）'); };
  const resume = await second.coordinator.resume();
  assert.equal(resume.ok, false);
  assert.equal(resume.resumable, 0);
  assert.equal(resume.errors.length, 1);
  assert.match(resume.errors[0].message, /磁盘已满/);
});

/* ------------------------------------------------------------------ */
/* Target binding (scope clarified before P1 implementation)              */
/* ------------------------------------------------------------------ */

test('⑨ 未绑定目标的采集：停在 persisted，不写任何笔记，不丢证据', async () => {
  const h = makeHarness();
  const { job } = await h.coordinator.ingest(ingestInput({ targetPath: undefined }));
  assert.equal(job.status, JOB_STATUS.PERSISTED, '未绑定目标只能到 persisted');
  assert.equal(job.targetPath, null);

  // The scheduler must not pick up a job that has no target note.
  const drained = await h.coordinator.drain();
  assert.equal(drained.processed, 0, '没有目标的任务不得进入调度');
  assert.equal(h.writes, 0, '不得写进任何笔记');
  assert.equal(h.note, START_NOTE, '正文必须原样不动');

  // resume must report waiting-for-binding accurately; it is not an automatically recoverable job.
  const resume = await h.coordinator.resume();
  assert.equal(resume.unbound, 1);
  assert.equal(resume.resumable, 0);
  assert.equal((await h.jobStore.get('job-1')).status, JOB_STATUS.PERSISTED);
  assert.ok((await h.jobStore.get('job-1')).evidence.bundle, '证据必须完整保留');
});

test('⑩ 空字符串目标被拒绝——它与"未绑定"必须可区分', async () => {
  const h = makeHarness();
  await assert.rejects(
    () => h.coordinator.ingest(ingestInput({ targetPath: '  ' })),
    /必须是非空字符串/,
  );
  assert.equal((await h.jobStore.all()).length, 0, '拒绝后不得残留半个任务');
});

test('⑪ 绑定目标后才入队；改绑被拒绝，不会写到第二份笔记', async () => {
  const h = makeHarness();
  await h.coordinator.ingest(ingestInput({ targetPath: undefined }));

  const bound = await h.coordinator.bindTarget('job-1', NOTE_PATH);
  assert.equal(bound.ok, true);
  assert.equal(bound.status, JOB_STATUS.QUEUED, '绑定即入队');

  // Rebinding would write the same evidence segment into two notes and must be rejected.
  const rebind = await h.coordinator.bindTarget('job-1', '课程/模拟电路.md');
  assert.equal(rebind.ok, false);
  assert.match(rebind.reason, /不允许改绑/);

  const result = await h.coordinator.process('job-1', {});
  assert.equal(result.ok, true, result.reason);
  assert.equal(h.writes, 1);
  assert.ok(h.note.includes('### 2.1 与运算'));
  assert.equal(h.storage.notes.size, 1, '不得创建第二个笔记');
});

test('⑫ 未绑定任务跨重启：证据还在，绑定后仍能提交', async () => {
  const storage = makeStorage();
  const first = makeHarness({ storage });
  await first.coordinator.ingest(ingestInput({ targetPath: undefined }));

  // Destroy the instances and share only disk state.
  const second = makeHarness({ storage });
  const resume = await second.coordinator.resume();
  assert.equal(resume.unbound, 1, '重启后仍算等待绑定，不会被误当作可执行');
  assert.equal((await second.jobStore.get('job-1')).status, JOB_STATUS.PERSISTED);

  const bound = await second.coordinator.bindTarget('job-1', NOTE_PATH);
  assert.equal(bound.status, JOB_STATUS.QUEUED);
  const result = await second.coordinator.process('job-1', {});
  assert.equal(result.ok, true, result.reason);
  assert.ok(second.note.includes('### 2.1 与运算'), '重启并绑定后仍能写入正文');
  assert.equal(second.writes, 1);
});

test('⑬ 旧账本里无路径的 queued 任务：调度器不取，也不会被推成死锁', async () => {
  const h = makeHarness({ model: scriptedModel([goodDraft()]) });
  // Simulate a ledger written by an older version: evidence is complete, but targetPath was never recorded.
  const job = {
    schemaVersion: 2, jobId: 'legacy', courseId: 'course-1', sessionId: 'session-1',
    segmentId: 'seg:bilibili:BV1xx#p1:0-45000', media,
    range: { startMs: 0, endMs: 45000 },
    evidence: {
      bundle: {
        segmentId: 'seg:bilibili:BV1xx#p1:0-45000',
        range: { startMs: 0, endMs: 45000 },
        subtitles: [{ id: 'sub-001', startMs: 0, endMs: 20000, text: '与运算' }],
        frames: [], audioPath: null, sourceFingerprint: 'bilibili:BV1xx#p1',
      },
    },
    status: JOB_STATUS.QUEUED,
    attempts: 0, createdAtMs: 0, updatedAtMs: 0,
    lastError: null, promptVersion: null, model: null,
  };
  // Bypass enqueue validation and write directly to disk to reproduce a noncompliant ledger created by older code.
  h.storage.jobText = JSON.stringify({ schemaVersion: 1, jobs: { legacy: job }, order: ['legacy'] });
  const fresh = makeHarness({ storage: h.storage, model: scriptedModel([goodDraft()]) });

  // Loading it would produce BLOCKED(target-missing), while requeue requires a target path, creating a dead end.
  const drained = await fresh.coordinator.drain();
  assert.equal(drained.processed, 0, '缺路径的任务不得被取出');
  assert.equal((await fresh.jobStore.get('legacy')).status, JOB_STATUS.QUEUED, '留在队列里等绑定，不被推成 blocked');

  const requeue = await fresh.coordinator.requeue('legacy');
  assert.equal(requeue.ok, false);
  assert.equal(requeue.needsTarget, true, '必须明确告知缺目标，而不是让它再卡一次');

  const bound = await fresh.coordinator.bindTarget('legacy', NOTE_PATH);
  assert.equal(bound.ok, true);
  const after = await fresh.coordinator.drain();
  assert.equal(after.processed, 1);
  assert.equal((await fresh.jobStore.get('legacy')).status, JOB_STATUS.COMMITTED);
  assert.equal(fresh.writes, 1);
  assert.ok(fresh.note.includes('### 2.1 与运算'));
});

/* ------------------------------------------------------------------ */
/* Error attribution: the reason shown to users must point to the correct fix */
/* ------------------------------------------------------------------ */

test('⑭ 错误分类：没密钥/401 进 auth，5xx 与断网进 retry-exhausted，400 才是真失败', async () => {
  const cases = [
    // [scenario label, model behavior, expected status, expected blockReason]
    ['无密钥', 'no-key', JOB_STATUS.BLOCKED, BLOCK_REASON.AUTH],
    ['HTTP 401', new Error('HTTP 401 unauthorized'), JOB_STATUS.BLOCKED, BLOCK_REASON.AUTH],
    ['HTTP 500', new Error('HTTP 500 server error'), JOB_STATUS.BLOCKED, BLOCK_REASON.RETRY_EXHAUSTED],
    ['断网', new Error('Failed to fetch'), JOB_STATUS.BLOCKED, BLOCK_REASON.RETRY_EXHAUSTED],
    // HTTP 400 indicates a malformed request; retrying is useless and should not make the user wait.
    ['HTTP 400', new Error('HTTP 400 bad request'), JOB_STATUS.FAILED, null],
  ];

  for (const [label, behavior, wantStatus, wantReason] of cases) {
    const h = makeHarness({
      model: {
        name: 'probe',
        generate: async () => {
          if (behavior === 'no-key') {
            // Mirror adapter behavior: when no API key is available, the failure must include the contract enum (lowercase auth).
            const error = new Error('未配置 API Key');
            error.kind = 'auth';
            throw error;
          }
          throw behavior;
        },
      },
    });
    const { bundle } = await h.coordinator.ingest(ingestInput());
    const result = await h.coordinator.process('job-1', { bundle });
    const job = await h.jobStore.get('job-1');

    assert.equal(result.ok, false, `${label}：不得报告成功`);
    assert.equal(job.status, wantStatus, `${label}：状态应为 ${wantStatus}，实际 ${job.status}`);
    if (wantReason) {
      assert.equal(job.blockReason, wantReason, `${label}：blockReason 应为 ${wantReason}`);
    } else {
      assert.equal(job.blockReason ?? null, null, `${label}：失败态不该带 blockReason`);
    }
    assert.equal(h.writes, 0, `${label}：任何失败都不得写正文`);
  }
});

/* ------------------------------------------------------------------ */
/* Idempotent delivery: repeated delivery of the same segment must neither fail nor write it twice */
/* ------------------------------------------------------------------ */

test('⑮ 同一段重复投递：返回既有任务，不报错、不重复落盘、不再调模型', async () => {
  const h = makeHarness();
  const first = await h.coordinator.ingest(ingestInput());
  const committed = await h.coordinator.process(first.job.jobId, { bundle: first.bundle });
  assert.equal(committed.ok, true, committed.reason);
  const noteAfterFirst = h.note;
  const assetCountAfterFirst = h.storage.assets.size;

  // Submit the same jobId again (same source and media interval); idempotency must short-circuit the duplicate.
  const second = await h.coordinator.ingest(ingestInput());
  assert.equal(second.deduplicated, true, '重复投递必须走幂等短路，而不是撞状态机报错');
  assert.equal(second.job.status, JOB_STATUS.COMMITTED, '返回的是既有已提交任务');
  assert.equal(h.storage.assets.size, assetCountAfterFirst, '不得重复落盘截图');
  assert.equal(h.note, noteAfterFirst, '不得重复写正文');
  assert.equal((await h.jobStore.all()).length, 1, '任务数不得增长');
});

test('⑯ 已完成段重复投递后，排空不得再处理它', async () => {
  const h = makeHarness();
  const first = await h.coordinator.ingest(ingestInput());
  await h.coordinator.process(first.job.jobId, { bundle: first.bundle });
  const noteBefore = h.note;

  await h.coordinator.ingest(ingestInput()); // idempotent
  const drained = await h.coordinator.drain();
  assert.equal(drained.processed, 0, 'committed 任务不得被调度器取出');
  assert.equal(h.note, noteBefore);
});

/* ------------------------------------------------------------------ */
/* Scheduling and state transitions                                      */
/* ------------------------------------------------------------------ */

test('调度器：单并发处理 queued，遵守 nextAttemptAtMs，跳过 blocked', async () => {
  const model = scriptedModel([goodDraft('sec-1', '2.1 与运算')]);
  const h = makeHarness({ model });
  await h.coordinator.ingest(ingestInput());
  await h.coordinator.ingest(ingestInput({
    jobId: 'job-2',
    segmentId: 'seg:bilibili:BV1xx#p1:45000-90000',
    range: { startMs: 45000, endMs: 90000 },
    subtitles: [{ id: 'sub-001', startMs: 45000, endMs: 90000, text: '续讲' }],
    samples: [{ t: 45000, dataUrl: PNG, feature: Array(576).fill(5) }],
  }));

  const summary = await h.coordinator.drain();
  assert.equal(summary.processed, 2);
  assert.ok(summary.results.every((r) => r.ok), JSON.stringify(summary.results));
  assert.equal((await h.jobStore.counts()).committed, 2);

  // Only due jobs may run; place this job in the future to verify it is not scheduled yet.
  await h.coordinator.ingest(ingestInput({ jobId: 'job-3', segmentId: 'seg:x:90000-135000', range: { startMs: 90000, endMs: 135000 } }));
  await h.jobStore.transition('job-3', JOB_STATUS.GENERATING);
  await h.jobStore.transition('job-3', JOB_STATUS.QUEUED, { nextAttemptAtMs: Date.now() + 60_000 });
  const second = await h.coordinator.drain();
  assert.equal(second.processed, 0, '未到 nextAttemptAtMs 的任务不得被取出');
});

test('resume 把中间态任务拉回队列，已提交与失败的不动', async () => {
  const h = makeHarness();
  await h.jobStore.enqueue({
    schemaVersion: 2, jobId: 'a', courseId: 'c', sessionId: 's', segmentId: 'seg:x:0-1000',
    media, targetPath: NOTE_PATH, range: { startMs: 0, endMs: 1000 }, evidence: {}, status: JOB_STATUS.CAPTURED,
    attempts: 0, createdAtMs: 0, updatedAtMs: 0, lastError: null, promptVersion: null, model: null,
  });
  await h.jobStore.transition('a', JOB_STATUS.PERSISTED);
  const counts = await h.coordinator.resume();
  assert.equal(counts.resumable, 1);
  assert.equal((await h.jobStore.get('a')).status, JOB_STATUS.QUEUED);
});

test('状态出口：采集与生成分开，UI 不拼判断', async () => {
  const state = new StudySessionState({ throttleMs: 0 });
  const seen = [];
  const off = state.subscribe((snap) => seen.push(snap));

  state.update({ follow: { status: 'active' } });
  assert.equal(statusLabel(state.snapshot()), '跟随中');

  state.update({ pipeline: { generating: 1, pending: 2 } });
  assert.match(statusLabel(state.snapshot()), /生成中 · 待处理 2/);

  state.update({ pipeline: { generating: 0, failed: 1 } });
  assert.match(statusLabel(state.snapshot()), /1 段失败/);

  state.update({ follow: { status: 'paused' }, pipeline: { failed: 0, pending: 0 } });
  assert.equal(statusLabel(state.snapshot()), '已暂停');

  assert.ok(seen.length >= 1);
  off();
});

test('状态快照是深拷贝，订阅者修改不污染内部', () => {
  const state = new StudySessionState({ throttleMs: 0 });
  const snap = state.snapshot();
  snap.follow.status = '被篡改';
  assert.equal(state.snapshot().follow.status, 'idle');
});

test('未知状态分组被拒绝，不静默创建', () => {
  const state = new StudySessionState({ throttleMs: 0 });
  assert.throws(() => state.update({ unknownGroup: { x: 1 } }), /未知的状态分组/);
});

test('真实标题随媒体指纹进入任务，生成请求使用课程名而非 BV 占位符', async () => {
  let seenRequest = null;
  const h = makeHarness({
    model: {
      name: 'title-capture',
      generate: async (request) => {
        seenRequest = request;
        return goodDraft();
      },
    },
  });
  const titledMedia = {
    ...createMediaFingerprint({ provider: 'bilibili', sourceKey: 'bilibili:BV1xx#p2', durationMs: 3600000 }),
    title: '第二讲 导数',
    courseTitle: '高等数学',
  };
  const { bundle } = await h.coordinator.ingest(ingestInput({
    jobId: 'job-title',
    segmentId: 'seg:bilibili:BV1xx#p2:0-45000',
    media: titledMedia,
  }));
  const saved = await h.jobStore.get('job-title');
  assert.equal(saved.title, '高等数学');
  const result = await h.coordinator.process('job-title', { bundle });
  assert.equal(result.ok, true);
  assert.ok(seenRequest, '应发起一次模型请求');
  assert.match(String(seenRequest.message || ''), /高等数学/);
  assert.doesNotMatch(String(seenRequest.message || ''), /BV1xx P2/);
});

test('看图说话草稿触发重写，重写合格后才写入笔记', async () => {
  const bad = {
    raw: JSON.stringify({
      section: { action: 'start', sectionId: 'sec-feedback', title: '瞬时极性法' },
      markdown: '左图：输入接运放同相端。右图：输入接运放反相端。画面中还有两幅待判断电路。',
      evidenceRefs: ['sub-001'],
    }),
    finishReason: 'stop',
  };
  const good = {
    raw: JSON.stringify({
      section: { action: 'continue', sectionId: 'sec-feedback' },
      markdown: '判断负反馈时，先假定输入瞬时为正，沿放大通路推出输出极性，再沿反馈支路回到输入端口，比较反馈量是否削弱净输入。',
      evidenceRefs: ['sub-001'],
    }),
    finishReason: 'stop',
  };
  const model = scriptedModel([bad, good]);
  const h = makeHarness({ model });
  const { bundle } = await h.coordinator.ingest(ingestInput());
  const result = await h.coordinator.process('job-1', { bundle });

  assert.equal(result.ok, true);
  assert.equal(model.calls.length, 2);
  assert.match(model.calls[1].message, /上一稿未通过笔记质量校验/);
  assert.match(h.note, /判断负反馈时/);
  assert.doesNotMatch(h.note, /左图|右图|画面中/);
});

test('重写后仍是素材旁白或照抄旧段落时拒绝写入并保留证据', async () => {
  const bad = {
    raw: JSON.stringify({
      section: { action: 'start', sectionId: 'sec-noise', title: '待核实事项' },
      markdown: '### 无关字幕说明\n\n本段字幕内容与本课程无关，不新增正文。',
      evidenceRefs: ['sub-001'],
    }),
    finishReason: 'stop',
  };
  const model = scriptedModel([bad]);
  const h = makeHarness({ model });
  const { bundle } = await h.coordinator.ingest(ingestInput());
  const result = await h.coordinator.process('job-1', { bundle });

  assert.equal(result.ok, false);
  assert.equal(result.status, JOB_STATUS.BLOCKED);
  assert.match(result.reason, /笔记质量校验失败/);
  assert.equal(h.note, START_NOTE, '不合格草稿不得污染已有笔记');
  assert.equal(h.writes, 0);
  assert.equal(model.calls.length, 3, '最多两轮质量重写');
});

test('与前文已有段落完全重复的新草稿会被要求重写', async () => {
  const duplicated = '判断负反馈时先假定输入瞬时为正，再沿反馈支路推回输入端，比较净输入是否减小。';
  const storage = makeStorage(`---\nvideo: BV1xx\n---\n\n## 随堂笔记\n\n${duplicated}\n`);
  const bad = {
    raw: JSON.stringify({
      section: { action: 'start', sectionId: 'sec-dup', title: '新标题' },
      markdown: duplicated,
      evidenceRefs: ['sub-001'],
    }),
    finishReason: 'stop',
  };
  const good = {
    raw: JSON.stringify({
      section: { action: 'continue', sectionId: 'sec-dup' },
      markdown: '反馈系数由反馈网络决定，与基本放大电路的开环增益共同决定闭环增益。',
      evidenceRefs: ['sub-001'],
    }),
    finishReason: 'stop',
  };
  const model = scriptedModel([bad, good]);
  const h = makeHarness({ storage, model });
  const { bundle } = await h.coordinator.ingest(ingestInput());
  const result = await h.coordinator.process('job-1', { bundle });
  assert.equal(result.ok, true);
  assert.equal(model.calls.length, 2);
  assert.match(model.calls[1].message, /正文与前文已有段落重复/);
  assert.equal((h.note.match(/判断负反馈时先假定/g) || []).length, 1);
  assert.match(h.note, /反馈系数由反馈网络决定/);
});
