'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { glassRefractionProfile, refractRimPixels } = require('../glass');

test('glass refraction stays within a bounded rim for toolbar and panel geometry', () => {
  const toolbar = glassRefractionProfile(420, 56);
  const panel = glassRefractionProfile(320, 220);
  assert.ok(toolbar.band >= 1 && toolbar.band <= 18);
  assert.ok(toolbar.maxShift >= 1 && toolbar.maxShift <= 8);
  assert.ok(panel.band >= toolbar.band);
  assert.ok(panel.maxShift >= toolbar.maxShift);
});

test('glass refraction scales with the shortest side rather than the long side', () => {
  const wide = glassRefractionProfile(1000, 60);
  const narrower = glassRefractionProfile(1000, 30);
  assert.ok(narrower.band <= wide.band);
  assert.ok(narrower.maxShift <= wide.maxShift);
});

test('invalid or tiny glass geometry returns an empty refraction profile', () => {
  assert.deepEqual(glassRefractionProfile(0, 40), { band: 0, maxShift: 0 });
  assert.deepEqual(glassRefractionProfile(Number.NaN, 40), { band: 0, maxShift: 0 });
  assert.deepEqual(glassRefractionProfile(3, 100), { band: 0, maxShift: 0 });
});

test('rim refraction modifies edge pixels while leaving the live center transparent', () => {
  const width = 20, height = 12;
  const source = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < source.length; i += 4) {
    source[i] = 40;
    source[i + 1] = 80;
    source[i + 2] = 120;
    source[i + 3] = 255;
  }
  const output = refractRimPixels(source, width, height, { band: 3, maxShift: 2 });
  const edge = 0;
  const center = ((height >> 1) * width + (width >> 1)) * 4;
  assert.ok(output[edge + 3] > 0, 'the edge has refracted pixels');
  assert.equal(output[center + 3], 0, 'the center stays transparent');
});

test('invalid pixel buffers are rejected without allocating a malformed output', () => {
  assert.equal(refractRimPixels(new Uint8ClampedArray(4), 20, 20, { band: 2, maxShift: 1 }).length, 0);
});

/*
 * Refraction for local `<video>` elements (#22).
 *
 * Users explicitly distinguish real refraction from ordinary translucent blur. The early
 * implementation refracted only webview video; local vault videos have no webview, so the
 * glass layer fell back to CSS `backdrop-filter: blur`, which is just frosted glass. This
 * path uses realistic DOM geometry to exercise `paintVideoEdges`.
 */

/** Create a realistic mock `warp` / video pair. */
function makeScene({ warpW = 300, warpH = 40, videoW = 600, videoH = 400, warpLeft = 50, warpTop = 40, videoLeft = 40, videoTop = 60, ready = 4 } = {}) {
  const canvases = [];
  const ctxState = { drawn: null, put: null };
  const doc = {
    // A real document always has `defaultView`. Without it, `paintVideoEdges` returns
    // `false` immediately, so a supposed refraction test would exercise nothing.
    defaultView: { matchMedia: () => ({ matches: false }) },
    createElement() {
      const canvas = {
        width: 0,
        height: 0,
        getContext() {
          return {
            drawImage(...args) { ctxState.drawn = args; },
            getImageData(x, y, w, h) {
              const data = new Uint8ClampedArray(w * h * 4);
              // Add non-zero pixels to simulate video content.
              for (let i = 0; i < data.length; i += 4) { data[i] = 40; data[i + 1] = 80; data[i + 2] = 120; data[i + 3] = 255; }
              return { data, width: w, height: h };
            },
            putImageData(img) { ctxState.put = img; },
            clearRect() {},
          };
        },
      };
      canvases.push(canvas);
      return canvas;
    },
  };
  const warpCanvas = { width: 0, height: 0, found: true };
  const warp = {
    isConnected: true,
    ownerDocument: doc,
    getBoundingClientRect: () => ({ left: warpLeft, top: warpTop, width: warpW, height: warpH }),
    querySelector: () => null,
    // `appendChild` must retain the node on `warp` so `querySelector('canvas')` can find it.
    // This matches real DOM behavior; without it, the test cannot verify canvas creation.
    appendChild(node) {
      warp.__canvas = node;
      warpCanvas.width = node.width;
      warpCanvas.height = node.height;
      return node;
    },
  };
  warp.querySelector = (sel) => (sel === 'canvas' ? (warp.__canvas ?? null) : null);
  const video = {
    readyState: ready,
    videoWidth: videoW,
    videoHeight: videoH,
    isConnected: true,
    getBoundingClientRect: () => ({ left: videoLeft, top: videoTop, width: videoW, height: videoH }),
  };
  return { warp, video, canvases, ctxState, doc };
}

test('本地视频：玻璃层跨在视频边缘外时仍要画折射', async () => {
  const { paintVideoEdges } = require('../glass');
  // `warp.top(40)` is above `video.top(60)`: the toolbar floats above the video, so the
  // sampling area necessarily extends beyond the video bounds. This is the common layout.
  const { warp, video } = makeScene({ warpTop: 40, videoTop: 60 });
  const result = await paintVideoEdges(warp, video, () => true);
  // The return value changed from `true` to `{ painted, luminance }` so callers can choose text contrast based on sampled luminance.
  assert.equal(result?.painted, true, '跨在视频边缘外不得被整体否决，否则本地视频永远是毛玻璃');
  assert.equal(typeof result.luminance, 'number', '必须回报采样区亮度，否则文字颜色无从判断');
  assert.ok(result.luminance > 0 && result.luminance <= 1, `亮度应在 0–1，实得 ${result.luminance}`);
});

test('本地视频：完全落在视频外时不画（没有可折射内容）', async () => {
  const { paintVideoEdges } = require('../glass');
  const { warp, video } = makeScene({ warpTop: -500, videoTop: 60, warpH: 40 });
  const ok = await paintVideoEdges(warp, video, () => true);
  assert.equal(ok, false);
});

test('本地视频：元数据未就绪 / 已卸载 / 上下文失效时如实返回 false', async () => {
  const { paintVideoEdges } = require('../glass');
  const a = makeScene({ ready: 0 });
  assert.equal(await paintVideoEdges(a.warp, a.video, () => true), false, 'readyState<2 时不该假装画了');

  const b = makeScene();
  b.warp.isConnected = false;
  assert.equal(await paintVideoEdges(b.warp, b.video, () => true), false);

  const c = makeScene();
  assert.equal(await paintVideoEdges(c.warp, c.video, () => false), false, 'isCurrent 失效时必须放弃这次采样');
});

test('本地视频：跨域污染画布时降级为 false，不谎称折射成功', async () => {
  const { paintVideoEdges } = require('../glass');
  const { warp, video, doc } = makeScene();
  // Make `getImageData` throw `SecurityError` to simulate cross-origin video.
  const origCreate = doc.createElement;
  doc.createElement = () => {
    const c = origCreate.call(doc);
    const origGet = c.getContext;
    c.getContext = () => {
      const ctx = origGet.call(c);
      ctx.getImageData = () => { throw new Error('SecurityError'); };
      return ctx;
    };
    return c;
  };
  const ok = await paintVideoEdges(warp, video, () => true);
  assert.equal(ok, false, '跨域时只能退化为 CSS 模糊，必须如实返回 false');
});

/*
 * The toolbar must float over the **actual picture**, not the video element box (the key
 * requirement in #22).
 *
 * A real-device measurement used a 656×680 video element and a 640×360 source. With
 * `object-fit: contain`, this leaves 156px of black bars above and below. The actual
 * picture occupies y=246..615, while the toolbar was fixed at y=84..128, so they did not
 * overlap. Refraction sampled the white background; the canvas was painted but produced
 * no visible refraction. The user still saw a white pill, exposing the final reason that
 * ordinary blur must not be presented as Liquid Glass.
 */
test('naturalPictureRect 扣掉 object-fit: contain 的黑边', () => {
  const { naturalPictureRect } = require('../glass');
  // Element: 656×680; source: 640×360. Aspect-preserving scaling yields a 656×369 picture with 155.5px bars above and below.
  const rect = { top: 90, left: 356, width: 656, height: 680 };
  const out = naturalPictureRect({ videoWidth: 640, videoHeight: 360, objectFit: 'contain' }, rect);
  assert.ok(out);
  assert.equal(Math.round(out.width), 656, '宽度撑满');
  assert.equal(Math.round(out.height), 369, '高度按比例');
  assert.equal(Math.round(out.top), 246, '顶部要加上黑边，这正是工具栏该落的位置');

  // `cover` and `fill` have no letterbox bars.
  const cover = naturalPictureRect({ videoWidth: 640, videoHeight: 360, objectFit: 'cover' }, rect);
  assert.equal(Math.round(cover.top), 90);
  assert.equal(Math.round(cover.height), 680);

  // Return `null` when intrinsic dimensions are unavailable so the caller keeps its current layout.
  assert.equal(naturalPictureRect({ videoWidth: 0, videoHeight: 0 }, rect), null);
});

test('averageLuminance 按 Rec.709 加权，供文字颜色判定使用', () => {
  const { averageLuminance } = require('../glass');
  const mk = (r, g, b, w = 10, h = 10) => {
    const px = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < px.length; i += 4) { px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255; }
    return px;
  };
  assert.equal(averageLuminance(mk(0, 0, 0), 10, 10), 0, '纯黑亮度 0');
  assert.equal(averageLuminance(mk(255, 255, 255), 10, 10), 1, '纯白亮度 1');
  // Green has the highest Rec. 709 channel weight, so pure green must be brighter than pure red.
  const green = averageLuminance(mk(0, 255, 0), 10, 10);
  const red = averageLuminance(mk(255, 0, 0), 10, 10);
  assert.ok(green > red, `纯绿(${green})应比纯红(${red})亮，这是 Rec.709 的权重`);
  // Fully transparent pixels do not contribute.
  const empty = new Uint8ClampedArray(10 * 10 * 4);
  assert.equal(averageLuminance(empty, 10, 10), null, '没有不透明像素时返回 null');
});
