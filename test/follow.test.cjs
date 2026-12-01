'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { FollowSession, collectEvidence, noteInput, MIN_ADAPTIVE_SECONDS } = require('../follow');
const { sliceSubtitle, upsertManagedEntry, normalizeNoteMath, VM_MARK } = require('../logic');

const frame = (t, color) => ({ t, dataUrl: String(t), feature: Array(576).fill(color), playing: true, rate: 1, duration: 200, src: 'player' });

test('模型积压时仍持续采样，分 P 导航后的队列持有原身份', async () => {
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  let part = 1;
  let current;
  const output = [];
  const follow = new FollowSession({
    identify: () => ({ key: `part-${part}` }), snapshot: async () => current,
    bind: async (source) => ({ ...source, cues: [] }), resetAudio: async () => {},
    generate: async (job) => { output.push([job.binding.key, job.from, job.to]); await waiting; },
    report: () => {}, speechEnabled: () => false, intervalSeconds: () => 5,
  });
  for (const sample of Array.from({ length: 22 }, (_, i) => frame(i / 2, i % 2 ? 110 : 10))) {
    current = sample;
    await follow.sample();
  }
  assert.equal(follow.jobs.length, 1);
  part = 2;
  current = frame(0, 30);
  await follow.sample();
  release();
  await new Promise(setImmediate);
  assert.deepEqual(output, [['part-1', 0, 5], ['part-1', 5, 10], ['part-1', 10, 10.5]]);
  assert.equal(follow.binding.key, 'part-2');
  follow.dispose();
});

test('重叠字幕优先于语音，缺字幕才提交 PCM WAV', async () => {
  const page = { first: frame(1, 0), last: frame(2, 0) };
  const binding = { subtitles: Promise.resolve(), cues: [{ start: 0, end: 1.5, text: '交集' }, { start: 2, end: 3, text: '下一页' }] };
  const audio = Promise.resolve({ sampleRate: 16000, chunks: [[0.1, 0.2]] });
  let calls = 0;
  const model = { asr: async (wav) => { calls += 1; assert.equal(wav.size, 48); return '语音'; } };
  const signal = new AbortController().signal;
  assert.equal(sliceSubtitle(binding.cues, 1, 2), '交集');
  assert.equal((await collectEvidence({ binding, from: 1, to: 2, page, audio }, model, signal)).subtitle, '交集');
  assert.equal(calls, 0);
  binding.cues = [];
  assert.equal((await collectEvidence({ binding, from: 1, to: 2, page, audio }, model, signal)).transcript, '语音');
  assert.equal(calls, 1);
});

test('同片段幂等写入并保留相邻小节、手写段落和数学块', () => {
  const original = '---\nvideo: sample\n---\n\n## 随堂笔记\n\n手写内容\n\n## 其他\n\n- **00:02** 记录\n';
  const options = { head: `- **00:02** ${VM_MARK} <!-- vm-segment:20-30 -->`, id: '20-30' };
  const markdown = '交集\n\n$$\nA\\cap B\n$$';
  const first = upsertManagedEntry(original, '## 随堂笔记', 2, markdown, options);
  assert.equal(upsertManagedEntry(first, '## 随堂笔记', 2, markdown, options), first);
  assert.match(first, /手写内容[\s\S]*\n  \$\$\n  A\\cap B\n  \$\$\n\n## 其他\n\n- \*\*00:02\*\* 记录/);
});



test('按媒体时间结算，无画面仍消费字幕窗口，暂停与跳播不跨段', async () => {
  let current;
  const written = [];
  const follow = new FollowSession({
    identify: () => ({ key: 'course' }), snapshot: async () => current,
    bind: async (source) => ({ ...source, cues: [{ start: 1, end: 4, text: '定义' }] }),
    generate: async (job, signal) => written.push([job.from, job.to, (await collectEvidence(job, {}, signal)).subtitle]),
    report: () => {}, speechEnabled: () => false, resetAudio: async () => {}, intervalSeconds: () => 5,
  });
  for (const t of [0, 1, 2, 3, 4, 4, 4, 5, 6, 30, 31]) {
    current = { ...frame(t, 0), dataUrl: undefined, playing: t !== 4 };
    await follow.sample();
  }
  follow.stop();
  await new Promise(setImmediate);
  assert.deepEqual(written, [[0, 5, '定义'], [5, 6, ''], [30, 31, '']]);
});

test('把模型的 LaTeX 定界符转换为 Obsidian 数学格式，保留代码', () => {
  const source = ['正文 \\(AB\\)', '\\[', 'A\\cap B', '\\]', '`\\(code\\)`', '```text', '\\(literal\\)', '```'].join('\n');
  const expected = ['正文 $AB$', '$$', 'A\\cap B', '$$', '`\\(code\\)`', '```text', '\\(literal\\)', '```'].join('\n');
  assert.equal(normalizeNoteMath(source), expected);
});


test('只有截图时仅允许已启用图片的视觉模型生成', () => {
  const frames = [frame(3, 20)];
  const evidence = { frames, subtitle: ' ', transcript: '' };
  const settings = { model: 'deepseek-flash', withImages: true };
  assert.equal(noteInput(evidence, settings), frames);
  assert.throws(() => noteInput(evidence, { ...settings, model: 'deepseek-v4-pro' }), /可用的证据/);
  assert.throws(() => noteInput(evidence, { ...settings, withImages: false }), /可用的证据/);
  assert.throws(() => noteInput({ ...evidence, frames: [] }, settings), /可用的证据/);
  assert.deepEqual(noteInput({ ...evidence, subtitle: '交集' }, { ...settings, model: 'deepseek-v4-pro' }), []);
});

test('自然结束的无图样本保留最后一张可用截图', async () => {
  const samples = [
    { ...frame(0, 0), dataUrl: undefined },
    frame(1, 10),
    frame(2, 20),
    { ...frame(3, 0), dataUrl: undefined, ended: true, playing: false },
  ];
  const results = [];
  const follow = new FollowSession({
    identify: () => ({ key: 'course' }), snapshot: async () => samples.shift(),
    bind: async (source) => ({ ...source, cues: [] }), resetAudio: async () => {},
    generate: async (job, signal) => {
      const evidence = await collectEvidence(job, {}, signal);
      results.push({ from: job.from, to: job.to, frames: evidence.frames.map((item) => item.t) });
    },
    report: () => {}, speechEnabled: () => false,
  });
  while (samples.length) await follow.sample();
  await new Promise(setImmediate);
  assert.deepEqual(results, [{ from: 0, to: 3, frames: [1, 2] }]);
});

test('智能间隔过滤一帧闪动，稳定换页才提前结算，且新图不混入旧段', async () => {
  const input = [frame(0, 20), frame(2, 200), frame(3, 20), frame(5, 20), frame(6, 120), frame(7, 120), frame(8, 120)];
  const results = [];
  const follow = new FollowSession({
    identify: () => ({ key: 'course' }), snapshot: async () => input.shift(),
    bind: async source => ({ ...source, cues: [] }), resetAudio: async () => {},
    generate: async (job, signal) => {
      const evidence = await collectEvidence(job, {}, signal);
      results.push([job.from, job.to, evidence.frames.map(item => item.t)]);
    },
    report: () => {}, speechEnabled: () => false, adaptive: () => true, intervalSeconds: () => 15,
  });
  // Give the jump detector a playback rate consistent with the synthetic sample times.
  for (const item of input) item.rate = 1000;
  while (input.length) {
    if (follow.previous) follow.previous.wall -= 5;
    await follow.sample();
  }
  follow.stop();
  await new Promise(setImmediate);
  assert.deepEqual(results, [[0, 6, [0, 5]], [6, 8, [6, 8]]]);
});

test('智能换页以第一帧为边界，候选期间停止仍结算到最新媒体时间', async () => {
  for (const values of [[20, 120, 120], [20, 120]]) {
    let current;
    const jobs = [];
    const session = new FollowSession({
      identify: () => ({ key: 'course' }), snapshot: async () => current,
      bind: async source => ({ ...source, cues: [] }), resetAudio: async () => {},
      generate: async job => { jobs.push([job.from, job.to, job.page.lastImage?.t]); },
      report: () => {}, speechEnabled: () => false, adaptive: () => true, intervalSeconds: () => 15,
    });
    for (let i = 0; i <= 10; i++) {
      current = frame(i / 2, 20);
      await session.sample();
    }
    for (let i = 0; i < values.length; i++) {
      current = frame(5.5 + i / 2, values[i]);
      await session.sample();
    }
    session.stop();
    await new Promise(setImmediate);
    assert.deepEqual(jobs, values.length === 3 ? [[0, 6, 5.5], [6, 6.5, 6.5]] : [[0, 6, 5.5]]);
  }
});

test('智能间隔在画面缺失时重新确认，短闪不会跨采样缺口触发', async () => {
  let current;
  const jobs = [];
  const session = new FollowSession({
    identify: () => ({ key: 'course' }), snapshot: async () => current,
    bind: async source => ({ ...source, cues: [] }), resetAudio: async () => {},
    generate: async job => { jobs.push([job.from, job.to]); },
    report: () => {}, speechEnabled: () => false, adaptive: () => true, intervalSeconds: () => 15,
  });
  for (let i = 0; i <= 10; i++) { current = frame(i / 2, 20); await session.sample(); }
  for (const item of [frame(5.5, 120), { ...frame(6, 0), feature: undefined, dataUrl: undefined }, frame(6.5, 120), frame(7, 20)]) {
    current = item;
    await session.sample();
  }
  session.stop();
  await new Promise(setImmediate);
  assert.deepEqual(jobs, [[0, 7]]);
});

test('真实课件约 01:03 换页，连续板书不提前结算', async () => {
  const fixture = require('./fixtures/classroom-luma.json');
  for (const [name, samples] of Object.entries(fixture)) {
    let current;
    const boundaries = [];
    const session = new FollowSession({
      identify: () => ({ key: name }), snapshot: async () => current,
      bind: async source => ({ ...source, cues: [] }), resetAudio: async () => {},
      generate: async job => { boundaries.push([job.binding.key, job.page.sceneOrdinal ?? 0, job.to]); },
      report: () => {}, speechEnabled: () => false, adaptive: () => true, intervalSeconds: () => 45,
    });
    for (const [ms, payload] of samples) {
      current = { ...frame(ms / 1000, 0), feature: Buffer.from(payload, 'hex') };
      await session.sample();
    }
    await new Promise(setImmediate);
    assert.deepEqual(boundaries.map(item => [item[0], item[1], Math.round(item[2])]), name === 'board' ? [] : [[name, 1, 63]], name);
    session.dispose();
  }
});
