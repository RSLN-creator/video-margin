'use strict';

/**
 * 图片嵌入的测试。
 *
 * 这些用例守的是"图不会被写坏"：不存在的文件不许引用、模型给的字符串不许当路径、
 * 同图不许重复插入、插入不许碰既有行。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  toEmbed,
  isRenderableImage,
  resolveRequests,
  insertImages,
  pendingVisualNote,
  existingAssetIdsIn,
  embedVisuals,
  externalCaptionBlock,
} = require('../note/visual-embedder');

const { validateAssembly, mergeIntoNote } = require('../note/markdown-assembler');

function asset(overrides = {}) {
  return {
    visualId: 'v1',
    source: 'video_crop',
    assetId: 'sha256-aaaaaaaaaaaaaaaa',
    evidenceId: 'evidence-frame-120000',
    path: 'Video Notes/_assets/BV1xx/sha256-aaaaaaaaaaaaaaaa.png',
    sha256: 'a'.repeat(64),
    bytes: 100,
    kind: 'circuit',
    region: null,
    atMs: 120000,
    provenance: { algorithm: 'box', version: '1' },
    license: null,
    alt: '反相比例运算电路',
    ...overrides,
  };
}

/* ---------------- 引用格式 ---------------- */

test('embed 使用 Obsidian wiki 链接，而不是相对路径 Markdown', () => {
  assert.equal(toEmbed('Video Notes/_assets/a/b.png'), '![[Video Notes/_assets/a/b.png]]');
  // 反斜杠必须归一，Windows 路径直接拼会断
  assert.equal(toEmbed('Video Notes\\_assets\\a\\b.png'), '![[Video Notes/_assets/a/b.png]]');
  // 前导斜杠必须去掉，否则 Obsidian 解析成根路径
  assert.equal(toEmbed('/Video Notes/a.png'), '![[Video Notes/a.png]]');
  assert.equal(toEmbed(''), '');
});

test('只接受 Obsidian 能渲染的图片类型', () => {
  assert.equal(isRenderableImage('a/b.png'), true);
  assert.equal(isRenderableImage('a/b.JPG'), true);
  assert.equal(isRenderableImage('a/b.webp'), true);
  assert.equal(isRenderableImage('a/b.svg'), false, 'SVG 可携带脚本，不接受');
  assert.equal(isRenderableImage('a/b.pdf'), false);
});

/* ---------------- 需求匹配 ---------------- */

test('证据 ID 精确命中优先于主题词匹配', () => {
  const exact = asset({ visualId: 'exact', evidenceId: 'evidence-frame-120000', alt: '不相关的说明' });
  const byTopic = asset({ visualId: 'topic', evidenceId: 'evidence-frame-999999', alt: '反相比例运算电路' });
  const { matched } = resolveRequests(
    [{ kind: 'video_crop', sourceEvidenceRefs: ['evidence-frame-120000'], relatedTopic: '反相比例运算电路' }],
    [byTopic, exact],
  );
  assert.equal(matched.length, 1);
  assert.equal(matched[0].asset.visualId, 'exact');
});

test('同一资产不会被两条需求重复占用', () => {
  const one = asset({ visualId: 'only' });
  const { matched, unmatched } = resolveRequests(
    [
      { sourceEvidenceRefs: ['evidence-frame-120000'] },
      { sourceEvidenceRefs: ['evidence-frame-120000'] },
    ],
    [one],
  );
  assert.equal(matched.length, 1);
  assert.equal(unmatched.length, 1);
  assert.match(unmatched[0].reason, /没有与证据/);
});

test('一题一图：两条请求匹配两张不同资产并都插入正文', async () => {
  const first = asset({
    visualId: 'problem-1', evidenceId: 'evidence-frame-120000',
    assetId: 'sha256-aaaaaaaaaaaaaaaa', path: 'Video Notes/_assets/BV1xx/a.png', alt: '例题1电路',
  });
  const second = asset({
    visualId: 'problem-2', evidenceId: 'evidence-frame-240000',
    assetId: 'sha256-bbbbbbbbbbbbbbbb', path: 'Video Notes/_assets/BV1xx/b.png', alt: '例题2波形',
  });
  const draft = {
    markdown: '例题1的电路如下。\n\n例题2的波形如下。',
    visualRequests: [
      { kind: 'video_crop', problemId: 'ex-1', relatedTopic: '例题1', sourceEvidenceRefs: ['evidence-frame-120000'] },
      { kind: 'video_crop', problemId: 'ex-2', relatedTopic: '例题2', sourceEvidenceRefs: ['evidence-frame-240000'] },
    ],
  };
  const result = await embedVisuals(draft, [first, second], { exists: async () => true });
  assert.equal(result.inserted.length, 2, '两道题各一张图');
  assert.equal((result.draft.markdown.match(/!\[\[/g) || []).length, 2);
  const md = result.draft.markdown;
  assert.ok(md.includes('a.png'));
  assert.ok(md.includes('b.png'));
  assert.ok(md.indexOf('a.png') < md.indexOf('例题2的波形'),
    '第一题的图必须在第二题文本之前，不能全堆段尾');
  assert.ok(md.indexOf('b.png') > md.indexOf('例题2的波形'),
    '第二题的图必须跟在第二题段落之后');
});

test('没有精确证据 ID 时，sourceInterval 按时间窗匹配最近资产', () => {
  const early = asset({ visualId: 'early', evidenceId: 'evidence-frame-120000', atMs: 120000, path: 'a.png' });
  const late = asset({ visualId: 'late', evidenceId: 'evidence-frame-240000', atMs: 240000, path: 'b.png' });
  const { matched } = resolveRequests([
    { problemId: 'ex-1', sourceInterval: { startMs: 115000, endMs: 125000 } },
    { problemId: 'ex-2', sourceInterval: { startMs: 235000, endMs: 245000 } },
  ], [early, late]);
  assert.deepEqual(matched.map((item) => item.asset.visualId), ['early', 'late']);
});

test('sourceInterval 内没有资产时给出时间窗原因，不静默错配', () => {
  const { matched, unmatched } = resolveRequests(
    [{ sourceInterval: { startMs: 500000, endMs: 510000 } }],
    [asset({ atMs: 120000 })],
  );
  assert.equal(matched.length, 0);
  assert.match(unmatched[0].reason, /时间窗/);
});

test('sourceInterval 是硬约束：窗外同主题素材也不能顶替', () => {
  const outside = asset({ visualId: 'outside', atMs: 120000, alt: '静电场边界条件', relatedTopic: '静电场边界条件' });
  const { matched, unmatched } = resolveRequests(
    [{
      kind: 'video_crop',
      sourceInterval: { startMs: 0, endMs: 1000 },
      relatedTopic: '静电场边界条件',
      alt: '静电场边界条件',
    }],
    [outside],
  );
  assert.equal(matched.length, 0, '窗外素材主题再像也不能越窗匹配');
  assert.equal(unmatched.length, 1);
  assert.match(unmatched[0].reason, /时间窗/);
});

test('external 请求不能被 video_crop 资产顶替', () => {
  const videoAsset = asset({ visualId: 'video', source: 'video_crop', alt: '课堂电路图' });
  const { matched, unmatched } = resolveRequests(
    [{ kind: 'external', relatedTopic: '课堂电路图', alt: '课堂电路图' }],
    [videoAsset],
  );
  assert.equal(matched.length, 0, '来源不同不能互相顶替');
  assert.equal(unmatched.length, 1);
});

test('解析不到的需求给出可读原因，而不是静默丢弃', () => {
  const { matched, unmatched } = resolveRequests(
    [{ sourceEvidenceRefs: ['evidence-frame-1'], alt: '电路图' }],
    [],
  );
  assert.equal(matched.length, 0);
  assert.equal(unmatched.length, 1);
  assert.ok(unmatched[0].reason.length > 0);
});

/* ---------------- 插入与安全 ---------------- */

test('图片不在磁盘上时拒绝引用，改为报告跳过', async () => {
  const result = await insertImages(
    { markdown: '正文段落。', matched: [{ asset: asset(), request: { alt: '电路图' } }] },
    { exists: async () => false },
  );
  assert.equal(result.inserted.length, 0);
  assert.ok(result.markdown.includes('正文段落。'), '正文不得被破坏');
  assert.ok(!result.markdown.includes('![['), '绝不能留下指向不存在文件的链接');
  assert.match(result.skipped[0].reason, /不在磁盘上/);
});

test('资产存在时插入 embed 与图注，图注紧跟图片', async () => {
  const result = await insertImages(
    { markdown: '由于运放工作在线性区，可以应用虚短。', matched: [{ asset: asset(), request: { alt: '反相比例运算电路' } }] },
    { exists: async () => true },
  );
  assert.equal(result.inserted.length, 1);
  assert.ok(result.markdown.includes('![[Video Notes/_assets/BV1xx/sha256-aaaaaaaaaaaaaaaa.png]]'));
  assert.ok(result.markdown.includes('*反相比例运算电路*'), '图注必须存在');
  // 图片应在正文之后，不能跑到前面
  assert.ok(result.markdown.indexOf('![[') > result.markdown.indexOf('由于运放'));
});

test('同一 assetId 不重复插入（幂等）', async () => {
  const existing = '已有内容\n\n![[Video Notes/_assets/BV1xx/sha256-aaaaaaaaaaaaaaaa.png]]';
  const result = await insertImages(
    { markdown: existing, matched: [{ asset: asset(), request: { alt: 'x' } }] },
    { exists: async () => true },
  );
  assert.equal(result.inserted.length, 0);
  assert.match(result.skipped[0].reason, /已在本段插入过/);
  // 正文里的引用数量不变
  assert.equal((result.markdown.match(/!\[\[/g) || []).length, 1);
});

test('不可渲染的类型即使存在也不引用', async () => {
  const svg = asset({ path: 'Video Notes/_assets/a.svg' });
  const result = await insertImages(
    { markdown: '正文。', matched: [{ asset: svg, request: {} }] },
    { exists: async () => true },
  );
  assert.equal(result.inserted.length, 0);
  assert.match(result.skipped[0].reason, /不是可渲染的图片类型/);
});

test('存在性检查抛错时按不存在处理，不中断整段', async () => {
  const result = await insertImages(
    { markdown: '正文。', matched: [{ asset: asset(), request: {} }] },
    { exists: async () => { throw new Error('vault 挂了'); } },
  );
  assert.equal(result.inserted.length, 0);
  assert.ok(!result.markdown.includes('![['));
});

test('没有需求时原样返回，不产生空行噪音', async () => {
  const result = await insertImages({ markdown: '正文。', matched: [] });
  assert.equal(result.markdown, '正文。');
  assert.equal(result.inserted.length, 0);
});

/* ---------------- 缺图标记 ---------------- */

test('缺图必须在正文里标出来，不能让读者以为漏看', () => {
  const note = pendingVisualNote([
    { request: { alt: '电磁波极化示意图' }, reason: '本段没有对应已落盘图片' },
  ]);
  assert.ok(note.includes('待补充图示'));
  assert.ok(note.includes('电磁波极化示意图'));
  assert.ok(note.includes('本段没有对应已落盘图片'));
  assert.equal(pendingVisualNote([]), '');
});

/* ---------------- 跨段落去重 ---------------- */

test('能从既有正文反推 assetId，用于跨段去重', () => {
  const md = 'a\n\n![[Video Notes/_assets/x/sha256-0123456789abcdef.png]]\n\nb\n\n![[other/photo.png]]';
  const ids = existingAssetIdsIn(md);
  assert.deepEqual(ids, ['sha256-0123456789abcdef']);
});

/* ---------------- 与只追加通道的兼容 ---------------- */

test('图片插入后的正文仍能通过组装校验，不破坏既有行', async () => {
  const before = '## 随堂笔记\n\n### 第一节\n\n原有内容。\n';
  const block = await insertImages(
    { markdown: '新增段落讲新知识。', matched: [{ asset: asset(), request: { alt: '电路图' } }] },
    { exists: async () => true },
  );
  const after = mergeIntoNote(before, { text: `${block.markdown}\n` });
  const check = validateAssembly(before, after);
  assert.equal(check.ok, true, `图片插入后组装必须合法：${check.reason}`);
  assert.ok(after.includes('原有内容。'), '历史正文必须原样保留');
  assert.ok(after.includes('![['), '图片必须真的进去了');
});

test('embedVisuals 只吃 video_crop 来源，不把外部图片混进来', async () => {
  const external = asset({ visualId: 'ext', source: 'external', evidenceId: null });
  const result = await embedVisuals(
    { markdown: '正文。', visualRequests: [{ sourceEvidenceRefs: ['evidence-frame-120000'] }] },
    [external],
    { exists: async () => true },
  );
  assert.equal(result.inserted.length, 0);
  assert.equal(result.unmatched.length, 1);
  // 外部图片混进来会让"这张图哪来的"变成不可判定
  assert.ok(result.draft.markdown.includes('待补充图示'), '缺图要标出来');
});

test('embedVisuals 不动 section / evidenceRefs / contextDelta', async () => {
  const draft = {
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '正文。',
    evidenceRefs: ['evidence-frame-120000'],
    contextDelta: { concepts: [{ name: 'x' }] },
    visualRequests: [{ sourceEvidenceRefs: ['evidence-frame-120000'] }],
  };
  const result = await embedVisuals(draft, [asset()], { exists: async () => true });
  assert.deepEqual(result.draft.section, draft.section);
  assert.deepEqual(result.draft.evidenceRefs, draft.evidenceRefs);
  assert.deepEqual(result.draft.contextDelta, draft.contextDelta);
  assert.ok(result.draft.markdown.includes('![['));
});

test('没有视觉需求时正文一字不改', async () => {
  const draft = { section: { action: 'continue', sectionId: 's' }, markdown: '正文原文。', evidenceRefs: [] };
  const result = await embedVisuals(draft, [asset()], { exists: async () => true });
  assert.equal(result.draft.markdown, '正文原文。');
  assert.equal(result.inserted.length, 0);
  assert.equal(result.pendingNote, '');
});

/* ---------------- 外部图片进正文（Q3 链路闭合） ---------------- */

function externalAsset(overrides = {}) {
  return {
    visualId: 'ext:abcdef0123456789',
    source: 'external',
    assetId: 'sha256-cccccccccccccccc',
    path: 'Video Notes/_assets/BV1xx/sha256-cccccccccccccccc.png',
    sha256: 'c'.repeat(64),
    bytes: 1024,
    kind: 'circuit',
    evidenceId: null,
    atMs: null,
    alt: 'PN 结示意图',
    provenance: {
      pageUrl: 'https://example.org/pn-junction',
      imageUrl: 'https://cdn.example.org/pn.png',
      author: '张三',
      provider: 'deepseek-text-search',
    },
    license: {
      status: 'open',
      normalized: 'cc-by',
      licenseVersion: '4.0',
      licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
      conditions: {
        allowCommercial: true, allowModify: true, requiresAttribution: true, shareAlike: false,
      },
    },
    ...overrides,
  };
}

test('外部图片能进正文（上一版只收 VIDEO_CROP，搜到也用不上）', async () => {
  const draft = {
    section: { action: 'continue', sectionId: 's' },
    markdown: 'PN 结加正向电压时导通。',
    evidenceRefs: [],
    visualRequests: [{ relatedTopic: 'PN 结示意图', alt: 'PN 结示意图' }],
  };
  const result = await embedVisuals(draft, [externalAsset()], { exists: async () => true });

  assert.ok(result.draft.markdown.includes('![['), '外部图片必须写进正文');
  assert.equal(result.inserted.length, 1);
  assert.equal(result.inserted[0].path, 'Video Notes/_assets/BV1xx/sha256-cccccccccccccccc.png');
});

test('外部图片的图注带来源页、作者与许可（否则无法核实也无法署名）', async () => {
  const draft = {
    section: { action: 'continue', sectionId: 's' },
    markdown: '正文。',
    evidenceRefs: [],
    visualRequests: [{ relatedTopic: 'PN 结示意图', alt: 'PN 结示意图' }],
  };
  const result = await embedVisuals(draft, [externalAsset()], { exists: async () => true });
  const md = result.draft.markdown;

  assert.match(md, /来源：https:\/\/example\.org\/pn-junction/, '必须带来源页');
  assert.match(md, /作者：张三/, '必须带作者');
  assert.match(md, /cc-by/, '必须带许可标识');
  assert.match(md, /需署名/, '结构化条件里的义务必须写出来');
});

test('许可未知时正文里留"许可待核实"标记', async () => {
  const assetUnknown = externalAsset({
    license: {
      status: 'unknown',
      normalized: 'unknown',
      conditions: { allowCommercial: false, allowModify: false, requiresAttribution: true, shareAlike: false },
    },
  });
  const draft = {
    section: { action: 'continue', sectionId: 's' },
    markdown: '正文。',
    evidenceRefs: [],
    visualRequests: [{ relatedTopic: 'PN 结示意图' }],
  };
  const result = await embedVisuals(draft, [assetUnknown], { exists: async () => true });
  assert.match(result.draft.markdown, /许可待核实/);
});

test('禁止演绎的许可会写进图注（裁剪加标注就是改编）', () => {
  const caption = externalCaptionBlock(externalAsset({
    license: {
      status: 'permissive',
      normalized: 'cc-by-nd',
      licenseVersion: '4.0',
      conditions: { allowCommercial: true, allowModify: false, requiresAttribution: true, shareAlike: false },
    },
  }), '示意图');
  assert.match(caption, /禁止演绎/);
});

test('相同方式共享的许可会写进图注（会传染整篇笔记）', () => {
  const caption = externalCaptionBlock(externalAsset({
    license: {
      status: 'open',
      normalized: 'cc-by-sa',
      conditions: { allowCommercial: true, allowModify: true, requiresAttribution: true, shareAlike: true },
    },
  }), '示意图');
  assert.match(caption, /沿用同一许可/);
});

test('截图来源不受外部图注影响（两种来源各自保留溯源方式）', async () => {
  const draft = {
    section: { action: 'continue', sectionId: 's' },
    markdown: '正文。',
    evidenceRefs: [],
    visualRequests: [{ sourceEvidenceRefs: ['evidence-frame-120000'], alt: '板书' }],
  };
  const result = await embedVisuals(draft, [asset()], { exists: async () => true });
  const md = result.draft.markdown;
  assert.ok(md.includes('![['));
  assert.match(md, /\*板书\*/, '截图仍用斜体单行图注');
  assert.equal(/来源：https/.test(md), false, '截图不该出现外部来源行');
});

test('插入图片时保留可信来源证据、时间与知识主题元数据', async () => {
  const result = await insertImages(
    {
      markdown: '极化强度描述介质的极化状态。',
      matched: [{
        asset: asset({ atMs: 671000, kind: 'circuit' }),
        request: {
          alt: '电路示意图',
          relatedTopic: '极化强度',
          sourceEvidenceRefs: ['subtitle-1', 'frame-1'],
        },
      }],
    },
    { exists: async () => true },
  );
  assert.equal(result.inserted.length, 1);
  assert.equal(result.inserted[0].evidenceId, 'evidence-frame-120000');
  assert.equal(result.inserted[0].atMs, 671000);
  assert.deepEqual(result.inserted[0].sourceEvidenceRefs, ['subtitle-1', 'frame-1']);
  assert.equal(result.inserted[0].relatedTopic, '极化强度');
});
