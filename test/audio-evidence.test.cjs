'use strict';

/**
 * Contract tests for the audio-evidence pipeline.
 *
 * Background: early P2 disabled ASR as a capability that "2.0 did not support yet".
 * `speechEnabled` returned `asrFallback && !pipeline2`, so audio was never captured.
 * The capture bridge then set `asrDropped: true` to indicate that captured audio would be discarded.
 * As a result, users could enable speech input without seeing an error, while caption-free
 * lessons silently degraded to screenshots only, permanently losing the spoken explanation.
 * These tests ensure that this pipeline cannot be disconnected again.
 *
 * The tests focus on three common failure modes, not merely on getting one transcription to run:
 *   1. Audio must actually enter the evidence bundle instead of being marked as discarded.
 *   2. A transcript's coverage interval must come from captured audio samples, not the segment interval.
 *   3. Transcription failure and missing configuration must remain distinct; neither may be reported indiscriminately as success or failure.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const audioEvidence = require('../domain/audio-evidence');
const { toSegment, audioFromJob } = require('../adapters/capture-bridge');
const { createEvidenceBundle, validateEvidenceBundle, normalizeTranscripts, evidenceIds } = require('../contracts');
const { buildSequence, frameOrderInSequence, selectFrames } = require('../ai/evidence-builder');
const { buildUserMessage } = require('../ai/prompts/follow-note');

/* ------------------------------------------------------------------ */
/* Codec: keep one authoritative implementation                         */
/* ------------------------------------------------------------------ */

test('WAV 编码在新旧两个入口产出完全相同的字节', () => {
  const L = require('../logic');
  const pcm = new Float32Array([0, 0.25, -0.25, 1, -1]);
  const a = Buffer.from(L.encodeWavPcm16([pcm], 16000));
  const b = Buffer.from(audioEvidence.encodeWavPcm16([pcm], 16000));
  assert.deepEqual(a, b, '两套实现漂移会让同一段音频出现两个时长');
});

test('WAV 头声明的是真实样本长度，不是估算值', () => {
  const samples = 16000; // one second at 16 kHz
  const pcm = new Float32Array(samples);
  const wav = Buffer.from(audioEvidence.encodeWavPcm16([pcm], 16000));
  assert.equal(wav.length, 44 + samples * 2);
  assert.equal(wav.readUInt32LE(24), 16000, 'sampleRate');
  assert.equal(wav.readUInt32LE(40), samples * 2, 'data 字节数');
  // Duration = data / (sampleRate * 2)
  assert.equal(wav.readUInt32LE(40) / (wav.readUInt32LE(24) * 2), 1);
});

test('base64 往返不丢样本，且容忍非 4 倍数长度的脏数据', () => {
  const pcm = new Float32Array([0.1, -0.2, 0.3, -0.4]);
  const base64 = Buffer.from(new Uint8Array(pcm.buffer)).toString('base64');
  const back = audioEvidence.decodePcmBase64(base64);
  assert.deepEqual(Array.from(back), Array.from(pcm));

  // Truncating to 5 bytes leaves one complete sample; decoding must not throw.
  const ragged = Buffer.from([1, 2, 3, 4, 5]).toString('base64');
  assert.equal(audioEvidence.decodePcmBase64(ragged).length, 1);
  assert.equal(audioEvidence.decodePcmBase64('').length, 0);
});

test('PCM 按多个新增时间区间切片，不拼接、不复制已覆盖样本', () => {
  const pcm = new Float32Array(800);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = i / 800;
  const base64 = Buffer.from(new Uint8Array(pcm.buffer)).toString('base64');
  const slices = audioEvidence.slicePcmBase64(base64, 8000, 1000, [
    { startMs: 1025, endMs: 1050 },
    { startMs: 1075, endMs: 1100 },
    { startMs: 1200, endMs: 1300 },
  ]);
  assert.equal(slices.length, 2, '超出实际音频样本的区间不得编造内容');
  assert.equal(slices[0].startMs, 1025);
  assert.equal(slices[0].endMs, 1050);
  assert.equal(slices[0].sampleCount, 200);
  assert.equal(slices[1].startMs, 1075);
  assert.equal(slices[1].endMs, 1100);
  assert.equal(slices[1].sampleCount, 200);
  const first = audioEvidence.decodePcmBase64(slices[0].pcmBase64);
  const second = audioEvidence.decodePcmBase64(slices[1].pcmBase64);
  assert.deepEqual(Array.from(first), Array.from(pcm.slice(200, 400)));
  assert.deepEqual(Array.from(second), Array.from(pcm.slice(600, 800)));
});

test('PCM 切片拒绝非法音频起点与空区间', () => {
  assert.deepEqual(audioEvidence.slicePcmBase64('', 16000, 0, [{ startMs: 0, endMs: 10 }]), []);
  assert.deepEqual(audioEvidence.slicePcmBase64('AAAA', 16000, -1, [{ startMs: 0, endMs: 10 }]), []);
  assert.deepEqual(audioEvidence.slicePcmBase64('AAAA', 16000, 0, [{ startMs: 10, endMs: 10 }]), []);
});

test('静音判定：全零不算可转写音频', () => {
  assert.equal(audioEvidence.hasAudibleSignal(new Float32Array(1000)), false);
  const loud = new Float32Array(1000);
  loud[500] = 0.5;
  assert.equal(audioEvidence.hasAudibleSignal(loud), true);
});

test('音频区间按样本数收缩，不相信上游报的时长', () => {
  // The upstream claims 8 seconds of coverage, but only 1 second of samples exists; trust the samples.
  const range = audioEvidence.audioRange({ startMs: 1000, endMs: 9000, sampleRate: 16000, sampleCount: 16000 });
  assert.equal(range.startMs, 1000);
  assert.equal(range.endMs, 2000, '实际样本只有 1 秒，覆盖区间不得撑到 9000');
  assert.equal(range.durationMs, 1000);
});

/* ------------------------------------------------------------------ */
/* Capture bridge: audio must not be dropped along the way                */
/* ------------------------------------------------------------------ */

function makeJob(overrides = {}) {
  return {
    binding: {
      key: 'bilibili:BV1xx#p1',
      meta: { title: '静电场' },
      file: { path: '课程/静电场.md' },
      cues: [],
    },
    from: 0,
    to: 45,
    page: {
      first: { t: 0, duration: 1800 },
      last: { t: 45, duration: 1800 },
    },
    audio: null,
    ...overrides,
  };
}

const base64Pcm = (samples, amplitude = 0.4) => {
  const pcm = new Float32Array(samples);
  for (let i = 0; i < samples; i += 1) pcm[i] = i % 2 ? amplitude : -amplitude;
  return Buffer.from(new Uint8Array(pcm.buffer)).toString('base64');
};

test('新采集路径的 base64 音频必须原样进 segment', async () => {
  const pcmBase64 = base64Pcm(16000 * 30);
  const audio = { pcmBase64, sampleRate: 16000, startMs: 15000, endMs: 45000, seconds: 30 };
  const seg = await toSegment(makeJob({ audio }));
  assert.ok(seg.audio, '音频不得被丢弃');
  assert.equal(seg.audio.pcmBase64, pcmBase64);
  assert.equal(seg.audio.startMs, 15000);
  assert.equal(seg.audio.endMs, 45000);
});

test('只有 base64、没有 chunks 时不得判成"没有音频"', async () => {
  // This reproduces the real regression: requiring non-empty `chunks` discarded every segment from the new capture path.
  const out = await audioFromJob({ pcmBase64: base64Pcm(1600), sampleRate: 16000, startMs: 1000, endMs: 1100 });
  assert.ok(out, 'pcmBase64 分支必须先于 chunks 检查');
  assert.equal(out.startMs, 1000);
});

test('音频区间缺失时退回 0，不编造结束时间', async () => {
  const out = await audioFromJob({ pcmBase64: base64Pcm(1600), sampleRate: 16000 });
  assert.equal(out.startMs, 0);
  assert.equal(out.endMs, 0, '没有区间信息时不得凭空给出结束时间');
});

/* ------------------------------------------------------------------ */
/* Evidence bundle: transcripts are valid evidence and require intervals  */
/* ------------------------------------------------------------------ */

test('转写进证据包后，evidenceIds 必须包含它', () => {
  const bundle = createEvidenceBundle({
    segmentId: 'seg:x:0-1000',
    range: { startMs: 0, endMs: 1000 },
    subtitles: [],
    frames: [],
    transcripts: [{ startMs: 0, endMs: 900, text: '对 phi 积分', source: 'asr' }],
    audioPath: 'Video Notes/_assets/x/audio-0-900.wav',
    sourceFingerprint: 'bilibili:BV1xx',
  });
  const ids = evidenceIds(bundle);
  assert.equal(bundle.transcripts.length, 1);
  assert.ok(ids.has('asr-0-900'), `转写 ID 必须可被引用，实得 ${[...ids].join(',')}`);
  assert.equal(bundle.audioPath, 'Video Notes/_assets/x/audio-0-900.wav');
});

test('转写缺区间或区间接反了必须拒绝，不能悄悄放过', () => {
  assert.throws(() => normalizeTranscripts([{ startMs: 0, endMs: 100, text: '' }]), /text/);
  assert.throws(() => normalizeTranscripts([{ startMs: 500, endMs: 100, text: 'x' }]), /不得早于/);
  assert.throws(() => normalizeTranscripts([{ startMs: 0.5, endMs: 100, text: 'x' }]), /整数毫秒/);
  // An ID may be generated from the interval when missing, but the interval itself must be valid.
  assert.equal(normalizeTranscripts([{ startMs: 0, endMs: 100, text: 'x' }])[0].id, 'asr-0-100');
});

test('来源必须区分机器转写与手工粘贴', () => {
  const [asr, manual] = normalizeTranscripts([
    { startMs: 0, endMs: 10, text: 'a' },
    { startMs: 20, endMs: 30, text: 'b', source: 'manual' },
  ]);
  assert.equal(asr.source, 'asr');
  assert.equal(manual.source, 'manual', '手工粘贴不能被冒充成机器转写');
});

test('旧账本没有 transcripts 字段时仍然合法（不把已采集内容判成损坏）', () => {
  const legacy = {
    segmentId: 'seg:x:0-1000',
    range: { startMs: 0, endMs: 1000 },
    subtitles: [],
    frames: [],
    audioPath: null,
    sourceFingerprint: 'k',
  };
  assert.doesNotThrow(() => validateEvidenceBundle(legacy));
});

/* ------------------------------------------------------------------ */
/* Evidence rendering: transcripts must not be formatted as line-by-line captions */
/* ------------------------------------------------------------------ */

test('转写渲染成"覆盖区间"，字幕渲染成逐句时间', () => {
  const text = buildSequence({
    range: { startMs: 0, endMs: 45000 },
    subtitles: [{ id: 'sub-001', startMs: 0, endMs: 2000, text: '字幕内容' }],
    transcripts: [{ id: 'asr-30000-45000', startMs: 30000, endMs: 45000, text: '转写内容' }],
    frames: [],
  });
  assert.match(text, /\[00:00\.0\] 字幕（sub-001）：字幕内容/);
  assert.match(text, /语音转写（asr-30000-45000，覆盖 00:30\.0 – 00:45\.0）：转写内容/);
  // Key invariant: a transcript must not masquerade as a sentence spoken at one exact second.
  assert.ok(!/\[00:30\.0\] 字幕/.test(text), '转写不能套用逐句字幕的标注形式');
});

test('转写参与时间排序，图片顺序不受影响', () => {
  const order = frameOrderInSequence({
    subtitles: [],
    transcripts: [{ id: 'asr-0-1000', startMs: 0, endMs: 1000 }],
    frames: [
      { atMs: 2000, evidenceId: 'f2' },
      { atMs: 500, evidenceId: 'f1' },
    ],
  });
  assert.deepEqual(order, ['f1', 'f2']);
});

test('相同图像字节只进入一次帧选择，但所有课堂时间锚点都保留', () => {
  const repeatedImage = 'data:image/png;base64,AA==';
  const laterImage = 'data:image/png;base64,AQ==';
  const selected = selectFrames([
    { t: 0, dataUrl: repeatedImage, feature: [0, 0] },
    { t: 15000, dataUrl: 'data:application/octet-stream;base64,AA==', feature: [0, 0] },
    { t: 30000, dataUrl: laterImage, feature: [8, 8] },
  ]);

  assert.equal(selected.length, 2, '相同字节的首/中帧不应重复进入后续链路');
  assert.deepEqual(selected[0].sourceTimes, [0, 15000]);
  assert.match(selected[0].sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(selected[1].sourceTimes, [30000]);

  const sequence = buildSequence({
    frames: [{
      atMs: selected[0].t,
      sourceTimes: selected[0].sourceTimes,
      evidenceId: 'evidence-frame-0',
    }],
  });
  assert.match(sequence, /00:15\.0/, '第二次出现的课堂时间必须保留在证据时间线上');
  assert.match(sequence, /图片仅提供一次/, '提示词应说明图片去重而不是时间证据丢失');
});

test('证据包持久化去重帧的全部时间锚点', () => {
  const bundle = createEvidenceBundle({
    segmentId: 'seg:frames:0-30000',
    range: { startMs: 0, endMs: 30000 },
    subtitles: [],
    frames: [{
      atMs: 0,
      sourceTimes: [0, 15000],
      path: 'Video Notes/_assets/course/frame.png',
      sha256: 'a'.repeat(64),
    }],
    sourceFingerprint: 'bilibili:BV1xx',
  });

  assert.deepEqual(bundle.frames[0].sourceTimes, [0, 15000]);
  assert.doesNotThrow(() => validateEvidenceBundle(bundle));
  assert.throws(() => validateEvidenceBundle({
    ...bundle,
    frames: [{ ...bundle.frames[0], sourceTimes: [15000] }],
  }), /必须包含代表帧/);
});

test('部分重叠的生成提示明确区分新增时间片与跨边界上下文', () => {
  const message = buildUserMessage({
    sequence: '字幕 [25000, 55000)ms：跨边界字幕全文',
    incrementalRanges: [{ startMs: 30000, endMs: 55000 }, { startMs: 70000, endMs: 80000 }],
  });
  assert.match(message, /本次新增内容的精确边界/);
  assert.match(message, /只有：\[30000, 55000\)ms、\[70000, 80000\)ms/);
  assert.match(message, /跨越边界的字幕或语音片段为了保留原始上下文会保持完整文本和原始起止时间/);
  assert.match(message, /不得伪造拆词后的时间/);
  assert.match(message, /边界外文本当成本次新讲授的事实/);
});

test('语音缺失原因必须进提示词，否则模型会拿截图编结论', () => {
  const withGap = buildUserMessage({ sequence: '证据', speechGap: '语音转写失败：网络错误' });
  assert.match(withGap, /本段语音证据状态/);
  assert.match(withGap, /网络错误/);
  // When speech evidence is missing (the F-01 policy change), leave a `\cdots` gap in the body for symbols that cannot be identified,
  // and put questions requiring human review in `uncertainClaims`. The old assertion required a "verify later" placeholder in the body,
  // which is exactly the placeholder this change removes. Update the assertion to the new behavior rather than deleting the safeguard.
  assert.match(withGap, /uncertainClaims/, '缺语音时必须指明待核实项的落点');
  assert.match(withGap, /\\cdots/, '缺语音时必须要求用省略号原地留缺口');
  assert.match(withGap, /不要按学科常识补全/, '缺语音时的防补造约束不能丢');
  assert.ok(!/写成"（此处板书不清/.test(withGap), '不得再要求正文插占位语');

  const noGap = buildUserMessage({ sequence: '证据' });
  assert.ok(!noGap.includes('本段语音证据状态'));
});

test('partial ASR failure does not tell the model to discard successful transcript evidence', () => {
  const message = buildUserMessage({
    sequence: [
      '字幕 [10000, 12000)ms：已有字幕',
      'ASR [13000, 15000)ms：成功转写的语音',
    ].join('\\n'),
    speechGap: 'ASR 失败（15000–17000ms）：temporary network error；1 个新增音频片段已有字幕，按字幕优先规则跳过 ASR',
  });
  assert.match(message, /本段直接证据中已经提供的字幕和成功 ASR 文本仍然有效/);
  assert.match(message, /已有字幕.*不属于语音缺失/);
  assert.match(message, /只有明确报告转写失败、空文本或音频读取失败的区间才是语音证据缺口/);
  assert.match(message, /不得把局部 ASR 失败扩大成“整段只有截图”/);
  assert.match(message, /成功转写的语音/);
  assert.match(message, /temporary network error/);
});

test('音频以 Promise 形式交来时必须被解析（真机曾整段丢失语音）', async () => {
  // Real failure: `FollowSession.segmentAudio()` returns a Promise that was assigned directly to `job.audio`.
  // Without `await` in the bridge, `typeof` is still `'object'`, but the value has no `chunks` or `pcmBase64`.
  // It is therefore classified as "no audio", silently discarding speech evidence from every segment.
  // Observed on a real device: two committed segments from a caption-free local video, zero with audio, and zero transcript characters.
  const pcmBase64 = base64Pcm(1600);
  const audioPromise = Promise.resolve({
    pcmBase64, sampleRate: 16000, startMs: 1000, endMs: 1100, seconds: 0.1,
  });
  const seg = await toSegment(makeJob({ audio: audioPromise }));
  assert.ok(seg.audio, 'Promise 形式的音频必须被解析出来');
  assert.equal(seg.audio.pcmBase64, pcmBase64);
  assert.equal(seg.audio.startMs, 1000);
});

test('Promise 拒绝时按无音频处理，不抛错打断采集', async () => {
  const rejected = Promise.reject(new Error('采集失败'));
  const seg = await toSegment(makeJob({ audio: rejected }));
  assert.equal(seg.audio, null);
});

test('job.audio 是 Promise<chunks> 的旧形状同样能解析', async () => {
  const legacy = Promise.resolve({
    sampleRate: 16000,
    chunks: [{ start: 5, end: 5.5, values: [0.2, -0.2] }],
  });
  const seg = await toSegment(makeJob({ audio: legacy }));
  assert.ok(seg.audio, '旧形状的 Promise 也要能解析');
  assert.equal(seg.audio.startMs, 5000);
});
