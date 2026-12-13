'use strict';

/**
 * Crop completeness checks.
 *
 * The key property here is the **asymmetry between error directions**: the two kinds of misclassification have very different costs.
 * Treating an incomplete image as complete (false acceptance) can hide a line of a board formula without the user noticing.
 * Treating a complete image as incomplete (false rejection) only triggers a full-frame fallback; no content is lost.
 * Every case therefore checks both that invalid candidates are rejected and valid candidates are still accepted.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  DEFAULTS,
  normalizeEvidence,
  evaluateCandidate,
  decide,
  checkTruncatedText,
  checkClippedFigure,
  checkAdjacentQuestion,
  checkResolution,
  checkIrrelevantContent,
  checkShape,
} = require('../ai/visual-completeness');
const { createCropCandidate, createVisualRegion, cropCandidateId, VISUAL_KIND } = require('../contracts');

/** Create a candidate with a fixed `frameEvidenceId` so tests can assert stable IDs. */
function candidate(region, { id = null, kind = VISUAL_KIND.QUESTION, score = 0.9 } = {}) {
  const visualRegion = createVisualRegion({
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    x: region.x,
    y: region.y,
    w: region.w,
    h: region.h,
    frameWidth: 1920,
    frameHeight: 1080,
  });
  return createCropCandidate({
    id: id || cropCandidateId('evidence-frame-1000', visualRegion),
    kind,
    region: visualRegion,
    score,
    reasons: [],
  });
}

/** Two complete text lines in the same group inside region `{x:.1,y:.2,w:.5,h:.2}`. */
const INSIDE_LINES = [
  { bbox: { x: 0.13, y: 0.23, w: 0.3, h: 0.04 }, groupId: 'g1', text: '1、求电流' },
  { bbox: { x: 0.13, y: 0.29, w: 0.3, h: 0.04 }, groupId: 'g1', text: '已知 R1=10' },
];

const cleanEvidence = (extra = {}) => ({
  frameWidth: 1920,
  frameHeight: 1080,
  textLines: INSIDE_LINES,
  figureBlocks: [],
  exclusions: [],
  contentBox: { x: 0, y: 0, w: 1, h: 1 },
  fillRatio: 0.25,
  ...extra,
});

const REGION = { x: 0.1, y: 0.2, w: 0.5, h: 0.2 };

/* ------------------------------------------------------------------ */
/* Text truncation                                                        */
/* ------------------------------------------------------------------ */

test('文字截断：区域内的行被边界切断时检出', () => {
  const check = checkTruncatedText(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({
      // Half of this line is outside the region.
      textLines: [{ bbox: { x: 0.45, y: 0.23, w: 0.4, h: 0.04 }, groupId: 'g1' }],
    })),
    DEFAULTS,
  );
  assert.equal(check.ok, false);
  assert.equal(check.fatal, true);
  assert.match(check.reason, /切断/);
});

test('文字截断：完全包含的文字行判通过', () => {
  const check = checkTruncatedText(candidate(REGION).region, normalizeEvidence(cleanEvidence()), DEFAULTS);
  assert.equal(check.ok, true);
});

test('文字截断：伸出边界的抖动在容差内放行（版面框与墨迹有固有偏差）', () => {
  const check = checkTruncatedText(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({
      // The right edge is 0.41, extending only 0.01 (less than 1%) beyond the region.
      textLines: [{ bbox: { x: 0.21, y: 0.23, w: 0.2, h: 0.04 }, groupId: 'g1' }],
    })),
    DEFAULTS,
  );
  assert.equal(check.ok, true);
});

test('仅有版面 textBlocks 时使用块级边界检查，并保留逐行证据缺失惩罚', () => {
  const block = { id: 'text-1', bbox: { x: 0.45, y: 0.23, w: 0.3, h: 0.08 }, text: '', lines: 3 };
  const clipped = checkTruncatedText(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({ textLines: undefined, textBlocks: [block] })),
    DEFAULTS,
  );
  assert.equal(clipped.ok, false);
  assert.equal(clipped.fatal, true);
  assert.equal(clipped.detail.granularity, 'block');
  assert.match(clipped.reason, /版面文本块被边界切断/);

  const complete = checkTruncatedText(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({
      textLines: undefined,
      textBlocks: [{ id: 'text-1', bbox: { x: 0.15, y: 0.23, w: 0.3, h: 0.08 } }],
    })),
    DEFAULTS,
  );
  assert.equal(complete.ok, true);
  assert.equal(complete.skipped, true, '块级框不能冒充逐行核验');
  assert.equal(complete.penalty, DEFAULTS.penalties.missingTextLines);
  assert.match(complete.reason, /没有逐行文字框/);
});

test('文字截断：完全没有 textLines 字段时标 skipped 并按缺失证据扣分', () => {
  const check = checkTruncatedText(
    candidate(REGION).region,
    normalizeEvidence({ frameWidth: 1920, frameHeight: 1080 }),
    DEFAULTS,
  );
  assert.equal(check.ok, true);
  assert.equal(check.skipped, true);
  assert.equal(check.penalty, DEFAULTS.penalties.missingTextLines);
  assert.match(check.reason, /未核对/);
});

test('文字截断：明确报空数组（查过、画面无文字）不算未核对', () => {
  const check = checkTruncatedText(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({ textLines: [] })),
    DEFAULTS,
  );
  assert.equal(check.ok, true);
  assert.equal(check.skipped, undefined, '查过之后发现没有文字，不是"没核对"');
  assert.equal(check.penalty, undefined);
});

/* ------------------------------------------------------------------ */
/* Figure touching the region boundary                                    */
/* ------------------------------------------------------------------ */

test('图形触边：图形块大部分在区内、少量被切时检出', () => {
  const check = checkClippedFigure(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({
      figureBlocks: [{ bbox: { x: 0.4, y: 0.25, w: 0.3, h: 0.1 } }],
    })),
    DEFAULTS,
  );
  assert.equal(check.ok, false);
  assert.match(check.reason, /切割|触边|边界/);
});

test('图形触边：完整包含的图形不报警', () => {
  const check = checkClippedFigure(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({
      figureBlocks: [{ bbox: { x: 0.15, y: 0.24, w: 0.15, h: 0.08 } }],
    })),
    DEFAULTS,
  );
  assert.equal(check.ok, true);
});

test('图形触边：邻座图形的探边不连坐（只探头不到两成）', () => {
  const check = checkClippedFigure(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({
      // Almost the entire figure is outside the region; only 5% of its edge overlaps.
      figureBlocks: [{ bbox: { x: 0.59, y: 0.24, w: 0.3, h: 0.1 } }],
    })),
    DEFAULTS,
  );
  assert.equal(check.ok, true);
});

/* ------------------------------------------------------------------ */
/* Accidental inclusion of an adjacent problem                             */
/* ------------------------------------------------------------------ */

test('误含相邻题：区内含两组不同文本块时检出（致命）', () => {
  const check = checkAdjacentQuestion(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({
      textLines: [
        { bbox: { x: 0.13, y: 0.23, w: 0.3, h: 0.04 }, groupId: 'g1' },
        { bbox: { x: 0.13, y: 0.34, w: 0.3, h: 0.04 }, groupId: 'g2' },
      ],
    })),
    DEFAULTS,
  );
  assert.equal(check.ok, false);
  assert.equal(check.fatal, true);
  assert.match(check.reason, /相邻题目|不同文本块/);
});

test('误含相邻题：无分组时按行间距判定，跨段空白过宽即检出', () => {
  const check = checkAdjacentQuestion(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({
      textLines: [
        { bbox: { x: 0.13, y: 0.22, w: 0.3, h: 0.02 } },
        { bbox: { x: 0.13, y: 0.36, w: 0.3, h: 0.02 } },
      ],
    })),
    DEFAULTS,
  );
  assert.equal(check.ok, false);
  assert.match(check.reason, /行间距/);
});

test('误含相邻题：同一组内紧凑排列的行不误判', () => {
  const check = checkAdjacentQuestion(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({
      textLines: [
        { bbox: { x: 0.13, y: 0.22, w: 0.3, h: 0.03 } },
        { bbox: { x: 0.13, y: 0.26, w: 0.3, h: 0.03 } },
      ],
    })),
    DEFAULTS,
  );
  assert.equal(check.ok, true);
});

/* ------------------------------------------------------------------ */
/* Resolution                                                              */
/* ------------------------------------------------------------------ */

test('低分辨率拒绝：裁出尺寸低于可读下限时致命', () => {
  const small = candidate({ x: 0.1, y: 0.1, w: 0.05, h: 0.03 });
  const check = checkResolution(small.region, normalizeEvidence(cleanEvidence({ textLines: [] })), DEFAULTS);
  assert.equal(check.ok, false);
  assert.equal(check.fatal, true);
  assert.match(check.reason, /可读下限/);
  // 1920 × 0.05 = 96 px wide, below the 160 px minimum.
  assert.equal(check.detail.width, 96);
});

test('分辨率：足够大时通过并给出实际像素尺寸', () => {
  const check = checkResolution(candidate(REGION).region, normalizeEvidence(cleanEvidence()), DEFAULTS);
  assert.equal(check.ok, true);
  assert.equal(check.detail.width, 960);
  assert.equal(check.detail.height, 216);
});

test('分辨率：缺帧尺寸时标 skipped 并扣分，不当成通过', () => {
  const check = checkResolution(
    candidate(REGION).region,
    normalizeEvidence({ textLines: [], fillRatio: 0.2 }),
    DEFAULTS,
  );
  assert.equal(check.ok, true);
  assert.equal(check.skipped, true);
  assert.equal(check.penalty, DEFAULTS.penalties.missingResolution);
});

test('分辨率：优先使用证据里已算好的 regionPixels', () => {
  const check = checkResolution(
    candidate(REGION).region,
    normalizeEvidence({ regionPixels: { width: 200, height: 100 } }),
    DEFAULTS,
  );
  assert.equal(check.ok, true);
  assert.equal(check.detail.width, 200);
});

/* ------------------------------------------------------------------ */
/* Proportion of unrelated content                                        */
/* ------------------------------------------------------------------ */

test('无关内容：播放器 UI 占候选超过阈值时扣分并检出', () => {
  const check = checkIrrelevantContent(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({
      exclusions: [{ bbox: { x: 0.1, y: 0.35, w: 0.5, h: 0.05 }, kind: 'player-ui' }],
    })),
    DEFAULTS,
  );
  assert.equal(check.ok, false);
  assert.match(check.reason, /播放器 UI|水印/);
});

test('无关内容：空白区域（填充率过低）检出', () => {
  const check = checkIrrelevantContent(
    candidate(REGION).region,
    normalizeEvidence(cleanEvidence({ fillRatio: 0.01 })),
    DEFAULTS,
  );
  assert.equal(check.ok, false);
  assert.match(check.reason, /空白/);
});

test('无关内容：没有填充率时标 skipped，不当成"内容满满"', () => {
  const check = checkIrrelevantContent(
    candidate(REGION).region,
    normalizeEvidence({ textLines: [], fillRatio: null }),
    DEFAULTS,
  );
  assert.equal(check.ok, true);
  assert.equal(check.skipped, true);
});

/* ------------------------------------------------------------------ */
/* Shape and area                                                          */
/* ------------------------------------------------------------------ */

test('形状：极端长条（把控制条误当内容）检出', () => {
  const check = checkShape({ x: 0, y: 0.48, w: 1, h: 0.02 }, DEFAULTS);
  assert.equal(check.ok, false);
  assert.match(check.reason, /长宽比/);
});

test('形状：等于整帧（没有裁剪价值）检出', () => {
  const check = checkShape({ x: 0, y: 0, w: 1, h: 1 }, DEFAULTS);
  assert.equal(check.ok, false);
  assert.match(check.reason, /面积占比/);
});

test('形状：正常题目框通过', () => {
  assert.equal(checkShape(REGION, DEFAULTS).ok, true);
});

/* ------------------------------------------------------------------ */
/* `evaluateCandidate` aggregation                                         */
/* ------------------------------------------------------------------ */

test('evaluateCandidate：证据齐备的干净候选通过，分数为 1 且无违规', () => {
  const result = evaluateCandidate(candidate(REGION), cleanEvidence());
  assert.equal(result.ok, true);
  assert.equal(result.score, 1);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.skipped, []);
});

test('evaluateCandidate：被截断的候选不通过且记录致命违规', () => {
  const result = evaluateCandidate(candidate(REGION), cleanEvidence({
    textLines: [{ bbox: { x: 0.45, y: 0.23, w: 0.4, h: 0.04 }, groupId: 'g1' }],
  }));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.id === 'truncated-text' && v.fatal));
  assert.ok(result.score < DEFAULTS.minScore);
});

test('evaluateCandidate：多条非致命违规累加扣分，可能跌破阈值', () => {
  const result = evaluateCandidate(candidate(REGION), cleanEvidence({
    fillRatio: 0.01,
    figureBlocks: [{ bbox: { x: 0.4, y: 0.25, w: 0.3, h: 0.1 } }],
  }));
  assert.equal(result.violations.length >= 2, true);
  assert.ok(result.score < 1);
});

test('evaluateCandidate：缺证据不会得到满分（未核对项扣分）', () => {
  const bare = evaluateCandidate(candidate(REGION), { frameWidth: 1920, frameHeight: 1080 });
  assert.ok(bare.score < 1, '没有文本/图形/填充率证据时不该是满分');
  assert.ok(bare.skipped.length > 0);
  for (const id of bare.skipped) {
    assert.ok(bare.reasons.some((r) => r.includes(id)), `未核对项应在 reasons 里说明：${id}`);
  }
});

test('evaluateCandidate：缺少候选或区域时抛错，不静默返回通过', () => {
  assert.throws(() => evaluateCandidate(null, {}), /缺少候选/);
  assert.throws(() => evaluateCandidate({ id: 'x' }, {}), /缺少候选/);
});

test('evaluateCandidate：文本行缺 bbox 时抛错（没有几何就判不了截断）', () => {
  assert.throws(
    () => evaluateCandidate(candidate(REGION), { textLines: [{ text: '没有坐标' }] }),
    /缺少 bbox/,
  );
});

test('evaluateCandidate：结果不影响候选本身（只判不改）', () => {
  const cand = candidate(REGION);
  const snapshot = JSON.stringify(cand);
  evaluateCandidate(cand, cleanEvidence({ fillRatio: 0.01 }));
  assert.equal(JSON.stringify(cand), snapshot);
});

/* ------------------------------------------------------------------ */
/* `decide`: acceptance and fallback                                       */
/* ------------------------------------------------------------------ */

test('decide：没有候选时回退整帧', () => {
  const result = decide([], {});
  assert.equal(result.fallback, 'full-frame');
  assert.deepEqual(result.accepted, []);
  assert.match(result.reasons.join(''), /回退整帧/);
});

test('decide：全部候选未通过时回退整帧，不当成"没有值得裁的内容"', () => {
  const cand = candidate(REGION);
  const result = decide([cand], {
    evidence: { frameWidth: 320, frameHeight: 180, textLines: [], fillRatio: 0.3 },
  });
  assert.equal(result.fallback, 'full-frame');
  assert.equal(result.accepted.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.ok(result.rejected[0].violations.length > 0);
});

test('decide：通过且高置信的候选被接受，不回退', () => {
  const cand = candidate(REGION);
  const result = decide([cand], { evidence: cleanEvidence() });
  assert.equal(result.fallback, null);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0].candidate.id, cand.id);
  assert.equal(result.needsReview.length, 0);
});

test('decide：置信不足（未核对项扣分）时接收但标记待复核，且不回退', () => {
  const cand = candidate(REGION);
  // Missing text/fill-ratio evidence: all fatal checks pass, but unverified items reduce the score below `confidentScore`.
  const result = decide([cand], { evidence: { frameWidth: 1920, frameHeight: 1080 } });
  assert.equal(result.accepted.length, 1, '内容过了致命项检查，应保留');
  assert.equal(result.needsReview.length, 1, '置信不足必须标记待复核');
  assert.equal(result.fallback, null);
  assert.match(result.reasons.join(''), /待复核/);
});

test('decide：多候选按分数降序，最可信的排第一', () => {
  const tight = candidate({ x: 0.15, y: 0.22, w: 0.4, h: 0.16 });
  const loose = candidate({ x: 0.05, y: 0.1, w: 0.9, h: 0.8 });
  const result = decide([loose, tight], { evidence: cleanEvidence() });
  assert.ok(result.accepted.length >= 1);
  const scores = result.accepted.map((entry) => entry.score);
  assert.deepEqual(scores, scores.slice().sort((a, b) => b - a));
});

test('decide：证据可按候选给出（每帧证据不同）', () => {
  const a = candidate({ x: 0.1, y: 0.2, w: 0.5, h: 0.2 });
  const b = candidate({ x: 0.1, y: 0.5, w: 0.5, h: 0.2 });
  const result = decide([a, b], {
    evidence: (cand) => (cand.id === a.id ? cleanEvidence() : cleanEvidence({ fillRatio: 0.001 })),
  });
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].candidate.id, b.id);
  assert.equal(result.accepted.length, 1);
});

test('decide：证据可按 Map 给出', () => {
  const cand = candidate(REGION);
  const map = new Map([[cand.id, cleanEvidence()]]);
  const result = decide([cand], { evidence: map });
  assert.equal(result.accepted.length, 1);
});

test('decide：阈值可覆盖（更严的 minScore 让边界候选被拒）', () => {
  const cand = candidate(REGION);
  const evidence = { frameWidth: 1920, frameHeight: 1080, textLines: INSIDE_LINES, fillRatio: 0.25 };
  const lenient = decide([cand], { evidence });
  assert.equal(lenient.accepted.length, 1);
  const strict = decide([cand], { evidence, thresholds: { minScore: 0.99 } });
  assert.equal(strict.accepted.length, 0);
  assert.equal(strict.fallback, 'full-frame');
});

test('decide：不修改传入的候选数组', () => {
  const a = candidate({ x: 0.1, y: 0.2, w: 0.5, h: 0.2 });
  const b = candidate({ x: 0.15, y: 0.22, w: 0.4, h: 0.16 });
  const list = [a, b];
  const snapshot = JSON.stringify(list);
  decide(list, { evidence: cleanEvidence() });
  assert.equal(JSON.stringify(list), snapshot);
});

test('表格候选不做相邻题判定：多组单元格文字是正常形态', () => {
  const lines = [
    { bbox: { x: 0.13, y: 0.23, w: 0.1, h: 0.04 }, groupId: 'g1' },
    { bbox: { x: 0.25, y: 0.23, w: 0.1, h: 0.04 }, groupId: 'g2' },
    { bbox: { x: 0.37, y: 0.23, w: 0.1, h: 0.04 }, groupId: 'g3' },
  ];
  const result = evaluateCandidate(
    candidate(REGION, { kind: VISUAL_KIND.TABLE }),
    cleanEvidence({ textLines: lines }),
  );
  assert.equal(result.ok, true, result.violations.map((v) => v.reason).join('；'));
  assert.ok(result.checks.some((check) => check.id === 'adjacent-question' && check.skipped === true));
});
