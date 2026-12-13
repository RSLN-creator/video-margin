'use strict';

/**
 * Pure-black frame detection: paid courses (SSP/DRM) may render only a black image into the canvas.
 *
 * Real-device evidence (production vault, 2026-12-10; paid course `ss136679049`, episode 4):
 *   - Persisted frame: `bilibili_cheese_ep1658776@ss136679049/sha256-5d3e….jpg`.
 *     1280 × 720 pixels, **5,666 bytes, entirely black**.
 *   - Ordinary video frames captured by the same plugin were 76–135 KB and rendered normally.
 * After receiving the black image, the model accurately wrote "the frame is entirely black", leaving the note full of "cannot verify" statements.
 *
 * Use pixel statistics rather than file size; file size varies with dimensions and image quality.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isBlankCanvas } = require('../capture');

/** Create a mock canvas exposing only `getContext('2d')`; draw a 24 × 24 image through the fill callback. */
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
    const v = (i % 5) + 2; // very low luminance of 2-6, simulating JPEG compression noise
    return [v, v, v];
  });
  assert.equal(isBlankCanvas(noisy), true);
});

test('有正常画面的帧不能被误判', () => {
  // A dark background with one bright region (instructor avatar/captions) matches the appearance of an actual lecture frame.
  const withContent = fakeCanvas((i) => (i % 97 === 0 ? [230, 230, 230] : [28, 32, 40]));
  assert.equal(isBlankCanvas(withContent), false, '误判会让正常帧被丢掉，比漏判更糟');
});

test('纯白画面不算 blank（白底 PPT 是常见课堂画面）', () => {
  const white = fakeCanvas(() => [255, 255, 255]);
  assert.equal(isBlankCanvas(white), false);
});

test('black webview frame is returned as unavailable when screenshot fallback is unavailable', async () => {
  const { PlayerCapture } = require('../capture');
  const webview = {
    getURL: () => 'https://www.bilibili.com/cheese/play/ep1658776',
    executeJavaScript: async () => ({
      dataUrl: 'data:image/jpeg;base64,AAAA',
      blank: true,
      playing: true,
      rect: { x: 0, y: 0, width: 1280, height: 720 },
    }),
  };
  const view = { containerEl: { querySelector: () => webview } };
  const capture = new PlayerCapture({});
  const result = await capture.snapshot(view, {
    frame: true, force: false, maxWidth: 1280, quality: 82, scene: false,
  }, null);
  assert.equal(result.dataUrl, null, 'must not leak a known black frame to the model');
  assert.equal(result.captureFailed, true);
});

test('webview-injected describeFrame receives its blank-frame helper in the isolated context', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'capture.js'), 'utf8');
  assert.match(src, /describe:\(function\(\)\{const isBlankCanvas=\(\$\{isBlankCanvas\}\);return \(\$\{describeFrame\}\);\}\)\(\)/,
    'the injected describeFrame must close over isBlankCanvas; the webview has no module scope');
});

test('取像素失败时按"有画面"处理，不误杀', () => {
  const broken = {
    ownerDocument: { createElement: () => ({ getContext: () => ({ drawImage: () => {}, getImageData: () => { throw new Error('tainted'); } }) }) },
  };
  assert.equal(isBlankCanvas(broken), false, '采样失败时宁可放行，也不要把正常帧判成黑屏');
});
