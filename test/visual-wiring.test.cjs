'use strict';

/**
 * Q4 接线测试：视觉能力接进 coordinator 之后，既有语义必须一点没变。
 *
 * 这组用例的重点不是"图片能插进去"（那在 visual-embedder 里测过了），
 * 而是**没接视觉能力时链路行为是否与原来完全一致**，
 * 以及接了之后失败路径是否仍然守住只追加与提交语义。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { PipelineCoordinator } = require('../application/pipeline-coordinator');
const { JOB_STATUS, BLOCK_REASON } = require('../contracts');
const assembler = require('../note/markdown-assembler');
const contextLib = require('../domain/course-context');
const evidenceLib = require('../ai/evidence-builder');
const parserLib = require('../ai/response-parser');
const retryLib = require('../ai/retry-policy');
const promptLib = require('../ai/prompts/follow-note');
const embedder = require('../note/visual-embedder');
const { VisualPipelineBridge } = require('../application/visual-pipeline-bridge');

/** 内存 JobStore：只为这些用例服务，行为对齐真实 store 的读写语义。 */
function memoryJobStore(initial = {}) {
  const jobs = new Map(Object.entries(initial));
  return {
    jobs,
    async get(id) { return jobs.get(id) ?? null; },
    async patch(id, patch) {
      const current = jobs.get(id);
      if (!current) throw new Error(`任务不存在：${id}`);
      const next = { ...current, ...patch };
      jobs.set(id, next);
      return next;
    },
    async transition(id, to, patch = {}) {
      const current = jobs.get(id);
      if (!current) throw new Error(`任务不存在：${id}`);
      const next = { ...current, ...patch, status: to };
      jobs.set(id, next);
      return next;
    },
    async enqueue() { throw new Error('本用例不走 enqueue'); },
    async counts() { return { total: jobs.size }; },
    async list() { return [...jobs.values()]; },
  };
}

function memoryNotes(initialText, holder) {
  return {
    async read(p) { return holder.text; },
    async commit(job, raw, text) {
      if (holder.text !== raw) throw new Error('笔记在提交前已改变');
      holder.text = text;
    },
  };
}

function baseJob(overrides = {}) {
  return {
    schemaVersion: 2,
    jobId: 'job:seg:c:0-1000',
    courseId: 'bilibili:BV1xx#p1',
    sessionId: 'session:1',
    segmentId: 'seg:bilibili:BV1xx#p1:0-1000',
    media: { provider: 'bilibili', sourceKey: 'bilibili:BV1xx#p1', videoId: 'BV1xx', pageId: 'p1', durationMs: 1000 },
    range: { startMs: 0, endMs: 1000 },
    evidence: { bundle: { segmentId: 'seg:x', range: { startMs: 0, endMs: 1000 }, subtitles: [], frames: [], transcripts: [], sourceFingerprint: 'fp' } },
    targetPath: 'Notes/a.md',
    status: JOB_STATUS.GENERATING,
    attempts: 1,
    createdAtMs: 0,
    updatedAtMs: 0,
    lastError: null,
    promptVersion: null,
    model: null,
    noteBaseDigest: null,
    ...overrides,
  };
}

function makeCoordinator({
  jobStore, notes, visualBridge = null,
  embedSanitizer = require('../note/embed-sanitizer'),
  assetStore = { has: async () => true },
}) {
  return new PipelineCoordinator({
    jobStore,
    model: { name: 'fake', generate: async () => ({ raw: '{}', finishReason: 'stop' }) },
    assembler,
    context: contextLib,
    notes,
    evidence: evidenceLib,
    parser: parserLib,
    retry: retryLib,
    prompt: promptLib,
    // 真实生产装配总会传过滤器（S6-C 起为必需依赖），这里默认也传真的，
    // 让"装配形态"与生产一致；要测缺依赖的场景单独构造。
    embedSanitizer,
    // 过滤器要证明"资产真实存在"才会放行嵌入，生产装配一定提供 assetStore。
    // 不提供时图片会被正确移除——那是过滤器的本职，不是缺陷。
    assetStore,
    assetPrefix: 'Video Notes/_assets',
    visualBridge,
  });
}

const BEFORE = '## 随堂笔记\n\n### 电场的高斯定律\n\n已有正文。\n';

test('未装配视觉桥时提交行为与原来一致（默认关闭是硬保证）', async () => {
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);
  const coordinator = makeCoordinator({ jobStore: store, notes: memoryNotes(BEFORE, holder) });

  const draft = {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '本段讲新的推导步骤。',
    evidenceRefs: [],
    // 有视觉需求但没有桥：正文应原样提交，不出现缺图标记
    visualRequests: [{ sourceEvidenceRefs: ['evidence-frame-1'], alt: '电路图' }],
  };

  const result = await coordinator.commitDraft(job, draft, { rawSnapshot: BEFORE });
  assert.equal(result.ok, true);
  assert.equal(result.status, JOB_STATUS.COMMITTED);
  assert.ok(holder.text.includes('本段讲新的推导步骤。'));
  assert.ok(holder.text.includes('已有正文。'), '历史正文必须保留');
  assert.equal(holder.text.includes('待补充图示'), false, '没接桥就不该有任何新标记');
  assert.equal(holder.text.includes('![['), false);
});

test('装配视觉桥后图片插进正文，且仍走只追加通道', async () => {
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);

  const asset = {
    visualId: 'crop:e1',
    source: 'video_crop',
    assetId: 'sha256-bbbbbbbbbbbbbbbb',
    evidenceId: 'evidence-frame-1',
    path: 'Video Notes/_assets/c/sha256-bbbbbbbbbbbbbbbb.png',
    sha256: 'b'.repeat(64),
    bytes: 1,
    kind: 'circuit',
    region: null,
    atMs: 0,
    provenance: { algorithm: 'box', version: '1' },
    license: null,
    alt: '电路图',
  };
  const fakeVisual = {
    async plan() { return { planned: [{ frameEvidenceId: 'evidence-frame-1', atMs: 0, framePath: 'f.png', candidates: [] }] }; },
    async materialize() { return { ok: true, assets: [asset] }; },
  };
  const bridge = new VisualPipelineBridge({
    visualCoordinator: fakeVisual,
    embedder,
    assetStore: { has: async () => true },
  });
  const coordinator = makeCoordinator({
    jobStore: store,
    notes: memoryNotes(BEFORE, holder),
    visualBridge: bridge,
  });

  const draft = {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '本段讲新的推导步骤。',
    evidenceRefs: [],
    visualRequests: [{ sourceEvidenceRefs: ['evidence-frame-1'], alt: '电路图' }],
  };

  const result = await coordinator.commitDraft(job, draft, { rawSnapshot: BEFORE });
  assert.equal(result.ok, true);
  assert.ok(holder.text.includes('![['), '图片应该进正文');
  assert.ok(holder.text.includes('已有正文。'), '历史正文必须原样保留');
  // 只追加：图片出现在既有正文之后
  assert.ok(holder.text.indexOf('![[') > holder.text.indexOf('已有正文。'));
});

test('视觉桥抛错时知识仍然写入（第二道防线）', async () => {
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);

  // 故意违反"永不抛错"契约的桥，验证 coordinator 的兜底
  const bridge = { enrich: async () => { throw new Error('桥自己炸了'); } };
  const coordinator = makeCoordinator({
    jobStore: store,
    notes: memoryNotes(BEFORE, holder),
    visualBridge: bridge,
  });

  const result = await coordinator.commitDraft(
    job,
    { section: { action: 'continue', sectionId: 'sec-1' }, markdown: '关键推导。', evidenceRefs: [] },
    { rawSnapshot: BEFORE },
  );
  assert.equal(result.ok, true, '视觉失败不得导致提交失败');
  assert.ok(holder.text.includes('关键推导。'), '知识必须写进去');
  assert.ok(coordinator.stateErrors.length >= 1, '必须留痕，不能静默吞掉');
});

test('视觉桥把正文改坏时，组装校验仍会拦住', async () => {
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);

  // 恶意/错误的桥：返回删掉历史正文的草稿
  const bridge = {
    enrich: async (j, draft) => ({
      draft: { ...draft, section: { action: 'start', sectionId: 'sec-2', title: '电场的高斯定律' }, markdown: '把历史抹掉。' },
    }),
  };
  const coordinator = makeCoordinator({
    jobStore: store,
    notes: memoryNotes(BEFORE, holder),
    visualBridge: bridge,
  });

  const result = await coordinator.commitDraft(
    job,
    { section: { action: 'continue', sectionId: 'sec-1' }, markdown: '新内容。', evidenceRefs: [] },
    { rawSnapshot: BEFORE },
  );
  // 标题与既有章节同名 → 被降级为 continue，正文追加而不是覆盖
  assert.equal(holder.text.includes('已有正文。'), true, '历史正文绝不能被覆盖');
  assert.equal(result.ok, true);
});

test('enrichVisuals 未装配时原样返回同一对象（零改动）', async () => {
  const store = memoryJobStore();
  const coordinator = makeCoordinator({ jobStore: store, notes: { read: async () => '', commit: async () => {} } });
  const draft = { markdown: 'x', section: { action: 'continue', sectionId: 's' }, evidenceRefs: [] };
  const out = await coordinator.enrichVisuals(baseJob(), draft);
  assert.equal(out, draft, '未经视觉桥时必须返回同一个对象，不做无谓复制');
});

/* ---------------- 引用白名单（盲评发现的越权修复） ---------------- */

const sanitizer = require('../note/embed-sanitizer');

function makeCoordinatorWithSanitizer({ jobStore, notes, assetPrefix = 'Video Notes/_assets', has = null } = {}) {
  return new PipelineCoordinator({
    jobStore,
    model: { name: 'fake', generate: async () => ({ raw: '{}', finishReason: 'stop' }) },
    assembler,
    context: contextLib,
    notes,
    evidence: evidenceLib,
    parser: parserLib,
    retry: retryLib,
    prompt: promptLib,
    embedSanitizer: sanitizer,
    assetPrefix,
    assetStore: { has: has || (async (p) => /sha256-/.test(p)) },
  });
}

test('模型正文里的越界引用在提交时被移除（真实越权，盲评实测）', async () => {
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);
  const coordinator = makeCoordinatorWithSanitizer({ jobStore: store, notes: memoryNotes(BEFORE, holder) });

  const draft = {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '推导。\n\n![[../../Secret/凭据笔记]]\n\n![[https://evil.com/x.png]]',
    evidenceRefs: [],
  };
  const result = await coordinator.commitDraft(job, draft, { rawSnapshot: BEFORE });

  assert.equal(result.ok, true, '过滤不该让提交失败');
  assert.equal(holder.text.includes('Secret'), false, '越界引用绝不能进成品');
  assert.equal(holder.text.includes('evil.com'), false, '网络图片绝不能进成品');
  assert.ok(holder.text.includes('推导。'), '正文其余内容必须保留');
  assert.ok(coordinator.embedViolations.length >= 2, '越权尝试必须留痕');
});

test('合法资产引用被保留，不被误杀', async () => {
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);
  const coordinator = makeCoordinatorWithSanitizer({ jobStore: store, notes: memoryNotes(BEFORE, holder) });

  const good = 'Video Notes/_assets/c/sha256-0123456789abcdef.png';
  const draft = {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: `电路如下：\n\n![[${good}]]\n\n继续。`,
    evidenceRefs: [],
  };
  await coordinator.commitDraft(job, draft, { rawSnapshot: BEFORE });

  assert.ok(holder.text.includes(good), '合法资产必须保留');
  assert.equal(holder.text.includes('待补充图示'), false);
});

test('指向不存在资产的引用被移除（不留坏链接）', async () => {
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);
  // 所有资产都"不存在"
  const coordinator = makeCoordinatorWithSanitizer({
    jobStore: store, notes: memoryNotes(BEFORE, holder), has: async () => false,
  });

  const draft = {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '![[Video Notes/_assets/c/sha256-deadbeefdeadbeef.png]]',
    evidenceRefs: [],
  };
  await coordinator.commitDraft(job, draft, { rawSnapshot: BEFORE });
  assert.equal(holder.text.includes('deadbeef'), false);
  assert.ok(coordinator.embedViolations.some((v) => /资产不存在/.test(v.reason)));
});

test('未装配 sanitizer 时构造直接拒绝，而不是静默放行嵌入（S6-C）', () => {
  // 上一版这里返回原草稿：缺过滤器 == 嵌入完全不校验，而且是静默的。
  // 安全闸门不允许"依赖缺失时默认放行"，所以现在装配阶段就抛。
  assert.throws(
    () => makeCoordinator({
      jobStore: memoryJobStore(),
      notes: memoryNotes(BEFORE, { text: BEFORE }),
      embedSanitizer: null,
    }),
    /缺少依赖：embedSanitizer/,
  );
});

test('只给 sanitizeEmbeds、没有 stripEmbeds 也拒绝装配（兜底能力不可选）', () => {
  // 缺 stripEmbeds 时"过滤器抛错"只剩两个坏结局：放行原文，或丢弃正文。
  // 两个都不能选，所以在装配阶段就按缺依赖处理。
  const store = memoryJobStore();
  assert.throws(
    () => new PipelineCoordinator({
      jobStore: store,
      model: { name: 'fake', generate: async () => ({ raw: '{}', finishReason: 'stop' }) },
      assembler, context: contextLib, notes: memoryNotes(BEFORE, { text: BEFORE }),
      evidence: evidenceLib, parser: parserLib, retry: retryLib, prompt: promptLib,
      embedSanitizer: { sanitizeEmbeds: async (md) => ({ markdown: md, removed: [] }) },
    }),
    /缺少依赖：embedSanitizer\.stripEmbeds/,
  );
});

test('诊断信息必须有出口，不能只写不读', async () => {
  // 第二轮盲评指出：8 处 stateErrors.push 无一处被读取，等于静默吞错。
  // 现在分成两个出口：snapshot 给计数（轻量、推给 UI），diagnostics 给内容（排障用）。
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);
  const coordinator = makeCoordinatorWithSanitizer({ jobStore: store, notes: memoryNotes(BEFORE, holder) });

  await coordinator.commitDraft(job, {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '正文。\n\n![[../../Secret/x]]',
    evidenceRefs: [],
  }, { rawSnapshot: BEFORE });

  const snap = await coordinator.snapshot();
  assert.equal(typeof snap.pipeline.embedViolationCount, 'number');
  assert.ok(snap.pipeline.embedViolationCount >= 1, '快照里必须能看到越权次数');
  // 快照不该塞完整错误内容（会拖重每次状态推送）
  assert.equal(snap.pipeline.embedViolations, undefined);

  const diag = coordinator.diagnostics();
  assert.ok(diag.embedViolations.length >= 1, '诊断出口要能看到被移除的引用');
  assert.match(diag.embedViolations[0].reason, /路径穿越|不在资产目录/);
});

test('诊断只给数量与摘要，不返回完整 Error 对象', async () => {
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);
  const broken = { sanitizeEmbeds: async () => { throw new Error('过滤器坏了'); } };
  // 缺 stripEmbeds 时装配就被拒绝，所以这里给一个**调用时才崩**的完整形态：
  // 装配校验必须只看结构完整，不能因为实现坏了就拒绝启动。
  const brokenWithStrip = {
    sanitizeEmbeds: broken.sanitizeEmbeds,
    stripEmbeds: require('../note/embed-sanitizer').stripEmbeds,
  };
  const coordinator = new PipelineCoordinator({
    jobStore: store,
    model: { name: 'fake', generate: async () => ({ raw: '{}', finishReason: 'stop' }) },
    assembler, context: contextLib, notes: memoryNotes(BEFORE, holder),
    evidence: evidenceLib, parser: parserLib, retry: retryLib, prompt: promptLib,
    embedSanitizer: brokenWithStrip,
    assetStore: { has: async () => true },
    assetPrefix: 'Video Notes/_assets',
  });

  await coordinator.commitDraft(job, {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '正文。\n\n![[Video Notes/_assets/c/sha256-0123456789abcdef.png]]',
    evidenceRefs: [],
  }, { rawSnapshot: BEFORE });

  const diag = coordinator.diagnostics({ limit: 5 });
  assert.ok(diag.stateErrorCount >= 1, '过滤器故障必须留痕');
  assert.equal(typeof diag.stateErrors[0].message, 'string');
  // 只给摘要字段，不暴露整个 error 对象
  assert.equal(diag.stateErrors[0].stack, undefined);
});

test('sanitizer 自身抛错时保留原文，不丢知识', async () => {
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);
  const broken = { sanitizeEmbeds: async () => { throw new Error('过滤器坏了'); } };
  const brokenWithStrip = {
    sanitizeEmbeds: broken.sanitizeEmbeds,
    stripEmbeds: require('../note/embed-sanitizer').stripEmbeds,
  };
  const coordinator = new PipelineCoordinator({
    jobStore: store,
    model: { name: 'fake', generate: async () => ({ raw: '{}', finishReason: 'stop' }) },
    assembler, context: contextLib, notes: memoryNotes(BEFORE, holder),
    evidence: evidenceLib, parser: parserLib, retry: retryLib, prompt: promptLib,
    embedSanitizer: brokenWithStrip,
    // 必须给 assetStore：没有它时 sanitizeDraftEmbeds 会因为无法证明存在性而走不进过滤，
    // 测不到"抛错留痕"这条路径。
    assetStore: { has: async () => true },
    assetPrefix: 'Video Notes/_assets',
  });

  // 正文里必须真的含图片语法，否则 sanitizeDraftEmbeds 会提前返回、测不到异常路径
  const draft = {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '重要推导。\n\n![[Video Notes/_assets/c/sha256-0123456789abcdef.png]]',
    evidenceRefs: [],
  };
  const result = await coordinator.commitDraft(job, draft, { rawSnapshot: BEFORE });
  assert.equal(result.ok, true);
  assert.ok(holder.text.includes('重要推导。'), '过滤器故障不得导致丢内容');
  assert.ok(coordinator.stateErrors.length >= 1, '必须留痕');
});

/* ---------------- 调用链级：只看 HTML 的草稿也必须过过滤器（P1-1） ---------------- */

test('只含 HTML 图片、不含 Markdown 图片语法的草稿仍必须被过滤', async () => {
  // 上一版调用方按 `markdown.includes('![')` 决定是否过滤，
  // 于是这份草稿整段跳过过滤器，`<img src="../../Secret/x.png">` 会进成品。
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);
  const coordinator = makeCoordinatorWithSanitizer({ jobStore: store, notes: memoryNotes(BEFORE, holder) });

  const draft = {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '推导如下。\n\n<img src="../../Secret/凭据.png">\n\n继续。',
    evidenceRefs: [],
  };
  const result = await coordinator.commitDraft(job, draft, { rawSnapshot: BEFORE });

  assert.equal(result.ok, true);
  assert.equal(holder.text.includes('Secret'), false, 'HTML 越界图片绝不能进成品');
  assert.equal(/<img/i.test(holder.text), false, 'HTML 嵌入标签必须被清除');
  assert.ok(holder.text.includes('推导如下。'), '正文其余内容必须保留');
  assert.ok(coordinator.embedViolations.length >= 1, '越权尝试必须留痕');
});

test('只含 iframe 的草稿也走同一条过滤链', async () => {
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);
  const coordinator = makeCoordinatorWithSanitizer({ jobStore: store, notes: memoryNotes(BEFORE, holder) });

  const draft = {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '外链嵌入：\n\n<iframe src="https://evil.example/x"></iframe>\n\n正文结束。',
    evidenceRefs: [],
  };
  await coordinator.commitDraft(job, draft, { rawSnapshot: BEFORE });

  assert.equal(holder.text.includes('evil.example'), false, 'iframe 绝不能进成品');
  assert.equal(/<\/iframe/i.test(holder.text), false, '不得留下闭合残渣');
  assert.ok(holder.text.includes('正文结束。'));
});

test('过滤器故障时正文保留、嵌入剥离（不再原样放行）', async () => {
  // 原样放行等于把未经校验的越界引用写进用户笔记；
  // 整段丢弃会让知识不可逆消失。所以退到"留正文、剥嵌入"这一档。
  const holder = { text: BEFORE };
  const store = memoryJobStore();
  const job = baseJob();
  store.jobs.set(job.jobId, job);
  const sanitizerLib = require('../note/embed-sanitizer');
  const broken = {
    hasEmbedSyntax: sanitizerLib.hasEmbedSyntax,
    stripEmbeds: sanitizerLib.stripEmbeds,
    sanitizeEmbeds: async () => { throw new Error('过滤器坏了'); },
  };
  const coordinator = new PipelineCoordinator({
    jobStore: store,
    model: { name: 'fake', generate: async () => ({ raw: '{}', finishReason: 'stop' }) },
    assembler, context: contextLib, notes: memoryNotes(BEFORE, holder),
    evidence: evidenceLib, parser: parserLib, retry: retryLib, prompt: promptLib,
    embedSanitizer: broken,
    assetStore: { has: async () => true },
    assetPrefix: 'Video Notes/_assets',
  });

  const draft = {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '关键推导保留。\n\n![[../../Secret/凭据笔记]]\n\n<img src="../../Secret/x.png">',
    evidenceRefs: [],
  };
  const result = await coordinator.commitDraft(job, draft, { rawSnapshot: BEFORE });

  assert.equal(result.ok, true);
  assert.ok(holder.text.includes('关键推导保留。'), '知识必须写进去');
  assert.equal(holder.text.includes('Secret'), false, '故障路径上越界引用也不得放行');
  assert.ok(coordinator.stateErrors.length >= 1, '过滤器故障必须留痕');
  assert.ok(coordinator.embedViolations.length >= 1, '兜底剥离的每一条都要留痕');
});
