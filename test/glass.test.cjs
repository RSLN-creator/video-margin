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
 * 本地 <video> 的折射路径（#22）。
 *
 * 真实折射与普通半透明模糊必须区分：前者有边缘像素位移，后者只是模糊。
 * 早期实现只给 webview 做折射，库内本地视频没有 webview，
 * 于是玻璃层只剩 CSS backdrop-filter blur——那仍是毛玻璃。
 * 这条路径是用真实 DOM 形状驱动 paintVideoEdges 验证的。
 */

/** 造一个足够真实的假 warp / video 组合。 */
function makeScene({ warpW = 300, warpH = 40, videoW = 600, videoH = 400, warpLeft = 50, warpTop = 40, videoLeft = 40, videoTop = 60, ready = 4 } = {}) {
  const canvases = [];
  const ctxState = { drawn: null, put: null };
  const doc = {
    // 真实 document 一定有 defaultView；缺了它 paintVideoEdges 会在入口直接返回 false，
    // 于是"测了折射"其实什么都没测。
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
              // 填一点非零像素，模拟视频画面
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
    // appendChild 必须把节点"存"进 warp，之后 querySelector('canvas') 要能找到：
    // 真实 DOM 里 appendChild 就是这么生效的，替身漏掉会让"是否真的画出 canvas"无法验证。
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
  // warp.top(40) 比 video.top(60) 更靠上：工具栏浮在视频上方，
  // 采样区必然越出视频边界——这是最常见形态。
  const { warp, video } = makeScene({ warpTop: 40, videoTop: 60 });
  const result = await paintVideoEdges(warp, video, () => true);
  // 返回值从 true 改成 { painted, luminance }：调用方要靠亮度决定文字深浅。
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
  // 让 getImageData 抛 SecurityError，模拟跨域视频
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
 * 工具栏必须浮在**真实画面**上，不是视频元素框上（#22 的关键）。
 *
 * 真机实测：视频元素 656×680，源 640×360，`object-fit: contain` 让上下各留 156px 黑边。
 * 真实画面在 y=246..615，而工具栏原本固定在 y=84..128——完全不重叠。
 * 折射采样采到白底，canvas 画了但视觉上没有任何折射，
 * 用户看到的仍是一条白胶囊：这才是"把普通模糊叫 Liquid Glass"的最后一层原因。
 */
test('naturalPictureRect 扣掉 object-fit: contain 的黑边', () => {
  const { naturalPictureRect } = require('../glass');
  // 元素 656×680，源 640×360 → 等比缩放后画面 656×369，上下各留 155.5
  const rect = { top: 90, left: 356, width: 656, height: 680 };
  const out = naturalPictureRect({ videoWidth: 640, videoHeight: 360, objectFit: 'contain' }, rect);
  assert.ok(out);
  assert.equal(Math.round(out.width), 656, '宽度撑满');
  assert.equal(Math.round(out.height), 369, '高度按比例');
  assert.equal(Math.round(out.top), 246, '顶部要加上黑边，这正是工具栏该落的位置');

  // cover / fill 没有黑边
  const cover = naturalPictureRect({ videoWidth: 640, videoHeight: 360, objectFit: 'cover' }, rect);
  assert.equal(Math.round(cover.top), 90);
  assert.equal(Math.round(cover.height), 680);

  // 拿不到原始尺寸时返回 null，调用方保持原布局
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
  // 绿色权重最高：纯绿应比纯红亮
  const green = averageLuminance(mk(0, 255, 0), 10, 10);
  const red = averageLuminance(mk(255, 0, 0), 10, 10);
  assert.ok(green > red, `纯绿(${green})应比纯红(${red})亮，这是 Rec.709 的权重`);
  // 全透明像素不算数
  const empty = new Uint8ClampedArray(10 * 10 * 4);
  assert.equal(averageLuminance(empty, 10, 10), null, '没有不透明像素时返回 null');
});
