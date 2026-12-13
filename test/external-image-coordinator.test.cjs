'use strict';

/**
 * Tests for the external-image coordinator.
 *
 * Protect three boundaries where a result can look successful but still be wrong:
 *   1. Search success does not imply an image is usable. A candidate that has only reached the URL stage must not be returned as an asset.
 *   2. Never reference an asset before it is persisted. If `saveVisual` fails, including on quota limits, do not produce an asset object.
 *      Otherwise the note would contain a link to a file that does not exist.
 *   3. Unknown license status must not enter a note. This follows the default-deny contract in `domain/image-license`.
 *      The coordinator must not relax this rule just to obtain more images.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  createExternalImageCoordinator,
  REJECT_CODE,
  visualIdFor,
  MAX_SEARCH_QUERY_CHARS,
  whitelistSearchQueries,
} = require('../application/external-image-coordinator');
const { AssetStore } = require('../infrastructure/asset-store');
const { VISUAL_SOURCE, createVisualAsset } = require('../contracts');

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/** A usable search result with an open license by default; individual cases override it as needed. */
function candidate(overrides = {}) {
  return {
    title: 'PN 结示意图',
    pageUrl: 'https://example.com/pn-junction',
    imageUrl: 'https://cdn.example.com/pn.png',
    width: 800,
    height: 600,
    mime: 'image/png',
    author: '某大学',
    licenseText: 'CC BY-SA 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
    provider: 'testsrc',
    ...overrides,
  };
}

function memAssetStore({ quotaBytes = 512 * 1024 * 1024 } = {}) {
  const files = new Map();
  const dirs = new Set();
  const store = new AssetStore({
    exists: async (p) => dirs.has(p) || files.has(p),
    mkdir: async (p) => { dirs.add(p); },
    writeBinary: async (p, buf) => { files.set(p, Buffer.from(buf)); },
    readBinary: async (p) => files.get(p),
    usedBytes: async () => [...files.values()].reduce((sum, b) => sum + b.length, 0),
    baseDir: 'Video Notes/_assets',
    quotaBytes,
  });
  return { store, files };
}

function fakeProvider(results) {
  const calls = [];
  return {
    calls,
    async search(args) {
      calls.push(args);
      if (results && results.ok === false) return results;
      return { ok: true, results: results || [], provider: 'testsrc' };
    },
  };
}

function fakeDownloader({ ok = true, failUrls = new Set() } = {}) {
  const calls = [];
  return {
    calls,
    async download({ url }) {
      calls.push(url);
      if (failUrls.has(url)) {
        return { ok: false, code: 'NOT_IMAGE', reason: '内容不是可识别的位图' };
      }
      if (!ok) return { ok: false, code: 'HTTP', reason: 'HTTP 403（可能被防盗链拒绝）' };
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

function buildCoordinator({ results = [candidate()], downloader = fakeDownloader(), store = memAssetStore().store, states = [] } = {}) {
  const provider = fakeProvider(results);
  const coordinator = createExternalImageCoordinator({
    searchProvider: provider,
    downloader,
    assetStore: store,
    onState: (state) => states.push(state),
  });
  return { coordinator, provider, downloader, states };
}

const ARGS = { courseKey: 'BV1xx', topicKey: 'topic:pn-junction', query: 'PN 结 示意图', limit: 5 };

test('成功链路：搜索 → 许可可用 → 下载 → 落盘 → 资产对象', async () => {
  const { store, files } = memAssetStore();
  const { coordinator } = buildCoordinator({ store });

  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, true);
  assert.equal(result.assets.length, 1);

  const asset = result.assets[0];
  assert.equal(asset.source, VISUAL_SOURCE.EXTERNAL);
  assert.match(asset.visualId, /^ext:[0-9a-f]{16}$/);
  assert.match(asset.path, /^Video Notes\/_assets\/BV1xx\/.+\.png$/);
  assert.equal(asset.sha256.length, 64);
  assert.equal(asset.bytes, PNG_BYTES.length);
  // Both source and license are mandatory prerequisites for external images; the flow must not succeed if either is missing.
  assert.equal(asset.provenance.pageUrl, 'https://example.com/pn-junction');
  assert.equal(asset.provenance.imageUrl, 'https://cdn.example.com/pn.png');
  assert.equal(asset.provenance.provider, 'testsrc');
  assert.equal(asset.provenance.author, '某大学');
  assert.equal(asset.license.status, 'open');
  assert.equal(asset.license.requiresAttribution, true);
  // The bytes must actually be persisted, not merely represented by a returned path.
  assert.ok(files.has(asset.path), '资产路径必须对应真实写入的文件');
  // The produced object must pass validation in `contracts`.
  assert.doesNotThrow(() => createVisualAsset({
    visualId: asset.visualId,
    source: asset.source,
    assetId: asset.assetId,
    path: asset.path,
    sha256: asset.sha256,
    bytes: asset.bytes,
    kind: asset.kind,
    provenance: asset.provenance,
    license: asset.license,
    alt: asset.alt,
  }));
});

test('许可 unknown 的候选不进笔记', async () => {
  const { store, files } = memAssetStore();
  const { coordinator, downloader } = buildCoordinator({
    store,
    results: [candidate({ licenseText: '', licenseUrl: '', author: '' })],
  });

  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.assets.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, REJECT_CODE.LICENSE_UNKNOWN);
  assert.match(result.reason, /全部不可用/);
  // Key invariant: do not download an image unless its license passes validation. This saves bandwidth and prevents retaining bytes with no acceptable source.
  assert.equal(downloader.calls.length, 0);
  assert.equal(files.size, 0);
});

test('许可 restricted（保留所有权利）被拒，原因与 unknown 可区分', async () => {
  const { coordinator } = buildCoordinator({
    results: [candidate({ licenseText: 'All rights reserved', licenseUrl: '' })],
  });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.rejected[0].code, REJECT_CODE.LICENSE_RESTRICTED);
  assert.match(result.rejected[0].reason, /禁止/);
});

test('permissive 许可（CC BY-NC）可用，并在资产里记录需署名', async () => {
  const { coordinator } = buildCoordinator({
    results: [candidate({ licenseText: 'CC BY-NC 4.0', licenseUrl: '' })],
  });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, true);
  assert.equal(result.assets[0].license.status, 'permissive');
  assert.equal(result.assets[0].license.requiresAttribution, true);
  assert.match(result.assets[0].license.note, /必须署名/);
});

test('尺寸低于下限的候选被淘汰，且不下载', async () => {
  const { coordinator, downloader } = buildCoordinator({
    results: [candidate({ width: 120, height: 90 })],
  });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.rejected[0].code, REJECT_CODE.TOO_SMALL);
  assert.equal(downloader.calls.length, 0);
});

test('声明为 SVG / HTML 的候选提前淘汰', async () => {
  for (const mime of ['image/svg+xml', 'text/html']) {
    const { coordinator, downloader } = buildCoordinator({ results: [candidate({ mime })] });
    const result = await coordinator.resolve(ARGS);
    assert.equal(result.ok, false);
    assert.equal(result.rejected[0].code, REJECT_CODE.BAD_MIME_DECLARED);
    assert.equal(downloader.calls.length, 0);
  }
});

test('未声明尺寸的候选不因缺字段被淘汰', async () => {
  const { coordinator } = buildCoordinator({ results: [candidate({ width: 0, height: 0 })] });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, true, '无法证明过小的候选应放行，而不是因缺字段丢弃');
});

test('白名单策略在许可判断前拒绝非许可站点', async () => {
  const { store } = memAssetStore();
  const provider = fakeProvider([candidate()]);
  const downloader = fakeDownloader();
  const coordinator = createExternalImageCoordinator({
    searchProvider: provider,
    downloader,
    assetStore: store,
    allowedHosts: ['commons.wikimedia.org'],
  });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.rejected[0].code, REJECT_CODE.SOURCE_NOT_WHITELISTED);
  assert.equal(downloader.calls.length, 0);
});

test('白名单查询自动分批，单条永不超过搜索 API 的 128 字符上限', () => {
  const hosts = [
    'commons.wikimedia.org',
    'upload.wikimedia.org',
    'openstax.org',
    'nasa.gov',
    'noaa.gov',
  ];
  const queries = whitelistSearchQueries(
    'capacitor voltage current reference direction diagram with detailed labels',
    hosts,
  );
  assert.ok(queries.length > 1, '完整白名单不应被硬塞进一个超长查询');
  assert.ok(queries.every((query) => query.length <= MAX_SEARCH_QUERY_CHARS));
  const covered = queries.join(' ');
  for (const host of hosts) assert.match(covered, new RegExp(`site:${host.replace(/\./g, '\\.')}`));
});

test('白名单分批后合并多批候选并去重', async () => {
  const { store } = memAssetStore();
  const provider = {
    calls: [],
    async search({ query }) {
      this.calls.push(query);
      return {
        ok: true,
        provider: 'testsrc',
        results: [candidate({
          pageUrl: 'https://commons.wikimedia.org/wiki/File:PN.png',
          imageUrl: 'https://upload.wikimedia.org/pn.png',
        })],
      };
    },
  };
  const coordinator = createExternalImageCoordinator({
    searchProvider: provider,
    downloader: fakeDownloader(),
    assetStore: store,
    allowedHosts: ['commons.wikimedia.org', 'upload.wikimedia.org', 'openstax.org', 'nasa.gov', 'noaa.gov'],
  });
  const result = await coordinator.resolve({
    ...ARGS,
    query: 'capacitor voltage current reference direction diagram with detailed labels',
  });
  assert.equal(result.ok, true);
  assert.ok(provider.calls.length > 1);
  assert.ok(provider.calls.every((query) => query.length <= MAX_SEARCH_QUERY_CHARS));
  assert.equal(result.assets.length, 1, '同一候选出现在多个批次时只能返回一次');
});

test('白名单站点通过后仍检查真实尺寸和视觉质量', async () => {
  const { store } = memAssetStore();
  const coordinator = createExternalImageCoordinator({
    searchProvider: fakeProvider([candidate({
      pageUrl: 'https://commons.wikimedia.org/wiki/File:PN.png',
    })]),
    downloader: fakeDownloader(),
    assetStore: store,
    allowedHosts: ['wikimedia.org'],
    probeImageSize: () => ({ width: 1200, height: 800 }),
    judge: async () => ({ ok: false, reason: '含网站水印' }),
  });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.rejected[0].code, REJECT_CODE.QUALITY_REJECTED);
  assert.match(result.rejected[0].reason, /水印/);
});

test('真实尺寸低于下限时即使提供方未声明尺寸也拒绝', async () => {
  const { store, files } = memAssetStore();
  const coordinator = createExternalImageCoordinator({
    searchProvider: fakeProvider([candidate({ width: 0, height: 0 })]),
    downloader: fakeDownloader(),
    assetStore: store,
    probeImageSize: () => ({ width: 100, height: 80 }),
  });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.rejected[0].code, REJECT_CODE.TOO_SMALL);
  assert.equal(files.size, 0);
});

test('下载失败进 rejected，不影响其他候选', async () => {
  const bad = candidate({ imageUrl: 'https://cdn.example.com/bad.png' });
  const good = candidate({ imageUrl: 'https://cdn.example.com/good.png', pageUrl: 'https://example.com/good' });
  const downloader = fakeDownloader({ failUrls: new Set([bad.imageUrl]) });
  const { coordinator } = buildCoordinator({ results: [bad, good], downloader });

  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, true);
  assert.equal(result.assets.length, 1);
  assert.equal(result.assets[0].provenance.pageUrl, 'https://example.com/good');
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, REJECT_CODE.DOWNLOAD_FAILED);
});

test('全部候选不可用时 ok:false 且 reason 说明是哪一类原因', async () => {
  const downloader = fakeDownloader({ ok: false });
  const { coordinator } = buildCoordinator({ results: [candidate()], downloader });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.assets.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.match(result.reason, /下载失败|DOWNLOAD_FAILED/);
  assert.match(result.reason, /未写入笔记|全部不可用/);
});

test('搜索整体失败时不被当成"筛选后为空"', async () => {
  const provider = fakeProvider({ ok: false, code: 'NOT_CONFIGURED', reason: '未配置图片搜索服务地址' });
  const coordinator = createExternalImageCoordinator({
    searchProvider: provider,
    downloader: fakeDownloader(),
    assetStore: memAssetStore().store,
  });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.assets.length, 0);
  assert.equal(result.rejected.length, 0, '没有候选可筛，不该伪造 rejected 记录');
  assert.match(result.reason, /搜索失败/);
  assert.match(result.reason, /未配置/);
});

test('配额超限时该候选被拒，不产生资产对象', async () => {
  // Set the quota to one byte so every image exceeds it.
  const { store, files } = memAssetStore({ quotaBytes: 1 });
  const { coordinator } = buildCoordinator({ store });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, false);
  assert.equal(result.assets.length, 0);
  assert.equal(result.rejected[0].code, REJECT_CODE.SAVE_FAILED);
  assert.match(result.rejected[0].reason, /配额/);
  // A persistence failure must leave no file and must not return a path.
  assert.equal(files.size, 0);
});

test('幂等：同一 topicKey + imageUrl 重复解析复用同一资产，不重复下载', async () => {
  const { store, files } = memAssetStore();
  const { coordinator, downloader } = buildCoordinator({ store });

  const first = await coordinator.resolve(ARGS);
  const second = await coordinator.resolve(ARGS);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.assets[0].visualId, second.assets[0].visualId);
  assert.equal(first.assets[0].assetId, second.assets[0].assetId);
  assert.equal(first.assets[0].path, second.assets[0].path);
  // The second request must use the cache entirely: no second download and no duplicate file.
  assert.equal(downloader.calls.length, 1, `实际下载 ${downloader.calls.length} 次`);
  assert.equal(files.size, 1);
});

test('幂等键包含 courseKey 与 topicKey：不同课程同一张图得到不同 visualId', () => {
  const base = { courseKey: 'BV1xx', topicKey: 'topic:a', imageUrl: 'https://cdn.example.com/x.png' };
  const a = visualIdFor(base);
  const b = visualIdFor({ ...base, courseKey: 'BV1yy' });
  const c = visualIdFor({ ...base, topicKey: 'topic:b' });
  const d = visualIdFor({ ...base, imageUrl: 'https://cdn.example.com/y.png' });
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.equal(visualIdFor(base), a, '相同输入必须得到相同 ID');
});

test('失败过的候选也被记住，重复解析不再重试', async () => {
  const { coordinator, downloader } = buildCoordinator({
    // Clear both the name and link so the license status is genuinely `unknown`.
    // Clearing only the name while retaining the default CC link would cause the URL fallback to classify it as open.
    results: [candidate({ licenseText: '', licenseUrl: '' })],
  });
  const first = await coordinator.resolve(ARGS);
  const second = await coordinator.resolve(ARGS);
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.equal(second.rejected[0].code, REJECT_CODE.LICENSE_UNKNOWN);
  assert.equal(downloader.calls.length, 0);
  const stats = coordinator.stats();
  assert.equal(stats.denied, 1);
  assert.equal(stats.accepted, 0);
});

test('缺少 courseKey / topicKey / query 时明确拒绝', async () => {
  const { coordinator, provider } = buildCoordinator();
  const noCourse = await coordinator.resolve({ ...ARGS, courseKey: '' });
  assert.equal(noCourse.ok, false);
  assert.match(noCourse.reason, /courseKey/);

  const noTopic = await coordinator.resolve({ ...ARGS, topicKey: '  ' });
  assert.equal(noTopic.ok, false);
  assert.match(noTopic.reason, /topicKey/);

  const noQuery = await coordinator.resolve({ ...ARGS, query: '' });
  assert.equal(noQuery.ok, false);
  assert.match(noQuery.reason, /检索词/);
  // Invalid parameters must not trigger any search request.
  assert.equal(provider.calls.length, 0);
});

test('onState 上报各阶段，回调抛错不影响解析结果', async () => {
  const states = [];
  const provider = fakeProvider([candidate()]);
  const coordinator = createExternalImageCoordinator({
    searchProvider: provider,
    downloader: fakeDownloader(),
    assetStore: memAssetStore().store,
    onState: (state) => {
      states.push(state);
      throw new Error('UI 已卸载');
    },
  });
  const result = await coordinator.resolve(ARGS);
  assert.equal(result.ok, true, '状态回调抛错不得中断解析');
  assert.ok(states.length >= 3);
  assert.ok(states.some((s) => s.phase === 'searching'));
  assert.ok(states.some((s) => s.phase === 'downloaded'));
  const stats = coordinator.stats();
  assert.equal(stats.stateErrors.length, states.length, '回调异常必须被记录下来，不能静默吞掉');
});

test('取消信号在逐条处理中途生效', async () => {
  const controller = new AbortController();
  const downloader = {
    calls: [],
    async download({ url }) {
      this.calls.push(url);
      controller.abort();
      return { ok: true, buffer: PNG_BYTES, mime: 'image/png', bytes: PNG_BYTES.length, finalUrl: url, redirects: [] };
    },
  };
  const { coordinator } = buildCoordinator({
    results: [candidate(), candidate({ imageUrl: 'https://cdn.example.com/b.png' })],
    downloader,
  });
  const result = await coordinator.resolve({ ...ARGS, signal: controller.signal });
  // The first item has already completed successfully; cancellation must prevent downloading the second.
  assert.equal(downloader.calls.length, 1);
  assert.ok(result.rejected.some((r) => /取消/.test(r.reason)));
});

test('构造时缺依赖立即失败，不在运行中途才炸', () => {
  assert.throws(() => createExternalImageCoordinator({}), /searchProvider/);
  assert.throws(() => createExternalImageCoordinator({ searchProvider: { search: async () => ({}) } }), /downloader/);
  assert.throws(() => createExternalImageCoordinator({
    searchProvider: { search: async () => ({}) },
    downloader: { download: async () => ({}) },
  }), /assetStore/);
});
