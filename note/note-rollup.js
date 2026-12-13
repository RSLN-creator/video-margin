'use strict';

/**
 * Safe note checkpoint rollup.
 *
 * The model may group and reorder existing paragraph IDs, but it may not
 * rewrite paragraph text. Dropping is allowed only for exact duplicate text.
 * Content outside the managed note section is preserved byte-for-byte.
 */

const DEFAULT_HEADING = '## 随堂笔记';

function locateSection(markdown, heading = DEFAULT_HEADING) {
  const text = String(markdown || '');
  const lines = [];
  let startOffset = 0;
  for (let index = 0; index <= text.length; index += 1) {
    if (index !== text.length && text[index] !== '\n' && text[index] !== '\r') continue;
    let endOffset = index;
    let nextOffset = index;
    if (index < text.length && text[index] === '\r' && text[index + 1] === '\n') nextOffset = index + 2;
    else if (index < text.length) nextOffset = index + 1;
    lines.push({
      text: text.slice(startOffset, endOffset),
      start: startOffset,
      end: nextOffset,
      eol: text.slice(endOffset, nextOffset),
    });
    if (index === text.length) break;
    startOffset = nextOffset;
    index = nextOffset - 1;
  }
  const start = lines.findIndex((line) => line.text.trim() === heading);
  if (start < 0) return null;
  const depth = (/^#+/.exec(heading)?.[0].length) || 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s/.exec(lines[i].text);
    if (match && match[1].length <= depth) { end = i; break; }
  }
  const bodyStart = lines[start].end;
  const bodyEnd = end < lines.length ? lines[end].start : text.length;
  return {
    before: text.slice(0, bodyStart),
    body: text.slice(bodyStart, bodyEnd).trim(),
    after: text.slice(bodyEnd),
    eol: lines[start].eol || (text.includes('\r\n') ? '\r\n' : '\n'),
  };
}

function indexParagraphs(markdown, { heading = DEFAULT_HEADING } = {}) {
  const section = locateSection(markdown, heading);
  if (!section) return null;
  const paragraphs = section.body
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split(/\n{2,}/)
    .map((text) => text.trim())
    .filter(Boolean)
    .map((text, index) => ({ id: `p${index + 1}`, text }));
  return { ...section, paragraphs };
}

function normalizeForDuplicate(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

/**
 * Mark paragraphs whose text can be traced to plugin drafts/assets.
 * Unknown paragraphs are protected; callers must not auto-rewrite them.
 */
function classifyParagraphOwnership(index, managedTexts = []) {
  const corpus = normalizeForDuplicate((Array.isArray(managedTexts) ? managedTexts : []).join('\n'));
  const managedIds = [];
  const protectedIds = [];
  for (const paragraph of index?.paragraphs || []) {
    const text = normalizeForDuplicate(paragraph.text);
    // A heading line is not a body paragraph: the assembler demotes the model's `##` to `###` while the
    // draft still says `##`, so a raw comparison marks every heading as hand-written or of unknown
    // origin and the whole-note rollup stays deferred forever. Compare with the heading marker stripped;
    // the heading text must still appear in the draft, so a hand-written heading is not mistaken for managed.
    const trimmed = paragraph.text.trim();
    const headingOnly = !/\n/.test(trimmed) ? /^#{1,6}\s+(.+)$/.exec(trimmed) : null;
    const comparable = headingOnly ? normalizeForDuplicate(headingOnly[1]) : text;
    const pluginCallout = /^>\s*\[!question\]-\s*待核实/.test(paragraph.text.trim());
    const pluginImage = /^!\[\[[^\]]+\]\]/.test(paragraph.text.trim());
    const traceable = comparable && corpus.includes(comparable);
    (traceable || pluginCallout || pluginImage ? managedIds : protectedIds).push(paragraph.id);
  }
  return { managedIds, protectedIds };
}

function buildRollupMessage(index, { coursePlan = '', maxGroups = 10 } = {}) {
  if (!index || !Array.isArray(index.paragraphs) || index.paragraphs.length < 2) {
    return '';
  }
  const paragraphs = index.paragraphs
    .map((paragraph) => `[${paragraph.id}]\n${paragraph.text.slice(0, 2400)}`)
    .join('\n\n');
  return `请把下面这篇学习笔记的现有段落重新组织成清晰、可复习的结构。

严格规则：
- 你只能引用已有段落 ID，不得改写段落文字，不得生成新正文。
- 每个段落 ID 必须且只能出现一次，除非它在 dropParagraphIds 中被列为“与另一段完全重复”。
- 最多 ${maxGroups} 个章节；没有必要的合并就不要拆。
- 纯公式、纯定义、语言技巧等不需要配图；图片已有的嵌入必须随段落保留。
- 只在内容结构确实变清楚时重组，宁少改不多改。

${coursePlan ? `课程笔记计划：\n${String(coursePlan).slice(0, 2400)}\n\n` : ''}现有段落：
${paragraphs}

只输出 JSON：
{
  "sections": [
    { "title": "不重复且有信息量的短标题", "paragraphIds": ["p1", "p2"] }
  ],
  "dropParagraphIds": ["仅完全重复的段落 ID"],
  "reason": "一句话说明为什么这样整理"
}`;
}

function parseRollupPlan(raw) {
  const text = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(text); } catch {
    const begin = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (begin < 0 || end <= begin) return null;
    try { return JSON.parse(text.slice(begin, end + 1)); } catch { return null; }
  }
}

function validateRollupPlan(plan, paragraphs) {
  if (!plan || typeof plan !== 'object') return { ok: false, reason: '整理计划不是对象' };
  const byId = new Map((Array.isArray(paragraphs) ? paragraphs : []).map((paragraph) => [paragraph.id, paragraph]));
  const seen = new Set();
  const groups = [];
  const sections = Array.isArray(plan.sections) ? plan.sections : [];
  if (!sections.length) return { ok: false, reason: '整理计划没有章节' };
  for (const section of sections) {
    const title = String(section?.title || '').trim();
    if (!title || /[\r\n]/.test(title) || title.length > 80) {
      return { ok: false, reason: '整理计划包含无效章节标题' };
    }
    const ids = Array.isArray(section?.paragraphIds) ? section.paragraphIds.map(String) : [];
    if (!ids.length) return { ok: false, reason: `章节「${title}」没有段落` };
    for (const id of ids) {
      if (!byId.has(id)) return { ok: false, reason: `未知段落 ID：${id}` };
      if (seen.has(id)) return { ok: false, reason: `段落重复引用：${id}` };
      seen.add(id);
    }
    groups.push({ title, ids });
  }

  const drops = Array.isArray(plan.dropParagraphIds) ? plan.dropParagraphIds.map(String) : [];
  const keptTexts = new Set(groups.flatMap((group) => group.ids.map((id) => normalizeForDuplicate(byId.get(id).text))));
  for (const id of drops) {
    if (!byId.has(id)) return { ok: false, reason: `未知待删段落 ID：${id}` };
    if (seen.has(id)) return { ok: false, reason: `段落不能同时保留和删除：${id}` };
    if (seen.has(id)) continue;
    const normalized = normalizeForDuplicate(byId.get(id).text);
    if (!keptTexts.has(normalized)) return { ok: false, reason: `非完全重复段落不能删除：${id}` };
    seen.add(id);
  }
  const omitted = [...byId.keys()].filter((id) => !seen.has(id));
  if (omitted.length) return { ok: false, reason: `整理计划遗漏段落：${omitted.join(', ')}` };
  return { ok: true, groups, drops, reason: String(plan.reason || '').slice(0, 240) };
}

function applyRollupPlan(index, validated) {
  if (!index || !validated?.ok) throw new Error('拒绝应用无效的整篇整理计划');
  const byId = new Map(index.paragraphs.map((paragraph) => [paragraph.id, paragraph]));
  const groups = validated.groups.map((group) => ({
    title: group.title,
    paragraphs: group.ids.map((id) => byId.get(id)?.text).filter(Boolean),
  }));
  const body = groups.map((group) => [
    `### ${group.title}`,
    group.paragraphs.join('\n\n'),
  ].join('\n\n')).join('\n\n');
  const eol = index.eol || '\n';
  const headingLine = index.before.replace(/(?:\r\n|\n|\r)*$/, '');
  const tail = index.after ? `${eol}${eol}${index.after}` : eol;
  return `${headingLine}${eol}${eol}${body.replace(/\n/g, eol)}${tail}`;
}

module.exports = {
  DEFAULT_HEADING,
  locateSection,
  indexParagraphs,
  classifyParagraphOwnership,
  buildRollupMessage,
  parseRollupPlan,
  validateRollupPlan,
  applyRollupPlan,
};
