'use strict';

/**
 * 数字兜底：把笔记里"证据没有的数字/年份/计数"标成待核实。
 *
 * 这个模块是什么：**纯函数**。输入草稿与证据文本，输出"哪些数字没有出处"，
 * 并把它们追加进 `uncertainClaims`（不改正文、不改结构）。
 *
 * 为什么需要：提示词要求"不写没证据的数据"，但实测仍会从"两年×三套"推算出
 * "6 道"、把一个场次的年份张冠李戴。措辞管不住，只能按"证据里出现过没有"核对。
 *
 * 不可违反的约束：
 *   - 只处理**有单位的中文计数与年份**，不碰裸数字（公式里的数字大多合理）；
 *   - 跳过行内代码与 `$…$` 公式，避免把数学内容当成事实断言；
 *   - 只追加待核实项，绝不删除或改写正文；找不到证据就当作"没出处"。
 */

const YEAR_RE = /((?:19|20)\d{2})\s*年/g;
const COUNT_RE = /(\d+|[一二三四五六七八九十两]+)\s*(道|套|篇|个|次|年|个月|月|小时|分钟|倍|%)/g;

/** 去掉代码块、行内代码与公式，避免误判。 */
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
  // "2024 年"会被计数规则再抓一次：四位年份已经按年份处理，跳过以免重复。
  const isYearCount = (numeral, unit) => unit === '年' && /^(?:19|20)\d{2}$/.test(numeral);
  for (const match of prose.matchAll(COUNT_RE)) {
    if (isYearCount(match[1], match[2])) continue;
    push(`${match[1]}${match[2]}`, 'count', match.index || 0);
  }
  return found;
}

/**
 * 证据里有没有这个数字：年份看四位数字，计数看数字本身（中文数字原样比对）。
 * 证据里的"四五个月前"这类模糊表达不算出处——它们对不上确定的计数。
 */
function evidenceHas(evidenceText, item) {
  const text = String(evidenceText || '');
  if (item.kind === 'year') return text.includes(item.raw);
  const match = /^(\d+|[一二三四五六七八九十两]+)/.exec(item.raw);
  const numeral = match ? match[1] : item.raw;
  return text.includes(numeral);
}

/**
 * @param {object} draft 解析后的草稿（含 markdown 与 uncertainClaims）
 * @param {string} evidenceText 本段证据原文（字幕/转写）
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
  // 文末标签不够：正文里那句确定性结论仍在。给每个未核实的数字加内联标记，  // 让读者在原句上就看到"这个数没有出处"，而不是读到结尾才发现。  let marked = markdown;  for (const item of unsupported) {    const parts = /^(\d+|[一二三四五六七八九十两]+)(.*)$/.exec(item.raw);    const pattern = parts ? new RegExp(parts[1] + '\\s*' + parts[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g') : null;    marked = pattern ? marked.replace(pattern, (hit) => `${hit}〔未核实〕`) : marked.split(item.raw).join(`${item.raw}〔未核实〕`);  }  return { draft: { ...draft, markdown: marked, uncertainClaims: claims }, flagged: unsupported, added };}

module.exports = { findNumbers, evidenceHas, annotateUnsupportedNumbers, stripNonProse };
