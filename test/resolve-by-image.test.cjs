'use strict';

/**
 * Tests for the reverse-image-search flow through the DeepSeek `image_search` integration coordinator.
 *
 * Protect three behaviors:
 *   1. Keyword search and reverse-image search are distinct entry points; mixing them must produce an explicit error.
 *   2. The official `image_url` is not reliable. Download and validate every candidate instead of treating the URL as an asset.
 *   3. When reverse-image search is unavailable, do not add external results or pretend that the capability ran.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createExternalImageCoordinator } = require('../application/external-image-coordinator');
const { AssetStore } = require('../infrastructure/asset-store');
const { VISUAL_SOURCE } = require('../contracts');

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const REF_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function memAssetStore() {
  const files = new Map();
  const dirs = new Set();
  const store = new AssetStore({
    exists: async (p) => dirs.has(p) || files.has(p),
    mkdir: async (p) => { dirs.add(p); },
    writeBinary: async (p, buf) => { files.set(p, Buffer.from(buf)); },
    readBinary: async (p) => files.get(p),
    usedBytes: async () => [...files.values()].reduce((s, b) => s + b.length, 0),
    baseDir: 'Video Notes/_assets',
  });
  return { store, files };
}

/** Keyword-search stub required by `resolve()` to construct the coordinator. */
function fakeTextProvider() {
  return {
    async search() { return { ok: false, code: 'EMPTY', reason: '本用例不走关键词搜图' }; },
  };
}

function fakeImageProvider({ results = [], fail = null } = {}) {
  const calls = [];
  return {
    calls,
    mode: 'image-to-image',
    supportsTextQuery: false,
    async searchByImage(args) {
      calls.push(args);
      if (fail) return fail;
      if (!results.length) return { ok: false, code: 'EMPTY', reason: '图片搜索已完成，但没有返回结果' };
      return {
        ok: true,
        results,
        provider: 'deepseek-image-search',
        warnings: ['image_url 由官方声明仅供展示，可能失效；必须经安全下载层实际校验后才可落盘'],
      };
    },
  };
}

function fakeDownloader({ failUrls = new Set() } = {}) {
  const calls = [];
  return {
    calls,
    async download({ url }) {
      calls.push(url);
      if (failUrls.has(url)) return { ok: false, code: 'NOT_IMAGE', reason: '地址失效，内容不是位图' };
      return {
        ok: true,
        buffer: PNG_BYTES,
        mime: 'image/png',
        bytes: PNG_BYTES.length,
        finalUrl: url,
        redirects: [],
      };
    },
  };
}

/** DeepSeek-style candidate with `imageUrl` and `pageUrl`, but **no license metadata**. */
function dsCandidate(overrides = {}) {
  return {
    title: '共射放大电路',
    pageUrl: 'https://example.edu/course/ce',
    imageUrl: 'https://cdn.example.edu/ce.png',
    width: 0,
    height: 0,
    mime: '',
    author: '示例大学',
    licenseText: '',
    licenseUrl: '',
    provider: 'deepseek-image-search',
    ...overrides,
  };
}

function build({ imageProvider = null, results = [dsCandidate()], downloader = fakeDownloader(), store = memAssetStore().store } = {}) {
  return createExternalImageCoordinator({
    searchProvider: fakeTextProvider(),
    imageSearchProvider: imageProvider,
    downloader,
    assetStore: store,
    // The test explicitly marks the license as acceptable so it can verify the flow itself.
    // In real usage, DeepSeek does not return license data, so the status remains `unknown` and is rejected; another test protects this behavior.
    license: {
      classifyLicense: () => ({ status: 'open', normalized: 'CC0', requiresAttribution: false, note: '测试注入' }),
      isUsableForNote: () => ({ ok: true, reason: '' }),
    },
  });
}

const ARGS = { courseKey: 'BV1xx', topicKey: 'topic:ce', imageDataUrl: REF_IMAGE, limit: 3 };

/* ---------------- Capability unavailable ---------------- */

test('未接入以图搜图时明确说不做，而不是假装搜过', async () => {
  const coordinator = build({ imageProvider: null });
  const result = await coordinator.resolveByImage(ARGS);
  assert.equal(result.ok, false);
  assert.match(result.reason, /未接入以图搜图能力/);
  assert.equal(result.assets.length, 0);
});

/* ---------------- Input validation ---------------- */

test('缺参考图时拒绝（这条链路只能以图搜图）', async () => {
  const provider = fakeImageProvider({ results: [dsCandidate()] });
  const coordinator = build({ imageProvider: provider });
  const result = await coordinator.resolveByImage({ ...ARGS, imageDataUrl: '' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /需要一张参考图/);
  assert.equal(provider.calls.length, 0, '不发请求');
});

test('传关键词而不是图时拒绝', async () => {
  const provider = fakeImageProvider({ results: [dsCandidate()] });
  const coordinator = build({ imageProvider: provider });
  const result = await coordinator.resolveByImage({ ...ARGS, imageDataUrl: '电磁波极化' });
  assert.equal(result.ok, false);
  assert.equal(provider.calls.length, 0);
});

test('缺 courseKey 或 topicKey 时拒绝', async () => {
  const provider = fakeImageProvider({ results: [dsCandidate()] });
  const coordinator = build({ imageProvider: provider });
  assert.equal((await coordinator.resolveByImage({ ...ARGS, courseKey: '' })).ok, false);
  assert.equal((await coordinator.resolveByImage({ ...ARGS, topicKey: '' })).ok, false);
  assert.equal(provider.calls.length, 0);
});

/* ---------------- Success path ---------------- */

test('以图搜图成功：候选经下载校验后落盘为外部资产', async () => {
  const { store, files } = memAssetStore();
  const provider = fakeImageProvider({ results: [dsCandidate()] });
  const downloader = fakeDownloader();
  const coordinator = build({ imageProvider: provider, downloader, store });

  const result = await coordinator.resolveByImage(ARGS);
  assert.equal(result.ok, true);
  assert.equal(result.assets.length, 1);

  const asset = result.assets[0];
  assert.equal(asset.source, VISUAL_SOURCE.EXTERNAL, '外部图片必须标 external，不能混进视频裁切');
  assert.match(asset.path, /^Video Notes\/_assets\/BV1xx\/.+\.png$/);
  assert.equal(asset.sha256.length, 64);
  // Source traceability is mandatory for external images.
  assert.equal(asset.provenance.pageUrl, 'https://example.edu/course/ce');
  assert.equal(asset.provenance.provider, 'deepseek-image-search');
  // The image must actually be downloaded; a URL alone is not an asset.
  assert.deepEqual(downloader.calls, ['https://cdn.example.edu/ce.png']);
  assert.equal(files.size, 1);
});

test('官方说的"地址可能失效"被真的处理：失效候选被拒，其余继续', async () => {
  const dead = dsCandidate({ imageUrl: 'https://cdn.example.edu/dead.png', pageUrl: 'https://example.edu/dead' });
  const good = dsCandidate({ imageUrl: 'https://cdn.example.edu/good.png', pageUrl: 'https://example.edu/good' });
  const provider = fakeImageProvider({ results: [dead, good] });
  const downloader = fakeDownloader({ failUrls: new Set(['https://cdn.example.edu/dead.png']) });
  const coordinator = build({ imageProvider: provider, downloader });

  const result = await coordinator.resolveByImage(ARGS);
  assert.equal(result.ok, true);
  assert.equal(result.assets.length, 1, '失效那条不该阻止其余候选');
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0].reason, /不是位图/);
});

test('全部候选失效时如实报错，不返回空资产充数', async () => {
  const provider = fakeImageProvider({ results: [dsCandidate()] });
  const downloader = fakeDownloader({ failUrls: new Set(['https://cdn.example.edu/ce.png']) });
  const coordinator = build({ imageProvider: provider, downloader });

  const result = await coordinator.resolveByImage(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.assets.length, 0);
  assert.match(result.reason, /全部不可用/);
});

test('同一候选重复解析走幂等，不重复下载', async () => {
  const provider = fakeImageProvider({ results: [dsCandidate()] });
  const downloader = fakeDownloader();
  const coordinator = build({ imageProvider: provider, downloader });

  await coordinator.resolveByImage(ARGS);
  const second = await coordinator.resolveByImage(ARGS);
  assert.equal(second.ok, true);
  assert.equal(downloader.calls.length, 1, '第二次不该再下载');
});

/* ---------------- License default-deny behavior ---------------- */

test('DeepSeek 不返回许可信息时，按默认拒绝处理（不下载）', async () => {
  // Use the real license classifier (without injection) to verify that missing license text becomes `unknown` and is rejected.
  const provider = fakeImageProvider({ results: [dsCandidate()] });
  const downloader = fakeDownloader();
  const { store } = memAssetStore();
  const coordinator = createExternalImageCoordinator({
    searchProvider: fakeTextProvider(),
    imageSearchProvider: provider,
    downloader,
    assetStore: store,
  });

  const result = await coordinator.resolveByImage(ARGS);
  assert.equal(result.ok, false, '无许可的图不得进笔记');
  assert.equal(downloader.calls.length, 0, '许可未定就不该去下载');
  assert.ok(result.rejected.length > 0);
});

/* ---------------- Failure semantics ---------------- */

test('图片搜索失败时转述提供方原因，不吞成"没找到"', async () => {
  const provider = fakeImageProvider({
    fail: { ok: false, code: 'EMPTY', reason: '模型未发起图片搜索（回复：无需检索）' },
  });
  const coordinator = build({ imageProvider: provider });
  const result = await coordinator.resolveByImage(ARGS);
  assert.equal(result.ok, false);
  assert.match(result.reason, /图片搜索失败（EMPTY）/);
  assert.match(result.reason, /未发起图片搜索/);
});

test('搜索返回空候选时不产出资产', async () => {
  const provider = fakeImageProvider({ results: [] });
  const coordinator = build({ imageProvider: provider });
  const result = await coordinator.resolveByImage(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.assets.length, 0);
});
