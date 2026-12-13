'use strict';

/**
 * Visual region planner: turn frame-layout cues into crop candidates worth evaluating.
 *
 * This module contains **pure geometry and ranking logic**. It accepts extracted layout cues
 * (OCR text boxes, figure components, and player-UI exclusion zones) and returns normalized crop candidates.
 * Each candidate is validated by `contracts.createCropCandidate` and includes explainable score components.
 * It does not access the DOM, canvas, pixel data, or network; those are adapter-layer responsibilities.
 *
 * Data flow:
 *   layout (coordinate space + text blocks + figure blocks + exclusion zones)
 *     -> normalizeLayout (normalize to 0..1; reject out-of-range coordinates)
 *     -> mergeTextBlocks (merge vertically adjacent, horizontally overlapping blocks into question/text groups)
 *     -> expand each group at four scales: base / padded / row / band
 *     -> fitRegion (clip to content bounds, trim player UI bands, and discard candidates covered by watermarks or letterboxing)
 *     -> scoreRegion (weighted completeness, coverage, centering, and area suitability)
 *     -> same-kind NMS + ID deduplication -> sort by score
 *
 * Invariants:
 *   - Coordinates are always normalized (0..1) against the **original video frame**. Pixel coordinates require frameWidth/frameHeight
 *     for conversion; reject missing dimensions rather than guessing, which would systematically shift every region.
 *   - Reject coordinates beyond REGION_EPSILON instead of clamping them; an out-of-range value means the upstream coordinate space is wrong,
 *     and silent clamping would push candidates against the frame edge and produce plausible-looking but incorrect results.
 *   - Candidate IDs depend only on frame identity and the quantized region, **not the score**. A scoring update must not change the ID,
 *     or the same region would be persisted as a duplicate asset.
 *   - This module does not decide whether an image may be embedded in a note; that is the responsibility of ai/visual-completeness.js.
 *     It only proposes regions worth evaluating. Multiple scales are intentional alternatives, not redundant output.
 */

const {
  VISUAL_KIND,
  REGION_EPSILON,
  createVisualRegion,
  createCropCandidate,
  cropCandidateId,
  regionIoU,
} = require('../contracts');

/** Planner algorithm version, written to visualAsset.provenance so the crop strategy can be traced. */
const PLANNER_VERSION = 'visual-region-planner/1';

/**
 * Default parameters.
 *
 * Rationale for these values:
 *   - margin 0.02: the base scale follows the detected content bounds closely and can cut off stroke edges;
 *     a 2% margin is about 21 px at 1080p, enough to preserve whitespace around a text line without including adjacent lines.
 *   - nmsIou 0.75: when two detected components cover the same figure, their IoU is usually > 0.8;
 *     0.75 suppresses these duplicates while preserving genuinely different extents such as a base box versus a slightly larger box (IoU is often < 0.7).
 *   - minSidePx 24: a crop with a shorter side below 24 px is unreadable at practical display sizes.
 *   - mergeGapRatio 0.6: a row gap greater than 60% of the line height usually indicates a paragraph or block boundary, not the same question.
 *   - mergeOverlapRatio 0.3: side-by-side columns have zero horizontal overlap, so this threshold prevents them from being merged.
 *   - maxFigureTextDensity 0.25: if text covers more than one quarter of a figure block, it is usually a full text page;
 *     cropping it as a figure would produce an image almost as large as the full frame, with little value.
 *   - exclusionShrinkRatio 0.9: player UI bars usually span nearly the full width,
 *     so 0.9 detects them without misclassifying a small corner badge as a full-width bar.
 *   - pairMaxGapRatio 0.75: the gap between a question and its figure is usually less than one line height; allowing up to 0.75 times
 *     the shorter block's height captures the pair, while a larger gap risks crossing into the next question.
 *   - pairMinOverlapRatio 0.25: a question and figure must overlap horizontally by at least one quarter to be treated as a pair.
 *     Side-by-side columns (text next to a figure) often have zero overlap and must not be combined.
 *   - pairMargin 0.01: a paired box already contains both blocks, so only a small margin is needed to preserve strokes.
 *     A margin of 0.02 would include the start of an adjacent line and risk pulling in the next question.
 */
const DEFAULTS = Object.freeze({
  margin: 0.02,
  nmsIou: 0.75,
  minSidePx: 24,
  minAreaRatio: 0.004,
  maxAreaRatio: 0.95,
  mergeGapRatio: 0.6,
  mergeOverlapRatio: 0.3,
  pairMaxGapRatio: 0.75,
  pairMinOverlapRatio: 0.25,
  pairMargin: 0.01,
  minFigureArea: 0.02,
  maxFigureTextDensity: 0.25,
  exclusionShrinkRatio: 0.9,
  exclusionEdgeTolerance: 0.02,
  exclusionRejectRatio: 0.5,
  maxCandidates: 12,
  weights: Object.freeze({ completeness: 0.4, coverage: 0.25, centering: 0.15, area: 0.2 }),
  /** Normalized coverage target: the fraction of the region that must be occupied by content to count as full. */
  targetFill: 0.6,
  /** Area suitability range: too small contains little information; too large is effectively uncropped. */
  idealArea: Object.freeze({ min: 0.03, max: 0.55 }),
});

const clamp01 = (value) => Math.min(1, Math.max(0, value));
const areaOf = (box) => Math.max(0, box.w) * Math.max(0, box.h);
const round4 = (value) => Math.round(value * 10000) / 10000;
const fixed3 = (value) => (Math.round(value * 1000) / 1000).toFixed(3);

/* ------------------------------------------------------------------ */
/* Coordinates and rectangles                                                          */
/* ------------------------------------------------------------------ */

/** Intersection of two rectangles; return null when they do not overlap. Do not return a zero-area rectangle that could be treated as valid later. */
function intersectBox(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  if (right - x <= 0 || bottom - y <= 0) return null;
  return { x, y, w: right - x, h: bottom - y };
}

function unionBox(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.w, b.x + b.w);
  const bottom = Math.max(a.y + a.h, b.y + b.h);
  return { x, y, w: right - x, h: bottom - y };
}

/** Expand a rectangle proportionally. Do not clamp it to 0..1 here; fitRegion and createVisualRegion enforce bounds at the appropriate boundary. */
function expandBox(box, margin) {
  return {
    x: box.x - margin,
    y: box.y - margin,
    w: box.w + margin * 2,
    h: box.h + margin * 2,
  };
}

/** Fraction of cover's area that lies inside target. Used to determine whether a region contains an entire block. */
function coveredFraction(target, cover) {
  const area = areaOf(cover);
  if (area <= 0) return 0;
  const inter = intersectBox(target, cover);
  return inter ? areaOf(inter) / area : 0;
}

/** Fraction of target's area covered by cover. Used to measure how much of a candidate is obscured by an exclusion zone. */
function overlapFraction(target, cover) {
  const area = areaOf(target);
  if (area <= 0) return 0;
  const inter = intersectBox(target, cover);
  return inter ? areaOf(inter) / area : 0;
}

/** Horizontal overlap as a fraction of the narrower rectangle's width (for row-alignment checks). */
function horizontalOverlapRatio(a, b) {
  const width = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  if (width <= 0) return 0;
  const ref = Math.min(a.w, b.w);
  return ref > 0 ? width / ref : 0;
}

/** Vertical overlap as a fraction of the shorter rectangle's height (for same-row checks). */
function verticalOverlapRatio(a, b) {
  const height = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (height <= 0) return 0;
  const ref = Math.min(a.h, b.h);
  return ref > 0 ? height / ref : 0;
}

/**
 * Normalize an external bounding box.
 *
 * `coordSpace` must be explicit: OCR usually returns pixels, while some layout analyzers return ratios.
 * A wrong assumption shifts every candidate, so reject missing frameWidth/frameHeight.
 */
function normalizeBox(box, { coordSpace = 'normalized', frameWidth = null, frameHeight = null, label = 'bbox' } = {}) {
  if (!box || typeof box !== 'object') throw new Error(`${label} 缺失`);
  for (const key of ['x', 'y', 'w', 'h']) {
    if (!Number.isFinite(box[key])) throw new Error(`${label}.${key} 必须是有限数`);
  }
  if (box.w <= 0 || box.h <= 0) throw new Error(`${label} 宽高必须为正数`);

  let normalized;
  if (coordSpace === 'pixel') {
    if (!Number.isInteger(frameWidth) || frameWidth <= 0 || !Number.isInteger(frameHeight) || frameHeight <= 0) {
      throw new Error(`${label} 使用像素坐标但缺少有效的 frameWidth/frameHeight，无法换算为归一化坐标`);
    }
    normalized = { x: box.x / frameWidth, y: box.y / frameHeight, w: box.w / frameWidth, h: box.h / frameHeight };
  } else if (coordSpace === 'normalized') {
    normalized = { x: box.x, y: box.y, w: box.w, h: box.h };
  } else {
    throw new Error(`未知的 coordSpace：${coordSpace}（只支持 normalized / pixel）`);
  }

  // A value above 1 indicates an invalid coordinate space or value; reject it rather than clamp it into a false edge-hugging region.
  const limit = 1 + REGION_EPSILON;
  if (normalized.x < -REGION_EPSILON || normalized.y < -REGION_EPSILON
    || normalized.x + normalized.w > limit || normalized.y + normalized.h > limit) {
    throw new Error(`${label} 越界：归一化后必须落在 0..1 内（得到 x=${normalized.x.toFixed(4)}, y=${normalized.y.toFixed(4)}, w=${normalized.w.toFixed(4)}, h=${normalized.h.toFixed(4)}）`);
  }
  // Clamp tiny floating-point errors such as -1e-9 back into range so they do not contaminate later IoU calculations.
  return {
    x: clamp01(normalized.x),
    y: clamp01(normalized.y),
    w: Math.min(1 - clamp01(normalized.x), normalized.w),
    h: Math.min(1 - clamp01(normalized.y), normalized.h),
  };
}

/**
 * Normalize layout cues.
 *
 * Layout fields (all optional; an omitted field means that type of cue is unavailable):
 *   coordSpace   'normalized' (default) | 'pixel'. All bounding boxes share this coordinate space.
 *   contentBox   Content bounds after removing letterboxing. Defaults to the full frame.
 *   textBlocks   [{ id?, bbox, text?, kind? }] Text blocks or text rows returned by OCR/layout analysis.
 *                kind may be 'question', 'equation', or 'text'; if omitted, infer it from the text content.
 *   figureBlocks [{ id?, bbox, kind?, hint?, textDensity? }]
 *                Figure components. textDensity is the text-coverage ratio from 0 to 1 and defaults to 0.
 *   exclusions   [{ bbox, kind: 'player-ui'|'letterbox'|'watermark'|'subtitle'|'other' }]
 *                Image regions that must be excluded (player-ui is a control bar, letterbox is a border, and watermark is a watermark).
 */
function normalizeLayout(layout, { frameWidth = null, frameHeight = null } = {}) {
  const input = layout && typeof layout === 'object' ? layout : {};
  const coordSpace = input.coordSpace === 'pixel' ? 'pixel' : 'normalized';
  const ctx = { coordSpace, frameWidth, frameHeight };
  const full = { x: 0, y: 0, w: 1, h: 1 };

  const contentBox = input.contentBox
    ? normalizeBox(input.contentBox, { ...ctx, label: 'layout.contentBox' })
    : full;

  const textBlocks = (Array.isArray(input.textBlocks) ? input.textBlocks : []).map((block, i) => ({
    id: String(block.id ?? `text-${i}`),
    bbox: normalizeBox(block.bbox, { ...ctx, label: `layout.textBlocks[${i}].bbox` }),
    text: String(block.text ?? ''),
    kind: block.kind ?? null,
  }));

  const figureBlocks = (Array.isArray(input.figureBlocks) ? input.figureBlocks : []).map((block, i) => ({
    id: String(block.id ?? `figure-${i}`),
    bbox: normalizeBox(block.bbox, { ...ctx, label: `layout.figureBlocks[${i}].bbox` }),
    kind: block.kind ?? null,
    hint: block.hint ?? null,
    textDensity: Number.isFinite(block.textDensity) ? Math.min(1, Math.max(0, block.textDensity)) : 0,
  }));

  // Table blocks are detected separately by the frame extractor (line coverage); the planner only
  // consumes their bbox and confidence.
  const tableBlocks = (Array.isArray(input.tableBlocks) ? input.tableBlocks : []).map((block, i) => ({
    id: String(block.id ?? `table-${i}`),
    bbox: normalizeBox(block.bbox, { ...ctx, label: `layout.tableBlocks[${i}].bbox` }),
    confidence: Number.isFinite(block.confidence) ? Math.min(1, Math.max(0, block.confidence)) : 0,
    rows: Number(block.rows) || 0,
    cols: Number(block.cols) || 0,
  }));

  // Text lines are finer than merged text blocks: a table crop most often loses the first or last
  // characters of a line, so the planner pads the boundary with line boxes.
  const textLines = (Array.isArray(input.textLines) ? input.textLines : []).map((line, i) => ({
    bbox: normalizeBox(line.bbox, { ...ctx, label: `layout.textLines[${i}].bbox` }),
  }));

  const exclusions = (Array.isArray(input.exclusions) ? input.exclusions : []).map((item, i) => ({
    bbox: normalizeBox(item.bbox, { ...ctx, label: `layout.exclusions[${i}].bbox` }),
    kind: String(item.kind ?? 'other'),
  }));

  return { coordSpace, contentBox, textBlocks, figureBlocks, tableBlocks, textLines, exclusions };
}

/* ------------------------------------------------------------------ */
/* Text-block merging                                                          */
/* ------------------------------------------------------------------ */

function verticalGap(a, b) {
  return Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h);
}

/**
 * Whether two text regions belong to the same block (the same question or explanatory paragraph).
 *
 * Both conditions must hold:
 *   1. They are vertically adjacent (the gap does not exceed mergeGapRatio times the shorter block's height);
 *   2. They are horizontally aligned (overlap is at least mergeOverlapRatio times the narrower block's width).
 * Using only the first condition merges side-by-side columns; using only the second merges an entire column.
 */
function shouldMerge(a, b, options) {
  const { gapRatio, overlapRatio } = options;
  if (horizontalOverlapRatio(a, b) < overlapRatio) return false;
  const gap = verticalGap(a, b);
  if (gap > gapRatio * Math.max(a.h, b.h)) return false;
  // If two blocks overlap vertically by more than half, they are likely duplicate detections of the same text line;
  // merging them adds no useful area and may cause NMS to suppress a valid candidate.
  if (-gap > 0.5 * Math.min(a.h, b.h)) return false;
  return true;
}

/** Group text blocks by vertical adjacency and horizontal alignment. Iterate until stable so results do not depend on input order. */
function mergeTextBlocks(blocks, { gapRatio = DEFAULTS.mergeGapRatio, overlapRatio = DEFAULTS.mergeOverlapRatio } = {}) {
  const options = { gapRatio, overlapRatio };
  let groups = blocks.map((block) => ({ blocks: [block], box: { ...block.bbox } }));
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < groups.length; i += 1) {
      for (let j = i + 1; j < groups.length; j += 1) {
        if (!shouldMerge(groups[i].box, groups[j].box, options)) continue;
        groups[i] = {
          blocks: groups[i].blocks.concat(groups[j].blocks),
          box: unionBox(groups[i].box, groups[j].box),
        };
        groups.splice(j, 1);
        changed = true;
        break outer;
      }
    }
  }
  return groups;
}

/**
 * Classify a text block.
 *
 * Use only deterministic cues to decide whether text resembles a question: a question-number prefix or a question mark.
 * The cost of misclassification is limited: the kind affects ranking and UI display only, not whether the image may be embedded in a note
 * (which is decided by completeness and provenance checks), so no more complex semantic model is needed here.
 */
function inferTextKind(group) {
  const explicit = group.blocks.find((block) => block.kind)?.kind;
  if (explicit && Object.values(VISUAL_KIND).includes(explicit)) return explicit;
  const text = group.blocks.map((block) => block.text || '').join('\n');
  if (/[?？]/.test(text)) return VISUAL_KIND.QUESTION;
  if (/^\s*(?:\d+\s*[.、)]|[（(]\s*\d+\s*[）)]|例\s*\d|例题|习题|【例)/m.test(text)) return VISUAL_KIND.QUESTION;
  return VISUAL_KIND.TEXT;
}

/** Figure-block kind: prefer an explicit kind, then hint, and otherwise infer a diagram from large area and low text density. */
function inferFigureKind(block) {
  if (block.kind && Object.values(VISUAL_KIND).includes(block.kind)) return block.kind;
  if (block.hint && Object.values(VISUAL_KIND).includes(block.hint)) return block.hint;
  return VISUAL_KIND.DIAGRAM;
}

/* ------------------------------------------------------------------ */
/* Multiple scales                                                              */
/* ------------------------------------------------------------------ */

/**
 * Other blocks in the same row: blocks with meaningful vertical overlap with the current block.
 * Used to expand a question-text block to the full row instead of cropping only half a sentence.
 */
function rowNeighbours(base, blocks) {
  return blocks.filter((block) => block.bbox !== base && verticalOverlapRatio(base, block.bbox) >= 0.5);
}

/**
 * Find figure blocks that belong to the same question as a text block; the question and figure must be cropped together.
 *
 * Why this step is needed (the core defect tracked in Issue #17):
 * Expanding only within the same row splits a common board layout (question above, circuit diagram below) into two candidates:
 * the text candidate contains only the question, and the figure candidate only the diagram. Each may appear complete in isolation, but together they form two
 * incomplete crops: a bare diagram or a question without its figure.
 * This is worse than an obviously bad crop because each result looks plausible.
 *
 * The pairing criteria are intentionally conservative: prefer missing a pair over combining content from different questions.
 *   1. Vertical adjacency: the gap from the bottom of the question to the top of the figure does not exceed pairMaxGapRatio times the shorter height;
 *   2. Horizontal alignment: horizontal overlap is at least pairMinOverlapRatio of the narrower block;
 *      side-by-side columns with text in one and a figure in the other are not the same question;
 *   3. Do not cross into the next question: no other text block may lie between the question and figure, or the figure may belong to the next question.
 *
 * Cost of a false positive: include a little unrelated area that the reader can still understand, rather than omit a figure and risk misinterpretation.
 */
function figurePartnersFor(box, context, options) {
  const partners = [];
  for (const figure of context.figureBlocks) {
    const gap = verticalGap(box, figure.bbox);
    // Accept only vertical adjacency, not side-by-side pairing; same-row expansion already handles side-by-side blocks.
    if (gap > options.pairMaxGapRatio * Math.max(box.h, figure.bbox.h)) continue;
    if (horizontalOverlapRatio(box, figure.bbox) < options.pairMinOverlapRatio) continue;
    // Another text block lies between them -> the figure is more likely to belong to the next question.
    const blocker = context.textBlocks.some((line) => {
      if (line.bbox === box) return false;
      const lineGap = verticalGap(box, line.bbox);
      if (lineGap <= 0) return false;
      const between = line.bbox.y >= box.y + box.h - 1e-6 && line.bbox.y + line.bbox.h <= figure.bbox.y + 1e-6;
      return between && horizontalOverlapRatio(box, line.bbox) >= options.pairMinOverlapRatio;
    });
    if (blocker) continue;
    partners.push(figure);
  }
  return partners;
}

/**
 * Enumerate candidate scales and keep them all. Completeness scoring decides which scale contains the most complete content;
 * the planner exposes the alternatives and leaves the final decision to downstream validation.
 *
 * The `pair` scale combines a question with the figure that belongs to it.
 * This is the expected form of a question image: the question, given conditions, figure, and annotations should remain together.
 */
function scalesFor(base, context, options) {
  const { contentBox, textBlocks, figureBlocks } = context;
  const scales = [{ scale: 'base', box: { ...base } }];

  const padded = expandBox(base, options.margin);
  scales.push({ scale: 'padded', box: padded });

  const sameRow = rowNeighbours(base, textBlocks.concat(figureBlocks));
  if (sameRow.length) {
    let rowBox = { ...base };
    for (const block of sameRow) rowBox = unionBox(rowBox, block.bbox);
    scales.push({ scale: 'row', box: rowBox });
  }

  // Combine the question and figure as one region. Place this scale before band:
  // band represents the full screen and is always larger and more conservative; pair is the focused image of the question that users actually need.
  const partners = figurePartnersFor(base, context, options);
  if (partners.length) {
    let pairBox = { ...base };
    for (const figure of partners) pairBox = unionBox(pairBox, figure.bbox);
    // The support content for the paired scale must include the figure block; otherwise scoring treats the newly included figure
    // as empty space and penalizes coverage even though it is the reason the paired image exists.
    scales.push({
      scale: 'pair',
      box: expandBox(pairBox, options.pairMargin),
      support: partners.map((figure) => figure.bbox),
    });
  }

  // For the content-band scale, expand both vertically and horizontally to the content bounds:
  // a slide often fills the screen, so the full content band is the most conservative representation of the page.
  if (areaOf(contentBox) > areaOf(base) * 1.15) {
    scales.push({ scale: 'band', box: { ...contentBox } });
  }
  return scales;
}

/* ------------------------------------------------------------------ */
/* Exclusions: clip to content bounds, trim edge bars, and discard unusable regions                      */
/* ------------------------------------------------------------------ */

/**
 * Convert a candidate into a usable region without player UI or letterboxing.
 *
 * Use three steps for three observed cases:
 *   1. Intersect with content bounds to remove black borders and letterboxed margins;
 *   2. trim exclusions spanning the candidate width (controls, progress bars, subtitle bars) from the nearest edge;
 *      these bars sit at the frame edge, so trimming them does not remove the content;
 *   3. discard a candidate if a watermark or badge still covers most of it; a clean crop is not possible.
 *
 * Return `dropped` instead of throwing: excluding one candidate is an expected outcome,
 * not an input error (invalid input has already been rejected by normalizeLayout).
 */
function fitRegion(box, context, options) {
  const notes = [];
  let region = intersectBox(box, context.contentBox);
  if (!region || areaOf(region) < options.minAreaRatio) {
    return { region: null, notes: ['与内容带无交集'] };
  }

  for (const exclusion of context.exclusions) {
    const ex = exclusion.bbox;
    if (overlapFraction(region, ex) <= 0) continue;
    const spansWidth = ex.w >= options.exclusionShrinkRatio * region.w;
    const spansHeight = ex.h >= options.exclusionShrinkRatio * region.h;
    const tol = options.exclusionEdgeTolerance;

    if (spansWidth && ex.y <= region.y + tol && ex.y + ex.h < region.y + region.h) {
      const nextY = Math.max(region.y, ex.y + ex.h);
      region = { x: region.x, y: nextY, w: region.w, h: region.y + region.h - nextY };
      notes.push(`削掉顶部 ${exclusion.kind} 条`);
      continue;
    }
    if (spansWidth && ex.y + ex.h >= region.y + region.h - tol && ex.y > region.y) {
      const nextH = ex.y - region.y;
      region = { x: region.x, y: region.y, w: region.w, h: nextH };
      notes.push(`削掉底部 ${exclusion.kind} 条`);
      continue;
    }
    if (spansHeight && ex.x <= region.x + tol && ex.x + ex.w < region.x + region.w) {
      const nextX = Math.max(region.x, ex.x + ex.w);
      region = { x: nextX, y: region.y, w: region.x + region.w - nextX, h: region.h };
      notes.push(`削掉左侧 ${exclusion.kind} 条`);
      continue;
    }
    if (spansHeight && ex.x + ex.w >= region.x + region.w - tol && ex.x > region.x) {
      const nextW = ex.x - region.x;
      region = { x: region.x, y: region.y, w: nextW, h: region.h };
      notes.push(`削掉右侧 ${exclusion.kind} 条`);
      continue;
    }
    // If an exclusion cannot be trimmed (for example, a watermark or centered badge), discard the candidate when it covers most of the region.
    if (overlapFraction(region, ex) >= options.exclusionRejectRatio) {
      return { region: null, notes: [`${exclusion.kind} 覆盖 ${(overlapFraction(region, ex) * 100).toFixed(0)}%，放弃该区域`] };
    }
  }

  if (region.w <= 0 || region.h <= 0 || areaOf(region) < options.minAreaRatio) {
    return { region: null, notes: notes.concat(['削掉排除区后区域过小']) };
  }
  return { region, notes };
}

/* ------------------------------------------------------------------ */
/* Scoring                                                                */
/* ------------------------------------------------------------------ */

/**
 * Break the region score into four explainable components.
 *
 * Each component answers a specific question rather than asking whether the crop merely looks good:
 *   completeness: does the region contain all supporting content? Cutting off content is the worst crop defect.
 *   coverage: is the region actually filled with content? Large blank areas mean the crop was not useful.
 *   centering: how far is the region center from the frame edges? Edge-hugging regions are often leftover UI.
 *   area: is the region a useful size? Too small contains little information; too large is effectively uncropped.
 */
function scoreRegion(box, support, context, options) {
  const regionArea = areaOf(box);
  if (regionArea <= 0) {
    return { score: 0, parts: { completeness: 0, coverage: 0, centering: 0, area: 0 }, reasons: ['区域面积为 0'] };
  }

  const completeness = support.length
    ? support.reduce((sum, item) => sum + coveredFraction(box, item), 0) / support.length
    : 0;

  let filled = 0;
  for (const item of support) {
    const inter = intersectBox(box, item);
    if (inter) filled += areaOf(inter);
  }
  const coverage = Math.min(1, (filled / regionArea) / options.targetFill);

  const centerX = box.x + box.w / 2;
  const centerY = box.y + box.h / 2;
  const edgeDistance = Math.min(centerX, 1 - centerX, centerY, 1 - centerY);
  const centering = Math.min(1, edgeDistance / 0.4);

  const { min, max } = options.idealArea;
  let areaScore;
  if (regionArea < min) areaScore = regionArea / min;
  else if (regionArea > max) areaScore = Math.max(0, 1 - (regionArea - max) / (1 - max));
  else areaScore = 1;

  const weights = options.weights;
  const parts = {
    completeness: round4(completeness),
    coverage: round4(coverage),
    centering: round4(centering),
    area: round4(areaScore),
  };
  const total = parts.completeness * weights.completeness
    + parts.coverage * weights.coverage
    + parts.centering * weights.centering
    + parts.area * weights.area;

  const reasons = [
    `完整性 ${fixed3(parts.completeness)} × 权重 ${fixed3(weights.completeness)} = ${fixed3(parts.completeness * weights.completeness)}`,
    `覆盖率 ${fixed3(parts.coverage)} × 权重 ${fixed3(weights.coverage)} = ${fixed3(parts.coverage * weights.coverage)}`,
    `居中 ${fixed3(parts.centering)} × 权重 ${fixed3(weights.centering)} = ${fixed3(parts.centering * weights.centering)}`,
    `面积 ${fixed3(parts.area)} × 权重 ${fixed3(weights.area)} = ${fixed3(parts.area * weights.area)}`,
  ];
  return { score: round4(Math.min(1, Math.max(0, total))), parts, reasons };
}

/* ------------------------------------------------------------------ */
/* NMS and deduplication                                                          */
/* ------------------------------------------------------------------ */

/**
 * Keep only the highest-scoring candidate among highly overlapping candidates of the same kind.
 *
 * Why only within the same kind: a question's text box and its associated circuit-diagram candidate may naturally overlap,
 * but they are **different outputs** (the full question text and a circuit detail); suppressing one would discard a useful image.
 * Leave cross-kind overlaps to completeness validation, which checks whether the crop incorrectly includes neighboring content.
 */
function nonMaximumSuppression(candidates, threshold) {
  const ordered = candidates.slice().sort((a, b) => b.score - a.score
    || a.region.y - b.region.y
    || a.region.x - b.region.x);
  const kept = [];
  for (const candidate of ordered) {
    const clash = kept.some((other) => other.kind === candidate.kind
      && regionIoU(other.region, candidate.region) >= threshold);
    if (!clash) kept.push(candidate);
  }
  return kept;
}

/** For duplicate IDs, keep the highest score. Different scales may quantize to the same 0.1% region, which represents the same crop. */
function dedupeById(candidates) {
  const byId = new Map();
  for (const candidate of candidates) {
    const existing = byId.get(candidate.id);
    if (!existing || candidate.score > existing.score) byId.set(candidate.id, candidate);
  }
  return [...byId.values()];
}

/* ------------------------------------------------------------------ */
/* Main entry point                                                              */
/* ------------------------------------------------------------------ */

function pixelSize(region, frameWidth, frameHeight) {
  const width = Number.isInteger(frameWidth) && frameWidth > 0 ? Math.round(region.w * frameWidth) : null;
  const height = Number.isInteger(frameHeight) && frameHeight > 0 ? Math.round(region.h * frameHeight) : null;
  return { width, height };
}

/**
 * Plan candidate regions for one frame.
 *
 * @param {object} input
 * @param {string} input.frameEvidenceId Evidence ID of the original frame (not the asset hash)
 * @param {number} input.atMs            Media timestamp for the frame, in integer milliseconds
 * @param {number|null} [input.frameWidth]  Original frame width in pixels
 * @param {number|null} [input.frameHeight]
 * @param {object} [input.layout]       Layout cues; see normalizeLayout()
 * @param {object} [input.options]      Any value that overrides DEFAULTS
 * @returns {Array<object>} Sorted candidates produced by createCropCandidate().
 */
function planCandidates({
  frameEvidenceId,
  atMs,
  frameWidth = null,
  frameHeight = null,
  layout = null,
  options = {},
} = {}) {
  const opts = {
    ...DEFAULTS,
    ...options,
    weights: { ...DEFAULTS.weights, ...(options.weights || {}) },
    idealArea: { ...DEFAULTS.idealArea, ...(options.idealArea || {}) },
  };
  const context = normalizeLayout(layout, { frameWidth, frameHeight });
  const allBlocks = context.textBlocks.concat(context.figureBlocks);

  const proposed = [];
  /**
   * Table candidates are expanded to include headers and labels that sit on the border:
   * cropping to the ruled frame alone cuts header text in half.
   */
  const expandToBlocks = (box, blocks) => {
    let out = { ...box };
    for (let pass = 0; pass < 2; pass += 1) {
      for (const block of blocks) {
        const b = block.bbox;
        const x = Math.max(out.x, b.x);
        const y = Math.max(out.y, b.y);
        const right = Math.min(out.x + out.w, b.x + b.w);
        const bottom = Math.min(out.y + out.h, b.y + b.h);
        if (right <= x || bottom <= y) continue;
        const inside = b.x >= out.x - 1e-6 && b.y >= out.y - 1e-6
          && b.x + b.w <= out.x + out.w + 1e-6 && b.y + b.h <= out.y + out.h + 1e-6;
        if (inside) continue;
        out = unionBox(out, b);
      }
    }
    const grown = out.x < context.contentBox.x || out.y < context.contentBox.y
      || out.x + out.w > context.contentBox.x + context.contentBox.w
      || out.y + out.h > context.contentBox.y + context.contentBox.h;
    return grown ? intersectBox(out, context.contentBox) || box : out;
  };

  const push = (box, kind, scale, support, extraNotes = [], { expand = false, scoreBoost = 0 } = {}) => {
    const source = expand ? expandToBlocks(box, allBlocks) : box;
    const fitted = fitRegion(source, context, opts);
    if (!fitted.region) return;
    const region = fitted.region;

    // Minimum short-side length in pixels. Skip this filter when frame dimensions are unavailable,
    // but keep frameWidth/frameHeight as null so downstream code knows resolution was not checked.
    const size = pixelSize(region, frameWidth, frameHeight);
    if (size.width !== null && (size.width < opts.minSidePx || size.height < opts.minSidePx)) return;
    const area = areaOf(region);
    if (area < opts.minAreaRatio || area > opts.maxAreaRatio) return;

    let candidate;
    try {
      const visualRegion = createVisualRegion({
        frameEvidenceId,
        atMs,
        x: region.x,
        y: region.y,
        w: region.w,
        h: region.h,
        frameWidth,
        frameHeight,
      });
      const scored = scoreRegion(visualRegion, support, context, opts);
      candidate = createCropCandidate({
        id: cropCandidateId(frameEvidenceId, visualRegion),
        kind,
        region: visualRegion,
        score: Math.min(1, scored.score + scoreBoost),
        reasons: [
          `尺度 ${scale}`,
          ...scored.reasons,
          ...fitted.notes,
          ...extraNotes,
        ],
      });
    } catch (error) {
      // This should not happen: fitRegion and the area checks should already constrain the region.
      // If it does happen, geometry calculations disagree with the contract; fail the entire planning operation
      // rather than silently omit a candidate and make the caller believe the frame contains no content.
      throw new Error(`候选区域未通过契约校验（${scale}/${kind}）：${error.message}`);
    }
    proposed.push(candidate);
    return candidate;
  };

  // ---- Text blocks: merge into question/text groups, then expand at multiple scales ----
  const textGroups = mergeTextBlocks(context.textBlocks, {
    gapRatio: opts.mergeGapRatio,
    overlapRatio: opts.mergeOverlapRatio,
  });
  for (const group of textGroups) {
    const kind = inferTextKind(group);
    const support = group.blocks.map((block) => block.bbox);
    for (const item of scalesFor(group.box, context, opts)) {
      // The pair scale includes its associated figure block; both parts must be included in the supporting content,
      // or completeness will consider only the text, coverage will treat the figure as blank, and the paired candidate will always rank below the figure-only candidate.
      push(item.box, kind, item.scale, item.support ? support.concat(item.support) : support);
    }
  }

  // ---- Figure blocks: crop separately only when area is large and text density is low ----
  for (const block of context.figureBlocks) {
    if (areaOf(block.bbox) < opts.minFigureArea) continue;
    if (block.textDensity > opts.maxFigureTextDensity) continue;
    const kind = inferFigureKind(block);
    for (const item of scalesFor(block.bbox, context, opts)) {
      push(item.box, kind, item.scale, [block.bbox]);
    }
  }

  // ---- Tables: high-confidence ruled regions first, and headers or labels on the border included ----
  for (const table of context.tableBlocks || []) {
    if (table.confidence < 0.6) continue;
    // Tables are emitted only at the base scale that hugs the table: the band/row scales also mark
    // the whole content area as a table, so the selection ends up being the page, not the table.
    const base = scalesFor(table.bbox, context, opts).find((item) => item.scale === 'base');
    if (!base) continue;
    // Line-box padding: header and first-column text often sits a few pixels outside the ruled frame,
    // and without padding the completeness check reads it as truncated text and drops the whole table.
    let box = base.box;
    // Padding stops at 6% width and 3% height: anything farther out is usually a watermark, page
    // number, or neighbouring content, and including it drags blank space and the site watermark into
    // the table image.
    const limit = {
      x: base.box.x - 0.06,
      y: base.box.y - 0.06,
      w: base.box.w + 0.12,
      h: base.box.h + 0.12,
    };
    for (const line of [...(context.textLines || []), ...(context.textBlocks || [])]) {
      const b = line.bbox;
      const verticalOverlap = Math.min(box.y + box.h, b.y + b.h) - Math.max(box.y, b.y);
      if (verticalOverlap <= 0) continue;
      const horizontalGap = Math.max(box.x - (b.x + b.w), b.x - (box.x + box.w), 0);
      if (horizontalGap <= 0.05) box = intersectBox(unionBox(box, b), limit) || box;
    }
    push(
      box,
      'table',
      base.scale,
      [table.bbox],
      [`表格 ${table.rows}×${table.cols}，线框置信度 ${table.confidence}`],
      // The table is already padded by line boxes under the 6% cap; generic text-block expansion
      // would stretch it to full width through a page-wide watermark or title row (a measured frame
      // went from w 0.62 to 0.93).
      { expand: false, scoreBoost: 0.2 },
    );
  }

  const deduped = dedupeById(proposed);
  const suppressed = nonMaximumSuppression(deduped, opts.nmsIou);
  return suppressed
    .sort((a, b) => b.score - a.score || a.region.y - b.region.y || a.region.x - b.region.x)
    .slice(0, opts.maxCandidates);
}

/**
 * Full-frame fallback candidate.
 *
 * Use this fallback when completeness validation cannot produce a trustworthy result. The full frame at least **preserves all content**,
 * at the cost of including player UI or unrelated areas (downstream code must disclose this in alt text and provenance).
 * Assign a score of 0: this is a fallback, not a candidate of equal quality to normal crops.
 */
function fullFrameCandidate({ frameEvidenceId, atMs, frameWidth = null, frameHeight = null, kind = VISUAL_KIND.OTHER, reasons = ['整帧回退'] } = {}) {
  const region = createVisualRegion({
    frameEvidenceId, atMs, x: 0, y: 0, w: 1, h: 1, frameWidth, frameHeight,
  });
  return createCropCandidate({
    id: cropCandidateId(frameEvidenceId, region),
    kind,
    region,
    score: 0,
    reasons: [...reasons],
  });
}

/**
 * Content-band fallback candidate.
 *
 * When every completeness check rejects, the full frame would go into the note with black borders and
 * the player control bar (measured at 1280x1402, with the 16:9 slide in the middle).
 * This at least crops to the content band and removes the horizontal player UI strip.
 * Without any content-band evidence it returns the full frame rather than pretending to have cropped.
 */
function contentFrameCandidate({
  layout = null,
  frameEvidenceId,
  atMs,
  frameWidth = null,
  frameHeight = null,
  kind = VISUAL_KIND.OTHER,
  options = {},
  reasons = ['完整性判定未通过，使用内容带'],
} = {}) {
  if (!layout) {
    return fullFrameCandidate({ frameEvidenceId, atMs, frameWidth, frameHeight, kind, reasons });
  }
  try {
    const context = normalizeLayout(layout, { frameWidth, frameHeight });
    const fit = fitRegion({ x: 0, y: 0, w: 1, h: 1 }, context, { ...DEFAULTS, ...options });
    if (fit.region) {
      const region = createVisualRegion({
        frameEvidenceId, atMs, ...fit.region, frameWidth, frameHeight,
      });
      return createCropCandidate({
        id: cropCandidateId(frameEvidenceId, region),
        kind,
        region,
        score: 0,
        reasons: [...reasons, ...fit.notes],
      });
    }
  } catch (_) {
    // Fall back to the full frame when layout hints fail: extra border beats a wrong crop.
    void _;
  }
  return fullFrameCandidate({ frameEvidenceId, atMs, frameWidth, frameHeight, kind, reasons });
}

module.exports = {
  PLANNER_VERSION,
  DEFAULTS,
  normalizeBox,
  normalizeLayout,
  intersectBox,
  unionBox,
  expandBox,
  coveredFraction,
  overlapFraction,
  horizontalOverlapRatio,
  verticalOverlapRatio,
  shouldMerge,
  mergeTextBlocks,
  inferTextKind,
  inferFigureKind,
  scalesFor,
  fitRegion,
  scoreRegion,
  nonMaximumSuppression,
  dedupeById,
  planCandidates,
  contentFrameCandidate,
  fullFrameCandidate,
};
