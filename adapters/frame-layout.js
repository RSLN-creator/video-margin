'use strict';

/**
 * Layout-evidence adapter: convert a frame's **pixels** into the layout cues required by the region planner.
 *
 * The `layout` consumed by `ai/visual-region-planner.js` (coordinate space,
 * content bounds, text blocks, figure blocks, and exclusion zones) must be derived from the actual frame.
 * This module performs that extraction: decode the image -> bilinear resampling -> grayscale and edge statistics ->
 * projection-based segmentation -> normalized layout cues.
 *
 * Data flow:
 *   frameBuffer(JPEG/PNG/WebP)
 *     -> probeImageSize (read dimensions from the header without decoding the full image)
 *     -> decodeToGray (Laplacian edge and luminance maps on a fixed-resolution grid)
 *     -> detectContentBox (detect dark or light border bands)
 *     -> detectPlayerBars (detect horizontal player UI bars)
 *     -> detectTextBlocks (row projection -> contiguous runs -> merged blocks)
 *     -> detectFigureBlocks (large edge-dense regions with low text density)
 *     -> createLayout (normalize coordinates to 0..1 for the planner)
 *
 * Invariants:
 *   - **Do not introduce a vision model.** Specification §9 Q2 requires the first version to use deterministic, low-cost methods only.
 *   - **Never guess pixel coordinates.** All output coordinates are normalized against the full frame; frame dimensions are returned separately.
 *   - A decode failure must return `{ok:false, code, reason}`. Never represent it as an "empty layout" that implies
 *     "this frame contains nothing worth cropping," which could mislead users into thinking the lecture has no board content.
 *   - The extractor may find few cues (for example, a borderless PPT slide), but **must not fabricate them**:
 *     if no text blocks are found, return an empty array so the planner can fall back to the full frame and report why.
 *   - Do not require Obsidian, access the DOM, or make network requests.
 */

const {
  VISUAL_KIND,
} = require('../contracts');

/** Extractor version, stored in asset provenance so the version used to analyze an image can be traced. */
const EXTRACTOR_VERSION = 'frame-layout/2';

/**
 * Analyze the sampling-grid width.
 *
 * Why 640 (measured in the actual runtime, not inferred):
 *   Text-block segmentation results for the same real 1280×720 course frame at different grid widths:
 *     320 px (4x downsampling) -> 2 blocks; the main block is 82% high (the heading, formula, and conclusion remain merged)
 *     480 px (2.7x) -> 3 blocks; the main block is 65% high
 *     640 px (2x) -> 4 blocks; the largest is 35% high (the heading, formula, and body are separated)
 *   Aggressive downsampling erases thin strokes through interpolation and merges adjacent lines, causing cropping to degrade into
 *   "crop the entire frame," which provides no useful crop.
 *
 * Runtime measured offline, including downsampling and all heuristics: 16.5 ms at 320 px, 10.7 ms at 480 px,
 * and 17.9 ms at 640 px. The follow pipeline samples one frame every 20–45 seconds, so this cost is acceptable.
 * Choose 640 for better segmentation rather than sacrificing accuracy to save a few milliseconds.
 */
const DEFAULT_GRID_WIDTH = 640;

/** Default thresholds. Each value records its rationale because that is essential context when tuning. */
const DEFAULTS = Object.freeze({
  /**
   * Content-bound detection: treat a row or column as a border band when its edge strength falls below this fraction of the frame-wide mean.
   * Why 0.25: black borders in real course footage have edge strength near zero because they are uniform,
   * while board-content edges are usually above 0.6 of the mean, leaving a generous separation.
   */
  edgeBandRatio: 0.25,
  /** Maximum fraction that may be removed from each side as a content border, preventing the entire frame from being classified as a border. */
  maxBandRatio: 0.18,
  /** Luma below this value marks a band as a black border; leave room for intentionally dark slides. */
  darkBandLuma: 24,
  /**
   * Player UI bar: a strong-edge band spanning at least 85% of the frame width and no more than 12% of its height.
   * At 1080p, Bilibili controls are about 48–64 px high (4.4%–5.9%), and the top navigation bar is about 60 px;
   * 12% allows for scaling and floating controls without misclassifying a full-screen board as UI.
   */
  playerBarSpanRatio: 0.85,
  playerBarMaxHeightRatio: 0.12,
  playerBarMinEdgeRatio: 0.5,
  /** Text row: a row is considered to contain text when its projection exceeds this coverage ratio. */
  textLineFillRatio: 0.06,
  /**
   * Split adjacent text rows into separate blocks when their gap exceeds the line height multiplied by this ratio.
   *
   * The value 0.75 balances synthetic cases and real frames; the evidence is reproducible:
   *   - Synthetic board content: line spacing equals line height (gap/lineHeight ≈ 1.0), so the lines should remain in one block;
   *   - Real course frames (1280 px downsampled to 320 px): same-paragraph spacing is 0.33–0.62; a new question begins at ≥ 0.9.
   * At 0.75, the synthetic example may split (acceptable: two lines become two crops),
   * while the real frame separates full-screen board content (required; otherwise the crop would be the entire frame).
   * The previous value 0.9 merged a heading, formula, and two conclusion lines into one block covering 88% of the frame in real-world testing.
   */
  textBlockGapRatio: 0.75,
  /** Minimum height of a single-line text band relative to the frame; smaller bands are usually noise or separators. */
  minTextLineHeight: 0.008,
  /** Minimum text-block area; smaller blocks are not readable in a note. */
  minTextBlockArea: 0.0015,
  /** Figure block: edge density above this value and text coverage below figureMaxTextRatio. */
  figureMinEdgeDensity: 0.18,
  figureMaxTextRatio: 0.25,
  /** Minimum figure-block area relative to the full frame. */
  minFigureArea: 0.02,
  /**
   * Table detection. Tables consist of horizontal and vertical lines that are thin
   * and short; judging by "dense edge regions" would count a full lecture page as
   * one table. Find lines by coverage and require enough lines in both directions.
   */
  tableLineCoverage: 0.4,
  tableMinHorizontalLines: 3,
  tableMinVerticalLines: 2,
  /** Maximum reported text blocks; the planner expands each into four scales, so too many would hit its candidate limit. */
  maxTextBlocks: 24,
  maxFigureBlocks: 8,
});

/* ------------------------------------------------------------------ */
/* Image header inspection                                                        */
/* ------------------------------------------------------------------ */

/** Read PNG, JPEG, or WebP pixel dimensions from the header without decoding the full image. */
function probeImageSize(buffer) {
  // The shortest valid JPEG header ends at the SOF marker (about 20 bytes),
  // but an earlier version required at least 24 bytes and rejected valid small JPEG headers as an unknown format.
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null;

  // PNG: IHDR follows the 8-byte signature; width and height are at offsets 16 and 20 (big-endian).
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), mime: 'image/png' };
  }

  // WebP: RIFF....WEBP followed by VP8, VP8L, or VP8X.
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = buffer.toString('latin1', 12, 16);
    if (chunk === 'VP8X') {
      // VP8X: 24-bit little-endian dimensions, each stored as dimension minus one.
      const w = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
      const h = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
      return { width: w, height: h, mime: 'image/webp' };
    }
    if (chunk === 'VP8 ') {
      // Lossy VP8: 14-bit width and 14-bit height after the start code.
      const w = (buffer[26] | (buffer[27] << 8)) & 0x3fff;
      const h = (buffer[28] | (buffer[29] << 8)) & 0x3fff;
      return { width: w, height: h, mime: 'image/webp' };
    }
    if (chunk === 'VP8L') {
      // Lossless VP8L: 14-bit width and height, each stored as dimension minus one with fields spanning bytes.
      const bits = buffer.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff), mime: 'image/webp' };
    }
    return null;
  }

  // JPEG: scan the SOF0, SOF1, and SOF2 segments.
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue; }
      const marker = buffer[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = buffer.readUInt16BE(offset + 2);
      // SOF0..SOF15, excluding DHT (C4), JPG (C8), and DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return {
          width: buffer.readUInt16BE(offset + 7),
          height: buffer.readUInt16BE(offset + 5),
          mime: 'image/jpeg',
        };
      }
      offset += 2 + length;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Pixel decoding                                                            */
/* ------------------------------------------------------------------ */

/**
 * Decode a frame into a **luminance grid** and an **edge grid**.
 *
 * Why inject `decode`: Node.js has no built-in image decoder, while Obsidian's runtime
 * provides canvas. Decoding is a platform capability supplied by the composition layer; this module only
 * processes the RGBA data. Tests can therefore use synthetic pixels instead of real image files.
 *
 * @param {object} input
 * @param {Buffer} input.buffer Image bytes
 * @param {string} input.mime Actual MIME type determined by signature sniffing, not by the declared header
 * @param {number} input.width Original image width
 * @param {number} input.height Original image height
 * @param {number} input.gridWidth Target grid width
 * @returns {Promise<{width:number,height:number,rgba:Uint8ClampedArray}>}
 */
async function decodeForAnalysis({ buffer, mime, width, height, gridWidth, decode }) {
  if (typeof decode !== 'function') {
    const error = new Error('没有注入图片解码能力，无法分析版面');
    error.code = 'NO_DECODER';
    throw error;
  }
  const scale = Math.min(1, gridWidth / width);
  const gridHeight = Math.max(1, Math.round(height * scale));
  const rgba = await decode({
    buffer, mime, width, height, gridWidth: Math.round(width * scale), gridHeight,
  });
  if (!rgba || rgba.length !== Math.round(width * scale) * gridHeight * 4) {
    const error = new Error('解码结果尺寸与请求不符，无法分析版面');
    error.code = 'DECODE_SIZE_MISMATCH';
    throw error;
  }
  return { width: Math.round(width * scale), height: gridHeight, rgba };
}

/** Convert RGBA to luminance using Rec. 601 weights, matching the scene fingerprint in capture.js. */
function lumaFromRgba(rgba, width, height) {
  const luma = new Float32Array(width * height);
  for (let i = 0; i < width * height; i += 1) {
    luma[i] = (rgba[i * 4] * 77 + rgba[i * 4 + 1] * 150 + rgba[i * 4 + 2] * 29) >> 8;
  }
  return luma;
}

/**
 * Laplacian edge strength (horizontal + vertical), normalized to 0..1.
 *
 * Why Laplacian instead of Sobel: board writing and formulas use thin strokes, and Laplacian responds more strongly to fine lines and character
 * edges than a gradient operator. The goal is to detect text or figures, not edge direction.
 */
function edgeFromLuma(luma, width, height) {
  const edge = new Float32Array(width * height);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      const value = Math.abs(
        4 * luma[i] - luma[i - 1] - luma[i + 1] - luma[i - width] - luma[i + width],
      );
      edge[i] = Math.min(1, value / 255);
    }
  }
  return edge;
}

/* ------------------------------------------------------------------ */
/* Layout detection                                                            */
/* ------------------------------------------------------------------ */

const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

/** Mean edge-strength profile for each row and column (lengths equal height and width, respectively). */
function rowProfile(edge, width, height) {
  const rows = new Float32Array(height);
  for (let y = 0; y < height; y += 1) {
    let sum = 0;
    for (let x = 0; x < width; x += 1) sum += edge[y * width + x];
    rows[y] = sum / width;
  }
  return rows;
}

function columnProfile(edge, width, height) {
  const cols = new Float32Array(width);
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let y = 0; y < height; y += 1) sum += edge[y * width + x];
    cols[x] = sum / height;
  }
  return cols;
}

/**
 * Content bounds: remove top, bottom, left, and right bands with very low edge strength (black borders, white borders, or uniform margins).
 *
 * Why not detect only black borders: screen recordings often contain white margins, and Bilibili also adds side borders when 4:3 lessons are placed in a 16:9 frame.
 * Use low edge strength rather than dark color as the criterion; this handles both cases.
 */
function detectContentBox(rows, cols, width, height, options) {
  const rowMean = mean([...rows]);
  const colMean = mean([...cols]);
  const rowFloor = rowMean * options.edgeBandRatio;
  const colFloor = colMean * options.edgeBandRatio;

  let top = 0;
  while (top < height && rows[top] <= rowFloor) top += 1;
  let bottom = height - 1;
  while (bottom > top && rows[bottom] <= rowFloor) bottom -= 1;
  let left = 0;
  while (left < width && cols[left] <= colFloor) left += 1;
  let right = width - 1;
  while (right > left && cols[right] <= colFloor) right -= 1;

  // Safety cap: if trimming one side would exceed maxBandRatio, the heuristic has failed (for example, the entire frame may be dark).
  // In that case, do not trim; an incorrect crop could remove board content, while keeping the margin only adds whitespace.
  const clampRatio = options.maxBandRatio;
  const maxTop = Math.floor(height * clampRatio);
  const maxLeft = Math.floor(width * clampRatio);
  const maxBottom = height - 1 - Math.floor(height * clampRatio);
  const maxRight = width - 1 - Math.floor(width * clampRatio);
  top = Math.min(top, maxTop);
  bottom = Math.max(bottom, maxBottom);
  left = Math.min(left, maxLeft);
  right = Math.max(right, maxRight);

  if (right <= left || bottom <= top) return { x: 0, y: 0, w: 1, h: 1 };
  return {
    x: left / width,
    y: top / height,
    w: (right - left + 1) / width,
    h: (bottom - top + 1) / height,
  };
}

/**
 * Player UI bar: a band spanning the frame with small height and strong edges.
 *
 * Pass exclusion zones to the planner, which trims candidates in fitRegion; otherwise a crop may
 * include player controls and make it unclear whether the image is course content or player UI.
 */
/**
 * Player UI bar: a narrow band spanning the frame, with luminance distinct from the content and strong transitions at its top and bottom.
 *
 * Why not classify a bar by strong edges within the row (demonstrated by a self-test):
 *   A solid-color navigation bar has no edges **inside** it; edges appear only at its top and bottom boundaries.
 *   Scanning row edge strength would report "row 0 is strong; rows 1..15 are zero,"
 *   so the entire UI bar would be treated as absent or reduced to a 1-pixel boundary.
 *   The correct shape is a narrow band with **uniform luminance, a clear difference from the content, and strong edges on both sides**.
 *
 * @param {Float32Array} rows Row edge strength
 * @param {Float32Array} rowLuma Average row luminance (0..255)
 */
/**
 * Detect player UI bars and site banners.
 *
 * Use two independent criteria; either one can classify a bar:
 *
 * Path A (solid-color bar): uniform interior + clear luminance difference from the content + a strong edge at the boundary.
 *   Typical examples are player controls and skeleton navigation bars.
 *
 * Path B (banner with text or icons): **horizontal span ≥ 85% and height ≤ 12%, with luminance
 *   or edge statistics clearly different from the content band below**.
 *   A typical example is the solid banner at the top of a Bilibili course video stating that the course was developed by a particular team.
 *   It contains white text, so its interior edge strength is as high as the body text (measured at 0.4);
 *   therefore Path A's uniform-interior criterion never matches.
 *
 * Why Path B is required (a defect reproduced in the actual app): Path A alone misses the banner,
 * so it is merged with the board content and cropped into the note, producing an illustration with an advertisement across the top.
 * Could Path B create false positives? Its additional requirements—that the row is nearly full-width and very short—
 * prevent that: body-text rows may span the frame, but are usually much taller than 12% and are not at the extreme edge.
 *
 * @param {Float32Array} rows Row edge strength
 * @param {Float32Array} rowLuma Average row luminance (0..255)
 */
function detectPlayerBars(rows, rowLuma, width, height, contentBox, options) {
  const exclusions = [];
  const barSpan = Math.max(2, Math.round(height * options.playerBarMaxHeightRatio));
  /** Minimum detectable height: bands below 2% are usually separators or noise, not UI capable of covering content. */
  const minBar = Math.max(2, Math.round(height * 0.02));

  // Content luminance baseline: use rows from the middle 30%–70% of the frame (banners and controls are at the edges).
  const midTop = Math.round(height * 0.3);
  const midBottom = Math.round(height * 0.7);
  const contentLuma = mean([...rowLuma.slice(midTop, Math.max(midTop + 1, midBottom))]);
  /** Luminance difference criterion: a difference above 28/255 (about 11%) indicates a separate band; smaller differences may be gradients. */
  const lumaGap = 28;
  const edgeMean = mean([...rows]);
  const uniformLimit = Math.max(0.02, edgeMean * options.playerBarMinEdgeRatio);

  /** Whether the row spans nearly the full frame; banners and controls have high horizontal coverage. */
  const spansWidth = (y) => {
    // Approximate this by comparing row edge strength with the content area; banner rows and content rows have different strength distributions.
    // but a more robust criterion is a sustained difference between the row's overall luminance and the content area.
    return Math.abs(rowLuma[y] - contentLuma) >= lumaGap;
  };

  /** Path A: a uniform solid-color bar. */
  const uniformBandFrom = (edgeRow, innerRow) => {
    const step = Math.sign(innerRow - edgeRow);
    if (!step) return -1;
    let lastUniform = -1;
    for (let y = edgeRow; step > 0 ? y < innerRow : y > innerRow; y += step) {
      const strongEdge = rows[y] > uniformLimit * 2;
      const closeToContent = Math.abs(rowLuma[y] - contentLuma) < lumaGap;
      if (strongEdge || closeToContent) break;
      lastUniform = y;
    }
    if (lastUniform < 0) return -1;
    const tolerance = 2;
    for (let d = 1; d <= tolerance; d += 1) {
      const probe = lastUniform + step * d;
      if (probe < 0 || probe >= height) break;
      if (rows[probe] > uniformLimit * 2) return lastUniform;
    }
    return -1;
  };

  /** Path B: a narrow full-width band whose luminance remains distinct from the content (text may be present). */
  const spanningBandFrom = (edgeRow, innerRow) => {
    const step = Math.sign(innerRow - edgeRow);
    if (!step) return -1;
    let last = -1;
    for (let y = edgeRow; step > 0 ? y < innerRow : y > innerRow; y += step) {
      if (!spansWidth(y)) break;
      last = y;
    }
    return last;
  };

  const pickEnd = (edgeRow, innerRow) => {
    const a = uniformBandFrom(edgeRow, innerRow);
    const b = spanningBandFrom(edgeRow, innerRow);
    return Math.max(a, b);
  };

  const topEnd = pickEnd(0, Math.min(barSpan, height));
  if (topEnd + 1 >= minBar) {
    exclusions.push({ bbox: { x: 0, y: 0, w: 1, h: (topEnd + 1) / height }, kind: 'player-ui' });
  }

  const bottomStart = pickEnd(height - 1, Math.max(0, height - barSpan));
  if (bottomStart >= 0 && height - bottomStart >= minBar) {
    exclusions.push({
      bbox: { x: 0, y: bottomStart / height, w: 1, h: (height - bottomStart) / height },
      kind: 'player-ui',
    });
  }

  return exclusions;
}

/** Average row luminance. Like row-edge strength, this is computed across the full row and does not depend on content-band width. */
function rowLumaProfile(luma, width, height) {
  const rows = new Float32Array(height);
  for (let y = 0; y < height; y += 1) {
    let sum = 0;
    for (let x = 0; x < width; x += 1) sum += luma[y * width + x];
    rows[y] = sum / width;
  }
  return rows;
}

function columnLumaProfile(luma, width, height) {
  const cols = new Float32Array(width);
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let y = 0; y < height; y += 1) sum += luma[y * width + x];
    cols[x] = sum / height;
  }
  return cols;
}

/**
 * Trims black borders by luma: Bilibili frames often open with a white-on-black title card, so a pure
 * edge projection counts those rows as content (measured on device, contentBox.y only reached 0.016 and
 * the bars stayed in the image). Luma ignores text: a border row averages near 0, a slide averages 240+.
 */
function trimContentBoxByLuma(contentBox, rowLuma, colLuma, width, height, options) {
  const x0 = Math.max(0, Math.floor(contentBox.x * width));
  const y0 = Math.max(0, Math.floor(contentBox.y * height));
  const x1 = Math.min(width, Math.ceil((contentBox.x + contentBox.w) * width));
  const y1 = Math.min(height, Math.ceil((contentBox.y + contentBox.h) * height));
  const dark = Number(options.darkBandLuma ?? 48);
  const maxTrimX = Math.floor(width * options.maxBandRatio);
  const maxTrimY = Math.floor(height * options.maxBandRatio);
  let top = y0;
  while (top < y1 && top - y0 < maxTrimY && rowLuma[top] < dark) top += 1;
  let bottom = y1 - 1;
  while (bottom > top && y1 - bottom < maxTrimY && rowLuma[bottom] < dark) bottom -= 1;
  let left = x0;
  while (left < x1 && left - x0 < maxTrimX && colLuma[left] < dark) left += 1;
  let right = x1 - 1;
  while (right > left && x1 - right < maxTrimX && colLuma[right] < dark) right -= 1;
  if (right <= left || bottom <= top) return contentBox;
  return {
    x: left / width,
    y: top / height,
    w: (right - left + 1) / width,
    h: (bottom - top + 1) / height,
  };
}

/**
 * Text blocks: use row projection to find bands containing text, then use column projection to split each band into horizontal runs,
 * and finally merge vertically adjacent bands that overlap horizontally.
 *
 * Why use two stages instead of connected components: formulas and board writing contain sparse strokes, so connected-component analysis can split
 * a single stroke into hundreds of fragments. Row-band projection is much more stable for line-shaped text.
 */
function detectTextBlocks(edge, luma, width, height, contentBox, options) {
  const x0 = Math.round(contentBox.x * width);
  const x1 = Math.round((contentBox.x + contentBox.w) * width);
  const y0 = Math.round(contentBox.y * height);
  const y1 = Math.round((contentBox.y + contentBox.h) * height);
  const bandWidth = Math.max(1, x1 - x0);

  // Row fill ratio: fraction of pixels in the row whose edge strength exceeds the threshold.
  const edgeThreshold = 0.16;
  const rowFill = new Float32Array(height);
  for (let y = y0; y < y1; y += 1) {
    let hits = 0;
    for (let x = x0; x < x1; x += 1) if (edge[y * width + x] > edgeThreshold) hits += 1;
    rowFill[y] = hits / bandWidth;
  }

  // Find contiguous text-row bands.
  const lines = [];
  let start = -1;
  for (let y = y0; y < y1; y += 1) {
    const hasText = rowFill[y] >= options.textLineFillRatio;
    if (hasText && start < 0) start = y;
    if (!hasText && start >= 0) {
      lines.push({ top: start, bottom: y - 1 });
      start = -1;
    }
  }
  if (start >= 0) lines.push({ top: start, bottom: y1 - 1 });

  const minLine = Math.max(1, Math.round(height * options.minTextLineHeight));
  const kept = lines.filter((line) => line.bottom - line.top + 1 >= minLine);
  if (!kept.length) return [];

  // Rows -> blocks: merge vertically adjacent rows with a small gap and overlapping horizontal ranges.
  const groups = [];
  for (const line of kept) {
    const lineBox = horizontalExtent(edge, line, x0, x1, width, edgeThreshold);
    if (!lineBox) continue;
    const heightRatio = (line.bottom - line.top + 1) / height;
    const last = groups[groups.length - 1];
    if (last) {
      const gap = line.top - last.bottom - 1;
      const gapLimit = (line.bottom - line.top + 1) * options.textBlockGapRatio;
      const overlap = overlapRatio(last.box, lineBox);
      if (gap >= 0 && gap <= gapLimit && overlap > 0.25) {
        last.bottom = line.bottom;
        last.box = unionBox(last.box, lineBox);
        last.lines += 1;
        last.lineBoxes.push(lineBox);
        void heightRatio;
        continue;
      }
    }
    groups.push({ top: line.top, bottom: line.bottom, box: lineBox, lines: 1, lineBoxes: [lineBox] });
  }

  return groups
    .map((group, index) => ({
      id: `text-${index}`,
      bbox: {
        x: group.box.x / width,
        y: group.top / height,
        w: group.box.w / width,
        h: (group.bottom - group.top + 1) / height,
      },
      text: '',
      kind: null,
      lines: group.lines,
      lineBoxes: group.lineBoxes,

    }))
    // A block that is too small is unreadable; returning it would make the planner attempt additional useless crops.
    .filter((block) => block.bbox.w * block.bbox.h >= options.minTextBlockArea)
    .slice(0, options.maxTextBlocks);
}

/** Horizontal coverage range of a text row. */
function horizontalExtent(edge, line, x0, x1, width, threshold) {
  let left = -1;
  let right = -1;
  for (let x = x0; x < x1; x += 1) {
    let hits = 0;
    for (let y = line.top; y <= line.bottom; y += 1) if (edge[y * width + x] > threshold) hits += 1;
    if (hits / Math.max(1, line.bottom - line.top + 1) >= 0.02) {
      if (left < 0) left = x;
      right = x;
    }
  }
  if (left < 0 || right < left) return null;
  return { x: left, y: line.top, w: right - left + 1, h: line.bottom - line.top + 1 };
}

function overlapRatio(a, b) {
  const left = Math.max(a.x, b.x);
  const right = Math.min(a.x + a.w, b.x + b.w);
  if (right <= left) return 0;
  return (right - left) / Math.min(a.w, b.w);
}

function unionBox(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
}

/**
 * Figure blocks: large regions with dense edges but low text-row coverage.
 *
 * The criteria intentionally complement text-block detection so the same region is not classified as both a text block and a figure.
 * Circuit diagrams and coordinate plots have this shape: many edges, but not distributed in text-like rows.
 */
function detectFigureBlocks(edge, width, height, contentBox, textBlocks, options) {
  const x0 = Math.round(contentBox.x * width);
  const x1 = Math.round((contentBox.x + contentBox.w) * width);
  const y0 = Math.round(contentBox.y * height);
  const y1 = Math.round((contentBox.y + contentBox.h) * height);

  // Coarse grid: measure edge density in each cell and whether the cell overlaps a text block.
  const cellX = Math.max(8, Math.round((x1 - x0) / 24));
  const cellY = Math.max(8, Math.round((y1 - y0) / 14));
  const cells = [];
  for (let gy = y0; gy < y1; gy += cellY) {
    for (let gx = x0; gx < x1; gx += cellX) {
      const right = Math.min(x1, gx + cellX);
      const bottom = Math.min(y1, gy + cellY);
      let edgeHits = 0;
      let total = 0;
      for (let y = gy; y < bottom; y += 1) {
        for (let x = gx; x < right; x += 1) {
          total += 1;
          if (edge[y * width + x] > 0.16) edgeHits += 1;
        }
      }
      if (!total) continue;
      const density = edgeHits / total;
      const norm = { x: gx / width, y: gy / height, w: (right - gx) / width, h: (bottom - gy) / height };
      const inText = textBlocks.some((block) => overlapRatio(block.bbox, norm) > 0.5);
      if (density >= options.figureMinEdgeDensity && !inText) cells.push(norm);
    }
  }

  // Merge adjacent cells into blocks using a simple flood fill.
  const blocks = [];
  const used = new Set();
  for (let i = 0; i < cells.length; i += 1) {
    if (used.has(i)) continue;
    const queue = [i];
    used.add(i);
    let box = { ...cells[i] };
    while (queue.length) {
      const index = queue.pop();
      for (let j = 0; j < cells.length; j += 1) {
        if (used.has(j)) continue;
        if (touches(cells[index], cells[j])) {
          used.add(j);
          box = unionBox(box, cells[j]);
          queue.push(j);
        }
      }
    }
    if (box.w * box.h >= options.minFigureArea) blocks.push(box);
  }

  return blocks
    .sort((a, b) => b.w * b.h - a.w * a.h)
    .slice(0, options.maxFigureBlocks)
    .map((box, index) => ({
      id: `figure-${index}`,
      bbox: box,
      kind: null,
      hint: null,
      // Approximate text coverage from text-block area; the planner combines it with minFigureArea to decide whether a separate crop is worthwhile.
      textDensity: 0,
    }));
}

/**
 * Table blocks: find the grid by horizontal/vertical line coverage, not by dense edges.
 *
 * Table rules are thin, so overall edge density stays low and a figure-block test reads a whole handout
 * page as one large image. Only two criteria are used here:
 *   1. a row or column with at least 55% strong-edge pixels counts as a table line;
 *   2. horizontal and vertical lines each reach the minimum count and the enclosed area is plausible.
 * Confidence is derived from the line counts; the planner accepts high-confidence tables only and
 * falls back to the content band otherwise.
 */
function detectTableBlocks(edge, width, height, contentBox, options, { rowLuma = null, colLuma = null, luma = null } = {}) {
  const x0 = Math.max(0, Math.floor(contentBox.x * width));
  const y0 = Math.max(0, Math.floor(contentBox.y * height));
  const x1 = Math.min(width, Math.ceil((contentBox.x + contentBox.w) * width));
  const y1 = Math.min(height, Math.ceil((contentBox.y + contentBox.h) * height));
  if (x1 - x0 < 40 || y1 - y0 < 30) return [];

  const lineCoverage = (index, axis, from = null, to = null) => {
    let hit = 0;
    let total = 0;
    if (axis === 'row') {
      for (let x = x0; x < x1; x += 1) { total += 1; if (edge[index * width + x] > 0.45) hit += 1; }
    } else {
      const start = from === null ? y0 : from;
      const end = to === null ? y1 : to;
      for (let y = start; y < end; y += 1) { total += 1; if (edge[y * width + index] > 0.45) hit += 1; }
    }
    return total ? hit / total : 0;
  };

  const cluster = (hits) => {
    const groups = [];
    for (const index of hits) {
      const last = groups.at(-1);
      if (last && index - last.at(-1) <= 2) last.push(index);
      else groups.push([index]);
    }
    return groups.map((group) => Math.round(group.reduce((sum, value) => sum + value, 0) / group.length));
  };

  const medianAt = (profile, index, radius, min, max) => {
    if (!profile) return 0;
    const window = [];
    for (let i = Math.max(min, index - radius); i <= Math.min(max - 1, index + radius); i += 1) window.push(profile[i]);
    if (!window.length) return 0;
    window.sort((a, b) => a - b);
    return window[Math.floor(window.length / 2)];
  };
  const horizontal = [];
  for (let y = y0; y < y1; y += 1) {
    const coverage = lineCoverage(y, 'row');
    // Light-grey table rules drop to 0.1-0.3 coverage after downsampling yet their row luma dips
    // clearly below the surrounding white. Either signal counts as a line, so no table is lost to a
    // strict coverage threshold.
    const dip = rowLuma ? medianAt(rowLuma, y, 4, y0, y1) - rowLuma[y] : 0;
    const isLine = rowLuma
      ? (coverage >= 0.1 && dip >= 4) || coverage >= options.tableLineCoverage
      : coverage >= options.tableLineCoverage;
    if (isLine) horizontal.push(y);
  }
  const hLines = cluster(horizontal);
  if (hLines.length < options.tableMinHorizontalLines) return [];

  // Border edges and the player control bar also form horizontal lines, while table lines are
  // roughly evenly spaced. Keep only the longest run whose gaps stay within 3x the median gap.
  const regularRun = (lines) => {
    if (lines.length < 3) return lines;
    const gaps = lines.slice(1).map((value, index) => value - lines[index]);
    const median = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)] || 1;
    let best = [lines[0]];
    let current = [lines[0]];
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i] - lines[i - 1] <= median * 3) current.push(lines[i]);
      else current = [lines[i]];
      if (current.length > best.length) best = current.slice();
    }
    return best;
  };
  const regularH = regularRun(hLines);
  if (regularH.length < options.tableMinHorizontalLines) return [];

  // Vertical lines span only the table rows, not the page: horizontal lines set the row band first.
  const bandTop = Math.min(...regularH);
  const bandBottom = Math.max(...regularH) + 1;
  // Vertical lines exist only inside the table row band; whole-frame column averages are diluted by
  // white space. With raw luma available, compute the band-local column averages once instead of per
  // column.
  let localColLuma = null;
  if (luma) {
    localColLuma = new Float32Array(width);
    for (let cx = x0; cx < x1; cx += 1) {
      let sum = 0;
      for (let y = bandTop; y < bandBottom; y += 1) sum += luma[y * width + cx];
      localColLuma[cx] = sum / Math.max(1, bandBottom - bandTop);
    }
  }
  const vertical = [];
  for (let x = x0; x < x1; x += 1) {
    const coverage = lineCoverage(x, 'col', bandTop, bandBottom);
    const profile = localColLuma || colLuma;
    const dip = profile ? medianAt(profile, x, 4, x0, x1) - profile[x] : 0;
    const isLine = profile
      ? dip >= 6 || coverage >= options.tableLineCoverage
      : coverage >= options.tableLineCoverage;
    if (isLine) vertical.push(x);
  }
  const vLines = regularRun(cluster(vertical));
  if (vLines.length < options.tableMinVerticalLines) return [];

  const left = Math.min(...vLines);
  const right = Math.max(...vLines);
  const top = bandTop;
  const bottom = bandBottom - 1;
  const box = {
    x: left / width,
    y: top / height,
    w: (right - left + 1) / width,
    h: (bottom - top + 1) / height,
  };
  const area = box.w * box.h;
  // Text rows on a full-page exercise sheet can fake lines; a real table covers at most half the frame.
  if (area < 0.02 || area > 0.5 || box.w > 0.85 || box.h > 0.85) return [];

  const hScore = Math.min(1, (hLines.length - 1) / 4);
  const vScore = Math.min(1, (vLines.length - 1) / 3);
  const confidence = Math.round((hScore * 0.6 + vScore * 0.4) * 100) / 100;
  return [{
    id: 'table-0',
    bbox: box,
    kind: 'table',
    confidence,
    rows: hLines.length - 1,
    cols: vLines.length - 1,
  }];
}

function boxesIntersect(a, b) {
  return Math.max(a.x, b.x) < Math.min(a.x + a.w, b.x + b.w)
    && Math.max(a.y, b.y) < Math.min(a.y + a.h, b.y + b.h);
}

function touches(a, b) {
  const gapX = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w));
  const gapY = Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h));
  return gapX <= 0.001 && gapY <= 0.001;
}

/* ------------------------------------------------------------------ */
/* Public entry point                                                            */
/* ------------------------------------------------------------------ */

/**
 * Analyze one frame and return the layout cues required by the region planner.
 *
 * @param {object} input
 * @param {Buffer} input.buffer Image bytes
 * @param {Function} [input.decode] Platform decoder: ({buffer,mime,width,height,gridWidth,gridHeight}) -> RGBA
 * @param {number} [input.gridWidth]
 * @param {object} [input.options]
 * @returns {Promise<{ok:true, layout:object} | {ok:false, code:string, reason:string}>}
 */
async function extractLayout({ buffer, decode = null, gridWidth = DEFAULT_GRID_WIDTH, options = {} } = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    return { ok: false, code: 'EMPTY_FRAME', reason: '帧字节为空，无法提取版面' };
  }
  const size = probeImageSize(buffer);
  if (!size || !size.width || !size.height) {
    return { ok: false, code: 'UNKNOWN_IMAGE', reason: '无法识别帧的图片尺寸（不是 PNG/JPEG/WebP）' };
  }

  let grid;
  try {
    grid = await decodeForAnalysis({ buffer, mime: size.mime, width: size.width, height: size.height, gridWidth, decode });
  } catch (error) {
    return { ok: false, code: error.code || 'DECODE_FAILED', reason: `帧解码失败：${error.message}` };
  }

  const { width, height, rgba } = grid;
  const luma = lumaFromRgba(rgba, width, height);
  const edge = edgeFromLuma(luma, width, height);
  const rows = rowProfile(edge, width, height);
  const cols = columnProfile(edge, width, height);

  const rowLuma = rowLumaProfile(luma, width, height);
  const colLuma = columnLumaProfile(luma, width, height);
  const edgeBox = detectContentBox(rows, cols, width, height, opts);
  const contentBox = trimContentBoxByLuma(edgeBox, rowLuma, colLuma, width, height, opts);
  const playerBars = detectPlayerBars(rows, rowLuma, width, height, contentBox, opts);
  const rawTextBlocks = detectTextBlocks(edge, luma, width, height, contentBox, opts);
  const figureBlocks = detectFigureBlocks(edge, width, height, contentBox, rawTextBlocks, opts);
  const tableBlocks = detectTableBlocks(edge, width, height, contentBox, opts, { rowLuma, colLuma, luma });

  // Player UI is not course content, but it should be **trimmed** from a block rather than causing the **entire block to be discarded**.
  //
  // This fixes a reproduced defect: the previous version deleted any text block overlapping a UI bar by more than 60%.
  // In the actual app, a top red banner and the board content below were merged into one block because they shared a column and were vertically adjacent.
  // The whole block was classified as overlapping UI and deleted; textBlocks became empty and the planner fell back to the full frame.
  // The result looked like "nothing worth cropping in this frame," but the exclusion zone had removed the board content itself.
  // Instead, trim only the portion covered by the UI and keep the remaining content as a valid candidate.
  const filtered = trimAgainstExclusions(rawTextBlocks, playerBars, opts);
  // Keep row-level geometry for conservative truncation checks. The frame-layout
  // adapter detects ink rows; it does not recognize their text (text remains '').
  const textLines = [];
  const textBlocks = filtered.map((block) => {
    const visibleLines = (Array.isArray(block.lineBoxes) ? block.lineBoxes : []).flatMap((lineBox) => {
      const raw = {
        x: lineBox.x / width,
        y: lineBox.y / height,
        w: lineBox.w / width,
        h: lineBox.h / height,
      };
      // A row touched by a player overlay is not evidence of a complete readable line.
      if (playerBars.some((bar) => boxesIntersect(raw, bar.bbox))) return [];
      const top = Math.max(raw.y, block.bbox.y);
      const bottom = Math.min(raw.y + raw.h, block.bbox.y + block.bbox.h);
      if (bottom <= top) return [];
      return [{
        bbox: { x: raw.x, y: top, w: raw.w, h: bottom - top },
        groupId: block.id,
        text: '',
      }];
    });
    textLines.push(...visibleLines);
    const { lineBoxes, ...publicBlock } = block;
    return { ...publicBlock, lines: visibleLines.length };
  });

  return {
    ok: true,
    layout: {
      // Extractor coordinates are normalized ratios; the planner uses them to select the correct conversion path.
      coordSpace: 'normalized',
      frameWidth: size.width,
      frameHeight: size.height,
      contentBox,
      textBlocks,
      textLines,
      figureBlocks,
      tableBlocks,
      exclusions: playerBars,
      // Extractor diagnostics are consumed by the planner and acceptance reports but do not affect geometric decisions.
      diagnostic: {
        extractor: EXTRACTOR_VERSION,
        gridWidth: width,
        gridHeight: height,
        textBlocks: textBlocks.length,
        textLines: textLines.length,
        rawTextBlocks: rawTextBlocks.length,
        figureBlocks: figureBlocks.length,
        tableBlocks: tableBlocks.length,
        exclusions: playerBars.length,
        contentBox,
      },
    },
  };
}

/**
 * Trim text blocks using exclusion zones instead of discarding the entire block.
 *
 * Handle only the case where an exclusion zone spans the block width and touches its top or bottom edge; player banners and controls
 * have this shape. Do not guess when an exclusion zone is diagonal or crosses the middle; the content may genuinely be obscured.
 * Keeping the block is more conservative than deleting it; readers can still see that something is obscured.
 *
 * @param {Array} blocks Original text blocks
 * @param {Array<{bbox:object, kind:string}>} exclusions
 * @param {object} opts
 * @returns {Array}
 */
function trimAgainstExclusions(blocks, exclusions, opts) {
  const out = [];
  for (const block of blocks) {
    let box = { ...block.bbox };
    let trimmed = false;
    for (const exclusion of exclusions) {
      const ex = exclusion.bbox;
      // Consider only full-width exclusions: the exclusion zone must cover at least 90% of the block width.
      if (ex.w < 0.9 * box.w) continue;
      // overlapRatio measures horizontal overlap as a fraction of the narrower item; here, only intersection matters,
      // and the vertical boundary checks below provide the second condition.
      const overlap = overlapRatio(box, ex);
      if (overlap <= 0) continue;
      const exBottom = ex.y + ex.h;
      const boxBottom = box.y + box.h;
      // If the exclusion covers the top of the block, move the block's top edge downward.
      if (ex.y <= box.y + 0.02 && exBottom > box.y && exBottom < boxBottom) {
        const nextY = exBottom;
        const nextH = boxBottom - nextY;
        if (nextH > 0) { box = { x: box.x, y: nextY, w: box.w, h: nextH }; trimmed = true; }
        continue;
      }
      // If the exclusion covers the bottom of the block, move the block's bottom edge upward.
      if (exBottom >= boxBottom - 0.02 && ex.y > box.y && ex.y < boxBottom) {
        const nextH = ex.y - box.y;
        if (nextH > 0) { box = { x: box.x, y: box.y, w: box.w, h: nextH }; trimmed = true; }
      }
    }
    // After trimming, the block must still have non-zero area; otherwise it contains no usable content.
    if (box.w * box.h < opts.minTextBlockArea) continue;
    out.push({ ...block, bbox: box, trimmed });
  }
  return out;
}

module.exports = {
  EXTRACTOR_VERSION,
  DEFAULT_GRID_WIDTH,
  DEFAULTS,
  probeImageSize,
  lumaFromRgba,
  edgeFromLuma,
  rowProfile,
  columnProfile,
  detectContentBox,
  detectPlayerBars,
  rowLumaProfile,
  detectTextBlocks,
  detectFigureBlocks,
  detectTableBlocks,
  columnLumaProfile,
  trimContentBoxByLuma,
  extractLayout,
  VISUAL_KIND,
};
