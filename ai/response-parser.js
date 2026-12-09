'use strict';

/**
 * 模型响应解析。
 *
 * 这个模块是什么：把 DeepSeek 返回的内容解析成 contracts.validateNoteDraft
 * 认可的草稿；处理 JSON 围栏、截断、空响应。
 *
 * 关键数据流：原始 content 字符串 → parseDraft → 校验 → 交给 MarkdownAssembler。
 *
 * 不可违反的约束：
 *   - 截断的 JSON 一律拒绝，不尝试"修补"后写入。
 *   - 解析失败返回结构化原因，由调用方决定重试或降级，不抛到 UI。
 *   - 不依赖 Obsidian。
 */

const { validateNoteDraft, SECTION_ACTION } = require('../contracts');

/** 去掉 ```json 围栏与前后空白。只处理一层围栏。 */
function stripFence(raw) {
  let text = String(raw == null ? '' : raw).trim();
  const fenced = /^```(?:json|JSON)?\s*\n([\s\S]*?)\n?```\s*$/.exec(text);
  if (fenced) text = fenced[1].trim();
  return text;
}

/**
 * 尝试从可能不完整的文本里取第一个完整 JSON 对象边界。
 * 只在明确需要判断"是否截断"时使用，返回值不代表可安全写入。
 */
function looksTruncated(raw) {
  const text = stripFence(raw);
  if (!text) return true;
  if (!text.startsWith('{')) return false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
  }
  return depth > 0 || inString;
}

/**
 * 解析模型响应。
 *
 * @param {string} raw 模型 content
 * @param {object} [options]
 * @param {Set<string>} [options.allowedEvidenceIds]
 * @param {string} [options.finishReason]
 * @returns {{ok:boolean, draft?:object, reason?:string, detail?:string}}
 */
function parseDraft(raw, options = {}) {
  const { finishReason, allowedEvidenceIds } = options;

  if (finishReason === 'length') {
    return { ok: false, reason: 'TRUNCATED', detail: 'finish_reason=length' };
  }
  const text = stripFence(raw);
  if (!text) return { ok: false, reason: 'EMPTY' };

  if (looksTruncated(text)) {
    return { ok: false, reason: 'TRUNCATED', detail: 'JSON 未闭合' };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: 'INVALID_JSON', detail: error.message };
  }

  // 兼容模型偶尔把整段包在 { note: {...} } 里
  const candidate = parsed && typeof parsed === 'object' && parsed.note && typeof parsed.note === 'object'
    ? parsed.note
    : parsed;

  // 兼容纯 Markdown 回退：模型没按 JSON 返回时，用启发式包装成草稿，
  // 但 evidenceRefs 无法校验，因此必须在 options 中显式允许。
  if (typeof candidate.markdown !== 'string' && typeof parsed === 'string') {
    return { ok: false, reason: 'INVALID_JSON', detail: '返回了纯文本' };
  }

  let draft = candidate;
  if (typeof candidate.markdown !== 'string' && typeof candidate.body === 'string') {
    draft = {
      section: candidate.section || { action: SECTION_ACTION.CONTINUE, sectionId: candidate.sectionId || '' },
      markdown: candidate.body,
      evidenceRefs: candidate.evidenceRefs || [],
      contextDelta: candidate.contextDelta,
      uncertainClaims: candidate.uncertainClaims,
    };
  }

  normalizeVisualRequests(draft);
  try {
    validateNoteDraft(draft, { allowedEvidenceIds });
  } catch (error) {
    return { ok: false, reason: 'CONTRACT_VIOLATION', detail: `${error.field || ''} ${error.message}`.trim() };
  }

  return { ok: true, draft };
}

/**
 * 规范化模型给出的 visualRequests。
 *
 * 提示词要求同一段只使用一种 kind，但模型仍可能混用或一次给四条。
 * 契约层拒绝这些形状会把整段正文一起判成 BAD_REQUEST，用户丢的是笔记，
 * 不是一张图——这个代价不对等。这里在契约校验前做确定性收敛：
 *   - 最多保留 3 条；
 *   - 以第一条有 kind 的请求为准，丢掉不同 kind 的请求；
 *   - 外部图只保留第一条（外部检索当前一次只处理一条）。
 * 被丢掉的只是配图请求，正文与证据引用不受影响。
 */
function normalizeVisualRequests(draft) {
  if (!draft || !Array.isArray(draft.visualRequests)) return draft;
  const list = draft.visualRequests.filter((request) => request && typeof request === 'object' && !Array.isArray(request));
  if (!list.length) {
    draft.visualRequests = [];
    return draft;
  }
  const dominantKind = list.find((request) => request.kind)?.kind || null;
  let kept = dominantKind
    ? list.filter((request) => !request.kind || request.kind === dominantKind)
    : list.slice();
  if (dominantKind === 'external') kept = kept.slice(0, 1);
  draft.visualRequests = kept.slice(0, 3);
  return draft;
}

/**
 * 把纯 Markdown 响应包成草稿（降级路径）。
 * 只有当证据引用由调用方补齐时才允许，否则 evidenceRefs 为空会被校验拒绝。
 */
function wrapPlainMarkdown(markdown, { sectionId, title, evidenceRefs }) {
  const body = String(markdown || '').trim();
  if (!body) return null;
  return {
    section: title
      ? { action: SECTION_ACTION.START, sectionId, title }
      : { action: SECTION_ACTION.CONTINUE, sectionId },
    markdown: body,
    evidenceRefs: Array.isArray(evidenceRefs) ? evidenceRefs : [],
    contextDelta: undefined,
    uncertainClaims: [],
  };
}

module.exports = { parseDraft, stripFence, looksTruncated, wrapPlainMarkdown };
