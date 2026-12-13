'use strict';

/**
 * Tests for visual-source priority.
 *
 * Protect two product contracts:
 *   1. A screenshot captured from the current lesson is evidence for that lesson and should take priority over an external image when usable.
 *   2. When cropping the video cannot produce an image, an external image must be able to fill the gap; otherwise search, download, and persistence
 *      would all be wasted and the note would still lack the image.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { VisualPipelineBridge, VISUAL_OUTCOME } = require('../application/visual-pipeline-bridge');
const embedder = require('../note/visual-embedder');

function cropAsset(overrides = {}) {
  return {
    visualId: 'crop:e1',
    source: 'video_crop',
    assetId: 'sha256-aaaaaaaaaaaaaaaa',
    evidenceId: 'evidence-frame-120000',
    path: 'Video Notes/_assets/course-a/sha256-aaaaaaaaaaaaaaaa.png',
    sha256: 'a'.repeat(64),
    bytes: 1,
    kind: 'circuit',
    atMs: 120000,
    license: null,
    alt: '板书',
    ...overrides,
  };
}

function externalAsset(overrides = {}) {
  return {
    visualId: 'ext:deadbeefdeadbeef',
    source: 'external',
    assetId: 'sha256-cccccccccccccccc',
    path: 'Video Notes/_assets/course-a/sha256-cccccccccccccccc.png',
    sha256: 'c'.repeat(64),
    bytes: 1,
    kind: 'circuit',
    atMs: null,
    provenance: { pageUrl: 'https://example.org/x', author: '李四' },
    license: {
      status: 'open',
      normalized: 'cc-by',
      conditions: { allowCommercial: true, allowModify: true, requiresAttribution: true, shareAlike: false },
    },
    alt: 'PN 结示意图',
    ...overrides,
  };
}

/** Video-coordinator stub: `plan` returns one frame, and `materialize` returns or omits the image according to its options. */
function videoCoordinator({ assets = [] } = {}) {
  return {
    async plan() {
      return { planned: [{ frameEvidenceId: 'evidence-frame-120000', atMs: 120000, framePath: 'f.png', candidates: [] }] };
    },
    async materialize() {
      return assets.length ? { ok: true, assets } : { ok: false, reason: '裁不出图', assets: [] };
    },
  };
}

function externalRuntime({ assets = [], ok = true } = {}) {
  const calls = [];
  return {
    calls,
    async resolve(args) {
      calls.push(args);
      return { ok, assets, rejected: [], reason: ok ? undefined : '搜不到' };
    },
  };
}

function draft(overrides = {}) {
  return {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '本段讲 PN 结。',
    evidenceRefs: [],
    visualRequests: [{ relatedTopic: 'PN 结示意图', alt: 'PN 结示意图' }],
    ...overrides,
  };
}

const job = { jobId: 'job:1', courseId: 'bilibili:BV1xx#p1', courseAssetKey: 'bilibili_BV1xx_p1' };

test('视频裁切有图时不搜外部图（现场证据优先）', async () => {
  const external = externalRuntime({ assets: [externalAsset()] });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: videoCoordinator({ assets: [cropAsset()] }),
    embedder,
    assetStore: { has: async () => true },
    externalImages: external,
  });

  // Match the screenshot by evidence ID; video cropping uses `evidenceId`, not topic keywords.
  const result = await bridge.enrich(
    job,
    draft({ visualRequests: [{ sourceEvidenceRefs: ['evidence-frame-120000'], alt: '板书' }] }),
    { bundle: { frames: [] }, courseKey: 'bilibili_BV1xx_p1' },
  );
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.equal(external.calls.length, 0, '有现场图时不该联网');
  assert.ok(result.draft.markdown.includes('![['));
});

test('视频裁切拿不到图时，外部图补进正文（Q3 链路闭合）', async () => {
  const external = externalRuntime({ assets: [externalAsset()] });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: videoCoordinator({ assets: [] }),
    embedder,
    assetStore: { has: async () => true },
    externalImages: external,
  });

  const result = await bridge.enrich(job, draft(), { bundle: { frames: [] }, courseKey: 'bilibili_BV1xx_p1' });
  assert.equal(external.calls.length, 1, '裁不出图时必须尝试外部补充');
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  const md = result.draft.markdown;
  assert.ok(md.includes('![['), '外部图必须真的进正文');
  assert.match(md, /来源：https:\/\/example\.org\/x/, '必须带来源溯源');
  assert.match(md, /作者：李四/);
});

test('外部检索用模型给出的主题词，不自己编关键词', async () => {
  const external = externalRuntime({ assets: [externalAsset()] });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: videoCoordinator({ assets: [] }),
    embedder,
    assetStore: { has: async () => true },
    externalImages: external,
  });
  await bridge.enrich(job, draft(), { bundle: { frames: [] }, courseKey: 'bilibili_BV1xx_p1' });

  assert.equal(external.calls[0].query, 'PN 结示意图');
  assert.equal(external.calls[0].courseKey, 'bilibili_BV1xx_p1');
});

test('没有主题词时不发搜索请求（不猜检索词）', async () => {
  const external = externalRuntime({ assets: [externalAsset()] });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: videoCoordinator({ assets: [] }),
    embedder,
    assetStore: { has: async () => true },
    externalImages: external,
  });
  const result = await bridge.enrich(
    job,
    draft({ visualRequests: [{ sourceEvidenceRefs: ['evidence-frame-1'] }] }),
    { bundle: { frames: [] }, courseKey: 'bilibili_BV1xx_p1' },
  );
  assert.equal(external.calls.length, 0, '没有可读主题就不该联网');
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.FAILED);
});

test('外部检索失败不拖垮提交，正文不变且原因只进诊断', async () => {
  const external = externalRuntime({ ok: false });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: videoCoordinator({ assets: [] }),
    embedder,
    assetStore: { has: async () => true },
    externalImages: external,
  });
  const result = await bridge.enrich(job, draft(), { bundle: { frames: [] }, courseKey: 'bilibili_BV1xx_p1' });
  assert.equal(result.draft.markdown, '本段讲 PN 结。', '配图失败不得改动知识正文');
  assert.doesNotMatch(result.draft.markdown, /待补充图示/);
  assert.match(result.visual.reason, /搜不到|外部图片/);
});

test('只接了外部图也能工作（不再因为缺视频协调器整层停用）', async () => {
  const external = externalRuntime({ assets: [externalAsset()] });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: null,
    embedder,
    assetStore: { has: async () => true },
    externalImages: external,
  });
  assert.equal(bridge.enabled, true, '只开联网搜图也必须可用');
  const result = await bridge.enrich(job, draft(), { bundle: { frames: [] }, courseKey: 'bilibili_BV1xx_p1' });
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.ok(result.draft.markdown.includes('![['));
});

test('外部协调器抛错时留痕，不影响正文', async () => {
  const errors = [];
  const bridge = new VisualPipelineBridge({
    visualCoordinator: videoCoordinator({ assets: [] }),
    embedder,
    assetStore: { has: async () => true },
    externalImages: { async resolve() { throw new Error('联网炸了'); } },
    onError: (error) => errors.push(error),
  });
  const result = await bridge.enrich(job, draft(), { bundle: { frames: [] }, courseKey: 'bilibili_BV1xx_p1' });
  assert.ok(errors.some((error) => /联网炸了/.test(error.message)), '必须留痕');
  assert.ok(result.draft.markdown.includes('本段讲 PN 结。'));
});

/* ---------------- Field-name contract (real-device regression) ---------------- */

test('规划结果用真实协调器的 frames 字段时也能落盘', async () => {
  // Observed defect: the coordinator's `plan()` returns `{ ok, frames, skipped, reasons }`,
  // but the bridge read `planInfo.planned` and treated `undefined` as an empty array.
  // Every segment therefore reported "planned 0 frames". The modules were correct; the data flow was broken by a single field-name mismatch.
  // Use the coordinator's **actual** return shape (`frames`) here, not the `planned` field used by conventional test stubs.
  const calls = [];
  const coordinator = {
    async plan() {
      return {
        ok: true,
        frames: [{ frameEvidenceId: 'evidence-frame-120000', atMs: 120000, framePath: 'f.png', candidates: [] }],
        skipped: [],
        reasons: [],
      };
    },
    async materialize({ frameEvidenceId }) {
      calls.push(frameEvidenceId);
      return { ok: true, assets: [cropAsset()] };
    },
  };
  const bridge = new VisualPipelineBridge({
    visualCoordinator: coordinator,
    embedder,
    assetStore: { has: async () => true },
  });

  const result = await bridge.enrich(
    job,
    draft({ visualRequests: [{ sourceEvidenceRefs: ['evidence-frame-120000'], alt: '板书' }] }),
    { bundle: { frames: [] }, courseKey: 'bilibili_BV1xx_p1' },
  );
  assert.equal(calls.length, 1, '必须按 frames 里的计划去落盘');
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.ok(result.draft.markdown.includes('![['));
});

test('兼容 planned 形状的旧替身（不因一端改名就失效）', async () => {
  const coordinator = {
    async plan() {
      return { planned: [{ frameEvidenceId: 'evidence-frame-120000', atMs: 120000, framePath: 'f.png', candidates: [] }] };
    },
    async materialize() { return { ok: true, assets: [cropAsset()] }; },
  };
  const bridge = new VisualPipelineBridge({
    visualCoordinator: coordinator,
    embedder,
    assetStore: { has: async () => true },
  });
  const result = await bridge.enrich(
    job,
    draft({ visualRequests: [{ sourceEvidenceRefs: ['evidence-frame-120000'], alt: '板书' }] }),
    { bundle: { frames: [] }, courseKey: 'bilibili_BV1xx_p1' },
  );
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
});
