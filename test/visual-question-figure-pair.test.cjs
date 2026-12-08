'use strict';

/**
 * 「题干 + 图形」必须裁成一张图（Issue #17 的核心验收项）。
 *
 * 真实缺陷：规划层只沿"同一行"扩展。典型板书布局是**题干在上、电路图在下**，
 * 于是同一道题被拆成两个候选——
 *   - 文字候选只有题干，图不在里面；
 *   - 图形候选只有电路，条件和问题不在里面。
 * 两者单独看都"完整"，合起来却是两张各自残缺的图。这比裁错更糟：
 * 它看起来是对的，用户拿到一张只有干巴巴电路、没有已知条件的图，
 * 自己都不知道少了什么。
 *
 * 判据（与 `figurePartnersFor` 的注释一致）：
 *   1. 题干底到图顶的间距不超过 pairMaxGapRatio 倍较矮者高度；
 *   2. 横向重叠至少占较窄者 pairMinOverlapRatio —— 左右分栏不该并；
 *   3. 中间夹着别的文字块时不算同一题（那更可能是下一题的图）。
 *
 * 这些用例断言的是**规划结果里的候选区域确实同时覆盖两块**，
 * 而不是"源码里有 pair 这个词"。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const planner = require('../ai/visual-region-planner');

const FRAME = { frameWidth: 1920, frameHeight: 1080 };

/** 归一化框是否完整包住某个块（允许 2% 边距误差）。 */
function covers(region, box, tol = 0.02) {
  return region.x <= box.x + tol
    && region.y <= box.y + tol
    && region.x + region.w >= box.x + box.w - tol
    && region.y + region.h >= box.y + box.h - tol;
}

function plan(layout, options = {}) {
  return planner.planCandidates({
    frameEvidenceId: 'frame-1',
    atMs: 5000,
    frameWidth: 1920,
    frameHeight: 1080,
    layout,
    options,
  });
}

/** 典型板书：题干两行在上，电路图在下方。 */
function boardWithFigureBelow() {
  const text1 = { id: 't1', bbox: { x: 0.10, y: 0.10, w: 0.60, h: 0.06 }, text: '例1 求图示电路中的电流' };
  const text2 = { id: 't2', bbox: { x: 0.10, y: 0.17, w: 0.55, h: 0.06 }, text: '已知 U=12V，R=4Ω' };
  const figure = { id: 'f1', bbox: { x: 0.12, y: 0.25, w: 0.50, h: 0.40 }, kind: 'circuit' };
  return {
    contentBox: { x: 0.05, y: 0.05, w: 0.90, h: 0.90 },
    textBlocks: [text1, text2],
    figureBlocks: [figure],
    blocks: { text1, text2, figure },
  };
}

test('题干与下方图形的配对候选同时覆盖两者', () => {
  const { contentBox, textBlocks, figureBlocks, blocks } = boardWithFigureBelow();
  const candidates = plan({ contentBox, textBlocks, figureBlocks });

  const paired = candidates.filter((c) => covers(c.region, blocks.text1.bbox)
    && covers(c.region, blocks.text2.bbox)
    && covers(c.region, blocks.figure.bbox));

  assert.ok(paired.length >= 1, '必须存在一个同时包住题干与图形的候选；'
    + `实得候选：${JSON.stringify(candidates.map((c) => ({ kind: c.kind, region: c.region, reasons: c.reasons.filter((r) => /尺度/.test(r)) })))}`);
});

test('配对候选排在最前：用户拿到的是「题目原图」而不是孤立图形', () => {
  const { contentBox, textBlocks, figureBlocks } = boardWithFigureBelow();
  const candidates = plan({ contentBox, textBlocks, figureBlocks });
  const first = candidates[0];
  assert.ok(first, '至少要有一个候选');
  const reasons = first.reasons.join(' ');
  assert.match(reasons, /尺度 pair/, `第一名应是配对尺度，实得：${reasons}`);
  assert.equal(first.kind, 'question', '题目应被识别成 question 而不是 circuit');
});

test('左右分栏（文字在左、图在右）不会被误并成一道题', () => {
  // 水平重叠为 0 的两块是并排的两栏，不是"题干 + 图"。
  const text = { id: 't1', bbox: { x: 0.05, y: 0.10, w: 0.40, h: 0.20 }, text: '1. 求下列各式的值' };
  const figure = { id: 'f1', bbox: { x: 0.60, y: 0.10, w: 0.35, h: 0.40 }, kind: 'diagram' };
  const candidates = plan({
    contentBox: { x: 0.02, y: 0.02, w: 0.96, h: 0.96 },
    textBlocks: [text],
    figureBlocks: [figure],
  });

  const wronglyPaired = candidates.filter((c) => covers(c.region, text.bbox)
    && covers(c.region, figure.bbox)
    && c.reasons.join(' ').includes('尺度 pair'));
  assert.deepEqual(wronglyPaired, [], '并排两栏不得因 pair 尺度被并成一张');
});

test('中间夹着别的文字块时不配对（图属于下一题）', () => {
  const question = { id: 't1', bbox: { x: 0.10, y: 0.05, w: 0.60, h: 0.05 }, text: '例1 求电流' };
  // 另一题的题干正夹在中间
  const nextQuestion = { id: 't2', bbox: { x: 0.10, y: 0.20, w: 0.60, h: 0.05 }, text: '例2 求电压' };
  const figure = { id: 'f1', bbox: { x: 0.12, y: 0.30, w: 0.50, h: 0.35 }, kind: 'circuit' };

  const candidates = plan({
    contentBox: { x: 0.05, y: 0.02, w: 0.90, h: 0.96 },
    textBlocks: [question, nextQuestion],
    figureBlocks: [figure],
  });

  // 例1 与电路之间隔了例2，不能让例1 的配对框一路伸到电路上
  const crossQuestion = candidates.filter((c) => c.reasons.join(' ').includes('尺度 pair')
    && covers(c.region, question.bbox)
    && covers(c.region, figure.bbox));
  assert.deepEqual(crossQuestion, [], '跨过另一道题的配对必须被拒绝');
});

test('间距过大（图已经很远）不配对', () => {
  const text = { id: 't1', bbox: { x: 0.10, y: 0.05, w: 0.60, h: 0.04 }, text: '例1 求电流' };
  const farFigure = { id: 'f1', bbox: { x: 0.12, y: 0.75, w: 0.50, h: 0.18 }, kind: 'circuit' };
  const candidates = plan({
    contentBox: { x: 0.05, y: 0.02, w: 0.90, h: 0.96 },
    textBlocks: [text],
    figureBlocks: [farFigure],
  });
  const paired = candidates.filter((c) => c.reasons.join(' ').includes('尺度 pair'));
  assert.deepEqual(paired, [], '隔着大半屏的图不该与题干配成一张');
});

test('配对尺度可以关掉（阈值为 0 时没有 pair 候选）', () => {
  const { contentBox, textBlocks, figureBlocks } = boardWithFigureBelow();
  const candidates = plan(
    { contentBox, textBlocks, figureBlocks },
    { pairMaxGapRatio: 0 },
  );
  const paired = candidates.filter((c) => c.reasons.join(' ').includes('尺度 pair'));
  assert.deepEqual(paired, [], '阈值为 0 时应完全没有配对候选（供回退与对照实验使用）');
});

test('配对候选的 reasons 说明它带了图形，可追溯', () => {
  const { contentBox, textBlocks, figureBlocks } = boardWithFigureBelow();
  const candidates = plan({ contentBox, textBlocks, figureBlocks });
  const paired = candidates.find((c) => c.reasons.join(' ').includes('尺度 pair'));
  assert.ok(paired, '应当有配对候选');
  // 理由里必须能看出完整性/覆盖率算过，而不是只有一个 "pair" 标签
  assert.match(paired.reasons.join(' '), /完整性/, '必须记录完整性评分依据');
  assert.match(paired.reasons.join(' '), /覆盖率/, '必须记录覆盖率评分依据');
  assert.ok(paired.score > 0, '分数不能是 0：0 分是整帧兜底专用');
});
