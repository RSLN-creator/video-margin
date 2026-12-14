'use strict';

/**
 * A coverage record must not suppress a segment whose note is gone.
 *
 * The regression this guards:
 * the coverage ledger is append-only and `findCovering()` only compares time ranges, so once a note was
 * deleted (or renamed, or cleared) the ledger kept reporting `covered` for that interval forever.
 * The user saw the "already recorded, replay not written" notice while the vault no longer contained the text, and
 * re-watching the video could never restore it.
 *
 * The fix confirms the target note still exists before honouring a `covered` decision. These tests drive
 * the real coordinator ingest path, not the pure functions, because the defect lived in the wiring.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { PipelineCoordinator } = require('../application/pipeline-coordinator');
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
const { createMediaFingerprint, JOB_STATUS } = require('../contracts');

const NOTE = '视频笔记/模电/功率放大电路.md';
const media = createMediaFingerprint({
  provider: 'bilibili',
  sourceKey: 'bilibili:BV1fz421B7Yq#p1',
  durationMs: 3600000,
});
const RANGE = { startMs: 300000, endMs: 330000 };
const SEGMENT_ID = 'seg-stale-001';

const noteHead = () => `---\nvideo: BV1fz421B7Yq\n---\n\n## 随堂笔记\n\n手写的一行，必须保留。\n`;

/**
 * @param {{notePresent?:boolean, coverageText?:string|null, readThrows?:boolean}} opts
 */
function makeHarness({ notePresent = true, coverageText = null, readThrows = false } = {}) {
  const notes = new Map();
  if (notePresent) notes.set(NOTE, noteHead());
  let jobText = null;
  let coverageCurrent = coverageText;

  const jobStore = new JobStore({
    read: async () => jobText,
    write: async (text) => { jobText = text; },
    backup: async () => {},
  });
  const coverage = createCoverageStore({
    read: async () => coverageCurrent,
    write: async (text) => { coverageCurrent = text; },
  });
  const assetStore = new AssetStore({
    exists: async () => false,
    mkdir: async () => {},
    writeBinary: async () => {},
    usedBytes: async () => 0,
    baseDir: 'assets',
  });
  const noteIo = {
    read: async (path) => {
      if (readThrows) throw new Error('vault read failed');
      return notes.has(path) ? notes.get(path) : null;
    },
    commit: async (job, raw, text) => {
      if (notes.get(job.targetPath) !== raw) throw new Error('笔记在提交前已改变');
      notes.set(job.targetPath, text);
    },
  };

  const coordinator = new PipelineCoordinator({
    jobStore,
    assetStore,
    coverage,
    model: { name: 'stub', generate: async () => ({ raw: '{}', finishReason: 'stop' }) },
    assembler,
    context: contextLib,
    notes: noteIo,
    evidence: evidenceLib,
    audio: audioEvidence,
    parser: parserLib,
    retry: retryLib,
    prompt: promptLib,
    sleep: async () => {},
    guardFormula: (d) => ({ draft: d, softened: false }),
    embedSanitizer,
  });

  return {
    coordinator,
    notes,
    get note() { return notes.get(NOTE); },
    get coverageText() { return coverageCurrent; },
  };
}

/** Build a coverage ledger that already marks RANGE as written for NOTE. */
function ledgerWithRange() {
  return JSON.stringify({
    schemaVersion: 1,
    records: [{
      key: `${media.sourceKey}::${NOTE}`,
      startMs: RANGE.startMs,
      endMs: RANGE.endMs,
      jobId: 'job-old-committed',
      committedAtMs: 1,
    }],
  });
}

function ingestArgs() {
  return {
    jobId: 'job-new-001',
    courseId: 'course-1',
    sessionId: 'session-1',
    segmentId: SEGMENT_ID,
    media,
    targetPath: NOTE,
    range: RANGE,
    samples: [],
    subtitles: [],
    transcripts: [],
    nowMs: 1,
  };
}

test('笔记被删后，同一时间段的重播不再被「已经记过」拦住', async () => {
  const h = makeHarness({ notePresent: false, coverageText: ledgerWithRange() });

  const result = await h.coordinator.ingest(ingestArgs());

  assert.equal(result.covered, undefined, '不得再返回 covered 短路');
  assert.ok(result.job, '必须真的建出任务，而不是静默跳过');
  assert.equal(result.coverage?.stale, true, '应标记这条覆盖记录已失效');
  assert.match(String(result.coverage?.reason || ''), /目标笔记已不存在/);
});

test('笔记还在时仍然照旧短路，不重复付费重写', async () => {
  const h = makeHarness({ notePresent: true, coverageText: ledgerWithRange() });

  const result = await h.coordinator.ingest(ingestArgs());

  assert.equal(result.covered, true, '笔记存在时必须保留原有的去重行为');
  assert.equal(result.job, null, '短路路径不产生新任务');
  assert.equal(result.coverage?.stale, undefined);
});

test('笔记读取抛错时按「无法确认」处理，宁可重记也不静默丢弃', async () => {
  const h = makeHarness({ notePresent: true, coverageText: ledgerWithRange(), readThrows: true });

  const result = await h.coordinator.ingest(ingestArgs());

  assert.equal(result.covered, undefined, '读不到笔记就不能宣称已覆盖');
  assert.ok(result.job, '应继续走正常入队路径');
  assert.equal(h.coordinator.stateErrors.length > 0, true, '读取失败必须进入诊断通道，不能静默吞掉');
});

test('没有覆盖记录的新片段不受影响', async () => {
  const h = makeHarness({ notePresent: false, coverageText: null });

  const result = await h.coordinator.ingest(ingestArgs());

  assert.equal(result.covered, undefined);
  assert.ok(result.job);
});
