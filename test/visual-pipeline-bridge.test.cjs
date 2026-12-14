'use strict';

/**
 * Tests for the visual bridge.
 *
 * The key invariant is **never let images break the note**: the body must be persisted unchanged when image handling fails.
 * Most tests therefore ask the same question: if the image path fails, does the knowledge remain intact?
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { VisualPipelineBridge, VISUAL_OUTCOME, buildPendingBlock, deriveExternalSearchQuery } = require('../application/visual-pipeline-bridge');
const embedder = require('../note/visual-embedder');
const visualDiagnostics = require('../application/visual-diagnostics');
const { PipelineCoordinator } = require('../application/pipeline-coordinator');
const { sanitizeEmbeds } = require('../note/embed-sanitizer');

function asset(overrides = {}) {
  return {
    visualId: 'crop:a',
    source: 'video_crop',
    assetId: 'sha256-aaaaaaaaaaaaaaaa',
    evidenceId: 'evidence-frame-120000',
    path: 'Video Notes/_assets/c/sha256-aaaaaaaaaaaaaaaa.png',
    sha256: 'a'.repeat(64),
    bytes: 10,
    kind: 'circuit',
    region: null,
    atMs: 120000,
    provenance: { algorithm: 'box', version: '1' },
    license: null,
    alt: '电路图',
    ...overrides,
  };
}

function draftWithRequest(overrides = {}) {
  return {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '由虚短可得两输入端电位近似相等，因此可以建立方程。',
    evidenceRefs: ['evidence-frame-120000'],
    visualRequests: [{ kind: 'video_crop', sourceEvidenceRefs: ['evidence-frame-120000'], alt: '电路图' }],
    ...overrides,
  };
}

/** A controllable visual-coordinator stub whose `plan` and `materialize` behavior can be configured. */
function fakeCoordinator({ planResult = { planned: [{ frameEvidenceId: 'evidence-frame-120000', atMs: 120000, framePath: 'p.png', candidates: [] }] }, produce = [asset()], planError = null, materializeError = null } = {}) {
  return {
    calls: { plan: 0, materialize: 0, materializeArgs: null },
    async plan() {
      this.calls.plan += 1;
      if (planError) throw planError;
      return planResult;
    },
    async materialize(args) {
      this.calls.materialize += 1;
      this.calls.materializeArgs = args;
      if (materializeError) throw materializeError;
      return { ok: true, assets: produce };
    },
  };
}

test('extractLayouts 把版面提取器已有的几何证据传给完整性判定输入', async () => {
  const frameBytes = Buffer.from('frame-bytes');
  const layout = {
    coordSpace: 'normalized',
    frameWidth: 1280,
    frameHeight: 720,
    contentBox: { x: 0.02, y: 0.03, w: 0.96, h: 0.94 },
    textBlocks: [{ id: 'text-0', bbox: { x: 0.1, y: 0.2, w: 0.5, h: 0.1 }, text: '', kind: null, lines: 3 }],
    figureBlocks: [{ id: 'figure-0', bbox: { x: 0.55, y: 0.35, w: 0.25, h: 0.2 }, kind: null, textDensity: 0 }],
    exclusions: [{ bbox: { x: 0, y: 0, w: 1, h: 0.04 }, kind: 'player-ui' }],
  };
  const bridge = new VisualPipelineBridge({
    embedder,
    assetStore: { readBytes: async (path) => path === 'frame.png' ? frameBytes : null },
    layoutExtractor: async ({ buffer, evidenceId, atMs }) => {
      assert.equal(buffer, frameBytes);
      assert.equal(evidenceId, 'frame-a');
      assert.equal(atMs, 1000);
      return { ok: true, layout };
    },
  });
  const result = await bridge.extractLayouts({
    frames: [{ evidenceId: 'frame-a', atMs: 1000, path: 'frame.png' }],
  });
  assert.equal(result.layouts['frame-a'], layout);
  assert.deepEqual(result.evidence['frame-a'], {
    frameWidth: 1280,
    frameHeight: 720,
    textBlocks: [{ id: 'text-0', bbox: layout.textBlocks[0].bbox, text: '', kind: null }],
    figureBlocks: [{ bbox: layout.figureBlocks[0].bbox, kind: null }],
    exclusions: [{ bbox: layout.exclusions[0].bbox, kind: 'player-ui' }],
    contentBox: layout.contentBox,
  });
  assert.equal('textLines' in result.evidence['frame-a'], false, '旧版提取器没有逐行字段时不能伪造');
  assert.equal('fillRatio' in result.evidence['frame-a'], false, '没有计算像素填充率就不能伪造');
});

test('extractLayouts 将新版提取器的墨迹行几何框传给逐行检查，不填充 OCR 文本', async () => {
  const bytes = Buffer.from('frame');
  const line = { bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.025 }, groupId: 'text-0', text: '' };
  const bridge = new VisualPipelineBridge({
    embedder,
    assetStore: { readBytes: async () => bytes },
    layoutExtractor: async () => ({ ok: true, layout: {
      frameWidth: 1280,
      frameHeight: 720,
      textLines: [line],
      textBlocks: [{ id: 'text-0', bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 }, text: '', kind: null, lines: 1 }],
      figureBlocks: [],
      exclusions: [],
      contentBox: { x: 0, y: 0, w: 1, h: 1 },
    } }),
  });
  const result = await bridge.extractLayouts({ frames: [{ evidenceId: 'frame-b', atMs: 2000, path: 'frame.png' }] });
  assert.deepEqual(result.evidence['frame-b'].textLines, [{ bbox: line.bbox, groupId: 'text-0', text: '' }]);
  assert.deepEqual(result.evidence['frame-b'].textBlocks, [{ id: 'text-0', bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 }, text: '', kind: null }]);
});

/* ---------------- Zero-cost path ---------------- */

test('没有视觉需求时不调用协调器，正文一字不改', async () => {
  const coordinator = fakeCoordinator();
  const bridge = new VisualPipelineBridge({ visualCoordinator: coordinator, embedder });
  const draft = { markdown: '正文。', section: { action: 'continue', sectionId: 's' }, evidenceRefs: [] };
  const result = await bridge.enrich({ courseId: 'c' }, draft);
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SKIPPED_NO_REQUEST);
  assert.equal(result.draft.markdown, '正文。');
  assert.equal(coordinator.calls.plan, 0, '没有需求就不该花任何算力');
});

test('未接入视觉能力时只记诊断，不改知识正文', async () => {
  const bridge = new VisualPipelineBridge({ visualCoordinator: null, embedder });
  const result = await bridge.enrich({}, draftWithRequest());
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SKIPPED_DISABLED);
  assert.equal(result.draft.markdown.includes('待补充图示'), false);
  assert.match(result.visual.reason, /本地视频裁图未开启/);
  // The original body must remain unchanged.
  assert.ok(result.draft.markdown.includes('由虚短可得'));
});

/* ---------------- Success path ---------------- */

test('正常路径：图片插入正文，且原有字段不动', async () => {
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder,
    assetStore: { has: async () => true },
  });
  const draft = draftWithRequest();
  const result = await bridge.enrich({ courseId: 'c' }, draft, { bundle: {} });
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.equal(result.visual.inserted, 1);
  assert.ok(result.draft.markdown.includes('![['), '图片必须进去了');
  assert.deepEqual(result.draft.section, draft.section);
  assert.deepEqual(result.draft.evidenceRefs, draft.evidenceRefs);
});

test('把规划器的整帧回退及原因传给资产协调器', async () => {
  const coordinator = fakeCoordinator({
    planResult: {
      frames: [{
        frameEvidenceId: 'evidence-frame-120000',
        atMs: 120000,
        framePath: 'p.png',
        candidates: [],
        fallback: 'full-frame',
        reasons: ['完整性判定未通过'],
      }],
    },
  });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: coordinator,
    embedder,
    assetStore: { has: async () => true },
  });
  await bridge.enrich({}, draftWithRequest(), { bundle: {} });
  assert.equal(coordinator.calls.materializeArgs.fallback, 'full-frame');
  assert.deepEqual(coordinator.calls.materializeArgs.fallbackReasons, ['完整性判定未通过']);
});

test('资产不在磁盘上时不插入坏链接，也不改正文', async () => {
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder,
    assetStore: { has: async () => false },
  });
  const result = await bridge.enrich({}, draftWithRequest());
  assert.ok(!result.draft.markdown.includes('![['), '绝不能留坏链接');
  assert.equal(result.draft.markdown.includes('待补充图示'), false);
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.FAILED);
});

/* ---------------- Failures must not break note persistence ---------------- */

test('规划阶段抛错时正文完整保留', async () => {
  const errors = [];
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator({ planError: new Error('版面线索损坏') }),
    embedder,
    onError: (e) => errors.push(e),
  });
  const result = await bridge.enrich({}, draftWithRequest());
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.FAILED);
  assert.ok(result.draft.markdown.includes('由虚短可得'), '知识必须还在');
  assert.match(result.visual.reason, /视觉处理失败/);
  assert.equal(errors.length, 1, '必须留痕，不能静默');
});

test('裁切抛错时其余帧继续，不因一帧失败丢全部图片', async () => {
  const coordinator = {
    async plan() {
      return {
        planned: [
          { frameEvidenceId: 'f1', atMs: 1, framePath: 'a.png', candidates: [] },
          { frameEvidenceId: 'f2', atMs: 2, framePath: 'b.png', candidates: [] },
        ],
      };
    },
    async materialize({ frameEvidenceId }) {
      if (frameEvidenceId === 'f1') throw new Error('裁剪器崩了');
      return { ok: true, assets: [asset({ evidenceId: 'f2', visualId: 'crop:b' })] };
    },
  };
  const bridge = new VisualPipelineBridge({ visualCoordinator: coordinator, embedder, assetStore: { has: async () => true } });
  const result = await bridge.enrich({}, draftWithRequest({ visualRequests: [{ sourceEvidenceRefs: ['f2'], alt: '电路图' }] }));
  assert.ok(result.draft.markdown.includes('![['), '第二帧的图应该还在');
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
});

test('materialize 返回 ok:false 时按失败记录，不当作成功', async () => {
  const errors = [];
  const coordinator = {
    async plan() { return { planned: [{ frameEvidenceId: 'f1', atMs: 1, framePath: 'a.png', candidates: [] }] }; },
    async materialize() { return { ok: false, reason: '配额超限' }; },
  };
  const bridge = new VisualPipelineBridge({ visualCoordinator: coordinator, embedder, onError: (e) => errors.push(e) });
  const result = await bridge.enrich({}, draftWithRequest());
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.FAILED);
  assert.equal(result.draft.markdown.includes('待补充图示'), false);
  assert.match(errors[0].message, /配额超限/);
});

test('embedder 抛错时正文仍可提交', async () => {
  const brokenEmbedder = {
    embedVisuals: async () => { throw new Error('插入器坏了'); },
  };
  const bridge = new VisualPipelineBridge({ visualCoordinator: fakeCoordinator(), embedder: brokenEmbedder });
  const result = await bridge.enrich({}, draftWithRequest());
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.FAILED);
  assert.ok(result.draft.markdown.includes('由虚短可得'));
});

/* ---------------- Source filtering ---------------- */

test('外部来源图片不得混入视频裁切链路', async () => {
  const external = asset({ source: 'external', evidenceId: 'evidence-frame-120000', visualId: 'ext:1' });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator({ produce: [external] }),
    embedder,
    assetStore: { has: async () => true },
  });
  const result = await bridge.enrich({}, draftWithRequest());
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.FAILED);
  assert.ok(!result.draft.markdown.includes('![['), '外部图片不该在这条链路上被引用');
});

/* ---------------- Cancellation ---------------- */

test('已取消时不做任何视觉处理', async () => {
  const coordinator = fakeCoordinator();
  const bridge = new VisualPipelineBridge({ visualCoordinator: coordinator, embedder });
  const controller = new AbortController();
  controller.abort();
  const result = await bridge.enrich({}, draftWithRequest(), { signal: controller.signal });
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SKIPPED_DISABLED);
  assert.equal(coordinator.calls.plan, 0);
});

/* ---------------- Status and content ---------------- */

test('last 状态可供 UI 读取，且不含图片二进制', async () => {
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder,
    assetStore: { has: async () => true },
  });
  await bridge.enrich({}, draftWithRequest());
  assert.ok(bridge.last);
  assert.equal(bridge.last.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.ok(Array.isArray(bridge.last.assetIds));
  // Project standard §6.3: image binaries must not be stored in job records or status snapshots.
  assert.equal(JSON.stringify(bridge.last).includes('base64'), false);
});

test('缺图不再向正文注入占位块', () => {
  const note = buildPendingBlock({ reason: '没有产出任何可用的图片资产' });
  assert.equal(note, '');
});

test('构造时缺少 embedder 直接报错，不留到运行期', () => {
  assert.throws(() => new VisualPipelineBridge({}), /需要 embedder\.embedVisuals/);
});

/* ---------------- Image-attempt limit: fall back to a text explanation ---------------- */

const { VisualAttemptBudget } = require('../domain/visual-attempt-budget');

/** A coordinator that always fails, used to verify that attempts stop at the configured limit. */
function alwaysFailingCoordinator() {
  return {
    calls: { plan: 0 },
    async plan() {
      this.calls.plan += 1;
      throw new Error('搜索无结果');
    },
    async materialize() { return { ok: false, reason: '无候选' }; },
  };
}

function draftWithTopic(topic = '电磁波极化示意图') {
  return draftWithRequest({ visualRequests: [{ sourceRefs: [], sourceEvidenceRefs: ['evidence-frame-120000'], alt: topic, relatedTopic: topic }] });
}

test('未达上限时只记诊断，达上限后转文字讲解', async () => {
  const coordinator = alwaysFailingCoordinator();
  const budget = new VisualAttemptBudget({ maxAttempts: 2 });
  const bridge = new VisualPipelineBridge({ visualCoordinator: coordinator, embedder, budget, assetStore: { has: async () => false } });

  // First attempt: the request budget is not exhausted, so record diagnostics only.
  const first = await bridge.enrich({}, draftWithTopic());
  assert.equal(first.visual.outcome, VISUAL_OUTCOME.FAILED);
  assert.equal(first.draft.markdown.includes('待补充图示'), false);
  assert.equal(first.visual.attemptsLeft, 1);

  // Attempt 2: quota exhausted; fall back to a text explanation.
  const second = await bridge.enrich({}, draftWithTopic());
  assert.equal(second.visual.outcome, VISUAL_OUTCOME.SKIPPED_EXHAUSTED);
  assert.ok(second.draft.markdown.includes('电磁波极化示意图'));
  assert.ok(second.draft.markdown.includes('已尝试 2 次'));
  assert.equal(second.draft.markdown.includes('待补充图示'), false, '放弃后不该再留"待补充"');
});

test('配额用尽后不再发请求（上限必须真的生效）', async () => {
  const coordinator = alwaysFailingCoordinator();
  const budget = new VisualAttemptBudget({ maxAttempts: 1 });
  const bridge = new VisualPipelineBridge({ visualCoordinator: coordinator, embedder, budget });

  await bridge.enrich({}, draftWithTopic());
  const before = coordinator.calls.plan;
  const after = await bridge.enrich({}, draftWithTopic());
  assert.equal(coordinator.calls.plan, before, '第二次不该再调用规划');
  assert.equal(after.visual.outcome, VISUAL_OUTCOME.SKIPPED_EXHAUSTED);
});

test('已成功过的知识点不再取第二张图', async () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 3 });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder,
    budget,
    assetStore: { has: async () => true },
  });
  await bridge.enrich({}, draftWithTopic());
  const second = await bridge.enrich({}, draftWithTopic());
  assert.equal(second.visual.outcome, VISUAL_OUTCOME.SKIPPED_DISABLED);
  assert.match(second.visual.reason, /已有配图/);
});

test('不同知识点各自独立计数', async () => {
  const coordinator = alwaysFailingCoordinator();
  // Use a quota of two so the first failure remains within the quota (`FAILED`), allowing the test to verify that two knowledge points do not affect each other's budgets.
  const budget = new VisualAttemptBudget({ maxAttempts: 2 });
  const bridge = new VisualPipelineBridge({ visualCoordinator: coordinator, embedder, budget });

  const a = await bridge.enrich({}, draftWithTopic('电场线'));
  const b = await bridge.enrich({}, draftWithTopic('磁力线'));
  assert.equal(a.visual.outcome, VISUAL_OUTCOME.FAILED, 'A 第一次还在配额内');
  assert.equal(b.visual.outcome, VISUAL_OUTCOME.FAILED, 'B 有自己的配额，不该被 A 牵连');
  assert.equal(a.visual.attemptsLeft, 1);
  assert.equal(b.visual.attemptsLeft, 1);
});

test('配额为 1 时，第一次失败即达到上限并转文字', async () => {
  const budget = new VisualAttemptBudget({ maxAttempts: 1 });
  const bridge = new VisualPipelineBridge({ visualCoordinator: alwaysFailingCoordinator(), embedder, budget });
  const result = await bridge.enrich({}, draftWithTopic('只许一次'));
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SKIPPED_EXHAUSTED);
  assert.ok(result.draft.markdown.includes('已尝试 1 次'));
});

test('既有笔记中的图片通过视觉桥复用为幂等成功，不重复插入或报缺图', async () => {
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder,
    assetStore: { has: async () => true },
  });
  const draft = draftWithRequest();
  const existingMarkdown = [
    '## 已有 KCL 知识',
    '',
    '![[Video Notes/_assets/c/sha256-aaaaaaaaaaaaaaaa.png]]',
  ].join('\n');
  const result = await bridge.enrich(
    { courseId: 'course-1' },
    draft,
    {
      bundle: { frames: [{ evidenceId: 'evidence-frame-120000', atMs: 120000, path: 'frame.png' }] },
      existingMarkdown,
    },
  );

  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SKIPPED_EXISTING);
  assert.equal(result.visual.inserted, 0);
  assert.equal(result.draft.markdown, draft.markdown);
  assert.equal(result.draft.markdown.includes('待补充图示'), false);
  assert.match(result.visual.reason, /现有笔记/);
});

test('成功插入图片后不写任何缺图提示', async () => {
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder,
    assetStore: { has: async () => true },
    budget: new VisualAttemptBudget({ maxAttempts: 1 }),
  });
  const result = await bridge.enrich({}, draftWithTopic());
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.equal(result.draft.markdown.includes('待补充图示'), false);
  assert.equal(result.draft.markdown.includes('已尝试'), false);
  assert.ok(result.draft.markdown.includes('![['));
});

test('成功嵌入的视觉资产保留来源证据、主题和时间，供课程知识索引关联', async () => {
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator({ produce: [asset({ atMs: 671000 })] }),
    embedder,
    assetStore: { has: async () => true },
  });
  const draft = draftWithRequest({
    visualRequests: [{
      kind: 'video_crop',
      sourceEvidenceRefs: ['evidence-frame-120000'],
      relatedTopic: '极化强度',
      alt: '介质极化示意图',
    }],
  });
  const result = await bridge.enrich({ courseId: 'course-1' }, draft, { bundle: {} });
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.equal(result.draft.visualAssets.length, 1);
  assert.equal(result.draft.visualAssets[0].path, asset().path);
  assert.equal(result.draft.visualAssets[0].atMs, 671000);
  assert.deepEqual(result.draft.visualAssets[0].sourceEvidenceRefs, ['evidence-frame-120000']);
  assert.equal(result.draft.visualAssets[0].relatedTopic, '极化强度');
});


test('external 请求只走联网外部图，不裁剪现场帧', async () => {
  const video = fakeCoordinator();
  const externalAsset = asset({
    visualId: 'external:polarization',
    source: 'external',
    evidenceId: null,
    atMs: null,
    region: null,
    provenance: {
      sourceUrl: 'https://example.edu/polarization',
      imageUrl: 'https://cdn.example.edu/polarization.png',
      retrievedAt: '2026-12-08T00:00:00.000Z',
    },
    license: { status: 'verified', name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
    alt: 'Dielectric polarization schematic',
  });
  const externalCalls = [];
  const bridge = new VisualPipelineBridge({
    visualCoordinator: video,
    externalImages: {
      async resolve(input) {
        externalCalls.push(input);
        return { ok: true, assets: [externalAsset] };
      },
    },
    embedder,
    assetStore: { has: async () => true },
  });
  const result = await bridge.enrich(
    { courseId: 'course-1', jobId: 'job-1' },
    draftWithRequest({
      visualRequests: [{
        kind: 'external',
        relatedTopic: '介质极化',
        sourceEvidenceRefs: ['evidence-frame-120000'],
        purpose: '课堂画面没有展示该结构图',
        alt: '介质极化结构示意图',
      }],
    }),
    { bundle: { frames: [{ evidenceId: 'evidence-frame-120000', atMs: 120000, path: 'frame.png' }] }, courseKey: 'course-1' },
  );
  assert.equal(video.calls.plan, 0, 'external 请求不得先裁一张课堂帧');
  assert.equal(video.calls.materialize, 0);
  assert.equal(externalCalls.length, 1);
  assert.equal(externalCalls[0].kind, 'external');
  assert.equal(externalCalls[0].query, '介质极化');
  assert.equal(externalCalls[0].limit, 1, '一条视觉请求只下载一张图');
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.ok(result.draft.markdown.includes('![['));
  assert.equal(result.draft.visualAssets[0].source, 'external');
  assert.equal(result.draft.visualAssets[0].provenance.sourceUrl, externalAsset.provenance.sourceUrl);
  assert.equal(result.draft.visualAssets[0].license.status, externalAsset.license.status);
});

test('video_crop 也先走外部图；外部图成功时保留外部来源', async () => {
  const video = fakeCoordinator();
  const externalAsset = asset({
    visualId: 'external:feedback', source: 'external', evidenceId: null, atMs: null,
    path: 'Video Notes/_assets/c/external-feedback.png',
    provenance: { pageUrl: 'https://commons.wikimedia.org/wiki/File:Feedback', imageUrl: 'https://upload.wikimedia.org/feedback.png' },
    license: { status: 'open', normalized: 'cc-by-sa', note: 'CC BY-SA' },
  });
  const calls = [];
  const bridge = new VisualPipelineBridge({
    visualCoordinator: video,
    externalImages: { async resolve(input) { calls.push(input); return { ok: true, assets: [externalAsset], provider: 'wikimedia' }; } },
    embedder,
    assetStore: { has: async () => true },
  });
  const result = await bridge.enrich(
    { courseId: 'course-1' },
    draftWithRequest({ visualRequests: [{
      kind: 'video_crop',
      sourceEvidenceRefs: ['evidence-frame-120000'],
      relatedTopic: '瞬时极性法判断负反馈',
      purpose: '保留左右两个反馈电路图及红色极性标注',
      alt: '两幅反馈电路图',
    }] }),
    { bundle: {}, courseKey: 'course-1' },
  );
  assert.equal(calls.length, 1, '即使请求了视频裁剪，也要先尝试许可明确的外部来源');
  assert.match(calls[0].query, /negative feedback amplifier circuit/);
  assert.equal(video.calls.plan, 0, '外部图已成功时不再裁课堂帧');
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.equal(result.draft.visualAssets[0].source, 'external');
  assert.equal(result.visual.externalAttempt.ok, true);
  assert.equal(result.visual.externalAttempt.query, calls[0].query);
});

test('外部图失败后 video_crop 回退课堂帧，并保留外部尝试诊断', async () => {
  const video = fakeCoordinator();
  let externalCalls = 0;
  const bridge = new VisualPipelineBridge({
    visualCoordinator: video,
    externalImages: { async resolve() { externalCalls += 1; return { ok: false, assets: [], reason: '没有搜到相关图片', rejected: [] }; } },
    embedder,
    assetStore: { has: async () => true },
  });
  const result = await bridge.enrich(
    { courseId: 'course-1' },
    draftWithRequest({ visualRequests: [{
      kind: 'video_crop',
      sourceEvidenceRefs: ['evidence-frame-120000'],
      relatedTopic: '瞬时极性法判断负反馈',
      purpose: '保留左右两个反馈电路图及红色极性标注',
      alt: '两幅反馈电路图',
    }] }),
    { bundle: {}, courseKey: 'course-1' },
  );
  assert.equal(externalCalls, 1);
  assert.equal(video.calls.plan, 1);
  assert.equal(result.draft.visualAssets[0].source, 'video_crop');
  assert.equal(result.visual.externalAttempt.ok, false);
  assert.match(result.visual.externalAttempt.reason, /没有搜到/);
});

test('覆盖原帧大部分区域的低质量裁剪回退不插入笔记', async () => {
  const weak = asset({
    provenance: { algorithm: 'box', version: '1', fallback: 'content-band', fallbackArea: 0.762 },
  });
  const video = fakeCoordinator({ produce: [weak] });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: video,
    externalImages: { async resolve() { return { ok: false, assets: [], reason: '未命中' }; } },
    embedder,
    assetStore: { has: async () => true },
  });
  const result = await bridge.enrich({ courseId: 'course-1' }, draftWithRequest(), { bundle: {} });
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.FAILED);
  assert.equal(result.draft.markdown.includes('![['), false);
  assert.ok(result.visual.materializeFailures.some((item) => item.code === 'CROP_FALLBACK_TOO_LARGE'));
});

test('PPT 例题优先截取完整题目与电路图：不外搜，并保留整页内容带', async () => {
  const fullSlide = asset({
    visualId: 'crop:ppt-example',
    source: 'video_crop',
    provenance: { algorithm: 'box', version: '1', fallback: 'content-band', fallbackArea: 0.69 },
  });
  const video = fakeCoordinator({ produce: [fullSlide] });
  let seenPlanOptions = null;
  const originalPlan = video.plan.bind(video);
  video.plan = async (job, bundle, options) => { seenPlanOptions = options; return originalPlan(job, bundle, options); };
  let externalCalls = 0;
  const bridge = new VisualPipelineBridge({
    visualCoordinator: video,
    externalImages: { async resolve() { externalCalls += 1; return { ok: true, assets: [asset({ source: 'external' })] }; } },
    embedder,
    assetStore: { has: async () => true },
  });
  const result = await bridge.enrich(
    { courseId: 'course-1' },
    draftWithRequest({ visualRequests: [{
      kind: 'video_crop',
      problemId: 'ex-3',
      sourceEvidenceRefs: ['evidence-frame-120000'],
      relatedTopic: '例题三：并联电压负反馈',
      purpose: '保留完整题目、电路图与板书公式',
      searchQuery: 'shunt voltage negative feedback example',
      alt: '共射放大电路及并联电压负反馈例题',
    }] }),
    { bundle: {}, courseKey: 'course-1' },
  );
  assert.equal(externalCalls, 0, 'PPT 例题不能用外部网图替代原始题目');
  assert.equal(video.calls.plan, 1);
  assert.equal(seenPlanOptions.preferCompleteFrame, true, '规划器必须为 PPT 例题选用完整内容带');
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.equal(result.draft.visualAssets[0].source, 'video_crop');
  assert.equal(result.visual.materializeFailures.length, 0, '完整题目页的内容带回退不能当低质量截图丢弃');
});

test('external 需求未开启联网搜图时，不回退到现场截图或谎报成功', async () => {
  const video = fakeCoordinator();
  const bridge = new VisualPipelineBridge({ visualCoordinator: video, embedder });
  const result = await bridge.enrich({}, draftWithRequest({ visualRequests: [{
    kind: 'external',
    relatedTopic: '介质极化',
    alt: '外部结构示意图',
  }] }), { bundle: {} });
  assert.equal(video.calls.plan, 0);
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SKIPPED_DISABLED);
  assert.match(result.visual.reason, /联网搜图未开启/);
  assert.equal(result.draft.markdown.includes('待补充图示'), false);
});



test('visual pipeline exposes bounded stage counts and asset paths for post-run diagnosis', async () => {
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder,
    assetStore: { has: async () => true },
  });
  const draft = draftWithRequest();
  const bundle = { frames: [{ evidenceId: 'evidence-frame-120000', atMs: 120000, path: 'frame.png' }] };
  const result = await bridge.enrich({}, draft, { bundle });

  assert.equal(result.visual.outcome, VISUAL_OUTCOME.SUCCEEDED);
  assert.equal(result.visual.plannedFrameCount, 1);
  assert.equal(result.visual.assetRecords.length, 1);
  assert.equal(result.visual.assetRecords[0].path, asset().path);
  assert.equal(result.visual.inserted, 1);
  assert.equal(result.visual.skipped, 0);
});

test('diagnostic summary distinguishes no-request and failed-embed outcomes without note bodies', async () => {
  const noRequest = await new VisualPipelineBridge({ embedder }).enrich(
    {},
    { markdown: '没有请求插图。', visualRequests: [] },
    { bundle: { frames: [{ evidenceId: 'f1', atMs: 1000, path: 'frame.png' }] } },
  );
  const snapshot = visualDiagnostics.summarizeVisualAttempt(
    noRequest.visual,
    noRequest.draft,
    { bundle: { frames: [{ evidenceId: 'f1', atMs: 1000, path: 'frame.png' }] } },
  );
  assert.equal(snapshot.outcome, VISUAL_OUTCOME.SKIPPED_NO_REQUEST);
  assert.equal(snapshot.requestCount, 0);
  assert.equal(snapshot.evidenceFrameCount, 1);

  const brokenEmbedder = { async embedVisuals() { throw new Error('插入器不可用'); } };
  const failedBridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder: brokenEmbedder,
  });
  const failed = await failedBridge.enrich({}, draftWithRequest());
  assert.equal(failed.visual.outcome, VISUAL_OUTCOME.FAILED);
  assert.match(failed.visual.reason, /插入失败/);
});

test('诊断落盘要说明图片为什么被跳过或没匹配上，而不只给计数', async () => {
  // The diagnostics module reads `skipReasons` and `unmatchedReasons`. If the bridge omits these keys,
  // `_vm-debug.json` always contains empty arrays, leaving only "skipped N images" during diagnosis.
  const noMatchBridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder: {
      async embedVisuals() {
        return {
          draft: draftWithRequest(),
          inserted: [],
          skipped: [{ path: asset().path, reason: '同一图片已在已有笔记中' }],
          unmatched: [{ request: { kind: 'video_crop' }, reason: '本段没有与证据对应的已落盘图片' }],
          pendingNote: '',
        };
      },
    },
  });
  const failed = await noMatchBridge.enrich({}, draftWithRequest());
  assert.deepEqual(failed.visual.skipReasons, ['同一图片已在已有笔记中']);
  assert.deepEqual(failed.visual.unmatchedReasons, ['本段没有与证据对应的已落盘图片']);

  const partialBridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder: {
      async embedVisuals(draft) {
        return {
          draft,
          inserted: [{
            path: asset().path,
            assetId: asset().assetId,
            visualId: asset().visualId,
            source: 'video_crop',
            kind: 'circuit',
            evidenceId: 'evidence-frame-120000',
            atMs: 120000,
            alt: '电路图',
          }],
          skipped: [{ path: 'other.png', reason: '该资产已在其他分段使用' }],
          unmatched: [],
          pendingNote: '',
        };
      },
    },
  });
  const partial = await partialBridge.enrich({}, draftWithRequest());
  assert.equal(partial.visual.outcome, VISUAL_OUTCOME.PARTIAL);
  assert.deepEqual(partial.visual.skipReasons, ['该资产已在其他分段使用']);
  assert.deepEqual(partial.visual.unmatchedReasons, []);
});

test('图片需求规划器接入后，纯公式主题不再去联网搜图', async () => {
  const externalCalls = [];
  const plannerModule = require('../ai/image-need-planner');
  const externalAsset = asset({
    visualId: 'external:polarization',
    source: 'external',
    evidenceId: null,
    atMs: null,
    provenance: { sourceUrl: 'https://example.edu/p', imageUrl: 'https://cdn.example.edu/p.png', retrievedAt: '2026-12-08T00:00:00.000Z' },
    license: { status: 'verified', name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
    alt: 'Dielectric polarization schematic',
  });
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator({ produce: [] }),
    externalImages: {
      async resolve(input) {
        externalCalls.push(input);
        return { ok: true, assets: [externalAsset] };
      },
    },
    imageNeedPlanner: plannerModule,
    embedder,
    assetStore: { has: async () => true },
  });
  const result = await bridge.enrich(
    { courseId: 'course-1' },
    draftWithRequest({
      visualRequests: [{
        kind: 'external',
        // For a formula-derivation topic, the planner should set `need=false` and never issue an external search.
        relatedTopic: '公式推导 恒等式',
        sourceEvidenceRefs: ['evidence-frame-120000'],
        alt: '公式推导 恒等式',
      }],
    }),
    { bundle: { frames: [{ evidenceId: 'evidence-frame-120000', atMs: 120000, path: 'frame.png' }] }, courseKey: 'course-1' },
  );
  assert.equal(externalCalls.length, 0, '规划器判定不需要图时不得发起联网检索');
  assert.equal(result.visual.outcome, VISUAL_OUTCOME.FAILED);
  assert.match(result.visual.reason, /公式|推导|不需要/, '诊断里必须带上规划器给出的理由');
});

test('图片需求规划器说需要时，用规划出的检索词而不是原始主题词', async () => {
  const externalCalls = [];
  const externalAsset = asset({
    visualId: 'external:polarization',
    source: 'external',
    evidenceId: null,
    atMs: null,
    provenance: { sourceUrl: 'https://example.edu/p', imageUrl: 'https://cdn.example.edu/p.png', retrievedAt: '2026-12-08T00:00:00.000Z' },
    license: { status: 'verified', name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
    alt: 'Dielectric polarization schematic',
  });
  const planner = {
    planImageNeeds() {
      return [{ topicKey: 'topic:介质极化', need: true, query: '介质极化 示意图', reason: '语言难以描述空间结构', priority: 2 }];
    },
  };
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator({ produce: [] }),
    externalImages: {
      async resolve(input) {
        externalCalls.push(input);
        return { ok: true, assets: [externalAsset] };
      },
    },
    imageNeedPlanner: planner,
    embedder,
    assetStore: { has: async () => true },
  });
  await bridge.enrich(
    { courseId: 'course-1' },
    draftWithRequest({
      visualRequests: [{
        kind: 'external',
        relatedTopic: '介质极化',
        sourceEvidenceRefs: ['evidence-frame-120000'],
        alt: '介质极化结构示意图',
      }],
    }),
    { bundle: { frames: [{ evidenceId: 'evidence-frame-120000', atMs: 120000, path: 'frame.png' }] }, courseKey: 'course-1' },
  );
  assert.equal(externalCalls.length, 1);
  assert.equal(externalCalls[0].query, '介质极化 示意图', '检索词必须来自规划器');
});

test('每段图片配额硬上限：模型请求两张也只处理一张，超出的计数进诊断', async () => {
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator(),
    embedder,
    assetStore: { has: async () => true },
  });
  const draft = draftWithRequest({
    visualRequests: [
      { kind: 'video_crop', sourceEvidenceRefs: ['evidence-frame-120000'], alt: '电路图' },
      { kind: 'video_crop', sourceEvidenceRefs: ['evidence-frame-120000'], alt: '第二张图' },
    ],
  });
  const result = await bridge.enrich({}, draft, {
    bundle: { frames: [{ evidenceId: 'evidence-frame-120000', atMs: 120000, path: 'frame.png' }] },
  });
  assert.equal(result.visual.requests, 1, '配额之后只处理一条请求');
  assert.equal(result.visual.droppedVisualRequests, 1, '被丢掉的请求数必须可查');
  assert.equal(result.visual.inserted, 1);
});

test('diagnostic job summary does not copy private note or subtitle bodies and omits target paths', () => {
  const summary = visualDiagnostics.summarizeVisualJobs([{
    jobId: 'job:1',
    status: 'committed',
    targetPath: 'Private/course-name.md',
    range: { startMs: 0, endMs: 30000 },
    visualDiagnostics: {
      outcome: 'failed',
      requestCount: 1,
      evidenceFrameCount: 2,
      plannedFrameCount: 1,
      reason: '候选图均未能插入正文',
      draftMarkdownUniqueImagePathCountBeforeSanitization: 0,
      postSanitizationDraftUniqueImagePathCount: 0,
    },
    draft: { markdown: 'PRIVATE NOTE BODY', visualRequests: [{ kind: 'video_crop' }] },
    evidence: { bundle: { subtitles: [{ text: 'PRIVATE SUBTITLE BODY' }] } },
  }]);
  assert.equal(summary.visualRelevantJobs, 1);
  assert.equal(summary.jobsWithVisualDiagnostics, 1);
  assert.equal(summary.jobs[0].visualDiagnostics.plannedFrameCount, 1);
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes('PRIVATE NOTE BODY'), false);
  assert.equal(serialized.includes('PRIVATE SUBTITLE BODY'), false);
  assert.equal(serialized.includes('Private/course-name.md'), false);
});

test('visual diagnostics distinguish draft embeds from embeds surviving sanitization and commit', async () => {
  const markdown = [
    '推导正文仍然保留。',
    '',
    '![[Video Notes/_assets/course/sha256-aaaaaaaaaaaaaaaa.png]]',
    '',
    '![[../../Secret/凭据.png]]',
  ].join(String.fromCharCode(10));
  const before = visualDiagnostics.summarizeVisualAttempt(
    { outcome: 'succeeded', inserted: 2 },
    { markdown },
  );
  assert.equal(before.draftMarkdownUniqueImagePathCountBeforeSanitization, 2);

  const sanitized = await sanitizeEmbeds(markdown, {
    assetPrefix: 'Video Notes/_assets',
    exists: async () => true,
  });
  assert.equal(sanitized.removed.length, 1);
  assert.equal(sanitized.markdown.includes('../../Secret'), false);

  const record = { jobId: 'job-visual-1', visualDiagnostics: before };
  const coordinator = Object.create(PipelineCoordinator.prototype);
  coordinator.stateErrors = [];
  coordinator.jobStore = {
    async get(jobId) {
      assert.equal(jobId, record.jobId);
      return record;
    },
    async patch(jobId, patch) {
      assert.equal(jobId, record.jobId);
      record.visualDiagnostics = patch.visualDiagnostics;
      return record;
    },
  };

  await coordinator.recordPostSanitizationVisualDiagnostics(record.jobId, sanitized.markdown);
  assert.equal(record.visualDiagnostics.draftMarkdownUniqueImagePathCountBeforeSanitization, 2);
  assert.equal(record.visualDiagnostics.postSanitizationDraftUniqueImagePathCount, 1);
  assert.deepEqual(
    record.visualDiagnostics.postSanitizationDraftImagePaths,
    ['Video Notes/_assets/course/sha256-aaaaaaaaaaaaaaaa.png'],
  );

  const committedNote = [
    '![[Video Notes/_assets/course/sha256-bbbbbbbbbbbbbbbb.png]]',
    sanitized.markdown,
  ].join(String.fromCharCode(10));
  await coordinator.recordCommittedNoteVisualDiagnostics(record.jobId, committedNote);
  assert.equal(record.visualDiagnostics.committedNoteUniqueImagePathCount, 2);
  assert.equal(record.visualDiagnostics.committedNoteDiagnosticStage, 'note-commit-returned-success');
});

test('diagnostic image paths redact traversal and absolute paths before sanitizer evidence is exported', () => {
  const summary = visualDiagnostics.summarizeVisualAttempt(
    { outcome: 'failed' },
    { markdown: '![[../../Private/secret.png]]\\n![[C:/Users/alice/private.png]]\\n![[safe/course/asset.png]]' },
  );
  assert.deepEqual(summary.draftMarkdownImagePathsBeforeSanitization, [
    '[REDACTED_UNSAFE_PATH]',
    '[REDACTED_UNSAFE_PATH]',
    'safe/course/asset.png',
  ]);
});

test('debug summary preserves the original visual attempt timestamp', () => {
  const summary = visualDiagnostics.summarizeVisualAttempt({ atMs: 123456, outcome: 'failed' }, null);
  assert.equal(summary.atMs, 123456);
});

test('diagnostic redaction handles secret-like errors and prototype-shaped request kinds', () => {
  assert.equal(
    visualDiagnostics.redactDiagnosticText('request failed: Bearer abcdef1234567890 and api_key=secret-value'),
    'request failed: Bearer [REDACTED] and api_key=[REDACTED]',
  );
  const summary = visualDiagnostics.summarizeVisualAttempt(
    { outcome: 'failed' },
    { visualRequests: [{ kind: '__proto__' }] },
  );
  assert.equal(Object.getPrototypeOf(summary.requestKinds), null);
  assert.equal(summary.requestKinds.__proto__, 1);
});

test('同一段接受多个候选时只保留分数最高的一张', async () => {
  const produce = [
    asset({ assetId: 'sha256-1111111111111111', path: 'Video Notes/_assets/c/sha256-1111111111111111.png', provenance: { score: 0.9 } }),
    asset({ assetId: 'sha256-2222222222222222', path: 'Video Notes/_assets/c/sha256-2222222222222222.png', provenance: { score: 0.5 } }),
  ];
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeCoordinator({ produce }),
    embedder,
    assetStore: { has: async () => true },
  });
  const result = await bridge.enrich({ courseId: 'c', jobId: 'j' }, draftWithRequest(), { courseKey: 'c' });
  const images = [...String(result.draft.markdown).matchAll(/!\[\[/g)];
  assert.equal(images.length, 1);
  assert.ok(result.draft.markdown.includes('sha256-1111111111111111.png'));
});

test('讲解类视觉需求外部来源优先，PPT 例题优先完整课堂题目', () => {
  const bridge = new VisualPipelineBridge({ embedder, visualCoordinator: fakeCoordinator() });
  assert.equal(bridge.shouldTryExternalFirst({ relatedTopic: 'NPN 晶体管符号', alt: 'NPN transistor symbol' }), true);
  assert.equal(bridge.shouldTryExternalFirst({ relatedTopic: '共射电路波形', alt: 'common emitter waveform' }), true);
  assert.equal(bridge.shouldTryExternalFirst({ relatedTopic: '例2.3.7原电路图与直流通路', alt: '例题电路' }), false);
  assert.equal(bridge.shouldTryExternalFirst({ relatedTopic: '例题三：并联电压负反馈', problemId: 'ex-3' }), false);
  assert.equal(bridge.shouldTryExternalFirst({ relatedTopic: 'PPT 上的电路题', alt: '题目' }), false);
  assert.equal(bridge.shouldTryExternalFirst({ relatedTopic: '负反馈放大电路示意', alt: 'negative feedback block diagram' }), true);
  assert.equal(deriveExternalSearchQuery({ relatedTopic: '瞬时极性法判断负反馈', purpose: '保留红色极性标注', alt: '两幅电路图' }),
    'negative feedback amplifier circuit diagram');
  assert.equal(deriveExternalSearchQuery({ searchQuery: 'negative feedback amplifier', relatedTopic: '反馈' }), 'negative feedback amplifier');
});

test('通用视觉请求先走外部图，成功时不再裁课堂帧', async () => {
  const externalAsset = asset({
    visualId: 'external:npn',
    source: 'external',
    evidenceId: null,
    atMs: null,
    path: 'Video Notes/_assets/c/ext-npn.png',
    provenance: { sourceUrl: 'https://commons.wikimedia.org/wiki/File:NPN', imageUrl: 'https://upload.wikimedia.org/npn.png' },
    license: { status: 'open', normalized: 'cc-by', note: 'CC BY' },
    alt: 'NPN transistor symbol',
  });
  const video = fakeCoordinator();
  let externalCalls = 0;
  const bridge = new VisualPipelineBridge({
    visualCoordinator: video,
    externalImages: { async resolve() { externalCalls += 1; return { ok: true, assets: [externalAsset] }; } },
    embedder,
    assetStore: { has: async () => true },
  });
  const result = await bridge.enrich(
    { courseId: 'c', jobId: 'j' },
    draftWithRequest({
      visualRequests: [{ kind: 'video_crop', relatedTopic: 'NPN 晶体管符号', alt: 'NPN transistor symbol' }],
    }),
    { courseKey: 'c' },
  );
  assert.equal(externalCalls, 1);
  assert.equal(video.calls.plan, 0, '外部图已可用时不应再裁课堂帧');
  assert.ok(result.draft.markdown.includes('ext-npn.png'));
});
