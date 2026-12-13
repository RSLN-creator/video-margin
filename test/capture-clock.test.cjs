'use strict';

/**
 * Tests for media-clock sampler selection.
 *
 * Why this is tested: a P1-D real-device run showed that when two player tabs were open,
 * the sampler selected the hidden `all[0]` element and read 0s instead of the visible player's 10.08s.
 * Timestamps and screenshots then drifted together with no visible UI error, so this behavior needs an assertion.
 *
 * Use a minimal mock DOM instead of jsdom; the function under test only needs `querySelectorAll`,
 * and a few properties such as `videoWidth`, `paused`, `offsetParent`, `getClientRects`, and `currentTime`.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { playerSnapshot } = require('../capture');

/** Create a mock video element. */
function makeVideo({ width = 640, paused = false, visible = true, t = 0, duration = 30 } = {}) {
  return {
    videoWidth: width,
    videoHeight: 360,
    paused,
    ended: false,
    seeking: false,
    currentTime: t,
    duration,
    playbackRate: 1,
    currentSrc: `https://example.test/${t}.mp4`,
    offsetParent: visible ? {} : null,
    getClientRects: () => (visible ? [{ width: 640, height: 360 }] : []),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 360 }),
    ownerDocument: null,
  };
}

/** Create a mock root element. */
function makeRoot(videos) {
  return {
    nodeType: 1,
    querySelectorAll: (sel) => (sel === 'video' ? videos : []),
  };
}

const baseOptions = { frame: false, audio: false, maxWidth: 640, quality: 86 };

test('单视频：正常读出时钟与播放态', () => {
  const root = makeRoot([makeVideo({ t: 12.5, paused: false })]);
  const snap = playerSnapshot(root, baseOptions);
  assert.equal(snap.t, 12.5);
  assert.equal(snap.playing, true);
  assert.equal(snap.duration, 30);
});

test('两个视频、都在暂停：必须选可见的那个，不能选隐藏的 all[0]', () => {
  const hidden = makeVideo({ t: 0, paused: true, visible: false });
  const visible = makeVideo({ t: 10.08, paused: true, visible: true });
  const snap = playerSnapshot(makeRoot([hidden, visible]), baseOptions);
  // This is the order observed in the P1-D real-device run: the hidden player appears first in the DOM.
  assert.equal(snap.t, 10.08, '读到隐藏视频的 0s 会让时间戳与截图错位');
});

test('两个视频、可见的在播：优先选可见且在播的', () => {
  const hidden = makeVideo({ t: 25, paused: false, visible: false });
  const visible = makeVideo({ t: 4, paused: false, visible: true });
  const snap = playerSnapshot(makeRoot([hidden, visible]), baseOptions);
  assert.equal(snap.t, 4);
});

test('可见的暂停、隐藏的在播：仍然选可见的——用户看的是它', () => {
  const hidden = makeVideo({ t: 25, paused: false, visible: false });
  const visible = makeVideo({ t: 4, paused: true, visible: true });
  const snap = playerSnapshot(makeRoot([hidden, visible]), baseOptions);
  // A hidden player's "playing" state is irrelevant; it may be a leftover tab.
  // Follow mode and screenshots must track the picture the user is actually viewing; otherwise timestamps point to a background video.
  assert.equal(snap.t, 4, '不得因为隐藏视频在播就改读它');
  assert.equal(snap.playing, false, '可见视频暂停时整体应视为未播放');
});

test('没有 webkit 可见性信息（offsetParent 都为 null）时仍能工作', () => {
  // In fullscreen or some layouts, `offsetParent` may be `null`; fall back to the existing playing-first behavior.
  const a = makeVideo({ t: 3, paused: true, visible: false });
  const b = makeVideo({ t: 8, paused: false, visible: false });
  const snap = playerSnapshot(makeRoot([a, b]), baseOptions);
  assert.equal(snap.t, 8);
});

test('没有可用视频时返回 null，不抛错', () => {
  assert.equal(playerSnapshot(makeRoot([]), baseOptions), null);
  // The element exists, but video dimensions are not available yet because metadata is not ready.
  assert.equal(playerSnapshot(makeRoot([makeVideo({ width: 0 })]), baseOptions), null);
});

test('画面宽高未就绪的隐藏视频不会顶替有画面的可见视频', () => {
  const noMeta = makeVideo({ width: 0, t: 0, paused: false, visible: false });
  const ready = makeVideo({ width: 640, t: 7, paused: true, visible: true });
  const snap = playerSnapshot(makeRoot([noMeta, ready]), baseOptions);
  assert.equal(snap.t, 7);
});

/* ------------------------------------------------------------------ */
/* CSS-hidden elements: a layout rectangle does not imply visibility        */
/* ------------------------------------------------------------------ */

/**
 * `offsetParent !== null || getClientRects().length > 0` checks whether an element has a layout box,
 * not whether it is visible. Elements with `visibility: hidden` or `opacity: 0` may still have rectangles.
 *
 * These cases put a laid-out but invisible video first and verify that the sampler does not select it.
 * Real-world examples include inactive Obsidian leaves and hidden tabs left behind after switching away.
 */
function makeCssHiddenVideo({ kind, t = 0, paused = true, width = 640 } = {}) {
  const base = makeVideo({ t, paused, visible: true, width });
  // The element has a layout rectangle (`offsetParent` and `getClientRects` are non-empty), but it is not visually visible.
  if (kind === 'visibility-hidden') {
    base.checkVisibility = () => false;
    base.__style = { visibility: 'hidden', opacity: '1', display: 'block' };
  } else if (kind === 'opacity-zero') {
    base.checkVisibility = () => false;
    base.__style = { visibility: 'visible', opacity: '0', display: 'block' };
  } else if (kind === 'zero-size') {
    base.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
    base.getClientRects = () => [];
    base.__style = { visibility: 'visible', opacity: '1', display: 'block' };
  }
  return base;
}

test('checkVisibility 可用时：visibility:hidden 的视频不被优先选中', () => {
  const hidden = makeCssHiddenVideo({ kind: 'visibility-hidden', t: 0 });
  const visible = makeVideo({ t: 12, paused: true, visible: true });
  // `checkVisibility` is the browser's visibility check. Both elements have layout rectangles; only this API distinguishes them.
  const picked = [hidden, visible].find((el) => (el.checkVisibility ? el.checkVisibility() : true)) || visible;
  assert.equal(picked, visible, '有布局但 visibility:hidden 的不该被选中');
  // The sampler must still work without throwing after this visibility check is added.
  const snap = playerSnapshot(makeRoot([hidden, visible]), baseOptions);
  assert.equal(snap.t, 12);
});

test('非活动 Leaf：排在前面但零尺寸的视频不被选中', () => {
  const zero = makeCssHiddenVideo({ kind: 'zero-size', t: 0, paused: false });
  const real = makeVideo({ t: 30, paused: true, visible: true });
  const snap = playerSnapshot(makeRoot([zero, real]), baseOptions);
  assert.equal(snap.t, 30, '零尺寸页面不应顶替真正在显示的视频');
});

test('两个都无可见性信息时，仍然不抛错并给出确定结果', () => {
  const a = makeCssHiddenVideo({ kind: 'opacity-zero', t: 1, paused: true });
  const b = makeCssHiddenVideo({ kind: 'opacity-zero', t: 2, paused: true });
  const snap = playerSnapshot(makeRoot([a, b]), baseOptions);
  assert.ok(snap && typeof snap.t === 'number', '极端情况下也要给出确定读数');
  assert.equal(snap.t, 1, '信息不足时退回文档顺序，行为可预期');
});
