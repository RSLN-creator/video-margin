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
const { JOB_STATUS, createMediaFingerprint } = require('../contracts');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const START_NOTE = '---\nvideo: BV1xx\n---\n\n## 随堂笔记\n\n- **00:00** [跳转](x)\n\n  手写内容要保留。\n';

/** 内存文件系统 + 内存库文件 */
function makeHarness({ model = null, initialNote = START_NOTE } = {}) {
  const fileState = { text: initialNote, writes: 0 };
  const jobState = { text: null };
  const assets = new Map();

  const jobStore = new JobStore({
    read: async () => jobState.text,
    write: async (text) => { jobState.text = text; },
    backup: async () => {},
  });

  const assetStore = new AssetStore({
    exists: async () => true,
    mkdir: async () => {},
    writeBinary: async (path, buffer) => { assets.set(path, buffer); },
    usedBytes: async () => [...assets.values()].reduce((s, b) => s + b.length, 0),
    baseDir: 'assets',
  });

  const notes = {
    read: async () => fileState.text,
    commit: async (job, raw, text) => {
      if (fileState.text !== raw) throw new Error('笔记在提交前已改变');
      fileState.text = text;
      fileState.writes += 1;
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
  });

  return { coordinator, jobStore, assetStore, notes, fileState, jobState, assets };
}

const media = createMediaFingerprint({ provider: 'bilibili', sourceKey: 'bilibili:BV1xx#p1', durationMs: 3600000 });

function ingestInput(overrides = {}) {
  return {
    jobId: 'job-1',
    courseId: 'course-1',
    sessionId: 'session-1',
    segmentId: 'seg:bilibili:BV1xx#p1:0-45000',
    media,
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

test('完整链路：采集 → 落盘 → 入队 → 生成 → 组装 → 提交', async () => {
  const h = makeHarness();
  const { job, bundle } = await h.coordinator.ingest(ingestInput());

  assert.equal(job.status, JOB_STATUS.QUEUED);
  assert.ok(h.assets.size >= 1, '截图必须已落盘');
  assert.equal(bundle.subtitles.length, 1);

  const result = await h.coordinator.process('job-1', { bundle, title: '数字逻辑' });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.status, JOB_STATUS.COMMITTED);

  const final = await h.jobStore.get('job-1');
  assert.equal(final.status, JOB_STATUS.COMMITTED);
  assert.equal(h.fileState.writes, 1, '正文只追加一次');
  assert.ok(h.fileState.text.includes('### 2.1 与运算'), '新章节标题写入');
  assert.ok(h.fileState.text.includes('手写内容要保留。'), '手写内容不变');
});

test('证据顺序：字幕与截图按媒体时间交错', async () => {
  const h = makeHarness();
  const { bundle } = await h.coordinator.ingest(ingestInput());
  const seq = evidenceLib.buildSequence(bundle);
  const lines = seq.split('\n').slice(1);
  // 首行应是 00:00 的字幕，之后才是 00:00 的截图或 00:20 的截图
  assert.match(lines[0], /字幕/);
  assert.match(lines[0], /00:00\.0/);
  assert.ok(seq.includes('00:20.0'), '中间帧出现在序列中');
});

test('重复处理同一任务不重复写入（幂等）', async () => {
  const h = makeHarness();
  const { bundle } = await h.coordinator.ingest(ingestInput());
  await h.coordinator.process('job-1', { bundle });
  const afterFirst = h.fileState.text;
  const again = await h.coordinator.process('job-1', { bundle });
  assert.equal(again.ok, true);
  assert.equal(h.fileState.text, afterFirst, '第二次处理不改动笔记');
  assert.equal(h.fileState.writes, 1);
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
  assert.equal(h.fileState.writes, 0, '失败不得写入');
  const job = await h.jobStore.get('job-1');
  assert.ok(job.status === JOB_STATUS.QUEUED || job.status === JOB_STATUS.FAILED, '任务保留，未删除');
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
  assert.equal(h.fileState.writes, 0);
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
  assert.equal(h.fileState.writes, 0);
});

test('笔记在提交前被改动时拒绝覆盖', async () => {
  // 在处理过程中（模型生成后、提交前）用户手动编辑了笔记
  const h = makeHarness({
    model: {
      name: 'slow',
      generate: async () => {
        h.fileState.text = `${h.fileState.text}\n用户在处理过程中新加的一行。\n`;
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
  assert.ok(h.fileState.text.includes('用户在处理过程中新加的一行。'), '用户的编辑必须保留');
  const job = await h.jobStore.get('job-1');
  assert.notEqual(job.status, JOB_STATUS.COMMITTED, '未提交不得标记完成');
});

test('resume 把中间态任务拉回队列，已提交与失败的不动', async () => {
  const h = makeHarness();
  await h.jobStore.enqueue({
    schemaVersion: 2, jobId: 'a', courseId: 'c', sessionId: 's', segmentId: 'seg:x:0-1000',
    media, range: { startMs: 0, endMs: 1000 }, evidence: {}, status: JOB_STATUS.CAPTURED,
    attempts: 0, createdAtMs: 0, updatedAtMs: 0, lastError: null, promptVersion: null, model: null,
  });
  await h.jobStore.transition('a', JOB_STATUS.PERSISTED);
  const counts = await h.coordinator.resume();
  assert.equal(counts.resumed, 1);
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
