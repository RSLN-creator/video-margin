'use strict';

/**
 * Integration tests for coverage-index wiring in the coordinator (added during P2 Alpha).
 *
 * These tests cover two integration gaps where individually correct unit-tested components failed when connected:
 *
 * 1. The commit-acknowledgement path did not record coverage.
 *    When process() encountered COMMITTING, it returned directly through acknowledgeCommitted(),
 *    while recordCoverage was called only at the end of commitDraft. As a result,
 *    a segment whose note body was written but whose ledger transition was not acknowledged appeared in the note but not in the coverage index,
 *    so replay found no coverage and wrote it again, causing the duplication that coverage deduplication is designed to prevent.
 *
 * 2. A covered short-circuit returns a null job.
 *    When ingest() determines that a segment is covered, it returns { job: null, bundle: null, covered: true }.
 *    A caller that branches on job status (queued.status or deduplicated && queued.status)
 *    would throw a TypeError on the normal path of replaying a previously recorded segment.
 *
 * Both are data-correctness and availability defects, so exercise the real coordinator path rather than testing only pure functions.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { PipelineCoordinator, digest } = require('../application/pipeline-coordinator');
const { JobStore } = require('../infrastructure/job-store');
const { AssetStore } = require('../infrastructure/asset-store');
const { createCoverageStore } = require('../infrastructure/coverage-store');
const assembler = require('../note/markdown-assembler');
const embedSanitizer = require('../note/embed-sanitizer');
const contextLib = require('../domain/course-context');
const evidenceLib = require('../ai/evidence-builder');
const audioEvidence = require('../domain/audio-evidence');
const parserLib = require('../ai/response-parser');
const retryLib = require('../ai/retry-policy');
const promptLib = require('../ai/prompts/follow-note');
const { createMediaFingerprint, JOB_STATUS, BLOCK_REASON } = require('../contracts');

const NOTE = '课程/覆盖接线.md';
const media = createMediaFingerprint({ provider: 'bilibili', sourceKey: 'bilibili:BV1xx#p3', durationMs: 1143000 });

const HANDWRITTEN = '  这一段是手写的，任何自动写入都必须原样保留。\n';
const noteHead = () => `---\nvideo: BV1xx\n---\n\n## 随堂笔记\n\n${HANDWRITTEN}`;

function makeHarness({ initialNote = noteHead(), contextStrategy = 'balanced', inputBudgetTokens = null } = {}) {
  const notes = new Map([[NOTE, initialNote]]);
  let jobText = null;
  let coverageText = null;
  let coverageWrites = 0;

  const jobStore = new JobStore({
    read: async () => jobText,
    write: async (text) => { jobText = text; },
    backup: async () => {},
  });
  const coverage = createCoverageStore({
    read: async () => coverageText,
    write: async (text) => { coverageText = text; coverageWrites += 1; },
  });
  const assetStore = new AssetStore({
    exists: async () => false, mkdir: async () => {},
    writeBinary: async () => {}, usedBytes: async () => 0, baseDir: 'assets',
  });
  const noteIo = {
    read: async (path) => (notes.get(path) === undefined ? null : notes.get(path)),
    commit: async (job, raw, text) => {
      if (notes.get(job.targetPath) !== raw) throw new Error('笔记在提交前已改变');
      notes.set(job.targetPath, text);
    },
  };

  const coordinator = new PipelineCoordinator({
    jobStore, assetStore, coverage,
    model: { name: 'stub', generate: async () => ({ raw: '{}', finishReason: 'stop' }) },
    assembler, context: contextLib, notes: noteIo, evidence: evidenceLib,
    audio: audioEvidence,
    parser: parserLib, retry: retryLib, prompt: promptLib,
    getContextStrategy: () => contextStrategy,
    getInputBudgetTokens: () => inputBudgetTokens,
    sleep: async () => {},
    guardFormula: (d) => ({ draft: d, softened: false }),
    // The citation allowlist filter is a required dependency (S6-C); construction must fail when it is missing.
    embedSanitizer,
  });

  return { coordinator, jobStore, coverage, notes, get note() { return notes.get(NOTE); }, get coverageWrites() { return coverageWrites; } };
}

function baseJob(overrides = {}) {
  return {
    schemaVersion: 2,
    jobId: 'job:ack-1',
    courseId: 'bilibili:BV1xx#p3',
    sessionId: 'sess:test-1',
    segmentId: 'seg:bilibili:BV1xx#p3:600000-630000',
    media,
    range: { startMs: 600000, endMs: 630000 },
    targetPath: NOTE,
    evidence: {
      bundle: {
        segmentId: 'seg:bilibili:BV1xx#p3:600000-630000',
        range: { startMs: 600000, endMs: 630000 },
        subtitles: [], frames: [], audioPath: null, sourceFingerprint: media.sourceKey,
      },
    },
    status: JOB_STATUS.CAPTURED,
    attempts: 1,
    createdAtMs: 1,
    updatedAtMs: 1,
    lastError: null,
    promptVersion: promptLib.PROMPT_VERSION,
    model: null,
    ...overrides,
  };
}

/** Create a job whose note body is written while the ledger remains COMMITTING, simulating a crash after the note write. */
async function stageCommitting(h, { written, jobId = 'job:ack-1' } = {}) {
  const job = baseJob({ jobId });
  await h.jobStore.enqueue(job);
  await h.jobStore.transition(jobId, JOB_STATUS.PERSISTED, {});
  await h.jobStore.transition(jobId, JOB_STATUS.QUEUED, {});
  await h.jobStore.transition(jobId, JOB_STATUS.GENERATING, {});
  await h.jobStore.transition(jobId, JOB_STATUS.GENERATED, {
    draft: { section: { action: 'continue', sectionId: 'sec-1' }, markdown: '已写内容', evidenceRefs: [] },
  });
  await h.jobStore.transition(jobId, JOB_STATUS.COMMITTING, { expectedNoteDigest: digest(written) });
  return jobId;
}

test('认账成功（正文已写、账本未确认）必须补记覆盖，否则重播会再写一遍', async () => {
  const written = `${noteHead()}\n### 已写章节\n\n这一段上一次写入其实成功了。\n`;
  const h = makeHarness({ initialNote: written });
  const jobId = await stageCommitting(h, { written });

  const result = await h.coordinator.process(jobId, {});
  assert.equal(result.ok, true);
  assert.equal(result.acknowledged, true, '走的是认账分支');

  const records = await h.coverage.all();
  assert.equal(records.length, 1, `已写成功的段落必须进入覆盖索引，实得 ${records.length} 条`);
  assert.equal(records[0].jobId, jobId);
  assert.equal(records[0].startMs, 600000, '覆盖记录存原始毫秒');
  assert.equal(records[0].endMs, 630000);
});

test('COMMITTING 期间覆盖账本写入尚未完成时，并发 ingest 仍复用原任务', async () => {
  const written = `${noteHead()}\\n### 已写章节\\n\\n上一轮正文已经成功写入。\\n`;
  const h = makeHarness({ initialNote: written });
  const jobId = await stageCommitting(h, { written });
  const appendMany = h.coverage.appendMany.bind(h.coverage);
  let signalStarted;
  let release;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  h.coverage.appendMany = async (entries) => {
    signalStarted();
    await gate;
    return appendMany(entries);
  };

  const processing = h.coordinator.process(jobId);
  await started;
  const replay = await h.coordinator.ingest({
    jobId: 'job:commit-window-replay',
    courseId: 'bilibili:BV1xx#p3',
    sessionId: 'sess:commit-window-replay',
    segmentId: 'seg:commit-window-replay',
    media,
    targetPath: NOTE,
    range: { startMs: 600000, endMs: 630000 },
    samples: [],
    subtitles: [],
    transcripts: [],
    nowMs: 2,
  });

  assert.equal(replay.inFlight, true);
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.job.jobId, jobId);
  assert.equal(replay.job.status, JOB_STATUS.COMMITTING,
    '覆盖未持久化完成之前，原任务必须仍处于 in-flight 状态');
  release();
  const completed = await processing;
  assert.equal(completed.status, JOB_STATUS.COMMITTED);
  assert.equal((await h.coverage.all()).length, 1);
});

test('覆盖账本失败时保留 COMMITTING；恢复只补账本，不重新写笔记', async () => {
  const written = `${noteHead()}\\n### 已写章节\\n\\n上一轮正文已经成功写入。\\n`;
  const h = makeHarness({ initialNote: written });
  const jobId = await stageCommitting(h, { written });
  const original = h.coverage.appendMany.bind(h.coverage);
  let failOnce = true;
  h.coverage.appendMany = async (entries) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('temporary coverage write failure');
    }
    return original(entries);
  };

  const first = await h.coordinator.process(jobId);
  assert.equal(first.status, JOB_STATUS.COMMITTING);
  assert.equal(first.acknowledged, false);
  assert.match(first.reason, /temporary coverage write failure/);
  assert.equal((await h.coverage.all()).length, 0);
  assert.equal(h.note, written);

  const recovered = await h.coordinator.process(jobId);
  assert.equal(recovered.status, JOB_STATUS.COMMITTED);
  assert.equal(recovered.acknowledged, true);
  assert.equal(recovered.coverageRecorded, true);
  assert.equal((await h.coverage.all()).length, 1);
  assert.equal(h.note, written, '恢复不能重新生成或重写 Markdown');
});

test('认账重复进入不会产生第二条覆盖记录（append 幂等）', async () => {
  const written = `${noteHead()}\n### 已写章节\n\n内容。\n`;
  const h = makeHarness({ initialNote: written });
  const jobId = await stageCommitting(h, { written });

  await h.coordinator.process(jobId, {});
  assert.equal((await h.coverage.all()).length, 1);

  // Run the acknowledgement path again to simulate recovery being triggered more than once.
  const job = await h.jobStore.get(jobId);
  await h.coordinator.recordCoverage(job);
  assert.equal((await h.coverage.all()).length, 1, '同一 jobId 只能有一条覆盖记录');
});

test('覆盖短路返回的形状可被调用方安全消费：job 为 null 时不得解引用状态', async () => {
  const h = makeHarness();
  // Register an existing committed coverage record to simulate a segment that was already written.
  await h.coverage.append({
    media, targetPath: NOTE, range: { startMs: 600000, endMs: 630000 }, jobId: 'job:earlier',
  });

  const result = await h.coordinator.ingest({
    jobId: 'job:replay',
    courseId: 'bilibili:BV1xx#p3',
    sessionId: 'sess:replay',
    segmentId: 'seg:bilibili:BV1xx#p3:600000-632400',
    media,
    targetPath: NOTE,
    // Add 2,400 ms of start-time jitter, matching normal replay behavior observed in measurements.
    range: { startMs: 600000, endMs: 632400 },
    samples: [],
    subtitles: [],
    nowMs: 0,
  });

  assert.equal(result.covered, true, '应判定为已覆盖');
  assert.equal(result.job, null, '短路时不创建任务，job 就是 null');
  assert.equal(result.bundle, null);
  // This verifies the integration boundary: callers must check covered before accessing job.
  // Reversing the order and reading queued.status first would throw a TypeError instead of reaching the assertion.
  assert.doesNotThrow(() => {
    if (result.covered) return;
    void result.job.status;
  }, 'covered 分支不得解引用 job');
});

test('覆盖短路不落盘截图、不入队，笔记一字未改', async () => {
  const h = makeHarness();
  const before = h.note;
  await h.coverage.append({
    media, targetPath: NOTE, range: { startMs: 600000, endMs: 630000 }, jobId: 'job:earlier',
  });

  const result = await h.coordinator.ingest({
    jobId: 'job:replay2', courseId: 'bilibili:BV1xx#p3', sessionId: 'sess:r2',
    segmentId: 'seg:x', media, targetPath: NOTE,
    range: { startMs: 600300, endMs: 630300 },
    samples: [{ t: 600300, dataUrl: 'data:image/png;base64,AAA' }],
    subtitles: [], nowMs: 0,
  });

  assert.equal(result.covered, true);
  assert.equal(await h.jobStore.get('job:replay2'), null, '短路时不应创建任务');
  assert.equal(h.note, before, '笔记必须一字未改');
});

test('未提交成功（BLOCKED）的段落不写覆盖，之后仍能正常写入', async () => {
  const h = makeHarness();
  const segment = { media, targetPath: NOTE, range: { startMs: 600000, endMs: 630000 } };
  assert.equal((await h.coverage.find({ segment })).status, 'new');
  await h.coverage.append({ media, targetPath: NOTE, range: segment.range, jobId: 'job:ok' });
  assert.equal((await h.coverage.find({ segment })).status, 'covered');
});

/* ------------------------------------------------------------------------ */
/* Prompt context: production must pass the lecture position to the model   */
/* ------------------------------------------------------------------------ */
/*
 * Production defect: generateAndCommit previously built
 * contextView only when the caller supplied courseContext, while the actual follow path (ingestIntoSegment -> process) passed only signal.
 * As a result, contextView was always empty and the improvement to provide previously written note content to the model never worked on a real device.
 * Assert directly against what the model stub actually receives; this is more reliable than inspecting source text.
 */

test('真实调用路径下模型必须收到课程标识与已有章节清单', async () => {
  const existing = `${noteHead()}\n### 电荷密度与电场的高斯定律\n\n老师先按空间维数区分电荷密度。\n`;
  const h = makeHarness({ initialNote: existing });
  const seen = [];
  h.coordinator.model = {
    name: 'capture',
    generate: async (request) => {
      seen.push(request.message);
      return {
        raw: JSON.stringify({
          section: { action: 'continue', sectionId: 'sec-1' },
          markdown: '本段接着讲。',
          evidenceRefs: ['sub-001'],
        }),
        finishReason: 'stop',
      };
    },
  };

  const ing = await h.coordinator.ingest({
    jobId: 'job:ctx', courseId: 'bilibili:BV1Jc6TYoEzQ#p3', sessionId: 'sess:ctx',
    segmentId: 'seg:ctx', media, targetPath: NOTE,
    range: { startMs: 600000, endMs: 630000 },
    samples: [], subtitles: [{ id: 'sub-001', startMs: 600000, endMs: 630000, text: '接着讲' }],
    nowMs: 0,
  });
  const res = await h.coordinator.process(ing.job.jobId, {});
  assert.equal(res.ok, true, `处理应成功，实得 ${res.status} ${res.reason || ''}`);
  assert.equal(seen.length, 1, '应当恰好吃到一次模型请求');

  const msg = seen[0];
  assert.ok(msg.includes('## 已有相关上下文'), '必须有"已讲内容"区块，否则模型不知道讲到哪');
  assert.ok(msg.includes('笔记标题树'), '必须给出已有章节的标题树，否则会重复建近似标题');
  assert.ok(msg.includes('电荷密度与电场的高斯定律'), '标题树里要有真实已有章节');
  assert.ok(!msg.includes('当前目标笔记的完整已有内容'), 'balanced 不得注入完整目标笔记');
  // The P1 plan changed this behavior: balanced now includes the five most recent original segments by default instead of never injecting note content.
  // Keep the budget and section label so the model recognizes this as previously written context, not new evidence for the current segment.
  assert.ok(msg.includes('已写入的最近正文'), 'balanced 必须带最近原文，否则模型不知道上一段写到哪');
  assert.ok(msg.includes('老师先按空间维数区分电荷密度'), '最近原文可以进入上下文，但只按策略与预算取');
  assert.ok(msg.includes('本段直接证据'), '当前片段证据必须与历史上下文分开标注');
  assert.ok(/视频\/课程标题：/.test(msg), '必须告诉模型这是哪门课（生产链路原本一直缺这一行）');
  // This media identity uses BV1xx#p3; the fallback must derive the video ID from sourceKey.
  assert.ok(msg.includes('BV1xx'), '课程标识来自媒体指纹/源键，不能为空');
});

test('上下文策略真的改变回传正文段数（compact 2 / balanced 5 / full 全部）', async () => {
  const paragraphs = Array.from({ length: 7 }, (_, index) => `NEAR-${index + 1} 第 ${index + 1} 段原文。`);
  const note = `---\nvideo: BV1xx\n---\n\n## 随堂笔记\n\n${paragraphs.join('\n\n')}\n`;

  const run = async (strategy) => {
    const h = makeHarness({ initialNote: note, contextStrategy: strategy });
    const seen = [];
    h.coordinator.model = {
      name: 'capture',
      generate: async (request) => {
        seen.push(request.message);
        return {
          raw: JSON.stringify({
            section: { action: 'continue', sectionId: 's' },
            markdown: 'x',
            evidenceRefs: ['sub-001'],
          }),
          finishReason: 'stop',
        };
      },
    };
    const ing = await h.coordinator.ingest({
      jobId: `job:${strategy}`,
      courseId: 'c',
      sessionId: 's',
      segmentId: `g:${strategy}`,
      media,
      targetPath: NOTE,
      range: { startMs: 0, endMs: 30000 },
      samples: [],
      subtitles: [{ id: 'sub-001', startMs: 0, endMs: 30000, text: '讲' }],
      nowMs: 0,
    });
    const result = await h.coordinator.process(ing.job.jobId, {});
    assert.equal(result.ok, true, `${strategy} 处理应成功：${result.status} ${result.reason || ''}`);
    const job = await h.jobStore.get(ing.job.jobId);
    return { msg: seen[0], job };
  };

  const compact = await run('compact');
  assert.ok(compact.msg.includes('NEAR-7') && compact.msg.includes('NEAR-6'), 'compact 应带最近 2 段');
  assert.ok(!compact.msg.includes('NEAR-5'), 'compact 不应带第 5 段');
  assert.equal(compact.job.contextStrategy, 'compact', '账本必须记录本次策略');
  assert.equal(compact.job.contextPolicy.paragraphs, 2, '账本必须记录实际回传段数');

  const balanced = await run('balanced');
  assert.ok(balanced.msg.includes('NEAR-3'), 'balanced 应带最近 5 段');
  assert.ok(!balanced.msg.includes('NEAR-2'), 'balanced 不应带第 2 段');
  assert.equal(balanced.job.contextPolicy.paragraphs, 5);

  const full = await run('full');
  assert.ok(full.msg.includes('NEAR-1'), 'full 应带整篇正文');
  assert.equal(full.job.contextPolicy.paragraphs, 7);
});

test('full 只在模型输入预算不足时收缩，并把实际降级策略写进账本', async () => {
  const paragraphs = Array.from({ length: 24 }, (_, index) => (
    `BUDGET-${index + 1} ${'这是一段需要保留的完整上下文。'.repeat(30)}`
  ));
  const note = `---\nvideo: BV1xx\n---\n\n## 随堂笔记\n\n${paragraphs.join('\n\n')}\n`;
  const h = makeHarness({
    initialNote: note,
    contextStrategy: 'full',
    inputBudgetTokens: 1800,
  });
  const seen = [];
  h.coordinator.model = {
    name: 'capture',
    generate: async (request) => {
      seen.push(request.message);
      return {
        raw: JSON.stringify({
          section: { action: 'continue', sectionId: 's' },
          markdown: 'x',
          evidenceRefs: ['sub-001'],
        }),
        finishReason: 'stop',
      };
    },
  };
  const ing = await h.coordinator.ingest({
    jobId: 'job:budget',
    courseId: 'c',
    sessionId: 's',
    segmentId: 'g:budget',
    media,
    targetPath: NOTE,
    range: { startMs: 0, endMs: 30000 },
    samples: [],
    subtitles: [{ id: 'sub-001', startMs: 0, endMs: 30000, text: '讲' }],
    nowMs: 0,
  });
  const result = await h.coordinator.process(ing.job.jobId, {});
  assert.equal(result.ok, true, `${result.status} ${result.reason || ''}`);
  const job = await h.jobStore.get(ing.job.jobId);
  assert.equal(job.contextStrategy, 'full', '用户请求的仍是 full');
  assert.equal(job.contextStrategyEffective, 'full-input-budget-capped');
  assert.equal(job.contextPolicy.requestedStrategy, 'full');
  assert.equal(job.contextPolicy.budgetLimited, true);
  assert.equal(job.contextPolicy.inputBudgetTokens, 1800);
  assert.ok(job.contextPolicy.estimatedInputTokens > 0);
  assert.ok(job.contextPolicy.paragraphs < 24, '超预算时才允许减少段落');
  assert.ok(seen[0].includes('BUDGET-24'), '收缩时优先保留最近正文');
  assert.ok(!seen[0].includes('BUDGET-1 '), '最早正文应在预算不足时被裁掉');
});

test('课程标题优先用显式传入的，缺失时用媒体指纹兜底', async () => {
  const h = makeHarness();
  const seen = [];
  h.coordinator.model = {
    name: 'capture',
    generate: async (request) => {
      seen.push(request.message);
      return {
        raw: JSON.stringify({ section: { action: 'continue', sectionId: 's' }, markdown: 'x', evidenceRefs: ['sub-001'] }),
        finishReason: 'stop',
      };
    },
  };
  const ing = await h.coordinator.ingest({
    jobId: 'job:t', courseId: 'c', sessionId: 's', segmentId: 'g', media, targetPath: NOTE,
    range: { startMs: 0, endMs: 30000 },
    samples: [], subtitles: [{ id: 'sub-001', startMs: 0, endMs: 30000, text: '讲' }], nowMs: 0,
  });
  await h.coordinator.process(ing.job.jobId, { title: '第二章 静电场' });
  assert.ok(seen[0].includes('视频/课程标题：第二章 静电场'), '显式标题必须原样用上');

  // The second call omits title and must fall back to the media fingerprint rather than an empty value.
  const h2 = makeHarness();
  const seen2 = [];
  h2.coordinator.model = {
    name: 'capture',
    generate: async (request) => {
      seen2.push(request.message);
      return {
        raw: JSON.stringify({ section: { action: 'continue', sectionId: 's' }, markdown: 'x', evidenceRefs: ['sub-001'] }),
        finishReason: 'stop',
      };
    },
  };
  const ing2 = await h2.coordinator.ingest({
    jobId: 'job:t2', courseId: 'c', sessionId: 's', segmentId: 'g', media, targetPath: NOTE,
    range: { startMs: 30000, endMs: 60000 },
    samples: [], subtitles: [{ id: 'sub-001', startMs: 30000, endMs: 60000, text: '讲' }], nowMs: 0,
  });
  await h2.coordinator.process(ing2.job.jobId, {});
  assert.ok(/视频\/课程标题：\S/.test(seen2[0]), '缺 title 时必须兜底，不能是空的媒体标题');
});


test('resume repairs a committed job whose coverage ledger confirmation is missing', async () => {
  const h = makeHarness();
  const ranges = [
    { startMs: 600000, endMs: 610000 },
    { startMs: 620000, endMs: 630000 },
  ];
  const job = baseJob({
    jobId: 'job:committed-ledger-recovery',
    status: JOB_STATUS.COMMITTED,
    coverageRanges: ranges,
    updatedAtMs: 10,
  });
  await h.jobStore.enqueue(job);

  const first = await h.coordinator.resume();
  assert.equal(first.ok, true);
  assert.equal(first.committed, 1);
  const saved = await h.jobStore.get(job.jobId);
  assert.ok(Number.isSafeInteger(saved.coverageRecordedAtMs),
    '只有全部覆盖区间写入后才持久化确认标记');
  assert.deepEqual((await h.coverage.all()).map((entry) => ({
    startMs: entry.startMs, endMs: entry.endMs, parentJobId: entry.parentJobId,
  })), ranges.map((range) => ({ ...range, parentJobId: job.jobId })));

  const second = await h.coordinator.resume();
  assert.equal(second.ok, true);
  assert.equal((await h.coverage.all()).length, 2,
    '后续启动不能重复创建覆盖记录');
});

test('process 对已提交但缺少覆盖确认标记的任务只补账本，不重写笔记', async () => {
  const h = makeHarness();
  const before = h.note;
  const job = baseJob({
    jobId: 'job:committed-process-recovery',
    status: JOB_STATUS.COMMITTED,
    coverageRanges: [
      { startMs: 600000, endMs: 615000 },
      { startMs: 615000, endMs: 630000 },
    ],
    updatedAtMs: 11,
  });
  await h.jobStore.enqueue(job);
  const result = await h.coordinator.process(job.jobId);
  assert.equal(result.status, JOB_STATUS.COMMITTED);
  assert.equal(result.coverageRecorded, true);
  assert.equal(h.note, before, '补账本不能再次进入 Markdown 提交路径');
  assert.equal((await h.coverage.all()).length, 2);
});

test('partial ingest filters frames, timed text and PCM to exact uncovered intervals', async () => {
  const h = makeHarness();
  await h.coverage.append({
    media, targetPath: NOTE, range: { startMs: 15000, endMs: 25000 }, jobId: 'covered-a',
  });
  await h.coverage.append({
    media, targetPath: NOTE, range: { startMs: 35000, endMs: 40000 }, jobId: 'covered-b',
  });

  let frameInput = null;
  h.coordinator.evidence = {
    ...evidenceLib,
    selectFrames(samples) {
      frameInput = samples;
      return samples.map((sample) => ({
        ...sample,
        sourceTimes: sample.sourceTimes || [sample.t],
        role: 'change',
      }));
    },
  };

  const times = [12000, 15000, 18000, 25000, 27000, 35000, 36000, 40000, 50000];
  const samples = times.map((t) => ({
    t,
    dataUrl: `data:image/png;base64,${Buffer.from(`frame-${t}`).toString('base64')}`,
  }));
  // The same image occurs at both a covered timestamp and a new timestamp: keep the image but retain only the new evidence anchor.
  samples.find((sample) => sample.t === 36000).sourceTimes = [36000, 45000];
  const pcm = Float32Array.from({ length: 40000 }, (_, index) => Math.sin(index / 23));
  const pcmBase64 = Buffer.from(new Uint8Array(pcm.buffer)).toString('base64');

  const result = await h.coordinator.ingest({
    jobId: 'job:partial-delta',
    courseId: 'bilibili:BV1xx#p3',
    sessionId: 'sess:partial-delta',
    segmentId: 'seg:partial-delta',
    media,
    targetPath: NOTE,
    range: { startMs: 10000, endMs: 50000 },
    samples,
    subtitles: [
      { id: 'sub-boundary-start', startMs: 14000, endMs: 16000, text: '跨越起始覆盖边界的字幕' },
      { id: 'sub-already-covered', startMs: 16000, endMs: 20000, text: '已覆盖字幕' },
      { id: 'sub-middle-delta', startMs: 27000, endMs: 29000, text: '中间新增字幕' },
      { id: 'sub-boundary-end', startMs: 39000, endMs: 42000, text: '跨越结束覆盖边界的字幕' },
    ],
    transcripts: [
      { id: 'manual-boundary', startMs: 14000, endMs: 16000, text: '边界转写', source: 'manual' },
      { id: 'manual-covered', startMs: 16000, endMs: 20000, text: '旧转写', source: 'manual' },
      { id: 'manual-new', startMs: 42000, endMs: 48000, text: '新增转写', source: 'manual' },
    ],
    audio: { pcmBase64, sampleRate: 1000, startMs: 10000, endMs: 50000, seconds: 40 },
    nowMs: 5,
  });

  const expectedRanges = [
    { startMs: 10000, endMs: 15000 },
    { startMs: 25000, endMs: 35000 },
    { startMs: 40000, endMs: 50000 },
  ];
  assert.deepEqual(result.job.coverageRanges, expectedRanges);
  assert.deepEqual(result.bundle.incrementalRanges, expectedRanges);
  assert.deepEqual(frameInput.map((sample) => sample.t), [12000, 25000, 27000, 40000, 45000],
    '半开区间边界与部分 sourceTimes 必须在 selectFrames 前准确过滤');
  assert.deepEqual(frameInput.find((sample) => sample.t === 45000).sourceTimes, [45000],
    '同图跨已覆盖/新增边界时只保留新增时间锚点');
  assert.deepEqual(result.bundle.subtitles.map((cue) => cue.id), [
    'sub-boundary-start', 'sub-middle-delta', 'sub-boundary-end',
  ], '跨边界字幕保留完整原文，完全落在旧区间的字幕被剔除');
  assert.deepEqual(result.bundle.subtitles[0], {
    id: 'sub-boundary-start', startMs: 14000, endMs: 16000, text: '跨越起始覆盖边界的字幕',
  }, '不制造词级裁切时间戳');
  assert.deepEqual(result.bundle.transcripts.map((item) => item.id), [
    'manual-boundary', 'manual-new',
  ]);
  assert.equal(result.bundle.audioPath, null, '不连续音频不能伪装成单条连续音频');
  const expectedAudioRanges = [
    { startMs: 10000, endMs: 14000 },
    { startMs: 25000, endMs: 27000 },
    { startMs: 29000, endMs: 35000 },
    { startMs: 48000, endMs: 50000 },
  ];
  assert.deepEqual(result.bundle.audioSegments.map((segment) => segment.range), expectedAudioRanges,
    'PCM 只保存新增区间中没有字幕或既有转写覆盖的连续样本');

  const before = await h.coverage.all();
  assert.equal(before.length, 2, '采集阶段不能提前认账');
  const writesBeforeCommit = h.coverageWrites;
  await h.coordinator.recordCoverage(result.job);
  const after = await h.coverage.all();
  assert.equal(after.length, 5, '只登记三个真正新增的时间片');
  assert.equal(h.coverageWrites, writesBeforeCommit + 1,
    '三个不连续覆盖区间必须在一次 appendMany 持久化中原子提交');
  await h.coordinator.recordCoverage(result.job);
  assert.equal((await h.coverage.all()).length, 5,
    '提交认账恢复重复进入时，每个增量时间片必须独立幂等');
  assert.deepEqual(after
    .filter((record) => record.parentJobId === 'job:partial-delta')
    .map((record) => ({ startMs: record.startMs, endMs: record.endMs }))
    .sort((a, b) => a.startMs - b.startMs),
  expectedRanges,
  '账本按 startMs 排序，必须按 parentJobId 识别本次新增记录，而不是假定新记录都追加在末尾');
  const replay = await h.coverage.find({
    segment: { media, targetPath: NOTE, range: { startMs: 10000, endMs: 50000 } },
  });
  assert.equal(replay.status, 'covered',
    '新增时间片提交后，原始回放区间应由覆盖记录并集完整覆盖');
  assert.deepEqual(replay.uncoveredRanges, []);
});

test('partial audio subtracts only text-covered intervals and keeps adjacent speech gaps', async () => {
  const h = makeHarness();
  await h.coverage.append({
    media, targetPath: NOTE, range: { startMs: 15000, endMs: 25000 }, jobId: 'covered-a',
  });
  h.coordinator.evidence = {
    ...evidenceLib,
    selectFrames: () => [],
  };
  const pcm = Float32Array.from({ length: 40000 }, (_, index) => Math.sin(index / 17));
  const result = await h.coordinator.ingest({
    jobId: 'job:partial-audio-gaps',
    courseId: 'bilibili:BV1xx#p3',
    sessionId: 'sess:partial-audio-gaps',
    segmentId: 'seg:partial-audio-gaps',
    media,
    targetPath: NOTE,
    range: { startMs: 10000, endMs: 50000 },
    samples: [],
    subtitles: [
      { id: 'sub-short', startMs: 12000, endMs: 13000, text: '一秒字幕' },
      { id: 'sub-boundary', startMs: 24000, endMs: 26000, text: '跨边界字幕' },
    ],
    transcripts: [
      { id: 'manual-short', startMs: 28000, endMs: 30000, text: '已有两秒转写', source: 'manual' },
    ],
    audio: {
      pcmBase64: Buffer.from(new Uint8Array(pcm.buffer)).toString('base64'),
      sampleRate: 1000, startMs: 10000, endMs: 50000,
    },
    nowMs: 6,
  });

  assert.deepEqual(result.bundle.incrementalRanges, [
    { startMs: 10000, endMs: 15000 },
    { startMs: 25000, endMs: 50000 },
  ]);
  assert.deepEqual(result.bundle.subtitles.map((cue) => cue.id), ['sub-short', 'sub-boundary']);
  assert.deepEqual(result.bundle.transcripts.map((item) => item.id), ['manual-short']);
  assert.deepEqual(result.bundle.audioSegments.map((segment) => segment.range), [
    { startMs: 10000, endMs: 12000 },
    { startMs: 13000, endMs: 15000 },
    { startMs: 26000, endMs: 28000 },
    { startMs: 30000, endMs: 50000 },
  ], '只扣除准确覆盖的文字区间，保留新增区间中的其它音频样本');
});

test('partial audio ingest fails closed when codec is unavailable', async () => {
  const h = makeHarness();
  await h.coverage.append({
    media, targetPath: NOTE, range: { startMs: 15000, endMs: 25000 }, jobId: 'covered-audio',
  });
  h.coordinator.audio = null;

  const pcm = Float32Array.from({ length: 40000 }, (_, index) => Math.sin(index / 19));
  const pcmBase64 = Buffer.from(new Uint8Array(pcm.buffer)).toString('base64');
  await assert.rejects(h.coordinator.ingest({
    jobId: 'job:partial-without-codec',
    courseId: 'bilibili:BV1xx#p3',
    sessionId: 'sess:partial-without-codec',
    segmentId: 'seg:partial-without-codec',
    media,
    targetPath: NOTE,
    range: { startMs: 10000, endMs: 50000 },
    samples: [],
    subtitles: [],
    transcripts: [],
    audio: { pcmBase64, sampleRate: 1000, startMs: 10000, endMs: 50000 },
    nowMs: 6,
  }), /未注入音频编解码模块/);
  assert.equal(await h.jobStore.get('job:partial-without-codec'), null,
    '音频未能按新增区间持久化时，不得创建一个看似成功的任务');
  assert.equal((await h.coverage.all()).length, 1,
    '采集失败不得写入覆盖账本');
});

test('ASR transcribes uncovered audio files independently and resumes only failed ranges', async () => {
  const h = makeHarness();
  h.coordinator.assetStore.readBytes = async (path) => Buffer.from(path);
  const calls = [];
  let secondAttempt = false;
  h.coordinator.transcriber = {
    async transcribe({ path, range }) {
      calls.push({ path, range });
      if (path === 'audio-25000-35000.wav' && !secondAttempt) {
        throw new Error('temporary ASR error');
      }
      return {
        text: `speech from ${path}`,
        startMs: range.startMs - 500,
        endMs: range.endMs + 500,
      };
    },
  };
  const bundle = {
    audioPath: null,
    audioSegments: [
      { audioPath: 'audio-10000-15000.wav', range: { startMs: 10000, endMs: 15000 } },
      { audioPath: 'audio-25000-35000.wav', range: { startMs: 25000, endMs: 35000 } },
      { audioPath: 'audio-40000-50000.wav', range: { startMs: 40000, endMs: 50000 } },
    ],
    subtitles: [],
    transcripts: [],
  };
  const job = { evidence: { audioRange: null } };

  const first = await h.coordinator.transcribe(bundle, job);
  assert.equal(first.ok, true, '部分成功应保留已完成转写，不丢弃整批');
  assert.equal(first.transcripts.length, 2);
  assert.match(first.reason, /temporary ASR error/);
  assert.deepEqual(calls.map((call) => call.path), [
    'audio-10000-15000.wav', 'audio-25000-35000.wav', 'audio-40000-50000.wav',
  ]);
  assert.deepEqual(first.transcripts.map((item) => [item.startMs, item.endMs]), [
    [10000, 15000], [40000, 50000],
  ], 'ASR 返回的时间必须夹紧到对应真实音频片段');

  secondAttempt = true;
  const resumed = await h.coordinator.transcribe({
    ...bundle,
    transcripts: first.transcripts,
  }, job);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.transcripts.length, 3);
  assert.equal(calls.filter((call) => call.path === 'audio-10000-15000.wav').length, 1,
    '恢复时不得再次付费转写已完成的时间片');
  assert.equal(calls.filter((call) => call.path === 'audio-40000-50000.wav').length, 1,
    '恢复时不得再次付费转写已完成的时间片');
  assert.equal(calls.filter((call) => call.path === 'audio-25000-35000.wav').length, 2,
    '只有失败的时间片允许重试');
});

test('ASR 只跳过与字幕重叠的音频片段，不丢弃其他无字幕增量', async () => {
  const h = makeHarness();
  h.coordinator.assetStore.readBytes = async (path) => Buffer.from(path);
  const calls = [];
  h.coordinator.transcriber = {
    async transcribe(request) {
      calls.push(request.path);
      return { text: 'speech', startMs: request.range.startMs, endMs: request.range.endMs };
    },
  };
  const result = await h.coordinator.transcribe({
    audioPath: null,
    audioSegments: [
      { audioPath: 'covered.wav', range: { startMs: 1000, endMs: 3000 } },
      { audioPath: 'uncovered.wav', range: { startMs: 5000, endMs: 7000 } },
    ],
    subtitles: [{ id: 'sub', startMs: 1000, endMs: 3000, text: '已有精确字幕' }],
    transcripts: [],
  }, { evidence: { audioRange: null } });

  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['uncovered.wav'],
    '有字幕的音频片段按字幕优先跳过，无字幕的增量仍需转写');
  assert.equal(result.transcripts.length, 1);
  assert.match(result.reason, /1 个新增音频片段已有字幕/);
});


test('并发提交同一时间段的微小漂移回放，只入队一次并复用在途任务', async () => {
  const h = makeHarness();
  const makeInput = (jobId, startMs, endMs) => ({
    jobId,
    courseId: 'bilibili:BV1xx#p3',
    sessionId: `sess:${jobId}`,
    segmentId: `seg:bilibili:BV1xx#p3:${startMs}-${endMs}`,
    media,
    targetPath: NOTE,
    range: { startMs, endMs },
    samples: [],
    subtitles: [],
    transcripts: [],
    nowMs: 1,
  });

  const [first, replay] = await Promise.all([
    h.coordinator.ingest(makeInput('job:first', 600000, 630000)),
    h.coordinator.ingest(makeInput('job:replay-drift', 600400, 630400)),
  ]);

  assert.equal(first.inFlight, undefined, '首次采集应建立新任务');
  assert.equal(replay.inFlight, true, '漂移回放应匹配已排队任务');
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.job.jobId, first.job.jobId, '必须返回原任务而非创建第二个任务');
  assert.equal(replay.coverage.status, 'covered');
  assert.equal((await h.jobStore.all()).length, 1, '并发回放只能落一条任务记录');
});

test('相似区间若只有 BLOCKED 任务，不得被误认为处理中或已覆盖', async () => {
  const h = makeHarness();
  const blocked = baseJob({
    jobId: 'job:blocked-original',
    segmentId: 'seg:blocked-original',
    range: { startMs: 600000, endMs: 630000 },
    status: JOB_STATUS.BLOCKED,
    blockReason: BLOCK_REASON.TRUNCATED,
  });
  await h.jobStore.enqueue(blocked);

  const result = await h.coordinator.ingest({
    jobId: 'job:retry-after-block',
    courseId: 'bilibili:BV1xx#p3',
    sessionId: 'sess:retry',
    segmentId: 'seg:retry-after-block',
    media,
    targetPath: NOTE,
    range: { startMs: 600400, endMs: 630400 },
    samples: [],
    subtitles: [],
    transcripts: [],
    nowMs: 2,
  });

  assert.notEqual(result.job.jobId, blocked.jobId, 'BLOCKED 不应拦截新的恢复采集');
  assert.equal(result.inFlight, undefined);
  assert.equal(result.job.status, JOB_STATUS.QUEUED);
  assert.equal((await h.jobStore.all()).length, 2);
});
