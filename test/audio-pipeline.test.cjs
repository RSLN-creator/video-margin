'use strict';

/**
 * 协调器的语音转写接线测试。
 *
 * 这一组守的不是"能转写"，而是三件会静默出错的事：
 *
 *   1. 转写在**请求模型之前**完成。若在之后，模型已经写完正文，
 *      转写文本永远进不了这段笔记——钱花了、内容没进去，而且看不出来。
 *   2. 转写结果立刻落进任务账本。否则进程崩溃后重试要再付一次 ASR 费用。
 *   3. 转写失败 ≠ 任务失败。音频已经落盘，课堂证据还在，
 *      该降级成"只有截图 + 明确告知"，而不是把整段判成失败。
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
const audioEvidence = require('../domain/audio-evidence');
const evidenceLib = require('../ai/evidence-builder');
const parserLib = require('../ai/response-parser');
const retryLib = require('../ai/retry-policy');
const promptLib = require('../ai/prompts/follow-note');
const { createMediaFingerprint, JOB_STATUS } = require('../contracts');

const NOTE = '课程/音频.md';
const media = createMediaFingerprint({ provider: 'bilibili', sourceKey: 'bilibili:BV1xx#p1', durationMs: 1800000 });
const HEAD = '## 随堂笔记\n\n手写段落，必须原样保留。\n';

/** 一段可被"转写"的假音频字节。 */
const fakeWav = () => Buffer.from(audioEvidence.encodeWavPcm16([new Float32Array(1600).fill(0.3)], 16000));

/** 1x1 PNG：让截图证据真实存在（AssetStore 会解码 data URL）。 */
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeHarness({ transcriber = null, initialNote = HEAD, modelReply = null } = {}) {
  const notes = new Map([[NOTE, initialNote]]);
  const assets = new Map();
  let jobText = null;
  let coverageText = null;
  const requests = [];

  const jobStore = new JobStore({
    read: async () => jobText,
    write: async (text) => { jobText = text; },
    backup: async () => {},
  });
  const coverage = createCoverageStore({
    read: async () => coverageText,
    write: async (text) => { coverageText = text; },
  });
  const assetStore = new AssetStore({
    exists: async (p) => assets.has(p),
    mkdir: async () => {},
    writeBinary: async (p, buf) => { assets.set(p, Buffer.from(buf)); },
    readBinary: async (p) => assets.get(p),
    usedBytes: async () => 0,
    baseDir: 'assets',
  });
  const noteIo = {
    read: async (p) => (notes.get(p) === undefined ? null : notes.get(p)),
    commit: async (job, raw, text) => {
      if (notes.get(job.targetPath) !== raw) throw new Error('笔记在提交前已改变');
      notes.set(job.targetPath, text);
    },
  };

  const coordinator = new PipelineCoordinator({
    jobStore, assetStore, coverage,
    audio: audioEvidence,
    transcriber,
    model: {
      name: 'stub',
      generate: async (request) => {
        requests.push(request);
        if (modelReply) return modelReply(request);
        // 证据引用必须真的存在：无字幕场景下证据 ID 来自转写或截图。
        // 这里从提示词里取第一个真实证据 ID，避免构造出契约违规的假响应。
        const ref = /\b(asr-\d+-\d+|sub-\d+-\d+|evidence-frame-\d+)\b/.exec(request.message)?.[1] ?? 'evidence-frame-0';
        return {
          raw: JSON.stringify({ section: { action: 'continue', sectionId: 's' }, markdown: '正文', evidenceRefs: [ref] }),
          finishReason: 'stop',
        };
      },
    },
    assembler, context: contextLib, notes: noteIo, evidence: evidenceLib,
    parser: parserLib, retry: retryLib, prompt: promptLib,
    sleep: async () => {},
    guardFormula: (d) => ({ draft: d, softened: false }),
    // 引用白名单过滤器是必需依赖（S6-C）：缺它时构造函数直接拒绝装配。
    embedSanitizer,
  });

  return { coordinator, jobStore, assets, notes, requests, get note() { return notes.get(NOTE); } };
}

/** 造一段"无字幕、有音频"的采集：这是 ASR 唯一该被启用的场景。 */
async function ingestSpeechOnly(h, { jobId = 'job:speech', startMs = 60000, endMs = 105000, withFrame = true } = {}) {
  return h.coordinator.ingest({
    jobId,
    courseId: media.sourceKey,
    sessionId: 'sess:1',
    segmentId: `seg:${media.sourceKey}:${startMs}-${endMs}`,
    media,
    targetPath: NOTE,
    range: { startMs, endMs },
    // 现实场景里无字幕的课一定有板书截图。留空会让这段证据为零，
    // 那不是"转写失败"而是"什么都没采到"，本就该判失败——两件事不能混。
    samples: withFrame ? [{ t: startMs + 5000, dataUrl: TINY_PNG }] : [],
    subtitles: [],
    audio: {
      // 25 秒音频，覆盖 [75s, 100s]：故意不等于片段区间，
      // 用来证明转写区间来自音频而非片段
      pcmBase64: Buffer.from(new Uint8Array(new Float32Array(16000 * 25).fill(0.3).buffer)).toString('base64'),
      sampleRate: 16000,
      startMs: 75000,
      endMs: 100000,
      seconds: 25,
    },
    nowMs: 0,
  });
}

test('采集时音频立即落盘，不等转写', async () => {
  const h = makeHarness();
  const ing = await ingestSpeechOnly(h);
  assert.ok(ing.job, '任务必须建立');
  assert.ok(ing.bundle.audioPath, '音频必须落盘并记进证据包');
  assert.equal(ing.bundle.audioPath.includes('audio-75000-100000'), true, `音频文件名应含真实区间，实得 ${ing.bundle.audioPath}`);
  assert.ok(h.assets.has(ing.bundle.audioPath), '磁盘上必须真的有这份音频');
  assert.equal(ing.bundle.transcripts.length, 0, '采集阶段不做转写');
});

test('无字幕视频的音频环形缓冲越出片段边界时，按片段精确裁剪后落盘', async () => {
  const h = makeHarness();
  const sampleRate = 1000;
  const pcm = new Float32Array(50 * sampleRate).fill(0.2);
  const result = await h.coordinator.ingest({
    jobId: 'job:audio-clipped',
    courseId: media.sourceKey,
    sessionId: 'sess:audio-clipped',
    segmentId: 'seg:audio-clipped',
    media,
    targetPath: NOTE,
    range: { startMs: 60000, endMs: 105000 },
    samples: [{ t: 65000, dataUrl: TINY_PNG }],
    subtitles: [],
    audio: {
      pcmBase64: Buffer.from(new Uint8Array(pcm.buffer)).toString('base64'),
      sampleRate,
      startMs: 55000,
      endMs: 110000,
      seconds: 50,
    },
    nowMs: 0,
  });

  assert.equal(result.bundle.audioSegments.length, 1);
  assert.ok(result.bundle.audioSegments[0].range.startMs >= 60000);
  assert.ok(result.bundle.audioSegments[0].range.endMs <= 105000);
  assert.ok(result.bundle.audioPath, '裁剪后的音频仍应真实落盘');
});

test('转写发生在请求模型之前，且结果真的进了提示词', async () => {
  const h = makeHarness({
    transcriber: { transcribe: async () => ({ text: '这里讲高斯定律的积分形式', startMs: 75000, endMs: 100000 }) },
  });
  const ing = await ingestSpeechOnly(h);
  const result = await h.coordinator.process(ing.job.jobId, {});
  assert.equal(result.ok, true, `应提交成功，实得 ${result.status} ${result.reason || ''}`);

  assert.equal(h.requests.length, 1);
  const message = h.requests[0].message;
  assert.match(message, /语音转写/, '模型必须看到转写证据');
  assert.match(message, /这里讲高斯定律的积分形式/, '转写正文必须进提示词');
  assert.match(message, /覆盖 01:15\.0 – 01:40\.0/, '必须标出转写覆盖的真实区间（来自音频，不是片段）');
});

test('转写结果立刻写进任务账本，崩溃重试不必再付一次 ASR', async () => {
  const h = makeHarness({
    transcriber: { transcribe: async () => ({ text: '转写文本', startMs: 75000, endMs: 100000 }) },
  });
  const ing = await ingestSpeechOnly(h);
  await h.coordinator.process(ing.job.jobId, {});
  const saved = await h.jobStore.get(ing.job.jobId);
  assert.equal(saved.evidence.bundle.transcripts.length, 1, '转写必须持久化');
  assert.equal(saved.evidence.bundle.transcripts[0].text, '转写文本');
});

test('已有转写时不再重复调用转写接口', async () => {
  let calls = 0;
  const h = makeHarness({
    transcriber: { transcribe: async () => { calls += 1; return { text: 'x', startMs: 75000, endMs: 100000 }; } },
  });
  const ing = await ingestSpeechOnly(h);
  await h.coordinator.process(ing.job.jobId, {});
  assert.equal(calls, 1, '首次应调用一次');
  // 再处理同一个已提交任务：不重新生成也不重新转写
  await h.coordinator.process(ing.job.jobId, {});
  assert.equal(calls, 1, '幂等：已提交的任务不应再转写');
});

test('有字幕时不转写：字幕是人工校对文本，不该再叠一份机器结果', async () => {
  let calls = 0;
  const h = makeHarness({
    transcriber: { transcribe: async () => { calls += 1; return { text: 'x' }; } },
  });
  const ing = await h.coordinator.ingest({
    jobId: 'job:sub', courseId: media.sourceKey, sessionId: 's', segmentId: 'seg:sub',
    media, targetPath: NOTE, range: { startMs: 0, endMs: 1000 }, samples: [],
    subtitles: [{ id: 'sub-001', startMs: 0, endMs: 1000, text: '已有字幕' }],
    audio: { pcmBase64: Buffer.from(new Uint8Array(8)).toString('base64'), sampleRate: 16000, startMs: 0, endMs: 1000 },
    nowMs: 0,
  });
  await h.coordinator.process(ing.job.jobId, {});
  assert.equal(calls, 0, '有字幕就不该花这笔钱');
});

test('转写失败不能让整段失败：音频还在，应降级并如实告知', async () => {
  const h = makeHarness({
    transcriber: { transcribe: async () => { throw new Error('ASR 503'); } },
  });
  const ing = await ingestSpeechOnly(h);
  const result = await h.coordinator.process(ing.job.jobId, {});
  assert.equal(result.ok, true, '转写失败不等于笔记失败：截图仍在，内容仍可写');

  const saved = await h.jobStore.get(ing.job.jobId);
  assert.equal(saved.status, JOB_STATUS.COMMITTED);
  assert.equal(saved.evidence.bundle.transcripts.length, 0, '没有转写就如实记为空');
  assert.ok(saved.evidence.bundle.audioPath, '音频不能因为转写失败被丢掉');

  // 提示词必须说明"这段缺语音"——否则模型会拿截图编结论
  assert.match(h.requests[0].message, /本段语音证据状态/);
  assert.match(h.requests[0].message, /ASR 503/);
});

test('未接入转写能力时明确跳过，不报成失败', async () => {
  const h = makeHarness({ transcriber: null });
  const ing = await ingestSpeechOnly(h);
  const result = await h.coordinator.process(ing.job.jobId, {});
  assert.equal(result.ok, true, '没有转写能力不是错误');
  // 跳过时不该往提示词里塞"语音缺失"——那会误导模型去标待核对
  assert.ok(!h.requests[0].message.includes('本段语音证据状态'), '跳过 ≠ 失败，不该报缺失');
});

test('转写超时/无文本时按失败处理并告知，不写空证据', async () => {
  const h = makeHarness({ transcriber: { transcribe: async () => ({ text: '   ' }) } });
  const ing = await ingestSpeechOnly(h);
  const result = await h.coordinator.process(ing.job.jobId, {});
  assert.equal(result.ok, true);
  const saved = await h.jobStore.get(ing.job.jobId);
  assert.equal(saved.evidence.bundle.transcripts.length, 0, '空文本不得变成一条空转写');
  assert.match(h.requests[0].message, /返回空文本|本段语音证据状态/);
});

test('手写正文在音频证据链下仍然逐字保留', async () => {
  const handwritten = '## 随堂笔记\n\n这一段是手写的：φ 的积分限我自己推了一遍。\n';
  const h = makeHarness({
    initialNote: handwritten,
    transcriber: { transcribe: async () => ({ text: '老师讲积分限', startMs: 75000, endMs: 100000 }) },
  });
  const ing = await ingestSpeechOnly(h);
  await h.coordinator.process(ing.job.jobId, {});
  assert.ok(h.note.includes(handwritten.trim()), '手写段落必须原样在位');
});

test('附件目录保留中文课程名，不把所有中文课挤进同一个目录', async () => {
  // 曾用 replace(/[^\w.-]+/g,'_')：它把中文整段清掉，
  // 中文名课程全部落进 `vault_.mp4`，附件无法追溯到具体视频。
  const h = makeHarness();
  const ing = await h.coordinator.ingest({
    jobId: 'job:cn', courseId: 'vault:课程/无字幕语音课.mp4', sessionId: 's',
    segmentId: 'seg:cn',
    media: createMediaFingerprint({ provider: 'vault', sourceKey: 'vault:课程/无字幕语音课.mp4', durationMs: 60000 }),
    targetPath: NOTE, range: { startMs: 0, endMs: 1000 },
    samples: [{ t: 500, dataUrl: TINY_PNG }], subtitles: [], nowMs: 0,
  });
  const p = ing.bundle.frames[0].path;
  assert.ok(p.includes('无字幕语音课'), `中文课程名必须保留，实得 ${p}`);
  assert.ok(!p.includes('vault_.mp4'), '不得退化成只剩扩展名的目录');
});
