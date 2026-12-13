'use strict';

/**
 * Numeric safeguard: mark numbers, years, and counts in notes that are not supported by the evidence for verification.
 *
 * This module is a **pure function**. It accepts a draft and evidence text, and reports which numeric claims have no supporting source,
 * adding them to `uncertainClaims` without changing the body or its structure.
 *
 * Why this is needed: the prompt says not to include unsupported data, but testing showed that the model still inferred
 * "six problems" from "two years × three sets" and assigned a year from one session to another. Wording alone cannot prevent this; verify whether each value appears in the evidence.
 *
 * Non-negotiable constraints:
 *   - Process only **Chinese counts with units and years**; leave bare numbers alone because most numbers in formulas are valid.
 *   - Skip inline code and `$…'use strict';

/**
 * Numeric safeguard: mark numbers, years, and counts in notes that are not supported by the evidence for verification.
 *
 * This module is a **pure function**. It accepts a draft and evidence text, and reports which numeric claims have no supporting source,
 * adding them to `uncertainClaims` without changing the body or its structure.
 *
 * Why this is needed: the prompt says not to include unsupported data, but testing showed that the model still inferred
 * "six problems" from "two years × three sets" and assigned a year from one session to another. Wording alone cannot prevent this; verify whether each value appears in the evidence.
 *
 * Non-negotiable constraints:
 *   - Process only **Chinese counts with units and years**; leave bare numbers alone because most numbers in formulas are valid.
 *   -  formulas so mathematical content is not mistaken for factual claims.
 *   - Only append verification claims; never delete or rewrite note content. Treat values with no matching evidence as unsupported.
 */

const YEAR_RE = /((?:19|20)\d{2})\s*年/g;
const COUNT_RE = /(\d+|[一二三四五六七八九十两]+)\s*(道|套|篇|个|次|年|个月|月|小时|分钟|倍|%)/g;

/** Remove code blocks, inline code, and formulas to avoid false positives. */
function stripNonProse(markdown) {
  return String(markdown || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`]*`/g, '')
    .replace(/\$\$[\s\S]*?\$\$/g, '')
    .replace(/\$[^$\n]*\$/g, '');
}

/**
 * @param {string} markdown
 * @returns {Array<{raw:string, kind:'year'|'count', context:string}>}
 */
function findNumbers(markdown) {
  const prose = stripNonProse(markdown);
  const found = [];
  const seen = new Set();
  const push = (raw, kind, index) => {
    const key = `${kind}:${raw}`;
    if (seen.has(key)) return;
    seen.add(key);
    const from = Math.max(0, index - 12);
    const context = prose.slice(from, index + raw.length + 12).replace(/\s+/g, ' ').trim();
    found.push({ raw: raw.replace(/\s+/g, ''), kind, context });
  };
  for (const match of prose.matchAll(YEAR_RE)) push(match[1], 'year', match.index || 0);
  // A four-digit year such as `2024 年` would also match the count rule; skip it because it has already been processed as a year.
  const isYearCount = (numeral, unit) => unit === '年' && /^(?:19|20)\d{2}$/.test(numeral);
  for (const match of prose.matchAll(COUNT_RE)) {
    if (isYearCount(match[1], match[2])) continue;
    push(`${match[1]}${match[2]}`, 'count', match.index || 0);
  }
  return found;
}

/**
 * Check whether the value appears in the evidence: match years as four-digit numbers and counts by their exact numeric text (including Chinese numerals).
 * Vague evidence such as "four or five months ago" does not establish a source because it cannot support a definite count.
 */
function evidenceHas(evidenceText, item) {
  const text = String(evidenceText || '');
  if (item.kind === 'year') return text.includes(item.raw);
  const match = /^(\d+|[一二三四五六七八九十两]+)/.exec(item.raw);
  const numeral = match ? match[1] : item.raw;
  return text.includes(numeral);
}

/**
 * @param {object} draft Parsed draft, including Markdown and `uncertainClaims`.
 * @param {string} evidenceText Original evidence text for this segment (captions/transcription).
 * @param {{maxClaims?:number}} [options]
 * @returns {{draft:object, flagged:Array, added:number}}
 */
function annotateUnsupportedNumbers(draft, evidenceText, { maxClaims = 5 } = {}) {
  const markdown = String(draft?.markdown || '');
  if (!markdown) return { draft, flagged: [], added: 0 };
  const unsupported = findNumbers(markdown).filter((item) => !evidenceHas(evidenceText, item));
  if (!unsupported.length) return { draft, flagged: [], added: 0 };

  const claims = Array.isArray(draft.uncertainClaims) ? draft.uncertainClaims.slice() : [];
  let added = 0;
  for (const item of unsupported) {
    if (added >= maxClaims) break;
    const label = item.kind === 'year' ? '年份' : '数量';
    const claim = `正文里的${label}「${item.raw}」在本段证据中没有出现（上下文：${item.context}）`;
    if (claims.some((row) => String(row?.claim || '') === claim)) continue;
    claims.push({
      claim,
      evidenceRefs: [],
      reason: '该数字可能是推算或记忆补全',
      verificationHint: '回看对应时间点的字幕或画面，确认这个数字',
    });
    added += 1;
  }
  // The end-of-note list is not sufficient because the unsupported assertion remains in the body. Add an inline marker to each unverified number,  // so readers see that the value is unsupported at the original sentence instead of discovering it only at the end.  let marked = markdown;  for (const item of unsupported) {    const parts = /^(\d+|[一二三四五六七八九十两]+)(.*)$/.exec(item.raw);    const pattern = parts ? new RegExp(parts[1] + '\\s*' + parts[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g') : null;    marked = pattern ? marked.replace(pattern, (hit) => `${hit}〔未核实〕`) : marked.split(item.raw).join(`${item.raw}〔未核实〕`);  }  return { draft: { ...draft, markdown: marked, uncertainClaims: claims }, flagged: unsupported, added };}

module.exports = { findNumbers, evidenceHas, annotateUnsupportedNumbers, stripNonProse };
