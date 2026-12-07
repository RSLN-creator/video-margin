'use strict';

/**
 * Markdown 组装：决定章节标题由谁写。
 *
 * 这个模块是什么：把 NoteDraft 合并进现有正文，管理章节连续性，
 * 保证同一概念不会重复建标题。
 *
 * 关键数据流：draft.section.action → start 时写入新标题；continue 时只追加正文。
 *
 * 不可违反的约束：
 *   - 跟随阶段只允许新增段落，绝不允许重写历史正文。
 *   - 同一 sectionId 只出现一次标题。
 *   - 用户已手工改过的段落不在本模块的职责范围（由 NoteLedger 哈希校验把关）。
 *   - 不依赖 Obsidian；纯字符串处理，可离线测试。
 */

const { SECTION_ACTION } = require('../contracts');

const NOTE_HEADING = '## 随堂笔记';

/**
 * 从正文里找出所有已有章节标题（3–4 级，随堂笔记之下）。
 * 实战笔记的标题常带列表缩进（"  ### 2.1 …"），必须允许前导空白。
 */
function existingSections(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const out = [];
  const lines = text.split('\n');
  let inSection = false;
  for (const line of lines) {
    // 遇到二级标题：随堂笔记则进入，其他二级标题则离开
    const h2 = /^\s*##(?!#)\s+(.+)$/.exec(line);
    if (h2) {
      inSection = h2[1].trim() === '随堂笔记';
      continue;
    }
    if (!inSection) continue;
    const match = /^\s*(#{3,4})\s+(.+)$/.exec(line);
    if (match) out.push({ depth: match[1].length, title: match[2].trim() });
  }
  return out;
}

/** 归一化标题用于比较：去编号、去空白、去标点。 */
function titleKey(title) {
  return String(title || '')
    .replace(/^\s*\d+(\.\d+)*[\s.、]*/, '')
    .replace(/[\s，,。.：:；;、\-—()（）]/g, '')
    .toLowerCase();
}

/**
 * 章节标题去重。若模型给的标题与已有章节同一概念，强制改为 continue。
 * 这是"重复章节标题"缺陷的确定性拦截，不指望模型自觉。
 */
function normalizeSection(draft, { sections = [], currentSectionId = null } = {}) {
  const section = draft.section || {};
  if (section.action !== SECTION_ACTION.START) return draft;

  const key = titleKey(section.title);
  const duplicate = sections.find((s) => titleKey(s.title) === key);
  if (duplicate) {
    return {
      ...draft,
      section: { action: SECTION_ACTION.CONTINUE, sectionId: currentSectionId || section.sectionId },
      mergedInto: duplicate.title,
    };
  }
  // sectionId 复用也视为继续，避免同一 ID 建两次标题
  if (currentSectionId && section.sectionId === currentSectionId) {
    return { ...draft, section: { action: SECTION_ACTION.CONTINUE, sectionId: currentSectionId } };
  }
  return draft;
}

/**
 * 组装要插入笔记的文本块。
 * @returns {{ text:string, sectionStarted:boolean }}
 */
function assembleBlock(draft, options = {}) {
  const body = String(draft.markdown || '').trim();
  if (!body) throw new Error('草稿正文为空，拒绝组装');
  const section = draft.section || {};
  const start = section.action === SECTION_ACTION.START && section.title;

  if (!start) {
    return { text: `${body}\n`, sectionStarted: false };
  }
  const depth = Number.isInteger(options.depth) && options.depth >= 3 ? options.depth : 3;
  const hashes = '#'.repeat(Math.min(4, depth));
  return { text: `${hashes} ${String(section.title).trim()}\n\n${body}\n`, sectionStarted: true };
}

/**
 * 合并进随堂笔记章节。已有章节则追加到末尾，没有则创建。
 * 只追加，不修改任何既有行的内容。
 */
function mergeIntoNote(markdown, block, { heading = NOTE_HEADING } = {}) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  let start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) {
    const prefix = text.trimEnd();
    const next = prefix ? `${prefix}\n\n${heading}\n\n${block.text}` : `${heading}\n\n${block.text}`;
    return `${next.trimEnd()}\n`;
  }

  const depth = (/^#+/.exec(heading)?.[0].length) || 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s/.exec(lines[i]);
    if (match && match[1].length <= depth) { end = i; break; }
  }

  const head = lines.slice(0, end);
  const tailArr = lines.slice(end);
  // 去掉章节尾部的空行再追加，保持单一空行分隔
  while (head.length > start + 1 && !head[head.length - 1].trim()) head.pop();
  const merged = [...head, '', block.text.trimEnd()];
  const tail = tailArr.length ? ['', ...tailArr] : [''];
  return [...merged, ...tail].join('\n');
}

/**
 * 校验组装结果：不允许出现重复章节标题，不允许章节数减少。
 * 失败即整批拒绝，不用半成品覆盖。
 */
function validateAssembly(before, after) {
  const beforeSections = existingSections(before);
  const afterSections = existingSections(after);
  const beforeKeys = beforeSections.map((s) => titleKey(s.title));
  const afterKeys = afterSections.map((s) => titleKey(s.title));

  if (afterKeys.length < beforeKeys.length) {
    return { ok: false, reason: '章节数量减少，疑似覆盖历史正文' };
  }
  const seen = new Set();
  for (const key of afterKeys) {
    if (!key) continue;
    if (seen.has(key)) return { ok: false, reason: `章节标题重复：${key}` };
    seen.add(key);
  }
  // 历史章节必须全部保留且顺序不变
  let cursor = 0;
  for (const key of beforeKeys) {
    const found = afterKeys.indexOf(key, cursor);
    if (found < 0) return { ok: false, reason: `历史章节丢失：${key}` };
    cursor = found + 1;
  }
  // 既有行不得被改写：检查 before 的每一行在 after 中按序存在
  const beforeLines = String(before || '').replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim());
  const afterLines = String(after || '').replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim());
  let index = 0;
  for (const line of afterLines) {
    if (index < beforeLines.length && line === beforeLines[index]) index += 1;
  }
  if (index < beforeLines.length) {
    return { ok: false, reason: '既有正文行被改动或删除' };
  }
  return { ok: true };
}

module.exports = {
  NOTE_HEADING,
  existingSections,
  titleKey,
  normalizeSection,
  assembleBlock,
  mergeIntoNote,
  validateAssembly,
};
