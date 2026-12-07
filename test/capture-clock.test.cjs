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
