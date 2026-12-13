'use strict';

/**
 * Tests for image embedding.
 *
 * These tests ensure images are not corrupted during embedding: never reference a missing file, never treat model-provided strings as file paths,
 * never insert the same image twice, and never modify existing lines during insertion.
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

/* ---------------- Reference formats ---------------- */

test('embed 使用 Obsidian wiki 链接，而不是相对路径 Markdown', () => {
  assert.equal(toEmbed('Video Notes/_assets/a/b.png'), '![[Video Notes/_assets/a/b.png]]');
  // Normalize backslashes; concatenating Windows paths directly would break the reference.
  assert.equal(toEmbed('Video Notes\\_assets\\a\\b.png'), '![[Video Notes/_assets/a/b.png]]');
  // Remove leading slashes; otherwise Obsidian interprets the path as rooted.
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

/* ---------------- Request matching ---------------- */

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

test('解析不到的需求给出可读原因，而不是静默丢弃', () => {
  const { matched, unmatched } = resolveRequests(
    [{ sourceEvidenceRefs: ['evidence-frame-1'], alt: '电路图' }],
    [],
  );
  assert.equal(matched.length, 0);
  assert.equal(unmatched.length, 1);
  assert.ok(unmatched[0].reason.length > 0);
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

/* ---------------- Insertion and safety ---------------- */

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

test('图片紧邻相关知识段落，长 alt 不重复成为可见图注', async () => {
  const markdown = [
    'KCL 节点电流关系由电荷守恒得到。',
    '',
    'KVL 讨论闭合回路上的电压代数和。',
  ].join('\n');
  const result = await insertImages(
    { markdown, matched: [{ asset: asset(), request: { alt: '一张包含全部电阻、电流箭头、节点位置和公式的完整课堂电路图', relatedTopic: 'KCL 节点电流关系' } }] },
    { exists: async () => true },
  );
  assert.equal(result.inserted.length, 1);
  assert.ok(result.markdown.includes('![[Video Notes/_assets/BV1xx/sha256-aaaaaaaaaaaaaaaa.png]]'));
  assert.equal(result.markdown.includes('完整课堂电路图'), false, 'alt 不应作为长篇可见图注重复图片信息');
  const imageAt = result.markdown.indexOf('![[');
  assert.ok(imageAt > result.markdown.indexOf('KCL 节点电流关系'));
  assert.ok(imageAt < result.markdown.indexOf('KVL 讨论'), '图片应插入 KCL 段落与下一知识段落之间');
  assert.equal(result.inserted[0].alt.includes('完整课堂电路图'), true, 'alt 仍保存在结构化元数据');
});

test('整帧回退状态保留在资产元数据，不作为学习正文图注', async () => {
  const result = await insertImages(
    {
      markdown: '这里需要查看课堂板书。',
      matched: [{
        asset: asset({ provenance: { algorithm: 'box', version: '1', fallback: 'full-frame' } }),
        request: { relatedTopic: '课堂板书' },
      }],
    },
    { exists: async () => true },
  );
  assert.equal(result.markdown.includes('整帧回退'), false);
  assert.equal(result.markdown.includes('未能确认可靠的精准裁切区域'), false);
  assert.equal(result.inserted[0].fallback, 'full-frame');
});

test('没有相关知识定位时只插入图片，不生成空图注或内部状态', async () => {
  const result = await insertImages(
    {
      markdown: '查看老师板书。',
      matched: [{
        asset: asset({ alt: '', provenance: { algorithm: 'box', version: '1', fallback: 'full-frame' } }),
        request: {},
      }],
    },
    { exists: async () => true },
  );
  assert.ok(result.markdown.includes('![['));
  assert.equal(result.markdown.includes('整帧回退'), false);
  assert.equal(result.markdown.includes('未能确认可靠的精准裁切区域'), false);
});

test('同一 assetId 不重复插入（幂等）', async () => {
  const existing = '已有内容\n\n![[Video Notes/_assets/BV1xx/sha256-aaaaaaaaaaaaaaaa.png]]';
  const result = await insertImages(
    { markdown: existing, matched: [{ asset: asset(), request: { alt: 'x' } }] },
    { exists: async () => true },
  );
  assert.equal(result.inserted.length, 0);
  assert.match(result.skipped[0].reason, /已在本段插入过/);
  // The number of references in the body must remain unchanged.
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

/* ---------------- Missing-image markers ---------------- */

test('缺图必须在正文里标出来，不能让读者以为漏看', () => {
  const note = pendingVisualNote([
    { request: { alt: '电磁波极化示意图' }, reason: '本段没有对应已落盘图片' },
  ]);
  assert.ok(note.includes('待补充图示'));
  assert.ok(note.includes('电磁波极化示意图'));
  assert.ok(note.includes('本段没有对应已落盘图片'));
  assert.equal(pendingVisualNote([]), '');
});

/* ---------------- Cross-paragraph deduplication ---------------- */

test('能从既有正文反推 assetId，用于跨段去重', () => {
  const md = 'a\n\n![[Video Notes/_assets/x/sha256-0123456789abcdef.png]]\n\nb\n\n![[other/photo.png]]';
  const ids = existingAssetIdsIn(md);
  assert.deepEqual(ids, ['sha256-0123456789abcdef']);
});

/* ---------------- Compatibility with append-only mode ---------------- */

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
  // Mixing in external images would make the origin of an image impossible to determine.
  assert.ok(result.draft.markdown.includes('待补充图示'), '缺图要标出来');
});

test('同一视觉主题的两张互补图在同一锚点紧邻组合', async () => {
  const second = asset({
    visualId: 'v2',
    assetId: 'sha256-bbbbbbbbbbbbbbbb',
    path: 'Video Notes/_assets/BV1xx/sha256-bbbbbbbbbbbbbbbb.png',
    evidenceId: 'evidence-frame-150000',
  });
  const result = await insertImages(
    {
      markdown: '反相比例电路中，输入电压通过电阻接入反相端。',
      matched: [
        { asset: asset(), request: { relatedTopic: '反相比例电路' } },
        { asset: second, request: { relatedTopic: '反相比例电路' } },
      ],
    },
    { exists: async () => true },
  );
  assert.equal(result.inserted.length, 2);
  const paragraph = result.markdown.split(/\n\s*\n/).find((part) => part.includes('![[Video Notes/_assets/BV1xx/sha256-aaaaaaaaaaaaaaaa.png]]'));
  assert.ok(paragraph);
  assert.ok(paragraph.includes('![[Video Notes/_assets/BV1xx/sha256-bbbbbbbbbbbbbbbb.png]]'));
});

test('整篇现有笔记已包含该资产时静默复用，不追加重复图或缺图提示', async () => {
  const existingMarkdown = '## 已有知识点\n\n![[Video Notes/_assets/BV1xx/sha256-aaaaaaaaaaaaaaaa.png]]';
  const draft = {
    markdown: 'KCL 节点关系需要查看原图。',
    visualRequests: [{
      sourceEvidenceRefs: ['evidence-frame-120000'],
      relatedTopic: 'KCL 节点关系',
      alt: 'KCL 电路图',
    }],
  };
  const result = await embedVisuals(draft, [asset()], {
    exists: async () => true,
    existingMarkdown,
  });
  assert.equal(result.inserted.length, 0);
  assert.equal(result.pendingNote, '');
  assert.equal(result.draft.markdown, draft.markdown);
  assert.equal(result.draft.markdown.includes('待补充图示'), false);
  assert.match(result.skipped[0].reason, /已有笔记/);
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

/* ---------------- Insert external images into the body (complete the Q3 path) ---------------- */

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
    visualRequests: [{ relatedTopic: 'PN 结示意图', alt: 'PN 结示意图', sourceEvidenceRefs: ['evidence-frame-62000'] }],
  };
  const result = await embedVisuals(draft, [externalAsset()], { exists: async () => true });

  assert.ok(result.draft.markdown.includes('![['), '外部图片必须写进正文');
  assert.equal(result.inserted.length, 1);
  assert.equal(result.inserted[0].path, 'Video Notes/_assets/BV1xx/sha256-cccccccccccccccc.png');
  assert.equal(result.inserted[0].atMs, 62000, '外部参考图继承其课堂证据的时间锚');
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

test('课堂截图不生成重复描述性图注，外部来源规则保持独立', async () => {
  const draft = {
    section: { action: 'continue', sectionId: 's' },
    markdown: 'KCL 节点电流关系由电荷守恒得到。',
    evidenceRefs: [],
    visualRequests: [{
      sourceEvidenceRefs: ['evidence-frame-120000'],
      relatedTopic: 'KCL 节点电流关系',
      alt: '课堂板书，图中标出所有节点、电流箭头和电阻',
    }],
  };
  const result = await embedVisuals(draft, [asset()], { exists: async () => true });
  const md = result.draft.markdown;
  assert.ok(md.includes('![['));
  assert.equal(md.includes('课堂板书，图中标出所有节点'), false, '长 alt 不作为可见图注');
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

test('视频截图带 Media 格式时间链接', () => {
  const { videoTimeLink } = require('../note/visual-embedder');
  const bv = videoTimeLink('https://www.bilibili.com/video/BV1Hu411s7J1?p=9', 29311);
  assert.equal(bv, '[00:29.31](https://www.bilibili.com/video/BV1Hu411s7J1?p=9&t=29.311000#t=00:29.31)');
  const cheese = videoTimeLink('https://www.bilibili.com/cheese/play/ep1658777', 5000);
  assert.match(cheese, /\?t=5\.000000#t=00:05\.00/);
  assert.equal(videoTimeLink('', 5000), '');
});

test('相邻片段同一知识点的近似截图只插入一次', async () => {
  const request = { alt: '共射特性', relatedTopic: '共射电路输入输出电阻' };
  const first = await insertImages(
    { markdown: '共射电路输入输出电阻都属中等。', matched: [{ asset: asset({ assetId: 'sha256-1111111111111111', atMs: 120000 }), request }] },
    { exists: async () => true },
  );
  assert.equal(first.inserted.length, 1);
  const second = await insertImages(
    { markdown: '共射电路输入输出电阻都属中等。', matched: [{ asset: asset({ assetId: 'sha256-2222222222222222', atMs: 125000 }), request }] },
    { exists: async () => true, recentVisuals: [{ topic: request.relatedTopic, atMs: 120000 }] },
  );
  assert.equal(second.inserted.length, 0);
  assert.match(second.skipped[0].reason, /近似截图/);
});

test('笔记里已有同一页的近似图时，dHash 去重跳过第二次插入', async () => {
  const markdown = '已有笔记：\n\n![[Video Notes/_assets/old.png]]\n\n共射电路输入输出电阻都属中等。';
  const result = await insertImages(
    {
      markdown,
      matched: [{
        asset: asset({ assetId: 'sha256-3333333333333333', provenance: { dhash: '0123456789abcdef' } }),
        request: { relatedTopic: '共射电路' },
      }],
    },
    { exists: async () => true, fingerprintPath: async () => '0123456789abcdef' },
  );
  assert.equal(result.inserted.length, 0);
  assert.match(result.skipped[0].reason, /dHash/);
});

test('模型手写的时间链接会被清掉，只保留程序生成的链接', async () => {
  const markdown = '正文段落。\n\n[03:18.3](https://www.bilibili.com/cheese/play/ep1658777?t=198.381000#t=03:18.3) 分压系数说明。';
  const result = await insertImages(
    {
      markdown,
      matched: [{
        asset: asset({ assetId: 'sha256-dddddddddddddddd', path: 'Video Notes/_assets/sha256-dddddddddddddddd.png', atMs: 198381 }),
        request: { relatedTopic: '分压系数' },
      }],
    },
    { exists: async () => true, videoUrl: 'https://www.bilibili.com/cheese/play/ep1658777' },
  );
  const links = [...result.markdown.matchAll(/\[\d{2}:\d{2}\.\d{2}\]\(/g)];
  assert.equal(links.length, 1, '只保留程序生成的规范链接');
  assert.ok(result.markdown.includes('[03:18.38]('));
  assert.ok(result.markdown.includes('![[Video Notes/_assets/sha256-dddddddddddddddd.png]]'));
});


test('已存在笔记（knownMarkdown）里的近似图也参与 dHash 去重', async () => {
  const result = await insertImages(
    {
      markdown: '共射电路输入输出电阻都属中等。',
      matched: [{
        asset: asset({ assetId: 'sha256-4444444444444444', provenance: { dhash: '0123456789abcdef' } }),
        request: { relatedTopic: '共射电路' },
      }],
    },
    {
      exists: async () => true,
      knownMarkdown: '旧笔记：\n\n![[Video Notes/_assets/old.png]]',
      fingerprintPath: async () => '0123456789abcdef',
    },
  );
  assert.equal(result.inserted.length, 0);
  assert.match(result.skipped[0].reason, /dHash/);
});

test('dHash 去重跳过不写“待补充”提示', async () => {
  const { skippedVisualNote } = require('../note/visual-embedder');
  assert.equal(skippedVisualNote([{ reason: '同一页的近似图片已存在（dHash）', duplicate: true }]), '');
  assert.match(skippedVisualNote([{ reason: '图片不在磁盘上' }]), /待补充/);
});
