'use strict';

/**
 * Regression tests for part identity and automatic part switching (P2.2).
 *
 * Observed real-device regression: during automatic or manual Bilibili part switching, **the video changes before the URL does**.
 * 100 ms sampling trace:
 *
 *   dt=1248ms  hrefP=7  stateP=7  `duration` already reflects the new part at 1,486 seconds.
 *   dt=1633ms  hrefP=8  stateP=8
 *
 * For roughly 1.5 seconds, the picture and duration belong to P8 while the URL still says `p=7`.
 * The plugin trusted only the URL, so it attributed this sample to P7. This is the mechanism behind
 * the bug where playback automatically moves from P4 to P5 but the note remains bound to P4.
 *
 * Fix: refresh the currently playing `cid` before sampling and use it to correct the part number; do not guess when it is unavailable.
 * These tests protect the correction and refresh contract; they do not repeat the real-device test.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const { FollowSession } = require('../follow');
const { videoKey } = require('../logic');

const ROOT = path.resolve(__dirname, '..');
// The adapter owns the pre-sampling refresh and `cid` lookup; the host entry point wires the sampling hook.
const mediaSrc = fs.readFileSync(path.join(ROOT, 'adapters', 'obsidian-media.js'), 'utf8');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

/* ------------------------------------------------------------------ */
/* videoKey: part parsing must be correct                                  */
/* ------------------------------------------------------------------ */

test('分P号从 URL 正确解析，追踪参数不影响结果', () => {
  assert.equal(videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=7'), 'bilibili:BV1Jc6TYoEzQ#p7');
  assert.equal(videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=8'), 'bilibili:BV1Jc6TYoEzQ#p8');
  // Ignore tracking parameters such as `vd_source` and `spm_id_from`.
  assert.equal(videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?vd_source=abc&p=7'), 'bilibili:BV1Jc6TYoEzQ#p7');
  assert.equal(videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=7&spm_id_from=x'), 'bilibili:BV1Jc6TYoEzQ#p7');
});

test('不同分P得到不同 key——身份必须区分集数', () => {
  const a = videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=4');
  const b = videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=5');
  assert.notEqual(a, b, 'P4 与 P5 必须是不同身份，不能默认同一个');
});

test('缺 p 参数时不会保持为"任一集"——必须落到确定的 #p1', () => {
  // `identity()` appends `#p1` to a Bilibili key that has no `#p` suffix.
  // Lock down the original `videoKey` behavior: no part suffix when the URL has no part number.
  assert.equal(videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/'), 'bilibili:BV1Jc6TYoEzQ');
});

/* ------------------------------------------------------------------ */
/* Correction rule: prefer `cid` when it disagrees with the URL             */
/* ------------------------------------------------------------------ */

/** Reproduce the correction in `meta()`: rewrite only when both values exist and disagree. */
function correctPart(src, cached) {
  if (!cached?.part || !cached.hrefP || cached.part === cached.hrefP) return src;
  try {
    const u = new URL(src);
    u.searchParams.set('p', String(cached.part));
    return u.href;
  } catch (_) {
    return src;
  }
}

test('URL 滞后时用真实分P号校正（跳集窗口的核心修复）', () => {
  // Observed state: the URL still says `p=7`, but the player has switched to P8.
  const src = 'https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=7';
  const out = correctPart(src, { part: 8, hrefP: 7, cid: 27141344236 });
  assert.equal(videoKey(out), 'bilibili:BV1Jc6TYoEzQ#p8', '必须跟随实际播放的分P，而不是滞后的 URL');
});

test('两边一致时不做任何改写（正常播放零影响）', () => {
  const src = 'https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=7';
  assert.equal(correctPart(src, { part: 7, hrefP: 7 }), src);
});

test('拿不到 cid 或分P号时不猜，保持 URL 原样', () => {
  const src = 'https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=7';
  assert.equal(correctPart(src, null), src, '没有缓存信息时不得改写');
  assert.equal(correctPart(src, { part: null, hrefP: 7 }), src);
  assert.equal(correctPart(src, { part: 8, hrefP: null }), src, '缺 URL 侧信息时无法判断滞后，不得擅自改');
});

/* ------------------------------------------------------------------ */
/* Wiring: refresh must run before `identify()`                             */
/* ------------------------------------------------------------------ */

test('采样前钩子存在，且它是真正的刷新入口', () => {
  assert.ok(/onBeforeSample/.test(mainSrc), '宿主必须把刷新接到 onBeforeSample');
  assert.ok(/refreshPlayedPart/.test(mediaSrc), '媒体适配器必须有 refreshPlayedPart');
  assert.ok(/biliPlayedCid/.test(mediaSrc), '媒体适配器必须有读取真实 cid 的实现');
  // The hook must call the adapter method. Commit `878a436` removed the same-named method from `Plugin`,
  // so calling `this.refreshPlayedPart(view)` here would throw a runtime `TypeError`.
  // `follow.js` catches the exception, making it look as though the refresh never ran.
  assert.match(
    mainSrc,
    /onBeforeSample: \(\) => this\.media\.refreshPlayedPart\(view\)/,
    '采样前刷新必须走 this.media.refreshPlayedPart，不能调宿主上不存在的方法',
  );
  assert.ok(
    !/onBeforeSample: \(\) => this\.refreshPlayedPart\(/.test(mainSrc),
    '宿主类没有 refreshPlayedPart，直接 this.refreshPlayedPart 会静默失败',
  );
});

test('FollowSession 在 identify 之前 await 采样前钩子', async () => {
  const order = [];
  let current = { t: 0, playing: true, duration: 100, rate: 1, src: 'p1' };
  const follow = new FollowSession({
    identify: () => { order.push('identify'); return { key: 'bilibili:BVx#p1' }; },
    snapshot: async () => current,
    bind: async (src) => ({ key: src.key, file: { path: 'n.md' }, cues: [] }),
    audio: async () => null,
    resetAudio: async () => {},
    generate: async () => 'ok',
    report: () => {},
    speechEnabled: () => false,
    intervalSeconds: () => 30,
    onBeforeSample: async () => { order.push('before'); },
  });
  await follow.sample();
  follow.dispose();
  assert.deepEqual(order.slice(0, 2), ['before', 'identify'],
    '采样前钩子必须先于 identify 执行，否则本次采样仍用旧身份');
});

test('采样前钩子失败不阻塞采样（拿不到 cid 时退回只看 URL）', async () => {
  const follow = new FollowSession({
    identify: () => ({ key: 'bilibili:BVx#p1' }),
    snapshot: async () => ({ t: 0, playing: true, duration: 100, rate: 1, src: 'p1' }),
    bind: async (src) => ({ key: src.key, file: { path: 'n.md' }, cues: [] }),
    audio: async () => null,
    resetAudio: async () => {},
    generate: async () => 'ok',
    report: () => {},
    speechEnabled: () => false,
    intervalSeconds: () => 30,
    onBeforeSample: async () => { throw new Error('guest 不可达'); },
  });
  await assert.doesNotReject(() => follow.sample(), '钩子失败不得让采样抛错');
  follow.dispose();
});

test('跳集时原片段先结算，不丢上一集的内容', async () => {
  // Build a growing window with an advancing timeline.
  // The previous fixture advanced each sample by five seconds without advancing wall-clock time, so it was classified as repeated seeking.
  // Each sample then settled a zero-width window and was discarded. That was a fixture bug, not a defect in the logic under test.
  const timeline = [
    { t: 0, key: 'p7' }, { t: 2, key: 'p7' }, { t: 4, key: 'p7' }, { t: 6, key: 'p7' },
    { t: 8, key: 'p7' }, { t: 10, key: 'p7' },
    { t: 12, key: 'p8' }, { t: 14, key: 'p8' }, { t: 16, key: 'p8' },
    { t: 18, key: 'p8' }, { t: 20, key: 'p8' }, { t: 22, key: 'p8' },
  ];
  const played = [];
  let i = 0;
  const follow = new FollowSession({
    identify: () => ({ key: `bilibili:BVx#${timeline[Math.min(i, timeline.length - 1)].key}` }),
    snapshot: async () => {
      const step = timeline[Math.min(i, timeline.length - 1)];
      return { t: step.t, playing: true, duration: 100, rate: 1, src: step.key };
    },
    bind: async (src) => ({ key: src.key, file: { path: `${src.key}.md` }, cues: [] }),
    audio: async () => null,
    resetAudio: async () => {},
    generate: async (job) => { played.push([job.binding.key, job.from, job.to]); return 'ok'; },
    report: () => {},
    speechEnabled: () => false,
    intervalSeconds: () => 6,
  });
  for (i = 0; i < timeline.length; i += 1) {
    // Two seconds of real elapsed time per sample.
    if (follow.previous) follow.previous.wall -= 2000;
    await follow.sample();
  }
  follow.stop();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  follow.dispose();

  const p7 = played.filter((x) => x[0] === 'bilibili:BVx#p7');
  const p8 = played.filter((x) => x[0] === 'bilibili:BVx#p8');
  assert.ok(p7.length >= 1, `切集前 P7 的内容必须被结算，实得 ${JSON.stringify(played)}`);
  assert.ok(p8.length >= 1, `切集后 P8 应产生自己的片段，实得 ${JSON.stringify(played)}`);
  // Each segment must retain its own key; keys must not be mixed. This is the core part-attribution contract.
  for (const [key] of played) assert.ok(key === 'bilibili:BVx#p7' || key === 'bilibili:BVx#p8');
  // Segments created after a part switch must not remain attached to the previous part.
  const firstP8 = played.findIndex((x) => x[0] === 'bilibili:BVx#p8');
  const afterP8 = played.slice(firstP8);
  assert.ok(afterP8.every((x) => x[0] === 'bilibili:BVx#p8'),
    `切集后不应再出现旧分P片段，实得 ${JSON.stringify(afterP8)}`);
});
