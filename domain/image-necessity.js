'use strict';

/**
 * Decide whether a note segment needs no image, an internal frame, or an
 * external educational reference.
 *
 * Input is already-extracted layout evidence. This module is pure and treats
 * model requests as proposals that still need a deterministic necessity gate.
 */

const INTERNAL_KIND = 'video_crop';
const EXTERNAL_KIND = 'external';

const DERIVATION_HINTS = ['公式', '推导', '证明', '步骤', 'equation', 'formula', 'derivation'];
const RECORD_HINTS = ['实物', '产品', '界面', '结构', '对比', '外观', 'product', 'interface', 'object'];
const FRAME_HINTS = [
  '箭头', '标注', '正负', '符号', '电路', '波形', '曲线', '表格', '图', '插画',
  '画面', '人物', '视觉', '动画', '演示',
  'diagram', 'schematic', 'arrow', 'label', 'symbol', 'circuit', 'chart',
];

const ROLE = Object.freeze({
  NONE: 'NONE',
  SOURCE_EVIDENCE: 'SOURCE_EVIDENCE',
  LICENSED_REFERENCE: 'LICENSED_REFERENCE',
});

/** Whether the note body already contains a Markdown table; another table screenshot would repeat it. */
function hasMarkdownTable(markdown) {
  return /^\s*\|.+\|\s*$/m.test(String(markdown || ''))
    && /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/m.test(String(markdown || ''));
}

function area(box) {
  const w = Number(box?.w);
  const h = Number(box?.h);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w * h : 0;
}

function frameSummary(layout) {
  const figures = Array.isArray(layout?.figureBlocks) ? layout.figureBlocks : [];
  const textBlocks = Array.isArray(layout?.textBlocks) ? layout.textBlocks : [];
  return {
    figureCount: figures.length,
    figureArea: figures.reduce((sum, block) => sum + area(block?.bbox), 0),
    textCount: textBlocks.length,
    contentArea: area(layout?.contentBox) || 1,
  };
}

function requestText(request) {
  return [request?.relatedTopic, request?.purpose, request?.alt]
    .map((value) => String(value || '').trim())
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function hasAny(text, words) {
  return words.some((word) => text.includes(String(word).toLowerCase()));
}

/**
 * @param {object} input
 * @param {object} input.request model-produced visual request
 * @param {object} input.layouts evidenceId -> extracted layout
 * @param {string} [input.partition]
 * @param {string} [input.externalPolicy]
 * @returns {{source:'none'|'internal_crop'|'external', reason:string, evidenceIds:string[], wholePage:boolean}}
 */
function decideImageUse({
  request = null, layouts = {}, partition = '', externalPolicy = 'whitelist', draftMarkdown = '',
} = {}) {
  if (!request || typeof request !== 'object') {
    return {
      source: 'none', role: ROLE.NONE, reason: '本段没有图片需求', evidenceIds: [], wholePage: false, tableLike: false,
    };
  }
  const text = requestText(request);
  const requestedExternal = request.kind === EXTERNAL_KIND;

  // IMG-002: when the body already states the same content in a table, do not crop another screenshot.
  // This is the sharpest item in user feedback: the table was already written as Markdown, yet the image
  // was still a whole-page crop of the same table, so the note carried the information twice.
  // Comparison or difference requests are equally redundant once a Markdown table lays them out; a real
  // note bypassed the old gate that matched only table wording by writing a three-mode side-by-side.
  const tableLike = /表格|table|汇总表|对照表|判据表|对比|对照|比较|横向|异同|区别/.test(text);
  if (tableLike && hasMarkdownTable(draftMarkdown)) {
    return {
      source: 'none',
      role: ROLE.NONE,
      reason: '正文已用 Markdown 表格表达同一内容，截图属于重复',
      evidenceIds: [],
      wholePage: false,
      tableLike: true,
    };
  }
  const requestedIds = Array.isArray(request.sourceEvidenceRefs)
    ? request.sourceEvidenceRefs.map(String).filter((id) => id.startsWith('evidence-frame-'))
    : [];
  const availableIds = Object.keys(layouts || {});
  const ids = requestedIds.length ? requestedIds.filter((id) => layouts[id]) : availableIds;
  const ranked = ids
    .map((id) => ({ id, ...frameSummary(layouts[id]) }))
    .filter((frame) => frame.figureCount > 0)
    .sort((a, b) => (b.figureArea / b.contentArea) - (a.figureArea / a.contentArea));

  if (ranked.length) {
    const best = ranked[0];
    const ratio = best.figureArea / Math.max(0.0001, best.contentArea);
    const wholePage = best.figureCount > 1 || ratio >= 0.35 || /整页|full.?page/i.test(text);
    return {
      source: 'internal_crop',
      role: ROLE.SOURCE_EVIDENCE,
      reason: requestedExternal
        ? `课堂帧已包含与主题相关的图形区域，优先使用现场证据（图块占比 ${(ratio * 100).toFixed(0)}%）`
        : `课堂帧包含可解释图形（图块占比 ${(ratio * 100).toFixed(0)}%）`,
      evidenceIds: [best.id],
      wholePage,
      tableLike,
    };
  }

  // Explicit evidence + concrete visual semantics is enough to keep the real
  // frame even when automatic layout extraction misses the diagram. The model
  // has seen the frame; this gate should not turn a specific request into
  // "no image" merely because OCR/shape detection found no figure block.
  // Layout extraction is optional evidence, not permission to use the frame.
  // The model can see a concrete illustration while OCR/shape detection returns
  // nothing (animated explainers are a real example). Trust an explicit frame
  // reference plus concrete visual semantics instead of silently dropping it.
  if (!requestedExternal && requestedIds.length > 0 && hasAny(text, FRAME_HINTS)) {
    return {
      source: 'internal_crop',
      role: ROLE.SOURCE_EVIDENCE,
      reason: '模型基于直接帧证据明确请求具体视觉内容；版面结果缺失时保留整页',
      evidenceIds: [requestedIds[0]],
      wholePage: true,
      tableLike,
    };
  }

  const derivation = hasAny(text, DERIVATION_HINTS);
  const recordLike = /记录|数码|游戏|影视|生活|音乐|评测/.test(String(partition || ''))
    || hasAny(text, RECORD_HINTS);
  if (!requestedExternal && derivation) {
    const textFrame = ids
      .map((id) => ({ id, ...frameSummary(layouts[id]) }))
      .sort((a, b) => b.textCount - a.textCount)[0];
    if (textFrame?.textCount >= 3) {
      return {
        source: 'internal_crop',
        role: ROLE.SOURCE_EVIDENCE,
        reason: '本段是公式/推导类内容，完整保留文字板书比装饰图更有价值',
        evidenceIds: [textFrame.id],
        wholePage: true,
        tableLike,
      };
    }
  }
  if (!requestedExternal && recordLike && (derivation || text.length > 0)) {
    const frameId = ids[0];
    if (frameId) {
      return {
        source: 'internal_crop',
        role: ROLE.SOURCE_EVIDENCE,
        reason: '记录型内容需要保留实际对象、界面或对比条件',
        evidenceIds: [frameId],
        wholePage: true,
        tableLike,
      };
    }
  }

  if (requestedExternal) {
    if (String(externalPolicy) === 'off') {
      return {
        source: 'none',
        role: ROLE.NONE,
        reason: '模型请求了外部图片，但外网图片策略已关闭',
        evidenceIds: [],
        wholePage: false,
        tableLike,
      };
    }
    return {
      source: 'external',
      role: ROLE.LICENSED_REFERENCE,
      reason: '内部证据没有可用的相关图块，保留外部参考图需求',
      evidenceIds: [],
      wholePage: false,
      tableLike,
    };
  }

  return {
    source: 'none',
    role: ROLE.NONE,
    reason: '请求的课堂帧没有图块，也不属于需要保留整页的推导/记录内容',
    evidenceIds: [],
    wholePage: false,
    tableLike,
  };
}

module.exports = {
  INTERNAL_KIND,
  EXTERNAL_KIND,
  ROLE,
  decideImageUse,
  frameSummary,
};
