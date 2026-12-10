'use strict';

/**
 * 纯黑帧判据：付费课程（SSP/DRM）在 canvas 里只会画出黑图。
 *
 * 真机证据（2026-12-10 正式库，付费课程 ss136679049 第 4 集）：
 *   - 落盘帧 `bilibili_cheese_ep1658776@ss136679049/sha256-5d3e….jpg`
 *     1280×720，**5,666 字节，全黑**；
 *   - 同插件下普通视频帧 76–135 KB，画面正常。
 * 模型拿到黑图后照实写了「本段画面全黑」，整篇笔记充满"无法确认"。
 *
 * 判据用像素统计而不是文件大小：尺寸/质量一变，大小就漂。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isBlankCanvas } = require('../capture');

/** 造一个只有 getContext('2d') 的假 canvas：按 fill 回调绘制 24×24。 */
function fakeCanvas(fill) {
  const n = 24;
  const data = new Uint8ClampedArray(n * n * 4);
  for (let i = 0; i < n * n; i += 1) {
    const [r, g, b] = fill(i);
    data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = b; data[i * 4 + 3] = 255;
  }
  return {
    ownerDocument: {
      createElement: () => ({
        width: 0, height: 0,
        getContext: () => ({
          drawImage: () => {},
          getImageData: () => ({ data }),
        }),
      }),
    },
  };
}

test('纯黑画面判为 blank（付费课程受保护帧的形态）', () => {
  const black = fakeCanvas(() => [0, 0, 0]);
  assert.equal(isBlankCanvas(black), true, '全黑必须被判出来，否则黑图会被当证据发给模型');
});

test('接近纯黑（编码噪声）仍判为 blank', () => {
  const noisy = fakeCanvas((i) => {
    const v = (i % 5) + 2; // 2–6 的极低亮度，模拟 JPEG 压缩噪声
    return [v, v, v];
  });
  assert.equal(isBlankCanvas(noisy), true);
});

test('有正常画面的帧不能被误判', () => {
  // 深色背景 + 一处亮起（讲师头像/字幕），正是真实课堂帧的形态
  const withContent = fakeCanvas((i) => (i % 97 === 0 ? [230, 230, 230] : [28, 32, 40]));
  assert.equal(isBlankCanvas(withContent), false, '误判会让正常帧被丢掉，比漏判更糟');
});

test('纯白画面不算 blank（白底 PPT 是常见课堂画面）', () => {
  const white = fakeCanvas(() => [255, 255, 255]);
  assert.equal(isBlankCanvas(white), false);
});

test('取像素失败时按"有画面"处理，不误杀', () => {
  const broken = {
    ownerDocument: { createElement: () => ({ getContext: () => ({ drawImage: () => {}, getImageData: () => { throw new Error('tainted'); } }) }) },
  };
  assert.equal(isBlankCanvas(broken), false, '采样失败时宁可放行，也不要把正常帧判成黑屏');
});


test('a black WebView frame is never returned as model evidence when capturePage is unavailable', async () => {
  const { PlayerCapture } = require('../capture');
  const webview = {
    getURL: () => 'https://www.bilibili.com/cheese/play/ep1658776',
    executeJavaScript: async () => ({
      dataUrl: 'data:image/jpeg;base64,BLACK',
      blank: true,
      playing: true,
      rect: { x: 10, y: 10, width: 640, height: 360 },
    }),
  };
  const capture = new PlayerCapture();
  const result = await capture.snapshot(
    { containerEl: { querySelector: () => webview } },
    { frame: true, force: false, quality: 80, scene: false, maxWidth: 1280 },
    null,
  );
  assert.equal(result.dataUrl, null);
  assert.equal(result.captureFailed, true);
  assert.equal(result.blank, true);
});

test('serialized describeFrame accepts its detector as an explicit argument', () => {
  const { describeFrame } = require('../capture');
  const canvas = {
    toDataURL: () => 'data:image/jpeg;base64,AAAA',
  };
  const result = describeFrame(canvas, 80, false, () => true);
  assert.equal(result.blank, true);
  assert.equal(result.dataUrl, 'data:image/jpeg;base64,AAAA');
  assert.match(describeFrame.toString(), /blankDetector/,
    'the injected function must not depend on a module-scope closure unavailable in WebView');
});


test('tainted canvas without capturePage is a capture failure, not mislabeled as a black frame', async () => {
  const { PlayerCapture } = require('../capture');
  const webview = {
    getURL: () => 'https://www.bilibili.com/video/BV15d6EYSEKa/',
    executeJavaScript: async () => ({
      playing: true,
      rect: { x: 10, y: 10, width: 640, height: 360 },
    }),
  };
  const result = await new PlayerCapture().snapshot(
    { containerEl: { querySelector: () => webview } },
    { frame: true, force: false, quality: 80, scene: false, maxWidth: 1280 },
    null,
  );
  assert.equal(result.dataUrl, null);
  assert.equal(result.captureFailed, true);
  assert.equal(result.blank, undefined);
  assert.equal(result.captureFailureReason, 'canvas-capture-unavailable');
});
