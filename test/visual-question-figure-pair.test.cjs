'use strict';

/**
 * The problem statement and its figure must be cropped together as one image (Issue #17's core acceptance criterion).
 *
 * Actual defect: the planner expanded only along the same row. A typical board layout places the **problem statement above the circuit diagram**,
 * so one problem was split into two candidates:
 *   - The text candidate contained only the statement, without the figure.
 *   - The figure candidate contained only the circuit, without the conditions or question.
 * Each candidate looked "complete" on its own, but together they were two incomplete images. This is worse than an obviously incorrect crop:
 * the result looks plausible, but the user receives a bare circuit without its known conditions,
 * and may not realize what is missing.
 *
 * Criteria (consistent with the comments on `figurePartnersFor`):
 *   1. The gap from the bottom of the statement to the top of the figure must not exceed `pairMaxGapRatio` times the smaller height.
 *   2. Horizontal overlap must cover at least `pairMinOverlapRatio` of the narrower block; side-by-side columns must not be paired.
 *   3. An intervening text block means they do not belong to the same problem; the figure is more likely associated with the next problem.
 *
 * These tests assert that a candidate region in the **planner's output covers both blocks**,
 * not merely that the source code contains the word `pair`.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const planner = require('../ai/visual-region-planner');

const FRAME = { frameWidth: 1920, frameHeight: 1080 };

/** Check whether a normalized box fully contains a block, allowing 2% margin tolerance. */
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

/** Typical board layout: a two-line problem statement above a circuit diagram. */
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
  // Two blocks with zero horizontal overlap are side-by-side columns, not a problem-statement/figure pair.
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
  // The statement of another problem is directly between them.
  const nextQuestion = { id: 't2', bbox: { x: 0.10, y: 0.20, w: 0.60, h: 0.05 }, text: '例2 求电压' };
  const figure = { id: 'f1', bbox: { x: 0.12, y: 0.30, w: 0.50, h: 0.35 }, kind: 'circuit' };

  const candidates = plan({
    contentBox: { x: 0.05, y: 0.02, w: 0.90, h: 0.96 },
    textBlocks: [question, nextQuestion],
    figureBlocks: [figure],
  });

  // Example 2 separates Example 1 from the circuit; Example 1's pairing box must not extend all the way to the circuit.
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
  // The reason must show that completeness/coverage was evaluated, not merely contain a `pair` label.
  assert.match(paired.reasons.join(' '), /完整性/, '必须记录完整性评分依据');
  assert.match(paired.reasons.join(' '), /覆盖率/, '必须记录覆盖率评分依据');
  assert.ok(paired.score > 0, '分数不能是 0：0 分是整帧兜底专用');
});
