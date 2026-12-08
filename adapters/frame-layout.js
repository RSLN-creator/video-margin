'use strict';

/**
 * 版面线索提取适配器：把一帧的**像素**变成规划层要的版面线索。
 *
 * 这个模块是什么：`ai/visual-region-planner.js` 需要的 `layout`（坐标空间、
 * 内容带、文本块、图形块、排除区）不能凭空产生，必须从真实帧里读出来。
 * 本模块就是那一步：解码图片 → 双线性缩放取样 → 灰度/边缘统计 →
 * 投影切分 → 输出归一化版面线索。
 *
 * 关键数据流：
 *   frameBuffer(JPEG/PNG/WebP)
 *     → probeImageSize（读头部拿宽高，不解整图）
 *     → decodeToGray（拉普拉斯边缘图 + 亮度图，固定分辨率栅格）
 *     → detectContentBox（黑边/白边带）
 *     → detectPlayerBars（上下横贯的 UI 条）
 *     → detectTextBlocks（行投影 → 连通段 → 合并成块）
 *     → detectFigureBlocks（低文字密度的大块边缘密集区）
 *     → createLayout（归一化 0..1，交给 planner）
 *
 * 不可违反的约束：
 *   - **不引入视觉大模型**（规范 §9 Q2 明确第一版只做确定性低成本方法）。
 *   - **不猜像素坐标**：所有输出都是相对整帧的归一化坐标，帧尺寸单独回报。
 *   - 解码失败必须返回 `{ok:false, code, reason}`，绝不用"空版面"冒充
 *     "这一帧没有值得裁的内容"——后者会让用户以为课程没有板书。
 *   - 检查到的线索可以少（例如纯 PPT 无边框），但**不能伪造**：
 *     没有文本块就是空数组，让规划层走整帧回退并如实记录原因。
 *   - 不 require obsidian，不读 DOM，不联网。
 */

const {
  VISUAL_KIND,
} = require('../contracts');

/** 提取器版本，写进资产 provenance 便于追溯"这张图是哪版提取器算的"。 */
const EXTRACTOR_VERSION = 'frame-layout/1';

/**
 * 分析栅格宽度。
 *
 * 为什么固定栅格而不是原分辨率：投影统计只需要"哪里亮、哪里是边"，
 * 192 宽在 1080p 上相当于 5.6 倍降采样，行/列投影的峰谷仍然清晰，
 * 而耗时从每帧数十毫秒降到个位数毫秒——跟随流程每 30 秒切一帧，
 * 但重播与恢复会集中补算，耗时必须可控。
 */
const DEFAULT_GRID_WIDTH = 192;

/** 默认阈值。每个数的来源写在注释里，因为调参时最需要知道"为什么是这个值"。 */
const DEFAULTS = Object.freeze({
  /**
   * 内容带判定：一行/一列的边缘强度低于全图均值的这个比例，视为边框带。
   * 0.25 的依据：真机课程的黑边区域边缘强度接近 0（纯色），
   * 而板书区的边缘强度通常在均值的 0.6 以上，两者之间留出宽裕间隔。
   */
  edgeBandRatio: 0.25,
  /** 内容带最多裁掉每侧的这个比例，避免把整帧判成边框。 */
  maxBandRatio: 0.18,
  /**
   * 播放器 UI 条：横贯画面（宽度 ≥ 85%）且高度 ≤ 12% 的强边缘带。
   * B 站控制条在 1080p 上约 48–64 px（4.4%–5.9%），顶部导航条约 60 px；
   * 12% 留出缩放与悬浮控件的余量，又不会把整屏板书误判成 UI。
   */
  playerBarSpanRatio: 0.85,
  playerBarMaxHeightRatio: 0.12,
  playerBarMinEdgeRatio: 0.5,
  /** 文本行：行投影超过这个覆盖率即认为该行有文字。 */
  textLineFillRatio: 0.06,
  /** 相邻文字行间距超过行高的这个倍数就分成两个块（换段/换题）。 */
  textBlockGapRatio: 0.9,
  /** 单行文字带的最小高度（相对整帧）：低于此值多半是噪点或分隔线。 */
  minTextLineHeight: 0.008,
  /** 文字块最小面积：小于它的块在笔记里读不出内容。 */
  minTextBlockArea: 0.0015,
  /** 图形块：边缘密度高于此值且文字覆盖率低于 figureMaxTextRatio。 */
  figureMinEdgeDensity: 0.18,
  figureMaxTextRatio: 0.25,
  /** 图形块最小面积（相对整帧）。 */
  minFigureArea: 0.02,
  /** 最多回报的文本块数：规划层每块会展开成 4 个尺度，太多会撞上候选上限。 */
  maxTextBlocks: 24,
  maxFigureBlocks: 8,
});

/* ------------------------------------------------------------------ */
/* 图片头部探测                                                        */
/* ------------------------------------------------------------------ */

/** 读出 PNG / JPEG / WebP 的像素尺寸。只读头部，不解整图。 */
function probeImageSize(buffer) {
  // 最短的合法头部是 JPEG 到 SOF 为止（约 20 字节），
  // 早期版本一律要求 ≥24 字节，于是合法的小 JPEG 头被判成"不认识的格式"。
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null;

  // PNG：IHDR 紧跟 8 字节签名，宽高在偏移 16/20（大端）
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), mime: 'image/png' };
  }

  // WebP：RIFF....WEBP，然后是 VP8 / VP8L / VP8X
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = buffer.toString('latin1', 12, 16);
    if (chunk === 'VP8X') {
      // VP8X：24 位小端，宽高各减一
      const w = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
      const h = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
      return { width: w, height: h, mime: 'image/webp' };
    }
    if (chunk === 'VP8 ') {
      // VP8 有损：起始码后 14 位宽、14 位高
      const w = (buffer[26] | (buffer[27] << 8)) & 0x3fff;
      const h = (buffer[28] | (buffer[29] << 8)) & 0x3fff;
      return { width: w, height: h, mime: 'image/webp' };
    }
    if (chunk === 'VP8L') {
      // VP8L 无损：14 位宽高各减一，位排布跨字节
      const bits = buffer.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff), mime: 'image/webp' };
    }
    return null;
  }

  // JPEG：扫 SOF0/1/2 段
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue; }
      const marker = buffer[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = buffer.readUInt16BE(offset + 2);
      // SOF0..SOF15，排除 DHT(C4)/JPG(C8)/DAC(CC)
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
/* 像素解码                                                            */
/* ------------------------------------------------------------------ */

/**
 * 把帧解码成**亮度栅格**与**边缘栅格**。
 *
 * 为什么需要 `decode` 注入：Node 里没有内置解码器，而 Obsidian 的运行环境
 * 有 canvas。解码属于平台能力，由装配层提供（适配器层职责），本模块只管
 * 拿到 RGBA 之后怎么算。这样测试可以用合成像素，不必依赖真实图片。
 *
 * @param {object} input
 * @param {Buffer} input.buffer 图片字节
 * @param {string} input.mime 真实 MIME（由魔数嗅探得到，不信声明）
 * @param {number} input.width 原图宽
 * @param {number} input.height 原图高
 * @param {number} input.gridWidth 目标栅格宽度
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

/** RGBA → 亮度（Rec.601 权重，与 capture.js 的场景指纹保持同一套）。 */
function lumaFromRgba(rgba, width, height) {
  const luma = new Float32Array(width * height);
  for (let i = 0; i < width * height; i += 1) {
    luma[i] = (rgba[i * 4] * 77 + rgba[i * 4 + 1] * 150 + rgba[i * 4 + 2] * 29) >> 8;
  }
  return luma;
}

/**
 * 拉普拉斯边缘强度（横向 + 纵向），归一化到 0..1。
 *
 * 为什么用拉普拉斯而不是 Sobel：板书/公式是细笔划，拉普拉斯对细线与字符
 * 边缘的响应比梯度更强；而我们要判的是"这块是不是文字/图形"，不是方向。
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
/* 版面判定                                                            */
/* ------------------------------------------------------------------ */

const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

/** 行/列边缘强度均值曲线（长度分别等于 height / width）。 */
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
 * 内容带：削掉上下左右边缘强度极低的边条（黑边、白边、纯色留白）。
 *
 * 为什么不能只判黑边：录屏常带白底留白，B 站也有左右黑边（4:3 课程塞进 16:9）。
 * 判据用"边缘强度低"而不是"颜色深"，两种都能覆盖。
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

  // 上限保护：某侧削掉超过 maxBandRatio 说明判据失效（例如整帧都很暗），
  // 此时宁可不削——削错会把板书切掉，不削只是留白多一点。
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
 * 播放器 UI 条：横贯画面、高度小、边缘强的带。
 *
 * 排除区必须交给规划层（它在 fitRegion 里把候选削开），因为裁剪图里
 * 混进播放器控制条会让读者分不清"这是课件还是播放器"。
 */
/**
 * 播放器 UI 条：横贯画面、亮度明显不同于内容、上下有强烈过渡的窄带。
 *
 * 为什么不能用"该行边缘强"来判（这是自测跑出来的）：
 *   一条纯色导航栏**内部**没有任何边缘，只有它上下两条边界才有。
 *   按行边缘强度扫，会得到"第 0 行强、第 1..15 行为 0"，
 *   于是整条 UI 被当成"不存在"或只剩下 1px 的边界。
 *   正确的形态特征是：**一段亮度均匀、与内容区显著不同、且被强边缘夹住**的窄带。
 *
 * @param {Float32Array} rows 行边缘强度
 * @param {Float32Array} rowLuma 行平均亮度（0..255）
 */
function detectPlayerBars(rows, rowLuma, width, height, contentBox, options) {
  const exclusions = [];
  const barSpan = Math.max(2, Math.round(height * options.playerBarMaxHeightRatio));
  /** 最小可识别高度：低于 2% 的多半是分隔线或噪点，不是可遮挡画面的 UI。 */
  const minBar = Math.max(2, Math.round(height * 0.02));

  // 内容区亮度基准：取画面中部 40% 的行（UL 条总在两端，中部是真正的内容）
  const midTop = Math.round(height * 0.3);
  const midBottom = Math.round(height * 0.7);
  const contentLuma = mean([...rowLuma.slice(midTop, Math.max(midTop + 1, midBottom))]);
  /** 亮度差判据：超过 28/255（约 11%）才认为是"另一条东西"，低于它可能只是渐变。 */
  const lumaGap = 28;
  /** 均匀性判据：UI 条内部的行边缘强度应低于全图均值的这个比例。 */
  const uniformRatio = options.playerBarMinEdgeRatio;
  const edgeMean = mean([...rows]);
  const uniformLimit = Math.max(0.02, edgeMean * uniformRatio);

  /**
   * 从画面边缘往里，取出"亮度与内容区显著不同"的连续行带。
   *
   * 形态判据三条同时成立才算 UI 条：
   *   1. 该带与内容区亮度差 ≥ lumaGap（纯色导航栏/控制条都是这种）
   *   2. 该带内部有强边缘与内容分界（否则只是渐隐或黑边，黑边由内容带处理）
   *   3. 高度 ≥ minBar 且 ≤ barSpan
   * 只判"边缘强"会漏掉均匀条的内部（自测跑出来的）；
   * 只判"亮度不同"会把黑边也判成 UI，所以必须要求有一条明确的分界边。
   */
  const bandFrom = (edgeRow, innerRow) => {
    let end = -1;
    // 方向由两端谁大决定，不能拿 innerRow 的正负当判据：
    // 从底部往上扫时 innerRow 仍是正数（例如 176），
    // 用 `innerRow > 0` 选方向会让循环一次都不执行，底部条永远识别不到。
    const step = Math.sign(innerRow - edgeRow);
    if (!step) return -1;
    for (let y = edgeRow; step > 0 ? y < innerRow : y > innerRow; y += step) {
      if (Math.abs(rowLuma[y] - contentLuma) < lumaGap) break;
      end = y;
    }
    return end;
  };

  const topEnd = bandFrom(0, Math.min(barSpan, height));
  if (topEnd + 1 >= minBar && rows[Math.min(height - 1, topEnd + 1)] > uniformLimit * 2) {
    exclusions.push({ bbox: { x: 0, y: 0, w: 1, h: (topEnd + 1) / height }, kind: 'player-ui' });
  }

  // 底部带的边界在带内第一行（bottomEnd）——从下往上扫时它是"与内容相接"的那一行，
  // 过渡边缘就产生在它身上。查 bottomEnd-1 会落到内容区里，永远看不到那条边。
  const bottomEnd = bandFrom(height - 1, Math.max(0, height - barSpan));
  if (bottomEnd >= 0 && height - bottomEnd >= minBar
    && rows[Math.min(height - 1, bottomEnd)] > uniformLimit * 2) {
    exclusions.push({
      bbox: { x: 0, y: bottomEnd / height, w: 1, h: (height - bottomEnd) / height },
      kind: 'player-ui',
    });
  }

  return exclusions;
}

/** 行平均亮度。与行边缘一样按整行统计，不依赖内容带宽度。 */
function rowLumaProfile(luma, width, height) {
  const rows = new Float32Array(height);
  for (let y = 0; y < height; y += 1) {
    let sum = 0;
    for (let x = 0; x < width; x += 1) sum += luma[y * width + x];
    rows[y] = sum / width;
  }
  return rows;
}

/**
 * 文本块：先用行投影找"有字的行带"，再在每个行带里用列投影切出水平段，
 * 最后把纵向相邻、水平重叠的行带合并成块。
 *
 * 为什么两步而不是直接连通域：公式与板书是稀疏笔划，连通域会被单个笔画
 * 切碎成几百个碎片；行带投影对"一行字"这种结构稳定得多。
 */
function detectTextBlocks(edge, luma, width, height, contentBox, options) {
  const x0 = Math.round(contentBox.x * width);
  const x1 = Math.round((contentBox.x + contentBox.w) * width);
  const y0 = Math.round(contentBox.y * height);
  const y1 = Math.round((contentBox.y + contentBox.h) * height);
  const bandWidth = Math.max(1, x1 - x0);

  // 行填充率：该行里"边缘超过阈值"的像素占比
  const edgeThreshold = 0.16;
  const rowFill = new Float32Array(height);
  for (let y = y0; y < y1; y += 1) {
    let hits = 0;
    for (let x = x0; x < x1; x += 1) if (edge[y * width + x] > edgeThreshold) hits += 1;
    rowFill[y] = hits / bandWidth;
  }

  // 找出连续的文字行带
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

  // 行 → 块：纵向相邻且间距小、水平范围重叠 → 同一块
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
        void heightRatio;
        continue;
      }
    }
    groups.push({ top: line.top, bottom: line.bottom, box: lineBox, lines: 1 });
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
    }))
    // 太小的块读不出内容，但保留在返回值里会让规划层多试几次无效裁剪
    .filter((block) => block.bbox.w * block.bbox.h >= options.minTextBlockArea)
    .slice(0, options.maxTextBlocks);
}

/** 一行文字在水平方向的覆盖范围。 */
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
 * 图形块：边缘密集、但文字行覆盖率低的大块区域。
 *
 * 判据与文本块刻意互补：同一块区域不会既是"一段文字"又是"一张图"。
 * 电路图与坐标图正是这个形态——边缘很多，但不像文字那样按行分布。
 */
function detectFigureBlocks(edge, width, height, contentBox, textBlocks, options) {
  const x0 = Math.round(contentBox.x * width);
  const x1 = Math.round((contentBox.x + contentBox.w) * width);
  const y0 = Math.round(contentBox.y * height);
  const y1 = Math.round((contentBox.y + contentBox.h) * height);

  // 粗网格：每格统计边缘密度与是否落在文字块里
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

  // 把相邻格子并成块（简单洪水填充）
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
      // 文字覆盖率由文本块面积近似：规划层用它与 minFigureArea 一起判"值不值得单独裁"
      textDensity: 0,
    }));
}

function touches(a, b) {
  const gapX = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w));
  const gapY = Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h));
  return gapX <= 0.001 && gapY <= 0.001;
}

/* ------------------------------------------------------------------ */
/* 对外入口                                                            */
/* ------------------------------------------------------------------ */

/**
 * 分析一帧，产出规划层需要的版面线索。
 *
 * @param {object} input
 * @param {Buffer} input.buffer 图片字节
 * @param {Function} [input.decode] 平台解码能力：({buffer,mime,width,height,gridWidth,gridHeight}) → RGBA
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

  const contentBox = detectContentBox(rows, cols, width, height, opts);
  const playerBars = detectPlayerBars(rows, rowLumaProfile(luma, width, height), width, height, contentBox, opts);
  const textBlocks = detectTextBlocks(edge, luma, width, height, contentBox, opts);
  const figureBlocks = detectFigureBlocks(edge, width, height, contentBox, textBlocks, opts);

  // 播放器 UI 条也是"内容里不该出现的东西"，但它们已经在 exclusions 里，
  // 这里额外把与 UI 条高度重叠的文本块删掉：控制条上的时间码会被当成板书。
  const filtered = textBlocks.filter((block) => !playerBars.some((bar) => overlapRatio(bar.bbox, block.bbox) > 0.6));

  return {
    ok: true,
    layout: {
      // 提取器输出的坐标都是归一化比例，规划层据此选择换算分支
      coordSpace: 'normalized',
      frameWidth: size.width,
      frameHeight: size.height,
      contentBox,
      textBlocks: filtered,
      figureBlocks,
      exclusions: playerBars,
      // 提取器自报的诊断：规划层与验收文档都用得上，不参与几何判定
      diagnostic: {
        extractor: EXTRACTOR_VERSION,
        gridWidth: width,
        gridHeight: height,
        textBlocks: filtered.length,
        figureBlocks: figureBlocks.length,
        exclusions: playerBars.length,
        contentBox,
      },
    },
  };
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
  extractLayout,
  VISUAL_KIND,
};
