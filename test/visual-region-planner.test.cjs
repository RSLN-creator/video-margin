'use strict';

/**
 * Visual-region planning: derive crop candidates from layout cues in a frame.
 *
 * The two most likely failures at this layer are not crashes, but **silently returning incorrect regions that look plausible**:
 *   - Pixel coordinates interpreted as normalized ratios cause all candidates to cluster in the bottom-right corner.
 *   - Out-of-bounds coordinates clamped to the frame can make every candidate hug an edge, creating the appearance of a valid result.
 * The tests therefore verify both that valid inputs produce candidates and invalid inputs fail explicitly.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  PLANNER_VERSION,
  DEFAULTS,
  normalizeBox,
  normalizeLayout,
  mergeTextBlocks,
  inferTextKind,
  fitRegion,
  scoreRegion,
  nonMaximumSuppression,
  planCandidates,
  fullFrameCandidate,
} = require('../ai/visual-region-planner');
const {
  VISUAL_KIND, REGION_EPSILON, regionIoU, validateVisualRegion, createVisualRegion,
} = require('../contracts');

/* ------------------------------------------------------------------ */
/* Normalized coordinates                                                   */
/* ------------------------------------------------------------------ */

test('归一化坐标：像素 bbox 按帧尺寸换算为 0..1', () => {
  const box = normalizeBox(
    { x: 640, y: 360, w: 640, h: 360 },
    { coordSpace: 'pixel', frameWidth: 1280, frameHeight: 720 },
  );
  assert.deepEqual(box, { x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
});

test('归一化坐标：像素坐标缺帧尺寸时明确报错，不猜帧大小', () => {
  assert.throws(
    () => normalizeBox({ x: 1, y: 1, w: 10, h: 10 }, { coordSpace: 'pixel' }),
    /缺少有效的 frameWidth\/frameHeight/,
  );
});

test('归一化坐标：越界拒绝而不是夹取', () => {
  assert.throws(
    () => normalizeBox({ x: 0.6, y: 0.1, w: 0.6, h: 0.2 }, { coordSpace: 'normalized' }),
    /越界/,
  );
  assert.throws(
    () => normalizeBox({ x: -0.2, y: 0.1, w: 0.3, h: 0.2 }, { coordSpace: 'normalized' }),
    /越界/,
  );
});

test('归一化坐标：浮点噪声在容差内被接受并夹回合法范围', () => {
  const box = normalizeBox(
    { x: -REGION_EPSILON / 2, y: 1 + REGION_EPSILON / 2 - 0.1, w: 1 + REGION_EPSILON / 2, h: 0.1 },
    { coordSpace: 'normalized' },
  );
  assert.ok(box.x >= 0);
  assert.ok(box.x + box.w <= 1 + REGION_EPSILON);
});

test('归一化坐标：宽高必须为正', () => {
  assert.throws(() => normalizeBox({ x: 0.1, y: 0.1, w: 0, h: 0.2 }), /宽高必须为正数/);
  assert.throws(() => normalizeBox({ x: 0.1, y: 0.1, w: 0.2, h: -0.1 }), /宽高必须为正数/);
});

test('归一化坐标：未知 coordSpace 报错', () => {
  assert.throws(() => normalizeBox({ x: 0, y: 0, w: 0.5, h: 0.5 }, { coordSpace: 'percent' }), /未知的 coordSpace/);
});

test('normalizeLayout 默认内容带为整帧，缺省线索各自为空数组', () => {
  const layout = normalizeLayout(null);
  assert.deepEqual(layout.contentBox, { x: 0, y: 0, w: 1, h: 1 });
  assert.equal(layout.textBlocks.length, 0);
  assert.equal(layout.figureBlocks.length, 0);
  assert.equal(layout.exclusions.length, 0);
});

test('normalizeLayout 保留排除区类别，供后续按类别处理', () => {
  const layout = normalizeLayout({
    exclusions: [
      { bbox: { x: 0, y: 0.9, w: 1, h: 0.1 }, kind: 'player-ui' },
      { bbox: { x: 0.8, y: 0.05, w: 0.15, h: 0.1 }, kind: 'watermark' },
    ],
  });
  assert.deepEqual(layout.exclusions.map((e) => e.kind), ['player-ui', 'watermark']);
});

/* ------------------------------------------------------------------ */
/* Merge text blocks                                                        */
/* ------------------------------------------------------------------ */

const block = (id, x, y, w, h, text = '文本') => ({ id, bbox: { x, y, w, h }, text, kind: null });

test('文本块合并：垂直相邻且水平重叠的行并成同一块', () => {
  const groups = mergeTextBlocks([
    block('a', 0.1, 0.10, 0.5, 0.05, '1、求电路中电流'),
    block('b', 0.1, 0.16, 0.5, 0.05, '已知 R1=10'),
    block('c', 0.1, 0.22, 0.5, 0.05, '求 I1'),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].blocks.length, 3);
});

test('文本块合并：左右并排（水平不重叠）不合并', () => {
  const groups = mergeTextBlocks([
    block('l', 0.05, 0.10, 0.3, 0.05),
    block('r', 0.60, 0.10, 0.3, 0.05),
  ]);
  assert.equal(groups.length, 2);
});

test('文本块合并：垂直间距过大不合并（换段）', () => {
  const groups = mergeTextBlocks([
    block('a', 0.1, 0.10, 0.5, 0.04),
    block('b', 0.1, 0.40, 0.5, 0.04),
  ]);
  assert.equal(groups.length, 2);
});

test('文本块合并结果与输入顺序无关', () => {
  const blocks = [
    block('a', 0.1, 0.10, 0.5, 0.05),
    block('b', 0.1, 0.16, 0.5, 0.05),
    block('c', 0.1, 0.22, 0.5, 0.05),
  ];
  const forward = mergeTextBlocks(blocks);
  const backward = mergeTextBlocks(blocks.slice().reverse());
  assert.equal(forward.length, 1);
  assert.equal(backward.length, 1);
  assert.deepEqual(forward[0].box, backward[0].box);
});

test('文本类别：问号或题号前缀判为题目，其余为普通文字', () => {
  assert.equal(inferTextKind({ blocks: [{ text: '这个电容的容值是多少？' }] }), VISUAL_KIND.QUESTION);
  assert.equal(inferTextKind({ blocks: [{ text: '2、画出相量图' }] }), VISUAL_KIND.QUESTION);
  assert.equal(inferTextKind({ blocks: [{ text: '例3 求等效电阻' }] }), VISUAL_KIND.QUESTION);
  assert.equal(inferTextKind({ blocks: [{ text: '今天我们讲静电场' }] }), VISUAL_KIND.TEXT);
});

test('文本类别：显式 kind 优先于文本推断', () => {
  assert.equal(inferTextKind({ blocks: [{ text: '求电流？', kind: VISUAL_KIND.EQUATION }] }), VISUAL_KIND.EQUATION);
});

/* ------------------------------------------------------------------ */
/* Figure blocks                                                            */
/* ------------------------------------------------------------------ */

test('图形块：大面积低文字密度产出图/电路候选', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1',
    atMs: 1000,
    frameWidth: 1280,
    frameHeight: 720,
    layout: {
      figureBlocks: [{ bbox: { x: 0.55, y: 0.15, w: 0.35, h: 0.4 }, kind: VISUAL_KIND.CIRCUIT, textDensity: 0.02 }],
    },
  });
  assert.ok(candidates.length > 0);
  assert.ok(candidates.every((c) => c.kind === VISUAL_KIND.CIRCUIT));
});

test('图形块：文字密度过高不单独成候选（那是整页文字，不是图）', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1',
    atMs: 1000,
    frameWidth: 1280,
    frameHeight: 720,
    layout: {
      figureBlocks: [{ bbox: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, textDensity: 0.9 }],
    },
  });
  assert.equal(candidates.length, 0);
});

test('图形块：面积过小不产出候选（噪点不是板书）', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1',
    atMs: 1000,
    frameWidth: 1280,
    frameHeight: 720,
    layout: {
      figureBlocks: [{ bbox: { x: 0.5, y: 0.5, w: 0.03, h: 0.02 }, textDensity: 0 }],
    },
  });
  assert.equal(candidates.length, 0);
});

test('图形块：hint 决定类别，无 kind 无 hint 时按示意图处理', () => {
  const hinted = planCandidates({
    frameEvidenceId: 'e1', atMs: 1000, frameWidth: 1280, frameHeight: 720,
    layout: { figureBlocks: [{ bbox: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 }, hint: VISUAL_KIND.CHART, textDensity: 0 }] },
  });
  assert.ok(hinted.every((c) => c.kind === VISUAL_KIND.CHART));

  const plain = planCandidates({
    frameEvidenceId: 'e1', atMs: 1000, frameWidth: 1280, frameHeight: 720,
    layout: { figureBlocks: [{ bbox: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 }, textDensity: 0 }] },
  });
  assert.ok(plain.every((c) => c.kind === VISUAL_KIND.DIAGRAM));
});

/* ------------------------------------------------------------------ */
/* Multiple scales                                                          */
/* ------------------------------------------------------------------ */

test('多尺度：同一文本块产出原始框、加边距、整行、内容带四档', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1',
    atMs: 1000,
    frameWidth: 1280,
    frameHeight: 720,
    layout: {
      // The content band is smaller than the full frame because real videos have letterboxing; the band-scale candidate is therefore a meaningful crop rather than another full-frame candidate.
      contentBox: { x: 0, y: 0.08, w: 1, h: 0.84 },
      textBlocks: [{ bbox: { x: 0.1, y: 0.2, w: 0.4, h: 0.06 }, text: '1、求电流' }],
      // A description to the right on the same row creates a row-scale candidate.
      figureBlocks: [{ bbox: { x: 0.55, y: 0.19, w: 0.3, h: 0.09 }, textDensity: 0.01, kind: VISUAL_KIND.CIRCUIT }],
    },
    options: { nmsIou: 1.01 },
  });
  const scales = new Set(candidates.flatMap((c) => c.reasons.filter((r) => r.startsWith('尺度 '))));
  assert.ok(scales.has('尺度 base'), '应有原始框尺度');
  assert.ok(scales.has('尺度 padded'), '应有加边距尺度');
  assert.ok(scales.has('尺度 row'), '应有整行尺度');
  assert.ok(scales.has('尺度 band'), '应有内容带尺度');
});

test('多尺度：内容带等于整帧时不产出整带候选（那等于没裁）', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1', atMs: 1000, frameWidth: 1280, frameHeight: 720,
    layout: { textBlocks: [{ bbox: { x: 0.1, y: 0.2, w: 0.4, h: 0.06 }, text: '1、求电流' }] },
    options: { nmsIou: 1.01 },
  });
  const band = candidates.find((c) => c.reasons.includes('尺度 band'));
  assert.equal(band, undefined, '整帧尺度的"裁剪"没有价值，应予拒绝');
});

test('多尺度：padding 比原始框大且仍落在画面内', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1',
    atMs: 1000,
    frameWidth: 1280,
    frameHeight: 720,
    layout: { textBlocks: [{ bbox: { x: 0.03, y: 0.2, w: 0.4, h: 0.06 }, text: '贴左边的题' }] },
    options: { nmsIou: 1.01 },
  });
  const base = candidates.find((c) => c.reasons.includes('尺度 base'));
  const padded = candidates.find((c) => c.reasons.includes('尺度 padded'));
  assert.ok(base && padded);
  assert.ok(padded.region.x < base.region.x, 'padding 应向左扩');
  assert.ok(padded.region.w > base.region.w, 'padding 应更宽');
  // Expansion past the left edge must clamp to zero, not produce negative coordinates.
  assert.ok(padded.region.x >= 0);
  validateVisualRegion(padded.region);
});

/* ------------------------------------------------------------------ */
/* Exclusion regions                                                         */
/* ------------------------------------------------------------------ */

test('排除区：底部播放器 UI 条被削掉，候选不压住控制条', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1',
    atMs: 1000,
    frameWidth: 1280,
    frameHeight: 720,
    layout: {
      textBlocks: [{ bbox: { x: 0.1, y: 0.8, w: 0.6, h: 0.12 }, text: '最下面这道题' }],
      exclusions: [{ bbox: { x: 0, y: 0.93, w: 1, h: 0.07 }, kind: 'player-ui' }],
    },
    options: { nmsIou: 1.01 },
  });
  assert.ok(candidates.length > 0, '削掉控制条之后仍应留下内容区');
  for (const candidate of candidates) {
    const bottom = candidate.region.y + candidate.region.h;
    assert.ok(bottom <= 0.93 + 1e-6, `候选底边 ${bottom} 不应伸进控制条`);
  }
});

test('排除区：黑边在内容带之外，候选不会出现在黑边里', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1',
    atMs: 1000,
    frameWidth: 1920,
    frameHeight: 1080,
    layout: {
      contentBox: { x: 0, y: 0.06, w: 1, h: 0.88 },
      textBlocks: [{ bbox: { x: 0.1, y: 0.02, w: 0.6, h: 0.03 }, text: '落在黑边里的伪文字' }],
    },
  });
  for (const candidate of candidates) {
    assert.ok(candidate.region.y >= 0.06 - 1e-6, '候选不应压在上黑边里');
    assert.ok(candidate.region.y + candidate.region.h <= 0.94 + 1e-6, '候选不应压在下黑边里');
  }
});

test('排除区：整块都是水印的区域直接丢弃，不产出候选', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1',
    atMs: 1000,
    frameWidth: 1280,
    frameHeight: 720,
    layout: {
      textBlocks: [{ bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.08 }, text: '短文本' }],
      exclusions: [{ bbox: { x: 0.05, y: 0.05, w: 0.4, h: 0.4 }, kind: 'watermark' }],
    },
  });
  assert.equal(candidates.length, 0, '水印覆盖大半面积的区域不该当内容图');
});

test('排除区：削不掉的居中水印只扣分不丢弃', () => {
  const fitted = fitRegion(
    { x: 0.1, y: 0.1, w: 0.8, h: 0.8 },
    {
      contentBox: { x: 0, y: 0, w: 1, h: 1 },
      exclusions: [{ bbox: { x: 0.45, y: 0.45, w: 0.1, h: 0.1 }, kind: 'watermark' }],
      textBlocks: [],
      figureBlocks: [],
    },
    DEFAULTS,
  );
  assert.ok(fitted.region, '小面积居中水印不该让整块不可用');
  assert.equal(fitted.notes.length, 0);
});

/* ------------------------------------------------------------------ */
/* NMS and ID stability                                                      */
/* ------------------------------------------------------------------ */

function makeCandidate(id, kind, region, score) {
  const visualRegion = createVisualRegion({
    frameEvidenceId: 'e1', atMs: 1000, x: region.x, y: region.y, w: region.w, h: region.h,
    frameWidth: 1280, frameHeight: 720,
  });
  const { createCropCandidate, cropCandidateId } = require('../contracts');
  return createCropCandidate({ id, kind, region: visualRegion, score, reasons: [] });
}

test('NMS：同类高重叠只留分数最高者', () => {
  const a = makeCandidate('a', VISUAL_KIND.QUESTION, { x: 0.1, y: 0.1, w: 0.4, h: 0.2 }, 0.9);
  const b = makeCandidate('b', VISUAL_KIND.QUESTION, { x: 0.105, y: 0.105, w: 0.4, h: 0.2 }, 0.7);
  const kept = nonMaximumSuppression([a, b], 0.75);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, 'a');
});

test('NMS：不同类别即使高度重叠也各自保留（整题文字与电路图是两件产物）', () => {
  const text = makeCandidate('t', VISUAL_KIND.QUESTION, { x: 0.1, y: 0.1, w: 0.5, h: 0.4 }, 0.9);
  const figure = makeCandidate('f', VISUAL_KIND.CIRCUIT, { x: 0.12, y: 0.12, w: 0.45, h: 0.36 }, 0.8);
  const kept = nonMaximumSuppression([text, figure], 0.75);
  assert.equal(kept.length, 2);
});

test('NMS：低于阈值的重叠两份都保留', () => {
  const a = makeCandidate('a', VISUAL_KIND.QUESTION, { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, 0.9);
  const b = makeCandidate('b', VISUAL_KIND.QUESTION, { x: 0.6, y: 0.6, w: 0.2, h: 0.2 }, 0.8);
  assert.equal(regionIoU(a.region, b.region), 0);
  assert.equal(nonMaximumSuppression([a, b], 0.75).length, 2);
});

test('候选 id 稳定：同输入同 id，评分变化不改 id', () => {
  const layout = {
    textBlocks: [{ bbox: { x: 0.1, y: 0.2, w: 0.4, h: 0.08 }, text: '1、求电流' }],
  };
  const first = planCandidates({
    frameEvidenceId: 'evidence-frame-1000', atMs: 1000, frameWidth: 1280, frameHeight: 720, layout,
  });
  const second = planCandidates({
    frameEvidenceId: 'evidence-frame-1000', atMs: 1000, frameWidth: 1280, frameHeight: 720, layout,
  });
  assert.deepEqual(first.map((c) => c.id), second.map((c) => c.id));
  assert.deepEqual(first.map((c) => c.score), second.map((c) => c.score));

  // Changing scoring weights may change the score, but the ID must remain exactly the same.
  const rescored = planCandidates({
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    frameWidth: 1280,
    frameHeight: 720,
    layout,
    options: { weights: { completeness: 0.1, coverage: 0.6, centering: 0.1, area: 0.2 } },
  });
  const firstIds = new Set(first.map((c) => c.id));
  for (const candidate of rescored) assert.ok(firstIds.has(candidate.id), `id 不应因评分变化而改变：${candidate.id}`);
  assert.notDeepEqual(first.map((c) => c.score), rescored.map((c) => c.score), '权重改动应改变分数');
});

test('候选 id 只由帧身份与区域决定：不同帧得到不同前缀', () => {
  const layout = { textBlocks: [{ bbox: { x: 0.1, y: 0.2, w: 0.4, h: 0.08 }, text: '1、求电流' }] };
  const a = planCandidates({ frameEvidenceId: 'e-a', atMs: 1000, frameWidth: 1280, frameHeight: 720, layout });
  const b = planCandidates({ frameEvidenceId: 'e-b', atMs: 1000, frameWidth: 1280, frameHeight: 720, layout });
  assert.ok(a.length > 0 && b.length > 0);
  for (const candidate of a) assert.match(candidate.id, /^crop:e-a:/);
  for (const candidate of b) assert.match(candidate.id, /^crop:e-b:/);
});

/* ------------------------------------------------------------------ */
/* Score explainability                                                      */
/* ------------------------------------------------------------------ */

test('评分：分项加权与总分一致，reasons 写明每项贡献', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1', atMs: 1000, frameWidth: 1280, frameHeight: 720,
    layout: { textBlocks: [{ bbox: { x: 0.2, y: 0.2, w: 0.5, h: 0.1 }, text: '1、题' }] },
  });
  assert.ok(candidates.length > 0);
  for (const candidate of candidates) {
    assert.ok(candidate.score >= 0 && candidate.score <= 1, '分数必须落在 0..1');
    const lines = candidate.reasons.filter((r) => /× 权重/.test(r));
    assert.equal(lines.length, 4, '四个分项各占一行');
    let sum = 0;
    for (const line of lines) {
      const match = /=\s*([\d.]+)$/.exec(line);
      assert.ok(match, `分项应写明贡献：${line}`);
      sum += Number(match[1]);
    }
    assert.ok(Math.abs(sum - candidate.score) < 0.002, `分项之和 ${sum} 应等于总分 ${candidate.score}`);
  }
});

test('评分：内容被切掉的区域分数低于完整包含它的区域', () => {
  const support = [{ x: 0.2, y: 0.2, w: 0.6, h: 0.2 }];
  const context = { contentBox: { x: 0, y: 0, w: 1, h: 1 }, exclusions: [], textBlocks: [], figureBlocks: [] };
  const covering = scoreRegion({ x: 0.18, y: 0.18, w: 0.64, h: 0.24 }, support, context, DEFAULTS);
  const cut = scoreRegion({ x: 0.2, y: 0.2, w: 0.3, h: 0.1 }, support, context, DEFAULTS);
  assert.ok(covering.parts.completeness > cut.parts.completeness);
  assert.ok(covering.score > cut.score);
});

/* ------------------------------------------------------------------ */
/* Contract and full-frame fallback                                         */
/* ------------------------------------------------------------------ */

test('全部输出通过 createCropCandidate 与 validateVisualRegion 校验', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1',
    atMs: 65432,
    frameWidth: 1920,
    frameHeight: 1080,
    layout: {
      contentBox: { x: 0, y: 0.05, w: 1, h: 0.9 },
      textBlocks: [
        { bbox: { x: 0.1, y: 0.2, w: 0.5, h: 0.06 }, text: '1、第一题' },
        { bbox: { x: 0.1, y: 0.27, w: 0.5, h: 0.06 }, text: '求电流' },
      ],
      figureBlocks: [{ bbox: { x: 0.65, y: 0.2, w: 0.28, h: 0.3 }, kind: VISUAL_KIND.CIRCUIT, textDensity: 0.01 }],
      exclusions: [{ bbox: { x: 0, y: 0.95, w: 1, h: 0.05 }, kind: 'player-ui' }],
    },
  });
  assert.ok(candidates.length > 0);
  for (const candidate of candidates) {
    validateVisualRegion(candidate.region);
    assert.equal(candidate.region.frameEvidenceId, 'e1');
    assert.equal(candidate.region.atMs, 65432);
    assert.ok(Number.isFinite(candidate.score));
    assert.ok(Array.isArray(candidate.reasons));
  }
});

test('候选数量上限：maxCandidates 生效且保留分数最高的那批', () => {
  const textBlocks = [];
  for (let i = 0; i < 12; i += 1) {
    textBlocks.push({ bbox: { x: 0.05 + (i % 2) * 0.5, y: 0.05 + i * 0.07, w: 0.3, h: 0.05 }, text: `${i}、题` });
  }
  const candidates = planCandidates({
    frameEvidenceId: 'e1', atMs: 1000, frameWidth: 1280, frameHeight: 720,
    layout: { textBlocks }, options: { maxCandidates: 5 },
  });
  assert.deepEqual(candidates.length, 5);
  const scores = candidates.map((c) => c.score);
  assert.deepEqual(scores, scores.slice().sort((a, b) => b - a), '应按分数降序');
});

test('整帧回退候选覆盖整帧、分数为 0、id 稳定', () => {
  const full = fullFrameCandidate({ frameEvidenceId: 'e1', atMs: 1000, frameWidth: 1280, frameHeight: 720 });
  assert.deepEqual(
    { x: full.region.x, y: full.region.y, w: full.region.w, h: full.region.h },
    { x: 0, y: 0, w: 1, h: 1 },
  );
  assert.equal(full.score, 0);
  assert.ok(full.reasons.includes('整帧回退'));
  const again = fullFrameCandidate({ frameEvidenceId: 'e1', atMs: 1000, frameWidth: 1280, frameHeight: 720 });
  assert.equal(full.id, again.id);
});

test('规划器版本写入常量，供 provenance 追溯', () => {
  assert.match(PLANNER_VERSION, /^visual-region-planner\//);
});

test('分辨率为负或零的候选被丢弃（无法裁剪）', () => {
  const candidates = planCandidates({
    frameEvidenceId: 'e1',
    atMs: 1000,
    frameWidth: 1280,
    frameHeight: 720,
    layout: { textBlocks: [{ bbox: { x: 0.1, y: 0.1, w: 0.002, h: 0.002 }, text: '极小' }] },
  });
  assert.equal(candidates.length, 0);
});

test('表格候选优先，并把压在表头上的文字一起扩进来', () => {
  const { planCandidates } = require('../ai/visual-region-planner');
  const candidates = planCandidates({
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    frameWidth: 1000,
    frameHeight: 600,
    layout: {
      contentBox: { x: 0, y: 0, w: 1, h: 1 },
      tableBlocks: [{ bbox: { x: 0.2, y: 0.3, w: 0.5, h: 0.4 }, confidence: 0.9, rows: 3, cols: 3 }],
      textBlocks: [{ bbox: { x: 0.25, y: 0.25, w: 0.3, h: 0.06 } }],
    },
  });
  const table = candidates.find((item) => item.kind === 'table');
  assert.ok(table, '必须产出表格候选');
  assert.ok(table.region.y <= 0.26, '表头文字必须被扩进裁剪区域');
  assert.equal(candidates[0].kind, 'table', '表格候选应排在首位');
});
