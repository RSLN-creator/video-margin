'use strict';

/**
 * Safe note organization: the model may propose which sentences to remove and how to split chapters; local code moves the original text.
 *
 * This module parses organization plans, verifies uniqueness, applies approved changes, and validates the result.
 *
 * Data flow: source text -> buildOrganizeRequest() -> model returns a JSON plan
 * -> parseOrganizePlan() -> locate exact substrings (each must be unique) -> applyOrganizePlan()
 * -> validateOrganize() -> write back only when validation succeeds.
 *
 * Invariants:
 * - The model must not generate new body text. Only deletions and chapters are allowed.
 * - deletions.exact must occur exactly once in the source; reject the deletion when it occurs zero or multiple times.
 *   A simple includes() check is insufficient because identical definitions may appear in more than one location.
 * - Reject the entire batch if any validation gate fails; leave the original text unchanged.
 * - Never delete user-authored paragraphs that are not owned by this plugin.
 */

const { createHash } = require('node:crypto');

const digestOf = (text) => createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex');

/** Count exact occurrences for uniqueness checks; do not replace this with indexOf(). */
function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length || 1;
    if (count > 1) return count;
  }
  return count;
}

/**
 * Validate an organization plan.
 * @returns {{ok:boolean, accepted:Array, rejected:Array<{field:string,reason:string}>}}
 */
function validatePlan(raw, plan, { ownedText = null } = {}) {
  const rejected = [];
  const accepted = [];

  if (!plan || typeof plan !== 'object') {
    return { ok: false, accepted, rejected: [{ field: 'plan', reason: 'NOT_OBJECT' }] };
  }
  const deletions = Array.isArray(plan.deletions) ? plan.deletions : [];
  const chapters = Array.isArray(plan.chapters) ? plan.chapters : [];

  for (const [i, deletion] of deletions.entries()) {
    const field = `deletions[${i}]`;
    const exact = String(deletion?.exact ?? '');
    if (!exact.trim()) { rejected.push({ field, reason: 'EMPTY' }); continue; }
    const hits = countOccurrences(raw, exact);
    if (hits === 0) { rejected.push({ field, reason: 'MATCH_NOT_FOUND' }); continue; }
    if (hits > 1) { rejected.push({ field, reason: 'MATCH_NOT_UNIQUE' }); continue; }
    // Never delete user-authored content; preserve text whenever ownership is uncertain.
    if (ownedText && !ownedText.includes(exact)) {
      rejected.push({ field, reason: 'NOT_OWNED_BY_PLUGIN' });
      continue;
    }
    if (deletion.segmentId !== undefined && !deletion.segmentId) {
      rejected.push({ field, reason: 'EMPTY_SEGMENT_ID' });
      continue;
    }
    accepted.push({ exact, segmentId: deletion.segmentId ?? null, reason: String(deletion.reason || '').slice(0, 120) });
  }

  for (const [i, chapter] of chapters.entries()) {
    const field = `chapters[${i}]`;
    const title = String(chapter?.title ?? '').trim();
    if (!title) { rejected.push({ field, reason: 'EMPTY_TITLE' }); continue; }
    if (/[\r\n<>]/.test(title)) { rejected.push({ field, reason: 'INVALID_TITLE' }); continue; }
    const sections = Array.isArray(chapter?.sections) ? chapter.sections.map(String) : [];
    if (!sections.length) { rejected.push({ field, reason: 'NO_SECTIONS' }); continue; }
    accepted.push({ title: title.slice(0, 80), sections });
  }

  // A plan with no executable changes is not a success; avoid reporting that organization happened when nothing changed.
  if (!accepted.length) {
    return { ok: false, accepted, rejected: [...rejected, { field: 'plan', reason: 'NO_ACTIONABLE_SUGGESTION' }] };
  }
  return { ok: true, accepted, rejected };
}

/**
 * Apply validated deletions from the end of the text toward the beginning so earlier indices remain valid.
 * Accept only exact strings approved by validatePlan().
 */
function applyDeletions(text, deletions) {
  let out = String(text);
  const ordered = [...deletions].sort((a, b) => out.lastIndexOf(b.exact) - out.lastIndexOf(a.exact));
  for (const deletion of ordered) {
    const index = out.indexOf(deletion.exact);
    if (index < 0) continue;
    // Recheck uniqueness immediately before applying the deletion.
    if (countOccurrences(out, deletion.exact) !== 1) continue;
    // Remove the full line when it contains only the target sentence to avoid leaving an isolated blank line.
    let start = index;
    while (start > 0 && out[start - 1] !== '\n') start -= 1;
    let end = index + deletion.exact.length;
    while (end < out.length && out[end] !== '\n') end += 1;
    const lineHadOnlyThis = out.slice(start, index).trim() === '' && out.slice(index + deletion.exact.length, end).trim() === '';
    if (lineHadOnlyThis) end += 1; // consume the trailing newline
    out = out.slice(0, start) + out.slice(end);
  }
  return out.replace(/\n{3,}/g, '\n\n');
}

/**
 * Validation gate for the organization result. Numeric thresholds are necessary but not sufficient;
 * the user must still approve the diff preview.
 */
function validateOrganize(before, after, { maxCharDeltaRatio = 0.1 } = {}) {
  const beforeText = String(before || '');
  const afterText = String(after || '');
  const reasons = [];

  if (!afterText.trim()) reasons.push('结果为空');

  const beforeChars = beforeText.replace(/\s/g, '').length;
  const afterChars = afterText.replace(/\s/g, '').length;
  if (beforeChars > 0) {
    const ratio = Math.abs(afterChars - beforeChars) / beforeChars;
    if (ratio > maxCharDeltaRatio) reasons.push(`字数变化 ${(ratio * 100).toFixed(1)}% 超过 ${(maxCharDeltaRatio * 100).toFixed(0)}%`);
  }

  const count = (text, re) => (text.match(re) || []).length;
  const anchorsBefore = count(beforeText, /^- \*\*\d{1,2}:\d{2}/gm);
  const anchorsAfter = count(afterText, /^- \*\*\d{1,2}:\d{2}/gm);
  if (anchorsAfter !== anchorsBefore) reasons.push(`时间锚数量从 ${anchorsBefore} 变为 ${anchorsAfter}`);

  const mathBefore = count(beforeText, /\$\$/g);
  const mathAfter = count(afterText, /\$\$/g);
  if (mathAfter !== mathBefore) reasons.push(`公式块数量从 ${mathBefore} 变为 ${mathAfter}`);

  // Preserve the order of all historical lines.
  const beforeLines = beforeText.split('\n').filter((l) => l.trim());
  const afterLines = afterText.split('\n').filter((l) => l.trim());
  let cursor = 0;
  for (const line of afterLines) {
    if (cursor < beforeLines.length && line === beforeLines[cursor]) cursor += 1;
  }
  const preserved = beforeLines.length ? cursor / beforeLines.length : 1;
  if (preserved < 0.9) reasons.push(`既有行保留率仅 ${(preserved * 100).toFixed(0)}%`);

  return { ok: reasons.length === 0, reasons, preservedRatio: preserved, beforeDigest: digestOf(beforeText), afterDigest: digestOf(afterText) };
}

/** Diff preview showing users exactly what will be removed. */
function buildDiffPreview(before, deletions) {
  return deletions.map((deletion) => {
    const index = String(before).indexOf(deletion.exact);
    const context = index >= 0
      ? String(before).slice(Math.max(0, index - 40), index + deletion.exact.length + 40).replace(/\n/g, ' ')
      : '';
    return {
      exact: deletion.exact,
      segmentId: deletion.segmentId,
      reason: deletion.reason,
      context,
    };
  });
}

module.exports = { countOccurrences, validatePlan, applyDeletions, validateOrganize, buildDiffPreview, digestOf };
