'use strict';

/**
 * Section-title fallback: when the model's title carries no useful information, derive a searchable title from the first body sentence or first subheading.
 *
 * Why this belongs in the assembly layer: three consecutive prompt versions (3.17.0 / 3.16.1 / 3.16.2) failed to reliably replace
 * weak titles such as "Review introduction". Titles exist in two separate mechanisms: `section.title` and body-level `##` headings.
 * This module performs one deterministic operation: replace a weak title with information already present in the body.
 *
 * Non-negotiable constraints:
 *   - Change only titles that are clearly uninformative; preserve every substantive title exactly.
 *   - Derive the replacement only from the body (the first `##` heading or first sentence); do not introduce external information.
 *   - Do not change the number or ownership of sections; replace only the title text.
 */

const WEAK_TITLES = new Set([
  '复习', '导入', '复习导入', '引入', '开场', '过渡', '小节', '本段', '本段内容',
  '本节', '本节内容', '内容整理', '课堂记录', '课堂笔记', '笔记', '小结', '总结', '概要',
]);

function normalize(title) {
  return String(title || '').replace(/\s+/g, ' ').trim();
}

/** Determine whether a title is uninformative: a common weak title or fewer than four characters after punctuation is removed. */
// Combinations such as "section summary" or "notes for this section" are also empty titles: a prefix plus a generic suffix.
const WEAK_PATTERN = /^(?:本段|本节|本课)?(?:整理|内容|笔记|记录|概要|回顾)$/;

function isWeakTitle(title) {
  const text = normalize(title).replace(/[：:，,。.、!！?？\-—\s]/g, '');
  if (!text) return true;
  if (WEAK_TITLES.has(text)) return true;
  if (WEAK_PATTERN.test(text)) return true;
  return text.length < 4 && !text.includes('：');
}

/** Find a usable title in the body: prefer the first level 2–4 heading, then fall back to the first sentence. */
function deriveTitle(markdown) {
  const text = String(markdown || '');
  const heading = /^#{2,4}\s+(.+)$/m.exec(text);
  if (heading) {
    const candidate = normalize(heading[1]);
    if (candidate && !isWeakTitle(candidate)) return candidate;
  }
  const firstLine = text
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/!\[\[[^\]]+\]\]/g, '')
    .split(/\n/)
    .map((line) => line.replace(/^[>\-*\s]+/, '').trim())
    .find((line) => line.length >= 6);
  if (!firstLine) return '';
  const sentence = firstLine.split(/[。！？!?]/)[0].trim();
  if (!sentence) return '';
  if (sentence.includes('：')) return sentence.slice(0, 30);
  const cut = sentence.slice(0, 22).replace(/[，,、；;：:]+$/, '');
  return cut.length >= 6 ? cut : '';
}

/**
 * @param {{section?:object, markdown?:string}} draft
 * @returns {{draft:object, replaced:boolean, title:string}}
 */
function improveSectionTitle(draft) {
  const section = draft?.section;
  if (!section || section.action !== 'start') return { draft, replaced: false, title: section?.title || '' };
  const title = normalize(section.title);
  if (title && !isWeakTitle(title)) return { draft, replaced: false, title };
  const derived = deriveTitle(draft.markdown);
  if (!derived) return { draft, replaced: false, title };
  return {
    draft: { ...draft, section: { ...section, title: derived } },
    replaced: true,
    title: derived,
  };
}

module.exports = { improveSectionTitle, isWeakTitle, deriveTitle, WEAK_TITLES };
