'use strict';

/**
 * Parse model responses.
 *
 * This module parses content returned by DeepSeek into a draft accepted by contracts.validateNoteDraft
 * and handles JSON code fences, truncation, and empty responses.
 *
 * Data flow: raw content string -> parseDraft() -> validation -> MarkdownAssembler.
 *
 * Invariants:
 * - Reject truncated JSON. Never repair incomplete output and write it as if it were complete.
 * - Return a structured parse failure so the caller can decide whether to retry or degrade; do not throw into the UI.
 * - This module has no dependency on Obsidian.
 */

const { validateNoteDraft, SECTION_ACTION } = require('../contracts');

/** Remove one layer of ```json fencing and trim surrounding whitespace. */
function stripFence(raw) {
  let text = String(raw == null ? '' : raw).trim();
  const fenced = /^```(?:json|JSON)?\s*\n([\s\S]*?)\n?```\s*$/.exec(text);
  if (fenced) text = fenced[1].trim();
  return text;
}

/**
 * Attempt to locate the first complete JSON object boundary in potentially incomplete text.
 * Use this only to determine whether output may be truncated; the returned value is not proof that the content is safe to write.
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
 * Parse a model response.
 *
 * @param {string} raw Raw model content.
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

  // Support models that occasionally wrap the draft in an outer { note: {...} } object.
  const candidate = parsed && typeof parsed === 'object' && parsed.note && typeof parsed.note === 'object'
    ? parsed.note
    : parsed;

  // Support a plain-Markdown fallback: when the model does not return JSON, wrap the text heuristically as a draft,
  // but evidenceRefs cannot be validated, so the caller must explicitly enable this fallback in options.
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

  try {
    validateNoteDraft(draft, { allowedEvidenceIds });
  } catch (error) {
    return { ok: false, reason: 'CONTRACT_VIOLATION', detail: `${error.field || ''} ${error.message}`.trim() };
  }

  return { ok: true, draft };
}

/**
 * Wrap a plain-Markdown response as a draft (degraded path).
 * Allow this only when the caller supplies evidence references; otherwise validation rejects the draft because evidenceRefs is empty.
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
