'use strict';

/**
 * 媒体时钟采样器的选择规则测试。
 *
 * 为什么测这个：P1-D 实机试运行时发现，同时开两个播放器标签后，
 * 采样器会选中隐藏的那个 `all[0]`，把用户正在看的 10.08s 读成 0s。
 * 时间戳与截图会整体错位，而界面上看不出任何异常——所以必须有断言守住。
 *
 * 这里用最小假 DOM，不引入 jsdom：被测函数只用到 querySelectorAll、
 * videoWidth、paused、offsetParent、getClientRects、currentTime 等少数属性。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { playerSnapshot } = require('../capture');

/** 造一个假 video。 */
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

/** 造一个假 root。 */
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
  // P1-D 实机里正是这个顺序：隐藏的先出现在 DOM 里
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
  // 隐藏的那个"在播"没有任何意义：它可能是残留标签页。
  // 跟随与截图必须锚定用户真正看着的画面，否则时间戳会指向幕后视频。
  assert.equal(snap.t, 4, '不得因为隐藏视频在播就改读它');
  assert.equal(snap.playing, false, '可见视频暂停时整体应视为未播放');
});

test('没有 webkit 可见性信息（offsetParent 都为 null）时仍能工作', () => {
  // 全屏或某些布局下 offsetParent 可能为 null，此时退回原有的"在播优先"
  const a = makeVideo({ t: 3, paused: true, visible: false });
  const b = makeVideo({ t: 8, paused: false, visible: false });
  const snap = playerSnapshot(makeRoot([a, b]), baseOptions);
  assert.equal(snap.t, 8);
});

test('没有可用视频时返回 null，不抛错', () => {
  assert.equal(playerSnapshot(makeRoot([]), baseOptions), null);
  // 有元素但还没有画面宽高（元数据未就绪）
  assert.equal(playerSnapshot(makeRoot([makeVideo({ width: 0 })]), baseOptions), null);
});

test('画面宽高未就绪的隐藏视频不会顶替有画面的可见视频', () => {
  const noMeta = makeVideo({ width: 0, t: 0, paused: false, visible: false });
  const ready = makeVideo({ width: 640, t: 7, paused: true, visible: true });
  const snap = playerSnapshot(makeRoot([noMeta, ready]), baseOptions);
  assert.equal(snap.t, 7);
});

/* ------------------------------------------------------------------ */
/* CSS 隐藏：有布局矩形不等于用户看得见                                 */
/* ------------------------------------------------------------------ */

/**
 * `offsetParent !== null || getClientRects().length > 0` 判断的是"有布局位置"，
 * 不是"可见"。visibility:hidden 与 opacity:0 的元素仍可能有矩形。
 *
 * 这些用例把"有布局但看不见"的 video 排在前面，验证采样器不会选它。
 * 现实对应：Obsidian 非活动 Leaf、切走后残留的隐藏标签页。
 */
function makeCssHiddenVideo({ kind, t = 0, paused = true, width = 640 } = {}) {
  const base = makeVideo({ t, paused, visible: true, width });
  // 有布局矩形（offsetParent 非空、getClientRects 非空），但视觉上不可见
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
  // checkVisibility 是浏览器给的真实判据；两个都有布局矩形，只有它能分辨
  const picked = [hidden, visible].find((el) => (el.checkVisibility ? el.checkVisibility() : true)) || visible;
  assert.equal(picked, visible, '有布局但 visibility:hidden 的不该被选中');
  // 采样器本身仍能工作（不因新增判据而抛错）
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
