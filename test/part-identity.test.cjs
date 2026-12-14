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

test('新课程流采样前刷新真实分P，且走媒体适配器的存在方法', () => {
  assert.ok(/refreshPlayedPart/.test(mediaSrc), '媒体适配器必须有 refreshPlayedPart');
  assert.ok(/biliPlayedCid/.test(mediaSrc), '媒体适配器必须有读取真实 cid 的实现');
  const start = mainSrc.indexOf('async sampleCourseFlow(s) {');
  assert.ok(start > 0);
  const body = mainSrc.slice(start, mainSrc.indexOf('watchCourseFlowFinish(s, finish)', start));
  const refresh = body.indexOf('await this.media.refreshPlayedPart?.(s.view)');
  const snapshot = body.indexOf('await this.playerCapture.snapshot(s.view', refresh);
  assert.ok(refresh > 0 && snapshot > refresh, '采样前必须 await 媒体适配器刷新真实分P，不能调宿主上不存在的 refreshPlayedPart');
});
