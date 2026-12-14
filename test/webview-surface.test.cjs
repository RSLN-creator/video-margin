'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { computeOverlayAnchor } = require('../ui/overlay-anchor');
const {
  GUEST_VIDEO_PROBE,
  normalizeSurface,
  sameSurface,
  WebviewSurfaceTracker,
} = require('../ui/webview-surface');
const { MediaAdapter } = require('../adapters/obsidian-media');
const { PlayerCapture } = require('../capture');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');

const PICTURE = { left: 40, top: 80, width: 800, height: 450 };

test('浮层锚点居中对齐视频画面，并被夹在插槽范围内', () => {
  const slot = { left: 0, top: 40, width: 900, height: 700 };
  const centered = computeOverlayAnchor({
    pictureRect: PICTURE, slotRect: slot, barWidth: 300, barHeight: 44, inset: 10,
  });
  assert.deepEqual(centered, { left: 290, top: 50 });

  const narrow = computeOverlayAnchor({
    pictureRect: { left: -300, top: 20, width: 200, height: 100 },
    slotRect: { left: 0, top: 0, width: 240, height: 200 },
    barWidth: 300, barHeight: 44, inset: 10,
  });
  assert.equal(narrow.left, 6);
  assert.equal(narrow.top, 30);
  assert.equal(computeOverlayAnchor({ pictureRect: null, slotRect: slot, barWidth: 300, barHeight: 44 }), null);
});

test('guest 视频探针返回的画面矩形会被规范化，无可见视频时不显示', () => {
  const visible = normalizeSurface({
    visible: true, playing: true,
    rect: { left: 40, top: 80, width: 800, height: 450 },
    picture: PICTURE,
    viewport: { width: 1280, height: 720 },
    videoWidth: 1920, videoHeight: 1080, fit: 'contain',
  });
  assert.equal(visible.visible, true);
  assert.equal(visible.onScreen, true);
  assert.equal(visible.picture.width, 800);
  const offscreen = normalizeSurface({ ...visible, onScreen: false });
  assert.equal(offscreen.visible, true, '滚出视口只隐藏浮层，不应注销仍在渲染的视频');
  assert.equal(offscreen.onScreen, false);
  assert.equal(sameSurface(visible, offscreen), false);
  assert.equal(normalizeSurface({ visible: true, picture: { width: 0 } }).visible, false);
  assert.equal(normalizeSurface({ visible: false }).visible, false);
  assert.equal(sameSurface(visible, { ...visible, picture: { ...PICTURE, left: 41 } }), false);
  assert.equal(sameSurface(visible, { ...visible, picture: { ...PICTURE } }), true);
  assert.equal(typeof new Function(`return ${GUEST_VIDEO_PROBE}`)(), 'function');
});

test('非 B 站 Web Viewer 只要探测到可见视频，也会被识别为媒体视图', async () => {
  const tracker = new WebviewSurfaceTracker({ intervalMs: 100 });
  const guest = {
    isConnected: true,
    getURL: () => 'https://example.org/watch?v=lesson',
    executeJavaScript: async () => ({
      visible: true, playing: true,
      rect: { left: 0, top: 60, width: 960, height: 540 },
      picture: { left: 0, top: 60, width: 960, height: 540 },
      viewport: { width: 1280, height: 800 },
    }),
  };
  const view = { getViewType: () => 'webviewer', containerEl: { querySelector: (sel) => (sel === 'webview' ? guest : null) } };
  const media = new MediaAdapter({ guestSurfaces: tracker });

  assert.equal(media.isMediaView(view), false, '探测前不能凭空显示工具栏');
  await tracker.probe(guest);
  assert.equal(media.isMediaView(view), true, '不应写死只有 bilibili.com 才能显示');

  guest.executeJavaScript = async () => ({ visible: false });
  await tracker.probe(guest, { force: true });
  assert.equal(media.isMediaView(view), false, '视频消失或离开视口后工具栏必须能收起');
});

test('Web Viewer 导航会清除旧表面状态，探针失败降级为不可见而非抛错', async () => {
  let now = 1000;
  const tracker = new WebviewSurfaceTracker({ intervalMs: 500, now: () => now });
  const guest = {
    getBoundingClientRect: () => ({ left: 20, top: 100, width: 1000, height: 700 }),
    executeJavaScript: async () => ({
      visible: true, playing: false,
      rect: { left: 10, top: 20, width: 400, height: 225 },
      picture: { left: 10, top: 20, width: 400, height: 225 },
      viewport: { width: 800, height: 600 },
    }),
  };
  await tracker.probe(guest);
  assert.equal(tracker.isVisible(guest), true);
  now += 600;
  const cached = await tracker.probe(guest);
  assert.equal(cached.visible, true);
  tracker.invalidate(guest);
  assert.equal(tracker.isVisible(guest), false);

  guest.executeJavaScript = async () => { throw new Error('guest navigated'); };
  const failed = await tracker.probe(guest, { force: true });
  assert.equal(failed.visible, false);
  assert.match(failed.error, /guest navigated/);
});

test('采集器对非 B 站 Web Viewer 也执行同一套快照脚本', async () => {
  const guest = {
    getURL: () => 'https://example.org/video/42',
    executeJavaScript: async () => ({
      t: 12, duration: 300, playing: true, ended: false, seeking: false, rate: 1,
      dataUrl: 'data:image/jpeg;base64,AAAA', blank: false,
      rect: { x: 0, y: 60, width: 960, height: 540 },
    }),
  };
  const view = { containerEl: { querySelector: () => guest } };
  const capture = new PlayerCapture({});
  const result = await capture.snapshot(view, {
    frame: true, force: false, maxWidth: 1280, quality: 82, scene: false,
  }, null);
  assert.ok(result, '非 B 站应返回快照数据');
  assert.equal(result.t, 12);
  assert.equal(result.dataUrl, 'data:image/jpeg;base64,AAAA');
});

test('主程序的锚点计算同时支持本地视频与 WebView 视频，且不依赖 liquid 样式', async () => {
  const { PluginClass } = loadSettingTab();
  const tracker = new WebviewSurfaceTracker();
  const guest = {
    getBoundingClientRect: () => ({ left: 20, top: 100, width: 1280, height: 800 }),
    executeJavaScript: async () => ({
      visible: true, playing: true,
      rect: { left: 100, top: 120, width: 800, height: 450 },
      picture: { left: 100, top: 120, width: 800, height: 450 },
      viewport: { width: 1280, height: 800 },
    }),
  };
  await tracker.probe(guest);
  const bar = {
    style: { top: '', left: '', removeProperty(name) { this[name] = ''; } },
    dataset: {},
    getBoundingClientRect: () => ({ width: 300, height: 44 }),
    offsetWidth: 300, offsetHeight: 44,
  };
  const slot = {
    getBoundingClientRect: () => ({ left: 20, top: 100, width: 1280, height: 800 }),
  };
  Object.defineProperty(bar, 'parentElement', { value: slot, configurable: true });
  const view = {
    containerEl: { querySelector: (sel) => (sel === 'webview' ? guest : null) },
  };
  const state = {
    guestSurfaces: tracker,
    naturalPictureRect: PluginClass.prototype.naturalPictureRect,
    clearBarAnchor: PluginClass.prototype.clearBarAnchor,
    settings: { style: 'solid' },
  };
  const session = { bar, view };
  PluginClass.prototype.alignBarToPicture.call(state, session);

  // Blueprint v1.2: the toolbar stays at the view top; it is never anchored to
  // the video picture rectangle.
  assert.equal(bar.style.top, '');
  assert.equal(bar.style.left, '');
  assert.equal(bar.dataset.anchored, '0');

  const localBar = { ...bar, style: { top: '', left: '', removeProperty(name) { this[name] = ''; } }, dataset: {} };
  const localVideo = {
    videoWidth: 640, videoHeight: 360, paused: false, ended: false,
    ownerDocument: { defaultView: { getComputedStyle: () => ({ objectFit: 'contain' }) } },
    getBoundingClientRect: () => ({ left: 20, top: 100, width: 1280, height: 800 }),
  };
  Object.defineProperty(localBar, 'parentElement', { value: slot, configurable: true });
  const localView = { containerEl: { querySelector: (sel) => (sel === 'video' ? localVideo : null) } };
  // naturalPictureRect needs top/left fields converted through viewport coords.
  localVideo.getBoundingClientRect = () => ({ left: 20, top: 100, width: 1280, height: 800 });
  PluginClass.prototype.alignBarToPicture.call(state, { bar: localBar, view: localView });
  assert.equal(localBar.dataset.anchored, '0');
  assert.equal(localBar.style.top, '');
});

test('液态玻璃折射画布不靠悬停才显示', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.vm-bar:not\(:hover\)\s+\.vm-glass-warp\s*>\s*canvas\s*\{\s*visibility:\s*hidden/);
  assert.match(css, /\.vm-bar\s+\.vm-glass-warp\s*>\s*canvas\s*\{\s*visibility:\s*visible/);
});

test('悬浮窗是透明零占位覆盖层，贴在视图顶部居中且不挤动页面', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
  const slot = /\.vm-toolbar-slot\s*\{[^}]*\}/.exec(css)?.[0] || '';
  assert.match(slot, /position:\s*absolute/);
  assert.match(slot, /inset:\s*0\s*;/);
  assert.match(slot, /pointer-events:\s*none/);
  assert.doesNotMatch(slot, /min-block-size:\s*56px/);
  assert.doesNotMatch(slot, /sticky/);
  const bar = /\.vm-toolbar-slot\s*>\s*\.vm-bar\s*\{[^}]*\}/.exec(css)?.[0] || '';
  assert.match(bar, /position:\s*relative/);
  assert.match(bar, /top:\s*6px/);
});

test('其他网页视频只接受无凭据的 https 链接，拒绝脚本与本地协议', () => {
  const { installObsidianStub } = require('./helpers/obsidian-stub.cjs');
  const uninstall = installObsidianStub();
  try {
    const { webVideoURL } = require('../player');
    assert.equal(webVideoURL('https://example.org/watch?v=42'), 'https://example.org/watch?v=42');
    for (const bad of ['', 'javascript:alert(1)', 'file:///C:/secret.mp4', 'http://example.org/v', 'https://u:p@example.org/v']) {
      assert.equal(webVideoURL(bad), '');
    }
  } finally { uninstall(); }
});
