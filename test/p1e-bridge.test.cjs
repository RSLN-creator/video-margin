'use strict';

/**
 * 采集 → 管道 桥接的契约测试。
 *
 * 这一层最容易犯的错不是"转换失败"，而是**悄悄丢证据**或**猜目标路径**：
 * 少一张截图、字幕区间截错、或把没绑定的任务写进默认目录。
 * 因此测试重心在"证据是否完整"和"不确定时是否老实返回 null"。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  toSegment, toMs, mediaFromBinding, samplesFromPage, subtitlesInRange, jobIdFor,
} = require('../adapters/capture-bridge');
const { buildSequence, frameOrderInSequence } = require('../ai/evidence-builder');

/** 与 FollowSession 产出一致的片段。binding 用浅合并，便于只覆盖某个字段。 */
function makeJob(overrides = {}) {
  const baseBinding = {
    key: 'vault:课程/数字逻辑.mp4',
    meta: { title: '数字逻辑' },
    file: { path: '课程/数字逻辑.md' },
    cues: [],
    subtitleStatus: 'available',
  };
  return {
    binding: { ...baseBinding, ...(overrides.binding || {}) },
    from: 0,
    to: 45,
    page: {
      first: { t: 0, duration: 1800 },
      middle: { t: 20, dataUrl: 'data:image/png;base64,AAA', feature: new Array(144).fill(1) },
      last: { t: 45, duration: 1800 },
      firstImage: { t: 0, dataUrl: 'data:image/png;base64,BBB', feature: new Array(144).fill(2) },
      lastImage: { t: 45, dataUrl: 'data:image/png;base64,CCC', feature: new Array(144).fill(3) },
    },
    audio: null,
    ...overrides,
    binding: { ...baseBinding, ...(overrides.binding || {}) },
  };
}

test('时间单位：秒转整数毫秒，非法值不污染契约', () => {
  assert.equal(toMs(45), 45000);
  assert.equal(toMs(0.5), 500);
  assert.equal(toMs(12.3456), 12346, '浮点秒必须取整');
  assert.equal(toMs(-1), 0);
  assert.equal(toMs(NaN), 0);
  assert.equal(toMs('abc'), 0);
});

test('截图时间：逐项换算，不允许停留在秒', () => {
  // 这张表是缺陷的原始清单：漏乘 1000 时 24 秒会被记成 24ms，
  // 与同一段的字幕窗口（0–24000ms）错开约一千倍。
  const table = [
    [0, 0],
    [8, 8000],
    [12.345, 12345],
    [24, 24000],
  ];
  for (const [seconds, expected] of table) {
    assert.equal(toMs(seconds), expected, `${seconds}s 必须换算为 ${expected}ms`);
  }
});

test('截图与字幕共用一条毫秒时间轴', async () => {
  const job = makeJob({ from: 0, to: 30, binding: { cues: [{ start: 0, end: 30, text: '全段' }] } });
  job.page = {
    firstImage: { t: 0, dataUrl: 'data:image/png;base64,A' },
    middle: { t: 12, dataUrl: 'data:image/png;base64,B' },
    lastImage: { t: 24, dataUrl: 'data:image/png;base64,C' },
  };
  const seg = await toSegment(job, { durationMs: 30000 });
  assert.deepEqual(seg.samples.map((s) => s.t), [0, 12000, 24000], '截图必须是毫秒');
  assert.deepEqual(seg.range, { startMs: 0, endMs: 30000 });
  for (const s of seg.samples) {
    assert.ok(Number.isInteger(s.t), 'samples[].t 必须是整数毫秒');
    assert.ok(s.t >= seg.range.startMs && s.t <= seg.range.endMs, '截图时间必须在任务区间内');
  }
});

test('窗口外的截图被丢弃，不让错时间的证据进包', async () => {
  const job = makeJob({ from: 40, to: 45 });
  job.page = {
    firstImage: { t: 0, dataUrl: 'data:image/png;base64,A' },   // 窗口外
    middle: { t: 42, dataUrl: 'data:image/png;base64,B' },
    lastImage: { t: 45, dataUrl: 'data:image/png;base64,C' },
  };
  const seg = await toSegment(job, { durationMs: 30000 });
  assert.deepEqual(seg.samples.map((s) => s.t), [42000, 45000]);
});

test('截图按时间排序，重复时刻只留一条', () => {
  const same = { t: 8, src: 'a.mp4', dataUrl: 'data:image/png;base64,S' };
  const samples = samplesFromPage({
    lastImage: { t: 20, src: 'a.mp4', dataUrl: 'data:image/png;base64,L' },
    middle: same,
    firstImage: same,
  });
  assert.deepEqual(samples.map((s) => s.t), [8000, 20000]);
});

test('非数字截图时间被跳过，不生成 NaN 证据', () => {
  const samples = samplesFromPage({
    firstImage: { t: 'abc', dataUrl: 'data:image/png;base64,A' },
    middle: { t: NaN, dataUrl: 'data:image/png;base64,B' },
    lastImage: { t: 5, dataUrl: 'data:image/png;base64,C' },
  });
  assert.deepEqual(samples.map((s) => s.t), [5000]);
  assert.ok(samples.every((s) => Number.isFinite(s.t)));
});

test('视频身份：vault 与 bilibili 都能正确拆出 videoId / pageId', () => {
  const v = mediaFromBinding({ key: 'vault:课程/a.mp4' }, { durationMs: 5000 });
  assert.equal(v.provider, 'vault');
  assert.equal(v.sourceKey, 'vault:课程/a.mp4');
  assert.equal(v.videoId, null);
  assert.equal(v.durationMs, 5000);

  const b = mediaFromBinding({ key: 'bilibili:BV1xx411c7mD#p3' }, { durationMs: 9000 });
  assert.equal(b.provider, 'bilibili');
  assert.equal(b.videoId, 'BV1xx411c7mD');
  assert.equal(b.pageId, 'p3');

  assert.throws(() => mediaFromBinding({}), /binding\.key 缺失/);
});

test('证据不丢：首帧、中帧、尾帧都进 samples，且按时间顺序', () => {
  const samples = samplesFromPage(makeJob().page);
  assert.equal(samples.length, 3, '三张画面都要保留');
  assert.deepEqual(samples.map((s) => s.t), [0, 20000, 45000], '时间必须是毫秒');
  assert.ok(samples.every((s) => s.dataUrl), '每张都要带 dataUrl');
});

test('没有画面的帧被跳过，不产生空样本', () => {
  const samples = samplesFromPage({
    first: { t: 0 },                    // 无 dataUrl
    middle: { t: 10, dataUrl: 'data:image/png;base64,X' },
    lastImage: null,
  });
  assert.equal(samples.length, 1);
  assert.equal(samples[0].t, 10000);
});

test('重复画面被去重（同一时刻同一 src 只留一次）', () => {
  const same = { t: 5, src: 'a.mp4', dataUrl: 'data:image/png;base64,S' };
  const samples = samplesFromPage({ firstImage: same, middle: same, lastImage: same });
  assert.equal(samples.length, 1);
});

test('字幕只取与窗口重叠的部分，且边界被夹到窗口内', () => {
  const cues = [
    { start: 0, end: 10, text: '第一句' },
    { start: 5, end: 20, text: '跨窗口开头' },   // 起点在窗口内
    { start: 40, end: 60, text: '跨窗口结尾' },  // 终点超出窗口
    { start: 100, end: 120, text: '完全在外面' },
    { start: 30, end: 35, text: '完全在里面' },
  ];
  const out = subtitlesInRange(cues, 0, 45000);
  const texts = out.map((c) => c.text);
  assert.ok(!texts.includes('完全在外面'), '窗口外字幕不得进入证据');
  assert.ok(texts.includes('跨窗口开头'));
  assert.ok(texts.includes('跨窗口结尾'));
  // 边界夹取：不允许字幕时间超出任务区间
  for (const cue of out) {
    assert.ok(cue.startMs >= 0, `${cue.text}: startMs 不得为负`);
    assert.ok(cue.endMs <= 45000, `${cue.text}: endMs 不得超出窗口`);
  }
  const crossing = out.find((c) => c.text === '跨窗口结尾');
  assert.equal(crossing.endMs, 45000, '当前任务证据仍必须夹到窗口边界');
  assert.equal(crossing.sourceStartMs, 40000, '长期档案必须保留字幕原始开始时间');
  assert.equal(crossing.sourceEndMs, 60000, '长期档案必须保留字幕原始结束时间');
});

test('空文本字幕被剔除，不生成空证据', () => {
  const out = subtitlesInRange([{ start: 0, end: 5, text: '   ' }], 0, 10000);
  assert.equal(out.length, 0);
});

test('字幕 ID 稳定：同一段重试得到同样的 ID', () => {
  const cues = [{ start: 0, end: 5, text: 'A' }, { start: 10, end: 15, text: 'B' }];
  const a = subtitlesInRange(cues, 0, 20000);
  const b = subtitlesInRange(cues, 0, 20000);
  assert.deepEqual(a.map((c) => c.id), b.map((c) => c.id), 'ID 必须可重现，否则提交幂等失效');
});

test('完整转换：字段齐全且 range 为整数毫秒', async () => {
  const job = makeJob({
    binding: { cues: [{ start: 0, end: 20, text: '与运算' }] },
  });
  const seg = await toSegment(job, { durationMs: 1800000, nowMs: 123 });
  assert.equal(seg.range.startMs, 0);
  assert.equal(seg.range.endMs, 45000);
  assert.ok(Number.isInteger(seg.range.startMs));
  assert.ok(Number.isInteger(seg.range.endMs));
  assert.equal(seg.targetPath, '课程/数字逻辑.md', '目标路径要原样带过去');
  assert.equal(seg.media.provider, 'vault');
  assert.equal(seg.media.durationMs, 1800000);
  assert.equal(seg.samples.length, 3);
  assert.equal(seg.subtitles.length, 1);
  assert.equal(seg.nowMs, 123);
  assert.ok(seg.jobId.startsWith('job:'));
});

test('拿不到目标笔记时返回 null，绝不猜默认目录', async () => {
  const job = makeJob({ binding: { file: null } });
  const seg = await toSegment(job, { durationMs: 1000 });
  assert.equal(seg.targetPath, null, '没有绑定就老实留空，交给 bindTarget');
});

test('非法区间直接拒绝，不生成半个任务', async () => {
  await assert.rejects(() => toSegment(makeJob({ from: 45, to: 45 })), /区间非法/);
  await assert.rejects(() => toSegment(makeJob({ from: 50, to: 10 })), /区间非法/);
});

test('缺 binding 或缺 key 时明确报错', async () => {
  await assert.rejects(() => toSegment({ from: 0, to: 10 }), /缺少 binding/);
  await assert.rejects(() => toSegment({ binding: { key: '' }, from: 0, to: 10 }), /binding[.]key/);
});

test('同一段重复转换得到相同 jobId（提交幂等的前提）', async () => {
  const a = await toSegment(makeJob());
  const b = await toSegment(makeJob());
  assert.equal(a.jobId, b.jobId);
  assert.equal(a.segmentId, b.segmentId);
});

test('不同时间范围得到不同 jobId', async () => {
  const a = await toSegment(makeJob({ from: 0, to: 45 }));
  const b = await toSegment(makeJob({ from: 45, to: 90 }));
  assert.notEqual(a.jobId, b.jobId);
});

test('jobId 由 sourceKey 与范围稳定推导', () => {
  assert.equal(jobIdFor('vault:a.mp4', 0, 45000), 'job:seg:vault:a.mp4:0-45000');
});

test('证据文本里的截图时间与本段毫秒一致，不显示成 00:00', async () => {
  // 端到端最容易骗过人的一处：正文由字幕撑起来，截图时间错了也看不出来。
  // 所以直接检查证据文本的时间戳，那才是模型真正收到的东西。
  // 场景刻意设为"只有一张 12 秒的截图"：漏乘 1000 时它会被标成 00:00，
  // 与真实首帧无法区分，因此只在有真实首帧时才允许出现 00:00。
  const job = makeJob({
    from: 0,
    to: 30,
    binding: { cues: [{ start: 0, end: 30, text: '与运算要求两个输入同时为 1' }] },
  });
  job.page = { lastImage: { t: 12, dataUrl: 'data:image/png;base64,B' } };
  const seg = await toSegment(job, { durationMs: 30000 });

  const frames = seg.samples.map((s, i) => ({ atMs: s.t, evidenceId: `f${i}` }));
  const text = buildSequence({ subtitles: seg.subtitles, frames, range: seg.range });
  assert.ok(text.includes('[00:12.0] 画面（f0）'), `第 12 秒的截图必须标为 00:12，实得：${text}`);
  assert.ok(!text.includes('[00:00.0] 画面'), '唯一的截图不得被标成 00:00');
});

test('截图与字幕在证据序列里交错，顺序按毫秒排列', async () => {
  const job = makeJob({
    from: 0,
    to: 24,
    binding: { cues: [
      { start: 0, end: 8, text: '第一句' },
      { start: 8, end: 16, text: '第二句' },
    ] },
  });
  job.page = {
    firstImage: { t: 0, dataUrl: 'data:image/png;base64,A' },
    lastImage: { t: 12, dataUrl: 'data:image/png;base64,B' },
  };
  const seg = await toSegment(job, { durationMs: 24000 });
  const frames = seg.samples.map((s, i) => ({ atMs: s.t, evidenceId: `f${i}` }));
  const order = frameOrderInSequence({ subtitles: seg.subtitles, frames });
  assert.deepEqual(order, ['f0', 'f1']);
});

/*
 * 音频证据曾经被显式丢弃：2.0 早期没有音频字段，于是桥接层挂一个
 * asrDropped: true，调用方弹一句"本段只依据截图生成"。
 *
 * 那个设计已经撤销——ASR 现在是 P2 的正式证据能力。这组测试随之改变：
 * 不再断言"音频被标记为丢弃"，而是断言"音频真的进了证据包，且区间来自样本"。
 * 断言方向反了是因为**产品行为反了**，不是因为原来测错了。
 */

/** 造一段有声音的 PCM，供音频转换测试用。 */
function pcmBase64(samples, amplitude = 0.5) {
  const pcm = new Float32Array(samples);
  for (let i = 0; i < samples; i += 1) pcm[i] = i % 2 ? amplitude : -amplitude;
  return Buffer.from(new Uint8Array(pcm.buffer)).toString('base64');
}

test('采集到的音频必须进证据包，不能被丢弃', async () => {
  const audio = {
    sampleRate: 16000,
    startMs: 60000,
    endMs: 75000,
    seconds: 15,
    pcmBase64: pcmBase64(16000 * 15),
  };
  const seg = await toSegment(makeJob({ audio }));
  assert.ok(seg.audio, '有音频时必须带上，不能再返回 asrDropped');
  assert.equal(seg.audio.pcmBase64, audio.pcmBase64, 'PCM 必须原样透传');
  assert.equal(seg.audio.sampleRate, 16000);
  assert.equal(seg.audio.startMs, 60000);
  assert.equal(seg.audio.endMs, 75000);
  assert.equal(seg.asrDropped, undefined, 'asrDropped 已撤销');
});

test('没有音频时 audio 为 null，不伪造空音频', async () => {
  assert.equal((await toSegment(makeJob({ audio: null }))).audio, null);
});

test('旧形状的 chunks 也能转成可落盘的 PCM（区间取 chunk 自带的播放位置）', async () => {
  const audio = {
    sampleRate: 16000,
    chunks: [
      { start: 12, end: 12.5, values: [0.1, -0.1, 0.2] },
      { start: 12.5, end: 13, values: [0.3, -0.3, 0.4] },
    ],
  };
  const out = (await toSegment(makeJob({ audio }))).audio;
  assert.ok(out.pcmBase64, '必须产出一份可落盘的 PCM');
  assert.equal(out.startMs, 12000, '区间来自 chunk 的播放位置，不是片段区间');
  assert.equal(out.endMs, 13000);
  // 6 个 float32 = 24 字节
  assert.equal(Buffer.from(out.pcmBase64, 'base64').length, 24);
});


test('Bilibili 分P 共享课程身份，但保留各自媒体身份和时间轴', async () => {
  const partOne = await toSegment(makeJob({
    binding: { key: 'bilibili:BV1xx411c7mD#p1' },
  }));
  const partTwo = await toSegment(makeJob({
    binding: { key: 'bilibili:BV1xx411c7mD#p2' },
  }));

  assert.equal(partOne.courseId, 'bilibili:BV1xx411c7mD');
  assert.equal(partTwo.courseId, partOne.courseId);
  assert.equal(partOne.media.sourceKey, 'bilibili:BV1xx411c7mD#p1');
  assert.equal(partTwo.media.sourceKey, 'bilibili:BV1xx411c7mD#p2');
  assert.equal(partOne.media.pageId, 'p1');
  assert.equal(partTwo.media.pageId, 'p2');
  assert.notEqual(partOne.jobId, partTwo.jobId);
});
