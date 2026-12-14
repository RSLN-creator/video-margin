'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { FollowSession, MIN_ADAPTIVE_SECONDS } = require('../follow');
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
  // A new identity must be observed twice before binding: the first sample records a candidate; the second performs the switch.
  await follow.sample();
  release();
  await new Promise(setImmediate);
  assert.deepEqual(output, [['part-1', 0, 5], ['part-1', 5, 10], ['part-1', 10, 10.5]]);
  assert.equal(follow.binding.key, 'part-2');
  follow.dispose();
});

test('flushAndDispose drains the persisted queue before disposing', async () => {
  let persisted = 0;
  const follow = new FollowSession({
    identify: () => ({ key: 'k' }), snapshot: async () => null,
    bind: async (source) => ({ ...source, cues: [] }), resetAudio: async () => {},
    persist: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); persisted += 1; return 'ok'; },
    report: () => {}, speechEnabled: () => false, intervalSeconds: () => 5,
  });
  follow.jobs.push({ binding: { key: 'k' }, from: 0, to: 1, page: {}, audio: null });
  void follow.drain();
  const result = await follow.flushAndDispose({ timeoutMs: 200 });
  assert.equal(persisted, 1);
  assert.equal(result.timedOut, false);
  assert.equal(result.pending, 0);
  assert.equal(follow.disposed, true);
});

test('重叠字幕优先于语音：有字幕的段不触碰音频转写', async () => {
  // This behavior was previously tested through the legacy `collectEvidence` helper, which was retired with dead code (see the note at the end of `follow.js`).
  // Assert the observable behavior instead: when `FollowSession` settles a segment,
  // it does not capture audio when captions exist (`segmentAudio` is not called); audio is captured only when captions are absent.
  let audioCalls = 0;
  let current;
  const seen = [];
  const follow = new FollowSession({
    identify: () => ({ key: 'course' }),
    snapshot: async () => current,
    bind: async (source) => ({ ...source, cues: [{ start: 0, end: 99, text: '交集' }] }),
    audio: async () => { audioCalls += 1; return null; },
    resetAudio: async () => {},
    persist: async (job) => { seen.push({ from: job.from, to: job.to, audio: job.audio }); return '字幕'; },
    report: () => {},
    speechEnabled: () => true,
    intervalSeconds: () => 5,
  });
  for (let t = 0; t <= 6; t += 1) {
    current = frame(t, t % 2 ? 110 : 10);
    await follow.sample();
  }
  follow.stop();
  await new Promise(setImmediate);
  follow.dispose();

  assert.ok(seen.length > 0, '应有片段被结算');
  assert.equal(audioCalls, 0, '整段都有字幕时不应当去取音频：那是白采一份拿不回来的证据');
  assert.ok(seen.every((item) => item.audio === null), '字幕覆盖的片段 audio 必须是 null');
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
    // Caption slicing is still determined by `FollowSession` settlement boundaries. Read `binding.cues` directly here
    // to assert which segment was settled and where its boundaries fall, independently of the legacy evidence helper.
    persist: async (job) => written.push([job.from, job.to, sliceSubtitle(job.binding.cues, job.from, job.to)]),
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


test('只有截图时：不支持图片的模型必须在启动阶段就被拦住', () => {
  // This behavior was previously tested through the legacy `noteInput` helper, which has been retired (see the note at the end of `follow.js`).
  // The sole production gate is `logic.preflightReason`, which runs before follow mode starts.
  // Assert that gate instead of merely checking that a function throws; it is the gate users actually encounter.
  const { preflightReason } = require('../logic');
  const base = { hasKey: true, hasView: true, hasFile: true, withImages: true, model: 'deepseek-flash' };

  assert.equal(preflightReason(base).ok, true, '视觉模型 + 有图片应当是允许的');

  const pro = preflightReason({ ...base, model: 'deepseek-v4-pro' });
  assert.equal(pro.ok, false, 'pro 不支持图片，开着发送图片时必须拒绝启动');
  assert.equal(pro.code, 'novision');
  assert.match(pro.message, /不支持图片|deepseek-flash/, '必须说清怎么解决，不能只说"失败"');

  // When image input is disabled, Pro can still be used. The gate blocks the image request, not the model itself.
  assert.equal(preflightReason({ ...base, model: 'deepseek-v4-pro', withImages: false }).ok, true);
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
    // Inspect which frames the segment itself retains. The old implementation filtered them again through `collectEvidence`,
    // but that work has moved to `capture-bridge.samplesFromPage` and `evidence-builder`.
    // Assert that the `page` passed downstream by `FollowSession` has not lost any frames.
    persist: async (job) => {
      const frames = [job.page.firstImage ?? job.page.first, job.page.middle, job.page.lastImage ?? job.page.last]
        .filter((item) => item?.dataUrl)
        .map((item) => item.t);
      results.push({ from: job.from, to: job.to, frames });
    },
    report: () => {}, speechEnabled: () => false,
  });
  while (samples.length) await follow.sample();
  await new Promise(setImmediate);
  assert.equal(results.length, 1, `自然结束应只结算一段，实得 ${JSON.stringify(results)}`);
  assert.deepEqual(results[0].frames, [1, 2], `应保留最后可用的两张画面，实得 ${JSON.stringify(results[0].frames)}`);
});

test('播放器停在结尾附近未报告 ended 时，连续两拍确认自然结束并保留本集快照', async () => {
  let key = 'ep1';
  let current;
  const ended = [];
  const persisted = [];
  const follow = new FollowSession({
    identify: () => ({ key }),
    snapshot: async () => current,
    bind: async (source) => ({ ...source, cues: [] }),
    resetAudio: async () => {},
    persist: async (job) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      persisted.push(job.binding.key);
      return 'ok';
    },
    report: () => {}, speechEnabled: () => false, intervalSeconds: () => 5,
    onEnded: (snapshot, outcome) => ended.push({ snapshot, outcome }),
  });
  const pausedAtEnd = (t) => ({ ...frame(t, 10), duration: 4, playing: false, ended: false });
  for (const t of [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.4]) {
    current = { ...frame(t, 10 + Math.round(t * 10)), duration: 4 };
    await follow.sample();
  }
  current = pausedAtEnd(3.85);
  await follow.sample();
  assert.equal(ended.length, 0, '单拍暂停不能提前判定结束');
  current = pausedAtEnd(3.92);
  await follow.sample();
  key = 'ep2';
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(ended.length, 1);
  assert.equal(ended[0].snapshot.naturallyEnded, true);
  assert.equal(ended[0].snapshot.fingerprint, 'ep1');
  assert.ok(persisted.includes('ep1'), '最后一拍窗口应在通知前完成落盘');
  follow.dispose();
});

test('中途暂停或跳播到末尾后暂停不触发自然结束', async () => {
  let current;
  let ended = 0;
  const follow = new FollowSession({
    identify: () => ({ key: 'ep1' }),
    snapshot: async () => current,
    bind: async (source) => ({ ...source, cues: [] }),
    resetAudio: async () => {},
    persist: async () => 'ok',
    report: () => {}, speechEnabled: () => false, intervalSeconds: () => 5,
    onEnded: () => { ended += 1; },
  });
  current = { ...frame(0, 10), duration: 100 };
  await follow.sample();
  current = { ...frame(50, 20), duration: 100 };
  await follow.sample();
  for (const t of [50.2, 50.4]) {
    current = { ...frame(t, 20), duration: 100, playing: false, ended: false };
    await follow.sample();
  }
  assert.equal(ended, 0);
  assert.equal(follow.completionSnapshot().naturallyEnded, false);

  // A jump to the end marks seekPending; pausing there must not be treated as continuous playback.
  current = { ...frame(99.0, 30), duration: 100, playing: true };
  await follow.sample();
  for (const t of [99.2, 99.3]) {
    current = { ...frame(t, 30), duration: 100, playing: false, ended: false };
    await follow.sample();
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ended, 0);
  assert.equal(follow.completionSnapshot().naturallyEnded, false);
  follow.dispose();
});

test('智能间隔过滤一帧闪动，稳定换页才提前结算，且新图不混入旧段', async () => {
  const input = [frame(0, 20), frame(2, 200), frame(3, 20), frame(5, 20), frame(6, 120), frame(7, 120), frame(8, 120)];
  const results = [];
  const follow = new FollowSession({
    identify: () => ({ key: 'course' }), snapshot: async () => input.shift(),
    bind: async source => ({ ...source, cues: [] }), resetAudio: async () => {},
    persist: async (job) => {
      const frames = [job.page.firstImage ?? job.page.first, job.page.middle, job.page.lastImage ?? job.page.last]
        .filter((item) => item?.dataUrl)
        .map((item) => item.t);
      results.push([job.from, job.to, frames]);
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
