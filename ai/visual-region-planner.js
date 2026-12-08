'use strict';

/**
 * 视觉区域规划：把一帧的版面线索变成"值得裁剪"的候选区域。
 *
 * 这个模块是什么：**纯几何与排序逻辑**。输入是已经提取好的版面线索
 * （OCR 文本框、图形连通块、播放器 UI 遮挡区），输出是若干归一化候选区域，
 * 每个都经 `contracts.createCropCandidate` 校验并带可解释的评分分项。
 * 它不碰 DOM、canvas、像素数据，也不发请求——那些属于适配器层。
 *
 * 关键数据流：
 *   layout（坐标空间 + 文本块 + 图形块 + 排除区）
 *     → normalizeLayout（统一成 0..1 归一化，越界即报错）
 *     → mergeTextBlocks（垂直相邻 + 水平重叠 → 题目/文本块）
 *     → 每个块按 base / padded / row / band 四个尺度扩展
 *     → fitRegion（裁到内容带、削掉播放器 UI 边条、丢弃落到水印/黑边的候选）
 *     → scoreRegion（完整性 / 覆盖率 / 居中 / 面积合理性 加权）
 *     → 同 kind 的 NMS 去重 + 按 id 去重 → 按分数排序
 *
 * 不可违反的约束：
 *   - 坐标一律相对**原始视频帧**归一化（0..1）。像素坐标必须带 frameWidth/frameHeight
 *     才能换算；缺尺寸直接报错，绝不猜测帧大小（猜错会让所有区域系统性偏移）。
 *   - 越界超过 REGION_EPSILON 一律报错而不是夹取：越界说明上游坐标空间搞错了，
 *     静默夹取会让全部候选挤在边上，看起来"有结果"其实全错。
 *   - 候选 id 只由帧身份 + 量化区域决定，**不含评分**：评分算法升级不能改变 id，
 *     否则同一区域会被当成新资产重复保存。
 *   - 本模块不判断"这张图能不能写进笔记"——那是 ai/visual-completeness.js 的职责。
 *     这里只负责"值得一试的区域"，多尺度候选是刻意保留的，不是冗余。
 */

const {
  VISUAL_KIND,
  REGION_EPSILON,
  createVisualRegion,
  createCropCandidate,
  cropCandidateId,
  regionIoU,
} = require('../contracts');

/** 规划算法版本。写进 visualAsset.provenance，用于追溯"这张图是哪版规划裁的"。 */
const PLANNER_VERSION = 'visual-region-planner/1';

/**
 * 默认参数。
 *
 * 为什么是这些数：
 *   - margin 0.02：多尺度里"原始框"那一档由版面框紧贴内容，裁剪会把笔画边缘切掉，
 *     2% 的边距在 1080p 上约 21px，够保住一行字的上下留白，又不会把相邻行带进来。
 *   - nmsIou 0.75：同一图形被两个连通块近似覆盖时 IoU 通常 > 0.8；
 *     0.75 能把这类重复压掉，同时保留"原框 vs 略大框"这种真实不同范围（IoU 常 < 0.7）。
 *   - minSidePx 24：短边不足 24 像素的裁剪在任何显示尺寸下都读不出内容。
 *   - mergeGapRatio 0.6：行间距超过行高的 60% 通常是换段或换块，不该并成同一题。
 *   - mergeOverlapRatio 0.3：左右并排的两栏水平重叠为 0，这条保证不会被并在一起。
 *   - maxFigureTextDensity 0.25：图形块的文字覆盖率超过 1/4 时多半是"整页文字"，
 *     再按图形裁会得到一张和整帧差不多的图，没有裁剪价值。
 *   - exclusionShrinkRatio 0.9：播放器 UI 条通常横贯整个宽度，
 *     用 0.9 判"横贯"既能削掉 UI 条，又不会把局部的角标误判成整条。
 *   - pairMaxGapRatio 0.75：题干与图的间距通常小于一行字高，留到 0.75 倍
 *     较矮者高度仍能配上；再大就跨到下一道题了。
 *   - pairMinOverlapRatio 0.25：题干与图横向至少四分之一重叠才算同一道题。
 *     左右分栏（一段文字、旁边一图）水平重叠常为 0，不该被并成一张。
 *   - pairMargin 0.01：配对框本身已经包住两块，只需极小边距保住笔画。
 *     用 0.02 会把相邻一行的开头带进来，反而制造"误含相邻题"。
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
  /** 覆盖率归一化目标：区域内被内容占据到这个比例就算"满"。 */
  targetFill: 0.6,
  /** 面积合理性区间：太小没有信息，太大等于没裁。 */
  idealArea: Object.freeze({ min: 0.03, max: 0.55 }),
});

const clamp01 = (value) => Math.min(1, Math.max(0, value));
const areaOf = (box) => Math.max(0, box.w) * Math.max(0, box.h);
const round4 = (value) => Math.round(value * 10000) / 10000;
const fixed3 = (value) => (Math.round(value * 1000) / 1000).toFixed(3);

/* ------------------------------------------------------------------ */
/* 坐标与矩形                                                          */
/* ------------------------------------------------------------------ */

/** 两个矩形的交集；无交集返回 null（不返回零面积矩形，避免后续当成有效区域）。 */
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

/** 按比例向外扩展；不在这里夹到 0..1，交给 fitRegion 与 createVisualRegion 统一把关。 */
function expandBox(box, margin) {
  return {
    x: box.x - margin,
    y: box.y - margin,
    w: box.w + margin * 2,
    h: box.h + margin * 2,
  };
}

/** cover 有百分之多少的面积落在 target 里。用于"这个块被区域包全了吗"。 */
function coveredFraction(target, cover) {
  const area = areaOf(cover);
  if (area <= 0) return 0;
  const inter = intersectBox(target, cover);
  return inter ? areaOf(inter) / area : 0;
}

/** target 自身有百分之多少被 cover 盖住。用于"排除区占了这个候选多大比例"。 */
function overlapFraction(target, cover) {
  const area = areaOf(target);
  if (area <= 0) return 0;
  const inter = intersectBox(target, cover);
  return inter ? areaOf(inter) / area : 0;
}

/** 水平重叠占较窄者宽度的比例（行内对齐判断）。 */
function horizontalOverlapRatio(a, b) {
  const width = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  if (width <= 0) return 0;
  const ref = Math.min(a.w, b.w);
  return ref > 0 ? width / ref : 0;
}

/** 垂直重叠占较矮者高度的比例（同行判断）。 */
function verticalOverlapRatio(a, b) {
  const height = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (height <= 0) return 0;
  const ref = Math.min(a.h, b.h);
  return ref > 0 ? height / ref : 0;
}

/**
 * 把外部 bbox 统一成归一化矩形。
 *
 * `coordSpace` 必须显式给出：OCR 给的是像素，某些版面分析给的是比例。
 * 猜错一次就是全部候选偏移，所以缺 frameWidth/Height 时直接报错。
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

  // 超出 1 说明坐标空间或数值本身有问题：宁可报错，也不能夹成一条贴着边缘的假区域。
  const limit = 1 + REGION_EPSILON;
  if (normalized.x < -REGION_EPSILON || normalized.y < -REGION_EPSILON
    || normalized.x + normalized.w > limit || normalized.y + normalized.h > limit) {
    throw new Error(`${label} 越界：归一化后必须落在 0..1 内（得到 x=${normalized.x.toFixed(4)}, y=${normalized.y.toFixed(4)}, w=${normalized.w.toFixed(4)}, h=${normalized.h.toFixed(4)}）`);
  }
  // 浮点噪声导致的 -1e-9 这类值夹回合法范围，不让它污染后续 IoU 计算。
  return {
    x: clamp01(normalized.x),
    y: clamp01(normalized.y),
    w: Math.min(1 - clamp01(normalized.x), normalized.w),
    h: Math.min(1 - clamp01(normalized.y), normalized.h),
  };
}

/**
 * 归一化版面线索。
 *
 * layout 字段（全部可选，缺省即"没有这类线索"）：
 *   coordSpace   'normalized'（默认）| 'pixel'。所有 bbox 共用同一坐标空间。
 *   contentBox   内容带（去掉黑边后的有效画面）。缺省用整帧。
 *   textBlocks   [{ id?, bbox, text?, kind? }]  OCR/版面分析给出的文本块或文本行。
 *                kind 可给 'question'/'equation'/'text'，不给就按文本内容推断。
 *   figureBlocks [{ id?, bbox, kind?, hint?, textDensity? }]
 *                图形连通块。textDensity 是[0,1]的文字覆盖率，缺省按 0 处理。
 *   exclusions   [{ bbox, kind: 'player-ui'|'letterbox'|'watermark'|'subtitle'|'other' }]
 *                必须排除的画面区域（player-ui 是控制条、letterbox 是黑边、watermark 是水印）。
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

  const exclusions = (Array.isArray(input.exclusions) ? input.exclusions : []).map((item, i) => ({
    bbox: normalizeBox(item.bbox, { ...ctx, label: `layout.exclusions[${i}].bbox` }),
    kind: String(item.kind ?? 'other'),
  }));

  return { coordSpace, contentBox, textBlocks, figureBlocks, exclusions };
}

/* ------------------------------------------------------------------ */
/* 文本块合并                                                          */
/* ------------------------------------------------------------------ */

function verticalGap(a, b) {
  return Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h);
}

/**
 * 两段文字是否属于同一块（同一道题、同一段说明）。
 *
 * 两个条件必须同时成立：
 *   1. 垂直方向相邻（间距不超过较矮者高度的 mergeGapRatio）；
 *   2. 水平方向对齐（重叠至少占较窄者的 mergeOverlapRatio）。
 * 只看第 1 条会把左右两栏并成一块；只看第 2 条会把整栏并成一块。
 */
function shouldMerge(a, b, options) {
  const { gapRatio, overlapRatio } = options;
  if (horizontalOverlapRatio(a, b) < overlapRatio) return false;
  const gap = verticalGap(a, b);
  if (gap > gapRatio * Math.max(a.h, b.h)) return false;
  // 垂直方向互相覆盖超过一半：多半是同一条文字被重复检出，
  // 合并会得到零增益的并集，留着反而让 NMS 更容易吃掉真正的候选。
  if (-gap > 0.5 * Math.min(a.h, b.h)) return false;
  return true;
}

/** 把文本块按"垂直相邻 + 水平对齐"聚成组。迭代到不再变化，避免依赖输入顺序。 */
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
 * 文本块的类别。
 *
 * 只做"看起来像不像一道题"的确定性判断：题号前缀或问号。
 * 判错的代价有限——类别只影响排序与 UI 展示，不参与"能否写进笔记"的判定
 * （那条由完整性与来源校验决定），所以这里不引入更复杂的语义模型。
 */
function inferTextKind(group) {
  const explicit = group.blocks.find((block) => block.kind)?.kind;
  if (explicit && Object.values(VISUAL_KIND).includes(explicit)) return explicit;
  const text = group.blocks.map((block) => block.text || '').join('\n');
  if (/[?？]/.test(text)) return VISUAL_KIND.QUESTION;
  if (/^\s*(?:\d+\s*[.、)]|[（(]\s*\d+\s*[）)]|例\s*\d|例题|习题|【例)/m.test(text)) return VISUAL_KIND.QUESTION;
  return VISUAL_KIND.TEXT;
}

/** 图形块的类别：显式 kind 优先，其次 hint，最后按"大面积低文字密度"当示意图。 */
function inferFigureKind(block) {
  if (block.kind && Object.values(VISUAL_KIND).includes(block.kind)) return block.kind;
  if (block.hint && Object.values(VISUAL_KIND).includes(block.hint)) return block.hint;
  return VISUAL_KIND.DIAGRAM;
}

/* ------------------------------------------------------------------ */
/* 多尺度                                                              */
/* ------------------------------------------------------------------ */

/**
 * 一行里的其它块：垂直方向与本块有实质重叠（同一视觉行）。
 * 用来把"题目文字"扩成"整行"，避免只裁到半句。
 */
function rowNeighbours(base, blocks) {
  return blocks.filter((block) => block.bbox !== base && verticalOverlapRatio(base, block.bbox) >= 0.5);
}

/**
 * 与一段文字同属"一道题"的图形块：题干与图必须一起裁。
 *
 * 为什么需要这一层（Issue #17 的核心缺陷）：
 * 只沿"同一行"扩展时，典型板书布局（题干在上、电路图在下）会被拆成两个候选：
 * 文字候选只有题干、图形候选只有图。二者单独看都"完整"，合起来却是两张
 * 各自残缺的图——用户拿到一张只有干巴巴的图，或一段没有图的题干。
 * 这比裁错更糟：它看起来是对的。
 *
 * 判据刻意保守（宁可少配对，也不要跨题配对）：
 *   1. 垂直相邻：题干底到图顶的间距不超过二者高度的 pairMaxGapRatio 倍；
 *   2. 水平相接：横向重叠至少占较窄者的 pairMinOverlapRatio，
 *      左右分栏的"这里一段、那里一图"不算同一题；
 *   3. 不跨到下一道题：中间不能夹着别的文字块（那说明图属于下一题）。
 *
 * 判错的代价：多带一点无关区域（用户仍能读懂），而不是少带图（读者会误解）。
 */
function figurePartnersFor(box, context, options) {
  const partners = [];
  for (const figure of context.figureBlocks) {
    const gap = verticalGap(box, figure.bbox);
    // 只认"上下相邻"，不认左右并排：并排时同排扩展（row 尺度）已经覆盖
    if (gap > options.pairMaxGapRatio * Math.max(box.h, figure.bbox.h)) continue;
    if (horizontalOverlapRatio(box, figure.bbox) < options.pairMinOverlapRatio) continue;
    // 中间夹着别的文字块 → 这张图更可能属于下一道题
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
 * 尺度枚举。刻意都保留：哪一档"内容最完整"由完整性判定决定，
 * 规划层只负责把可能性摆全，不替下游拍板。
 *
 * 新增 `pair` 档：题干 + 属于它的图形块合成一个区域。
 * 这是"题目原图"该有的形态——问题、已知条件、图、标注必须在同一张图里。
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

  // 题干 + 图形成一个整体。顺序放在 band 之前：
  // band 是"整屏"，它一定更大更保守；pair 才是用户真正想要的题目原图。
  const partners = figurePartnersFor(base, context, options);
  if (partners.length) {
    let pairBox = { ...base };
    for (const figure of partners) pairBox = unionBox(pairBox, figure.bbox);
    // 配对尺度的"支撑内容"必须包含图形块，否则评分把刚包进来的那块图
    // 当成空白区域扣覆盖率——它明明就是这张图存在的理由。
    scales.push({
      scale: 'pair',
      box: expandBox(pairBox, options.pairMargin),
      support: partners.map((figure) => figure.bbox),
    });
  }

  // 内容带用"纵向扩到内容带、横向也扩到内容带"：
  // 讲义一页就是一屏，整带候选是"这一屏内容"的最保守读法。
  if (areaOf(contentBox) > areaOf(base) * 1.15) {
    scales.push({ scale: 'band', box: { ...contentBox } });
  }
  return scales;
}

/* ------------------------------------------------------------------ */
/* 排除区：裁到内容带 + 削掉边条 + 丢弃不可用的区域                      */
/* ------------------------------------------------------------------ */

/**
 * 把候选处理成"不含播放器 UI / 黑边"的可用区域。
 *
 * 分三步，对应三种真实形态：
 *   1. 与内容带取交集——黑边、信箱式上下留白在这一步消失；
 *   2. 横贯候选宽度的排除条（控制条、进度条、字幕条）从最近的边切掉——
 *      这类条整体落在画面边缘，切掉它不会伤到内容；
 *   3. 仍然占据候选大半面积的水印/角标：裁不出干净图，直接丢弃。
 *
 * 返回 `dropped` 而不是抛错：单个候选被排除是正常结果，
 * 不是输入错误（输入错误在 normalizeLayout 阶段已经报过了）。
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
    // 削不掉的（水印、居中角标）：盖住大半面积就说明这块画面本身不可用。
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
/* 评分                                                                */
/* ------------------------------------------------------------------ */

/**
 * 把区域划成四个可解释的分项。
 *
 * 每个分项都回答一个具体问题，而不是"看起来好不好"：
 *   completeness 完整性：区域把支撑内容包全了吗（内容被切掉是最坏的裁剪）
 *   coverage     覆盖率：区域内真的被内容填满了吗（大片空白等于没裁）
 *   centering    居中：区域中心离画面边缘有多远（贴边多半是控件残片）
 *   area         面积合理性：太小没信息，太大等于没裁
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
/* NMS 与去重                                                          */
/* ------------------------------------------------------------------ */

/**
 * 同类别的高重叠候选只留分数最高的一个。
 *
 * 为什么只在同 kind 之间做：一道题的文本框和它带来的电路图候选可能天然重叠，
 * 但它们是**两件不同的产物**（整题文字 / 电路局部），互相压掉就丢了一张有用的图。
 * 跨类别的重叠留给完整性判定按"是否误含相邻内容"处理。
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

/** 同 id 只留分数最高的：不同尺度的浮点结果可能量化到同一个 0.1%，那本来就是同一块区域。 */
function dedupeById(candidates) {
  const byId = new Map();
  for (const candidate of candidates) {
    const existing = byId.get(candidate.id);
    if (!existing || candidate.score > existing.score) byId.set(candidate.id, candidate);
  }
  return [...byId.values()];
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

function pixelSize(region, frameWidth, frameHeight) {
  const width = Number.isInteger(frameWidth) && frameWidth > 0 ? Math.round(region.w * frameWidth) : null;
  const height = Number.isInteger(frameHeight) && frameHeight > 0 ? Math.round(region.h * frameHeight) : null;
  return { width, height };
}

/**
 * 规划一帧的候选区域。
 *
 * @param {object} input
 * @param {string} input.frameEvidenceId 原始帧的证据 ID（不是资产哈希）
 * @param {number} input.atMs            该帧的媒体时间（整数毫秒）
 * @param {number|null} [input.frameWidth]  原始帧像素宽
 * @param {number|null} [input.frameHeight]
 * @param {object} [input.layout]       版面线索，见 normalizeLayout
 * @param {object} [input.options]      覆盖 DEFAULTS 的任何一项
 * @returns {Array<object>} 已排序的候选（createCropCandidate 产物）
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
  const push = (box, kind, scale, support, extraNotes = []) => {
    const fitted = fitRegion(box, context, opts);
    if (!fitted.region) return;
    const region = fitted.region;

    // 短边像素下限：没有帧尺寸时不做这一档过滤（无法判断），
    // 但会把 frameWidth/Height 留成 null，下游知道"没核对过分辨率"。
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
        score: scored.score,
        reasons: [
          `尺度 ${scale}`,
          ...scored.reasons,
          ...fitted.notes,
          ...extraNotes,
        ],
      });
    } catch (error) {
      // 这里不该发生：区域已被 fitRegion 与 area 检查约束过。
      // 真发生了说明几何计算与契约不一致，宁可让整个规划失败，
      // 也不能悄悄少给一个候选——调用方会以为"这一帧没有内容"。
      throw new Error(`候选区域未通过契约校验（${scale}/${kind}）：${error.message}`);
    }
    proposed.push(candidate);
  };

  // ---- 文本块：合并成题目/文本块后多尺度扩展 ----
  const textGroups = mergeTextBlocks(context.textBlocks, {
    gapRatio: opts.mergeGapRatio,
    overlapRatio: opts.mergeOverlapRatio,
  });
  for (const group of textGroups) {
    const kind = inferTextKind(group);
    const support = group.blocks.map((block) => block.bbox);
    for (const item of scalesFor(group.box, context, opts)) {
      // pair 尺度会带上"属于自己的图形块"，支撑内容必须一起并进去，
      // 否则完整性只看文字、覆盖率把图当空白，配对候选永远排在纯图候选之后。
      push(item.box, kind, item.scale, item.support ? support.concat(item.support) : support);
    }
  }

  // ---- 图形块：大面积 + 低文字密度才值得单独裁 ----
  for (const block of context.figureBlocks) {
    if (areaOf(block.bbox) < opts.minFigureArea) continue;
    if (block.textDensity > opts.maxFigureTextDensity) continue;
    const kind = inferFigureKind(block);
    for (const item of scalesFor(block.bbox, context, opts)) {
      push(item.box, kind, item.scale, [block.bbox]);
    }
  }

  const deduped = dedupeById(proposed);
  const suppressed = nonMaximumSuppression(deduped, opts.nmsIou);
  return suppressed
    .sort((a, b) => b.score - a.score || a.region.y - b.region.y || a.region.x - b.region.x)
    .slice(0, opts.maxCandidates);
}

/**
 * 整帧候选。
 *
 * 完整性判定给不出可信结果时用它兜底：整帧至少**不会漏掉内容**，
 * 代价是可能带上播放器 UI 与无关区域（那由下游按 alt/来源如实标注）。
 * 分数给 0：它是兜底，不是"和正常候选一样好"。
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
  fullFrameCandidate,
};
