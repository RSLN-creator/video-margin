'use strict';

/**
 * Crop-completeness validation: determine whether an image represents the entire intended region of the frame.
 *
 * This module contains **pure decision logic**. It accepts a candidate region and evidence about the content within it,
 * and returns an accept/reject decision, score breakdown, and violations. It does not crop images, persist assets, or read pixels,
 * and requires no vision model; the first version uses deterministic checks only.
 *
 * Why validation must be deterministic rather than delegated to a model:
 * The specification requires avoiding a complex, expensive model pipeline in the first version. More importantly,
 * the two error directions have different costs: falsely accepting an incomplete image may omit a formula line from the board,
 * which the user may not notice; falsely rejecting a complete image only triggers a full-frame fallback, which preserves the content.
 * Therefore, all checks fail conservatively when uncertain; never loosen them merely to increase automation.
 *
 * Data flow:
 *   candidate (output of createCropCandidate)
 *     + evidence (frame size, text lines, graphic blocks, excluded regions, optional fill ratio)
 *     -> evaluateCandidate -> check each criterion -> { ok, score, violations, reasons }
 *     -> decide(candidates, options) -> { accepted, rejected, fallback }
 *
 * Invariants:
 *   - `ok: true` is allowed only when every fatal check passes. Missing evidence is not a pass:
 *     record every unchecked item in reasons and reduce the score; do not skip checks because data is missing.
 *   - When evidence is insufficient, decide must return `fallback: 'full-frame'` or place the candidate in needs-review,
 *     and **must not** accept a low-scoring candidate just to keep the pipeline moving.
 *   - This module does not modify candidates or create new regions. The caller constructs full-frame fallback candidates through
 *     `visual-region-planner.fullFrameCandidate()` so this module cannot create assets implicitly.
 */

/**
 * Default thresholds.
 *
 * Rationale for the thresholds:
 *   - minRegionWidthPx 160 / minRegionHeightPx 90: the smallest readable board unit is roughly one formula line
 *     or one circuit-symbol group; below this size, enlarging the crop in Obsidian still produces an unreadable blur.
 *   - minSidePx 48: a side shorter than 48 pixels cannot contain a recognizable symbol.
 *   - truncationTolerance 0.02: layout boxes naturally differ from actual ink bounds by 1–2%;
 *     without this tolerance, nearly every text line would be classified as truncated.
 *   - edgeTolerance 0.015: a figure touching the region boundary is treated as clipped; figures do not have the same whitespace margin as text.
 *   - minFigureInsideRatio 0.2: when less than one fifth of a figure lies inside the region, it is likely a neighboring figure touching the boundary,
 *     not evidence that the intended figure was clipped. Do not report it below this ratio; otherwise text candidates for every question could be
 *     rejected because of an adjacent circuit diagram, forcing full-frame fallback. Above one fifth, treat it as a partially included figure;
 *     this is a real defect because readers could misunderstand a figure that is only half visible.
 *   - minFillRatio 0.06: minimum fraction of non-background pixels. A nearly empty region indicates that the crop contains only blank margins.
 *   - adjacentGapRatio 2.5: when the gap between text rows exceeds 2.5 times the row height, the blank area likely contains omitted content,
 *     indicating that the crop spans across another paragraph.
 *   - maxExclusionRatio 0.12: if player UI or a watermark covers more than 12% of the candidate, do not treat it as a content image.
 *   - minScore 0.62: reject lower scores. confidentScore 0.8: accept scores between the two thresholds only with a needs-review marker.
 *   - maxArea 0.98: a candidate covering almost the entire frame has no crop value; full-frame fallback is handled separately.
 *   - minAspect 0.35 / maxAspect 8: extreme strips are unreadable and usually indicate that a control bar was mistaken for content.
 *
 * A missing field and an empty array are different facts; this distinction determines whether a score is trustworthy:
 *   - an explicit `figureBlocks: []` means the upstream extractor checked and found no figure blocks;
 *     the figure-edge check was completed, so do not penalize it;
 *   - when the upstream extractor omits the `figureBlocks` key, we do not know whether figures are present;
 *     the figure-edge check is unverified and must incur the corresponding missing-evidence penalty.
 * Treating these states as equivalent would let an entirely missing evidence set receive a perfect score, turning missing evidence into a false pass.
 */
const DEFAULTS = Object.freeze({
  minRegionWidthPx: 160,
  minRegionHeightPx: 90,
  minSidePx: 48,
  truncationTolerance: 0.02,
  edgeTolerance: 0.015,
  minFigureInsideRatio: 0.2,
  minFillRatio: 0.06,
  adjacentGapRatio: 2.5,
  maxExclusionRatio: 0.12,
  maxArea: 0.98,
  minArea: 0.004,
  minAspect: 0.35,
  maxAspect: 8,
  minScore: 0.62,
  confidentScore: 0.8,
  /**
   * Penalty table.
   *
   * Set violation penalties according to the consequence of a false pass: clipped text, neighboring questions, and insufficient resolution can directly
   * produce a misleading image and receive the largest penalties; shape and content-bound issues mainly affect appearance and receive smaller penalties.
   *
   * Missing-evidence penalties total 0.27, meaning that **a candidate with no supporting evidence can score at most 0.73**.
   * 0.73 is above minScore (fatal checks may pass and the content may be usable) but below confidentScore
   * (so the candidate must be marked for review). This balance is intentional: it ensures that unchecked items
   * are never treated as high-confidence results without automatically rejecting every geometry-only candidate.
   */
  penalties: Object.freeze({
    truncatedText: 0.6,
    adjacentQuestion: 0.5,
    lowResolution: 0.6,
    blankRegion: 0.3,
    exclusionOverlap: 0.3,
    extremeAspect: 0.25,
    outsideContentBand: 0.3,
    areaOutOfRange: 0.4,
    missingTextLines: 0.15,
    missingFigureBlocks: 0.05,
    missingResolution: 0.05,
    missingFillRatio: 0.05,
    missingContentBox: 0.02,
  }),
});

const areaOf = (box) => Math.max(0, box.w) * Math.max(0, box.h);
const round4 = (value) => Math.round(value * 10000) / 10000;
const pct = (value) => `${Math.round(value * 1000) / 10}%`;

function intersectBox(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  if (right - x <= 0 || bottom - y <= 0) return null;
  return { x, y, w: right - x, h: bottom - y };
}

/** Fraction of target area covered by cover. */
function overlapFraction(target, cover) {
  const area = areaOf(target);
  if (area <= 0) return 0;
  const inter = intersectBox(target, cover);
  return inter ? areaOf(inter) / area : 0;
}

/** Convert a normalized text line into a validated rectangle. Throw when bbox is missing; clipping cannot be assessed without geometry. */
function normalizeLines(lines, label = 'textLines') {
  if (!Array.isArray(lines)) return [];
  return lines.map((line, i) => {
    // Accept a bare rectangle only when it can be identified unambiguously by a finite x coordinate.
    const raw = line?.bbox ?? (Number.isFinite(line?.x) ? line : null);
    if (!raw || typeof raw !== 'object') throw new Error(`evidence.${label}[${i}] 缺少 bbox`);
    for (const key of ['x', 'y', 'w', 'h']) {
      if (!Number.isFinite(raw[key])) throw new Error(`evidence.${label}[${i}].bbox.${key} 必须为有限数`);
    }
    if (raw.w <= 0 || raw.h <= 0) throw new Error(`evidence.${label}[${i}].bbox 宽高必须为正数`);
    return {
      bbox: { x: raw.x, y: raw.y, w: raw.w, h: raw.h },
      text: String(line?.text ?? ''),
      groupId: line?.groupId ?? line?.id ?? null,
      kind: line?.kind ?? null,
    };
  });
}

function normalizeBoxes(list, label) {
  if (!Array.isArray(list)) return [];
  return list.map((item, i) => {
    const raw = item?.bbox ?? (Number.isFinite(item?.x) ? item : null);
    if (!raw || typeof raw !== 'object') throw new Error(`evidence.${label}[${i}] 缺少 bbox`);
    for (const key of ['x', 'y', 'w', 'h']) {
      if (!Number.isFinite(raw[key])) throw new Error(`evidence.${label}[${i}].bbox.${key} 必须是有限数`);
    }
    return { bbox: { x: raw.x, y: raw.y, w: raw.w, h: raw.h }, kind: item?.kind ?? null, textDensity: item?.textDensity ?? null };
  });
}

/**
 * Content evidence.
 *
 * Fields are optional, but every omitted field must be reported as an unchecked item:
 *   frameWidth / frameHeight  Original frame dimensions in pixels, used for resolution checks
 *   regionPixels              Pixel dimensions {width,height} of the cropped region, if already computed upstream
 *   textLines                 Per-line text boxes in the same coordinate space as the frame: [{bbox, text?, groupId?, kind?}]
 *   textBlocks                Merged layout text blocks, not OCR lines: [{bbox, id?, kind?, lines?}]
 *   figureBlocks              Connected figure or formula regions: [{bbox, kind?}]
 *
 * Only textLines support per-line checks. textBlocks provide coarse block-boundary checks and retain the unchecked-evidence penalty.
 *   exclusions                Excluded regions such as player UI, letterboxing, and watermarks: [{bbox, kind}]
 *   contentBox                Valid content bounds after removing letterboxing; defaults to the full frame
 *   fillRatio                 Ratio of non-background pixels in the region, from 0 to 1, supplied by upstream pixel statistics
 *
 * `provided` records whether the upstream stage supplied each field, which is used to identify unchecked criteria.
 * An explicitly supplied empty array is different from an omitted field.
 */
function normalizeEvidence(evidence) {
  const input = evidence && typeof evidence === 'object' ? evidence : {};
  const frameWidth = Number.isInteger(input.frameWidth) && input.frameWidth > 0 ? input.frameWidth : null;
  const frameHeight = Number.isInteger(input.frameHeight) && input.frameHeight > 0 ? input.frameHeight : null;
  const hasRegionPixels = Boolean(input.regionPixels)
    && Number.isFinite(input.regionPixels.width) && Number.isFinite(input.regionPixels.height);
  return {
    frameWidth,
    frameHeight,
    regionPixels: hasRegionPixels
      ? { width: Number(input.regionPixels.width), height: Number(input.regionPixels.height) }
      : null,
    textLines: normalizeLines(input.textLines, 'textLines'),
    textBlocks: normalizeLines(input.textBlocks, 'textBlocks'),
    figureBlocks: normalizeBoxes(input.figureBlocks, 'figureBlocks'),
    exclusions: normalizeBoxes(input.exclusions, 'exclusions'),
    contentBox: input.contentBox ? normalizeBoxes([input.contentBox], 'contentBox')[0].bbox : { x: 0, y: 0, w: 1, h: 1 },
    fillRatio: Number.isFinite(input.fillRatio) ? Math.min(1, Math.max(0, input.fillRatio)) : null,
    provided: {
      textLines: Array.isArray(input.textLines),
      textBlocks: Array.isArray(input.textBlocks),
      figureBlocks: Array.isArray(input.figureBlocks),
      // Resolution can be checked using either the frame dimensions or precomputed crop pixel dimensions.
      resolution: Boolean(input.frameWidth) || Boolean(input.frameHeight) || hasRegionPixels,
      fillRatio: Number.isFinite(input.fillRatio),
      contentBox: Boolean(input.contentBox),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Individual checks                                                            */
/* ------------------------------------------------------------------ */

/**
 * Text truncation: determine whether any text line is cut by the crop boundary.
 *
 * A text line is clipped when it intersects the region but is not fully contained; a non-zero intersection means the line
 * is part of the candidate, while incomplete containment means it extends beyond the boundary. Ignore extensions within 2% as layout jitter.
 */
function checkTruncatedText(region, evidence, options) {
  const hasLines = evidence.provided.textLines;
  const hasBlocks = evidence.provided.textBlocks;
  const geometry = hasLines ? evidence.textLines : evidence.textBlocks;
  if (!hasLines && !hasBlocks) {
    return {
      id: 'truncated-text',
      ok: true,
      skipped: true,
      penalty: options.penalties.missingTextLines,
      reason: '没有逐行文字框或版面文本块证据，文字边界未核对',
    };
  }
  if (!geometry.length) {
    // An explicit empty array means the extractor checked and found no text; it is not equivalent to a missing field.
    return { id: 'truncated-text', ok: true, reason: hasLines ? '证据中无文本行' : '版面提取器未检测到文本块' };
  }
  const cut = [];
  for (const item of geometry) {
    if (!intersectBox(region, item.bbox)) continue;
    const inside = overlapFraction(item.bbox, region);
    if (inside < 1 - options.truncationTolerance) cut.push({ ...item, inside });
  }
  if (cut.length) {
    const worst = cut.reduce((min, item) => Math.min(min, item.inside), 1);
    return {
      id: 'truncated-text',
      ok: false,
      fatal: true,
      penalty: options.penalties.truncatedText,
      detail: { cutItems: cut.length, granularity: hasLines ? 'line' : 'block', worstContained: round4(worst) },
      reason: hasLines
        ? `${cut.length} 行文字被边界切断（最严重只剩 ${pct(worst)} 在区域内）`
        : `${cut.length} 个版面文本块被边界切断（仅有块级几何证据，最严重只剩 ${pct(worst)} 在区域内）`,
    };
  }
  if (!hasLines) {
    return {
      id: 'truncated-text',
      ok: true,
      skipped: true,
      penalty: options.penalties.missingTextLines,
      reason: '已按版面文本块边界检查，但没有逐行文字框，细粒度文字截断仍未核对',
    };
  }
  return { id: 'truncated-text', ok: true, reason: '' };
}

/** Figure/formula clipping: figures do not have a text-like whitespace margin; touching the crop boundary means strokes may be cut. */
function checkClippedFigure(region, evidence, options) {
  if (!evidence.provided.figureBlocks && !evidence.figureBlocks.length) {
    return {
      id: 'clipped-figure',
      ok: true,
      skipped: true,
      penalty: options.penalties.missingFigureBlocks,
      reason: '没有图形块证据，触边未核对',
    };
  }
  if (!evidence.figureBlocks.length) {
    return { id: 'clipped-figure', ok: true, reason: '证据中无图形块' };
  }
  const tol = options.edgeTolerance;
  const clipped = [];
  for (const block of evidence.figureBlocks) {
    if (!intersectBox(region, block.bbox)) continue;
    const inside = overlapFraction(block.bbox, region);
    if (inside >= 1 - tol) continue;
    // Check only blocks that should be fully included but are clipped by the region boundary. Require substantial intersection so nearby figures merely touching the candidate are not reported.
    if (inside < options.minFigureInsideRatio) continue;
    clipped.push({ ...block, inside });
  }
  if (!clipped.length) return { id: 'clipped-figure', ok: true, reason: '' };
  return {
    id: 'clipped-figure',
    ok: false,
    fatal: false,
    detail: { clipped: clipped.length, worstContained: round4(Math.min(...clipped.map((c) => c.inside))) },
    reason: `${clipped.length} 个图形块被边界切割（最严重只剩 ${pct(Math.min(...clipped.map((c) => c.inside)))}）`,
  };
}

/** Vertical center and height of a text line within the region, used to detect neighboring content. */
function containedLines(region, evidence) {
  return evidence.textLines
    .filter((line) => overlapFraction(line.bbox, region) >= 1 - 1e-6)
    .sort((a, b) => a.bbox.y - b.bbox.y);
}

/**
 * Accidental inclusion of an adjacent question.
 *
 * Use two criteria, preferring explicit grouping evidence:
 *   1. groupId: text lines carry group IDs produced by the planner. If the region fully contains two or more groups,
 *      the crop contains multiple questions.
 *   2. Geometric fallback: when groupId is unavailable, inspect vertical gaps between text lines inside the region. A gap
 *      larger than adjacentGapRatio times the line height suggests omitted content between the lines, meaning the region spans
 *      another text block. This is a typical over-crop produced by full-band candidates.
 */
function checkAdjacentQuestion(region, evidence, options) {
  if (!evidence.provided.textLines && !evidence.textLines.length) {
    // Without text lines, adjacent-question inclusion cannot be evaluated. This is one of the most consequential checks in the pipeline,
    // so it shares the missingTextLines penalty with truncation rather than applying the same penalty twice.
    return {
      id: 'adjacent-question',
      ok: true,
      skipped: true,
      reason: evidence.provided.textBlocks
        ? '有版面文本块框，但没有逐行分组证据，相邻题未核对'
        : '没有文本行证据，相邻题未核对',
    };
  }
  const lines = containedLines(region, evidence);
  if (!lines.length) return { id: 'adjacent-question', ok: true, reason: '区内没有完整文本行' };

  const groups = new Set(lines.map((line) => line.groupId).filter((id) => id !== null && id !== undefined));
  if (groups.size > 1) {
    return {
      id: 'adjacent-question',
      ok: false,
      fatal: true,
      penalty: options.penalties.adjacentQuestion,
      detail: { groups: groups.size },
      reason: `区内含 ${groups.size} 组不同文本块（误含相邻题目）`,
    };
  }

  const medianHeight = lines.map((line) => line.bbox.h).sort((a, b) => a - b)[Math.floor(lines.length / 2)];
  let widestGap = 0;
  for (let i = 0; i < lines.length - 1; i += 1) {
    const gap = lines[i + 1].bbox.y - (lines[i].bbox.y + lines[i].bbox.h);
    if (gap > widestGap) widestGap = gap;
  }
  const limit = options.adjacentGapRatio * medianHeight;
  if (widestGap > limit) {
    return {
      id: 'adjacent-question',
      ok: false,
      fatal: true,
      penalty: options.penalties.adjacentQuestion,
      detail: { widestGap: round4(widestGap), limit: round4(limit), medianHeight: round4(medianHeight) },
      reason: `区内行间距 ${round4(widestGap)} 超过行高 ${round4(medianHeight)} 的 ${options.adjacentGapRatio} 倍，跨过了别的段落`,
    };
  }
  return { id: 'adjacent-question', ok: true, reason: '' };
}

/** Resolution: the crop must contain enough pixels to remain readable. Apply the unchecked-evidence penalty when frame dimensions are missing; never assume a pass. */
function checkResolution(region, evidence, options) {
  let width = evidence.regionPixels?.width ?? null;
  let height = evidence.regionPixels?.height ?? null;
  if (width === null && evidence.frameWidth && evidence.frameHeight) {
    width = Math.round(region.w * evidence.frameWidth);
    height = Math.round(region.h * evidence.frameHeight);
  }
  if (width === null || height === null) {
    return {
      id: 'resolution',
      ok: true,
      skipped: true,
      penalty: options.penalties.missingResolution,
      reason: '未提供帧像素尺寸，分辨率未核对',
    };
  }
  if (width < options.minRegionWidthPx || height < options.minRegionHeightPx
    || width < options.minSidePx || height < options.minSidePx) {
    return {
      id: 'resolution',
      ok: false,
      fatal: true,
      detail: { width, height, minWidth: options.minRegionWidthPx, minHeight: options.minRegionHeightPx },
      reason: `裁剪尺寸 ${width}×${height} 低于可读下限 ${options.minRegionWidthPx}×${options.minRegionHeightPx}`,
    };
  }
  return { id: 'resolution', ok: true, detail: { width, height }, reason: '' };
}

/** Irrelevant content: combine exclusion coverage and blank-area ratio; both indicate that little meaningful content remains in the region. */
function checkIrrelevantContent(region, evidence, options) {
  const violations = [];
  let penalty = 0;
  let skipped = false;

  let exclusionArea = 0;
  for (const item of evidence.exclusions) {
    const inter = intersectBox(region, item.bbox);
    if (inter) exclusionArea += areaOf(inter);
  }
  const exclusionRatio = areaOf(region) > 0 ? Math.min(1, exclusionArea / areaOf(region)) : 0;
  if (exclusionRatio > options.maxExclusionRatio) {
    violations.push(`播放器 UI/水印占 ${pct(exclusionRatio)}`);
    penalty += options.penalties.exclusionOverlap;
  }

  if (evidence.fillRatio === null) {
    skipped = true;
    penalty += options.penalties.missingFillRatio;
  } else if (evidence.fillRatio < options.minFillRatio) {
    violations.push(`区内非背景占比仅 ${pct(evidence.fillRatio)}，基本是空白`);
    penalty += options.penalties.blankRegion;
  }

  if (!violations.length) {
    return {
      id: 'irrelevant-content',
      ok: true,
      skipped,
      penalty,
      reason: skipped ? '没有像素填充率，空白占比未核对' : '',
      detail: { exclusionRatio: round4(exclusionRatio), fillRatio: evidence.fillRatio },
    };
  }
  return {
    id: 'irrelevant-content',
    ok: false,
    fatal: false,
    penalty,
    detail: { exclusionRatio: round4(exclusionRatio), fillRatio: evidence.fillRatio },
    reason: violations.join('；'),
  };
}

/** Whether the crop extends beyond the content bounds; an extension indicates that blank letterboxed margins were included. */
function checkContentBand(region, evidence, options) {
  const band = evidence.contentBox;
  if (!evidence.provided.contentBox) {
    return {
      id: 'content-band',
      ok: true,
      skipped: true,
      penalty: options.penalties.missingContentBox,
      reason: '没有内容带信息，按整帧处理',
    };
  }
  const inside = overlapFraction(region, band);
  if (inside < 1 - options.edgeTolerance) {
    return {
      id: 'content-band',
      ok: false,
      fatal: false,
      penalty: options.penalties.outsideContentBand,
      detail: { inside: round4(inside) },
      reason: `区域只有 ${pct(inside)} 落在内容带内，越过了画面有效区`,
    };
  }
  return { id: 'content-band', ok: true, reason: '' };
}

/** Area and aspect ratio: very small regions contain little information, very large regions are effectively uncropped, and extreme strips are unreadable. */
function checkShape(region, options) {
  const area = areaOf(region);
  const aspect = region.h > 0 ? region.w / region.h : Infinity;
  if (area < options.minArea || area > options.maxArea) {
    return {
      id: 'shape',
      ok: false,
      fatal: false,
      penalty: options.penalties.areaOutOfRange,
      detail: { area: round4(area), aspect: round4(aspect) },
      reason: `面积占比 ${pct(area)} 不在合理区间 [${pct(options.minArea)}, ${pct(options.maxArea)}]`,
    };
  }
  if (aspect < options.minAspect || aspect > options.maxAspect) {
    return {
      id: 'shape',
      ok: false,
      fatal: false,
      penalty: options.penalties.extremeAspect,
      detail: { area: round4(area), aspect: round4(aspect) },
      reason: `长宽比 ${round4(aspect)} 过于极端（合理区间 ${options.minAspect}–${options.maxAspect}）`,
    };
  }
  return { id: 'shape', ok: true, detail: { area: round4(area), aspect: round4(aspect) }, reason: '' };
}

/* ------------------------------------------------------------------ */
/* Main entry point                                                   */
/* ------------------------------------------------------------------ */

/**
 * Evaluate the completeness of one crop candidate.
 *
 * @param {object} candidate Result of createCropCandidate()
 * @param {object} evidence See normalizeEvidence(); decide() may also provide {evidence:..., siblings:...}.
 * @param {object} [options] Overrides for DEFAULTS
 * @returns {{ok:boolean, score:number, violations:Array, reasons:Array, checks:Array, skipped:Array}}
 */
function evaluateCandidate(candidate, evidence, options = {}) {
  if (!candidate || !candidate.region) throw new Error('evaluateCandidate 缺少候选或候选区域');
  const opts = {
    ...DEFAULTS,
    ...options,
    penalties: { ...DEFAULTS.penalties, ...(options.penalties || {}) },
  };
  const normalized = normalizeEvidence(evidence);
  const region = candidate.region;

  const checks = [
    checkTruncatedText(region, normalized, opts),
    checkClippedFigure(region, normalized, opts),
    // A table is by definition one region holding several groups of cell text, so treating several
    // groups as a leaked neighbouring problem rejected every table (a measured 5x3 table had 3 text rows).
    candidate.kind === 'table'
      ? { id: 'adjacent-question', ok: true, skipped: true, reason: '表格候选不适用相邻题判定' }
      : checkAdjacentQuestion(region, normalized, opts),
    checkResolution(region, normalized, opts),
    checkIrrelevantContent(region, normalized, opts),
    checkContentBand(region, normalized, opts),
    checkShape(region, opts),
  ];

  const violations = [];
  const reasons = [];
  const skipped = [];
  let penalty = 0;
  let fatal = false;

  for (const check of checks) {
    // Apply penalties only to checks that report them: a violation represents the cost of a false pass, while an unchecked item represents
    // how much remains unknown about the image. Both reduce the score and are not interchangeable.
    penalty += Number(check.penalty ?? 0);
    if (check.skipped) {
      skipped.push(check.id);
      if (check.reason) reasons.push(`${check.id}：${check.reason}（未核对）`);
    }
    if (check.ok) continue;
    violations.push({ id: check.id, fatal: Boolean(check.fatal), reason: check.reason, detail: check.detail ?? null });
    reasons.push(`${check.id}：${check.reason}`);
    if (check.fatal) fatal = true;
    // Violations already contribute their penalty above; do not subtract the same penalty a second time here.
  }

  const score = round4(Math.max(0, 1 - penalty));
  const ok = !fatal && violations.length === 0 && score >= opts.minScore;

  return {
    ok,
    score,
    violations,
    reasons,
    checks,
    skipped,
    candidateId: candidate.id,
  };
}

/**
 * Choose among candidate regions.
 *
 * Fallback rules (do not change the order):
 *   1. No candidates -> full-frame fallback. When no region is trustworthy, the full frame at least preserves all content.
 *   2. Candidates exist but none pass -> full-frame fallback.
 *   3. A candidate passes but scores below confidentScore -> accept it with needsReview.
 *      This is not a permissive bypass: fatal checks passed, but confidence is limited, so the user can inspect the result.
 *
 * @param {Array} candidates
 * @param {object} [options]
 * @param {object|Function|Map} [options.evidence] Shared evidence, a per-candidate evidence callback, or an ID-to-evidence Map
 * @param {object} [options.thresholds] Overrides for DEFAULTS
 * @returns {{accepted:Array, rejected:Array, needsReview:Array, fallback:'full-frame'|null, reasons:string[]}}
 */
function decide(candidates, options = {}) {
  const thresholds = { ...DEFAULTS, ...(options.thresholds || {}) };
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];

  const evidenceFor = (candidate) => {
    const source = options.evidence;
    if (!source) return {};
    if (typeof source === 'function') return source(candidate) ?? {};
    if (source instanceof Map) return source.get(candidate.id) ?? {};
    return source;
  };

  if (!list.length) {
    return {
      accepted: [],
      rejected: [],
      needsReview: [],
      fallback: 'full-frame',
      reasons: ['没有候选区域，回退整帧'],
    };
  }

  const accepted = [];
  const rejected = [];
  const needsReview = [];

  for (const candidate of list) {
    const result = evaluateCandidate(candidate, evidenceFor(candidate), thresholds);
    const entry = {
      candidate,
      ok: result.ok,
      score: result.score,
      violations: result.violations,
      reasons: result.reasons,
      skipped: result.skipped,
    };
    if (!result.ok) {
      rejected.push(entry);
      continue;
    }
    if (result.score < thresholds.confidentScore) {
      needsReview.push(entry);
      accepted.push(entry);
      continue;
    }
    accepted.push(entry);
  }

  // Sort by descending score; callers usually need only the most trustworthy candidate.
  accepted.sort((a, b) => b.score - a.score || b.candidate.region.h - a.candidate.region.h);
  rejected.sort((a, b) => b.score - a.score);

  const reasons = [];
  if (!accepted.length) {
    reasons.push(`全部 ${rejected.length} 个候选未通过完整性判定，回退整帧`);
    return { accepted, rejected, needsReview, fallback: 'full-frame', reasons };
  }
  if (needsReview.length) {
    reasons.push(`${needsReview.length} 个候选通过致命项但置信度不足，标记待复核`);
  }
  return { accepted, rejected, needsReview, fallback: null, reasons };
}

module.exports = {
  DEFAULTS,
  normalizeEvidence,
  evaluateCandidate,
  decide,
  checkTruncatedText,
  checkClippedFigure,
  checkAdjacentQuestion,
  checkResolution,
  checkIrrelevantContent,
  checkContentBand,
  checkShape,
  containedLines,
  overlapFraction,
  intersectBox,
};
