'use strict';

/**
 * 视觉链路的来源优先级测试。
 *
 * 守两条产品约定：
 *   1. 现场截图是本课证据，能用就不该用外部图；
 *   2. 视频裁切拿不到图时，外部图必须能补上——否则"搜到、下载、落盘"
 *      全都白做，笔记里永远没有那张图。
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

/** 视频协调器替身：plan 产一帧，materialize 按参数决定给不给图。 */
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

  // 用证据 ID 命中截图：视频裁切靠 evidenceId 匹配，不是靠主题词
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

/* ---------------- 字段名契约（实机缺陷回归） ---------------- */

test('规划结果用真实协调器的 frames 字段时也能落盘', async () => {
  // 实机缺陷：协调器 plan() 返回 { ok, frames, skipped, reasons }，
  // 而桥原先读 planInfo.planned，读到 undefined 当空数组，
  // 于是每段都报"计划 0 帧"，模块全对、数据流断在一个字段名上。
  // 这里刻意用协调器**真实**返回形状（frames），而不是测试替身惯用的 planned。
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
