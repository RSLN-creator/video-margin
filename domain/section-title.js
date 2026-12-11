'use strict';

/**
 * 章节标题兜底：模型给的标题没有信息量时，用正文首句/首个小标题补成可检索的标题。
 *
 * 为什么在装配层做：连续三版提示词（3.17.0 / 3.16.1 / 3.16.2）都没能把
 * "复习导入"这类弱标题稳定改掉，而标题是 `section.title` 与正文 `##` 两套机制并存。
 * 这里只做一件确定的事：弱标题 → 用正文里的信息补。
 *
 * 不可违反的约束：
 *   - 只改"明显没有信息量"的标题；有实质内容的标题一个字不动；
 *   - 推导出的标题必须来自正文（首个 `##` 或首句），不引入外部信息；
 *   - 不改变章节数量与归属，只替换标题文本。
 */

const WEAK_TITLES = new Set([
  '复习', '导入', '复习导入', '引入', '开场', '过渡', '小节', '本段', '本段内容',
  '本节', '本节内容', '内容整理', '课堂记录', '课堂笔记', '笔记', '小结', '总结', '概要',
]);

function normalize(title) {
  return String(title || '').replace(/\s+/g, ' ').trim();
}

/** 标题是否"没有信息量"：常见弱标题，或去掉标点后不足 4 个字符。 */
// "本段整理/本节记录"这类组合也属于空标题：前缀 + 通用后缀。
const WEAK_PATTERN = /^(?:本段|本节|本课)?(?:整理|内容|笔记|记录|概要|回顾)$/;

function isWeakTitle(title) {
  const text = normalize(title).replace(/[：:，,。.、!！?？\-—\s]/g, '');
  if (!text) return true;
  if (WEAK_TITLES.has(text)) return true;
  if (WEAK_PATTERN.test(text)) return true;
  return text.length < 4 && !text.includes('：');
}

/** 从正文里找可用标题：优先首个 2–4 级标题，其次首句。 */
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
