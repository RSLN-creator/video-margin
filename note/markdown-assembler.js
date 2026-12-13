'use strict';

const { mergeNoteCallouts } = require('./note-callouts');


const sectionTitle = require('../domain/section-title');


/**
 * Markdown 组装：决定章节标题由谁写。
 *
 * 这个模块是什么：把 NoteDraft 合并进现有正文，管理章节连续性，
 * 保证同一概念不会重复建标题；并把 draft.uncertainClaims 渲染成紧跟本段正文的
 * "待核实"区块。
 *
 * 关键数据流：
 *   draft.section.action → start 时写入新标题，continue 时只追加正文；
 *   draft.uncertainClaims → uncertainClaimsCallout() → 追加到该段正文之后。
 *
 * 不可违反的约束：
 *   - 跟随阶段只允许新增段落，绝不允许重写历史正文。
 *   - 同一 sectionId 只出现一次标题。
 *   - 用户已手工改过的段落不在本模块的职责范围（由 NoteLedger 哈希校验把关）。
 *   - 待核实区块只承载"需要人回看"的信息，不重复正文里已经说明过的降级记录。
 *   - 不依赖 Obsidian；纯字符串处理，可离线测试。
 */

const { SECTION_ACTION, INLINE_CLAIM_ID_PREFIX } = require('../contracts');

const NOTE_HEADING = '## 随堂笔记';

/** 待核实区块的 callout 标题。用折叠形态（`-`）让它默认收起，不占版面。 */
const UNCERTAIN_CALLOUT_TITLE = '待核实';

/**
 * 把 uncertainClaims 渲染成 Obsidian callout。
 *
 * 为什么选 Markdown callout 而不是"只在 UI 面板里显示"：
 *   笔记的主要价值是离开插件也能读（用户会导出、同步、给别人看）。
 *   只放在 UI 里的信息在关掉插件后就消失了，等于没记。
 *   callout 是 Obsidian 原生语法，纯文本编辑器里也能读成一段引用，
 *   移植到别的 Markdown 工具只是一个普通引用块。
 *
 * 为什么用 `[!question]-`（默认折叠）：
 *   待核实项是**检索用**信息，不是正文知识。展开着会每段都把读者从知识里拽出来，
 *   而折叠后标题本身仍在，需要核对时点开即可——信息没丢，也没有打断阅读。
 *
 * 为什么带 id 前缀的条目要跳过：
 *   公式护栏（ai/formula-guard）已经把"公式被改写"的说明写在那段正文末尾原位，
 *   再汇总一遍会让同一件事在笔记里出现两次，且末尾这份对不上具体哪条公式。
 */
function uncertainClaimsCallout(claims) {
  const items = (Array.isArray(claims) ? claims : []).filter((c) => {
    if (!c || typeof c !== 'object') return false;
    const text = String(c.claim || '').trim();
    if (!text) return false;
    return !String(c.id || '').startsWith(INLINE_CLAIM_ID_PREFIX);
  });
  if (!items.length) return '';

  const lines = items.map((c) => {
    // 结构化字段按"是什么 → 影响什么 → 怎么核对"排，缺哪个就省哪个，
    // 不写"未知""无"这类占位词——那会让区块看起来像填表。
    const bits = [];
    if (String(c.impact || '').trim()) bits.push(`影响：${String(c.impact).trim()}`);
    if (String(c.verificationHint || '').trim()) bits.push(`核对：${String(c.verificationHint).trim()}`);
    const tail = bits.length ? `（${bits.join('；')}）` : '';
    return `> - ${String(c.claim).trim()}${tail}`;
  });

  return [`> [!question]- ${UNCERTAIN_CALLOUT_TITLE}`, ...lines].join('\n');
}

const UNCERTAIN_CALLOUT_LINE = /^>\s*\[!question\]-\s*待核实\s*$/;
const UNCERTAIN_ITEM_LINE = /^>\s*-\s*(.+)$/;

/**
 * Extract plugin-rendered uncertainty items.
 * Only the conventional callout title is recognized; arbitrary user quotes
 * remain part of the protected body.
 */
function uncertainCalloutItems(markdown) {
  const items = [];
  let inCallout = false;
  for (const line of String(markdown || '').replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (UNCERTAIN_CALLOUT_LINE.test(trimmed)) {
      inCallout = true;
      continue;
    }
    if (inCallout) {
      const item = UNCERTAIN_ITEM_LINE.exec(trimmed);
      if (item) {
        items.push(item[1].trim());
        continue;
      }
      if (!trimmed) continue;
      inCallout = false;
    }
  }
  return items;
}

/** Remove only the callout header and its item lines for body-order checks. */
function withoutUncertainCalloutLines(markdown) {
  const kept = [];
  let inCallout = false;
  for (const line of String(markdown || '').replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (UNCERTAIN_CALLOUT_LINE.test(trimmed)) {
      inCallout = true;
      continue;
    }
    if (inCallout && UNCERTAIN_ITEM_LINE.test(trimmed)) continue;
    if (inCallout && !trimmed) continue;
    inCallout = false;
    kept.push(line);
  }
  return kept;
}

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
 * 章节标题去重：若有既有章节与模型想建的是"同一节"，强制改为 continue。
 * 这是"重复章节标题"缺陷的确定性拦截，不指望模型自觉。
 *
 * 只做三类**可解释、可复现**的判断，不做模糊相似度：
 *
 *   1. 归一化后完全相同 —— 原本就有的规则。
 *   2. 续写后缀：`电场的高斯定律（续）`/`…续`/`…接上`。这类标题字面上不同，
 *      但语义明确是接着写，没有任何理由另起一节。
 *   3. 包含关系：短标题（≥4 字）被长标题完整包含，如
 *      `高斯定律` ⊂ `高斯定律的积分形式`。此时长标题是短标题的一个子话题。
 *
 * **刻意不做**的事：不比较"共同词多不多"。`电场的高斯定律` 与
 * `恒定磁场的高斯定律` 共享 `高斯定律`，却是两节；用词面相似度必然把它们并掉，
 * 那是丢内容。判断"是不是同一节"在语义层，确定性代码只拦得住明显重复的那些。
 * 剩下的交给提示词里的章节清单（见 domain/course-context 的 sections 视图）。
 */

/** 表示"接着上一节"的后缀。命中即必须并入既有章节。 */
const CONTINUATION_SUFFIXES = ['续', '续写', '接上', '接续', '续一', '续二', '续上', 'continued'];

/**
 * 去掉续写后缀后的标题主体。返回 null 表示没有可识别的续写后缀。
 *
 * 只削一次最外层后缀：`xxx（续）` → `xxx`，`xxx 续` → `xxx`。
 * 不做反复剥离，否则 `继续` 之类的正常词会被吃掉。
 */
function stripContinuationSuffix(title) {
  const text = String(title || '').trim();
  if (!text) return null;
  // 括号包裹的形态：（续）（续写）(续)［续］
  const bracketed = /^(.*?)\s*[（(［[]\s*(?:续|续写|接上|接续|continued)\s*[)）］\]]\s*$/i.exec(text);
  if (bracketed && bracketed[1].trim()) return bracketed[1].trim();
  // 直接跟在后面的形态：xxx 续 / xxx续写
  for (const suffix of CONTINUATION_SUFFIXES) {
    if (!suffix) continue;
    if (text.length > suffix.length && text.toLowerCase().endsWith(suffix.toLowerCase())) {
      const head = text.slice(0, text.length - suffix.length).trim();
      if (head) return head;
    }
  }
  return null;
}

function normalizeSection(draft, { sections = [], currentSectionId = null } = {}) {
  // 标题没有信息量时用正文补：连续三版提示词都没能稳定改掉"复习导入"这类弱标题。
  const titled = sectionTitle.improveSectionTitle(draft);
  if (titled.replaced) draft = titled.draft;
  const section = draft.section || {};
  if (section.action !== SECTION_ACTION.START) return draft;

  const key = titleKey(section.title);
  if (!key) return draft;

  const merge = (into, reason) => ({
    ...draft,
    section: { action: SECTION_ACTION.CONTINUE, sectionId: currentSectionId || section.sectionId },
    mergedInto: into,
    mergeReason: reason,
  });

  // 1. 完全相同
  const exact = sections.find((s) => titleKey(s.title) === key);
  if (exact) return merge(exact.title, 'same-title');

  // 2. 续写后缀：把后缀剥掉再找。
  //    剥离后的主体同样要参与第 3 步的包含判断，否则
  //    `电场的高斯定律（续）` 在既有章节是 `电荷密度与电场的高斯定律` 时会漏掉——
  //    而那正是最需要拦住的形态。
  const base = stripContinuationSuffix(section.title);
  const baseKey = base ? titleKey(base) : '';
  if (baseKey) {
    const found = sections.find((s) => titleKey(s.title) === baseKey);
    if (found) return merge(found.title, 'continuation-suffix');
  }

  // 3. 包含关系。短标题必须够长（≥4 字），否则 `总` 会并掉一切。
  const MIN_CONTAIN = 4;
  const contained = sections.find((s) => {
    const other = titleKey(s.title);
    if (!other) return false;
    // 候选：完整标题 与 剥掉续写后缀的主体，两者任一被包含都算
    for (const candidate of [key, baseKey]) {
      if (!candidate || other === candidate) continue;
      if (candidate.length >= MIN_CONTAIN && other.includes(candidate)) return true;
      if (other.length >= MIN_CONTAIN && candidate.includes(other)) return true;
    }
    return false;
  });
  if (contained) return merge(contained.title, 'contained-title');

  // sectionId 复用也视为继续，避免同一 ID 建两次标题
  if (currentSectionId && section.sectionId === currentSectionId) {
    return { ...draft, section: { action: SECTION_ACTION.CONTINUE, sectionId: currentSectionId } };
  }
  return draft;
}

/**
 * Keep generated headings inside the managed note section without flattening
 * the model's parent/child hierarchy. Shift the whole heading tree only as far
 * as needed to place its shallowest heading at minimumDepth. Markdown supports
 * at most six heading levels, so deeper levels are clamped to H6.
 */
function demoteManagedHeadings(markdown, minimumDepth = 3) {
  const min = Math.max(3, Math.min(6, Number(minimumDepth) || 3));
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const headings = [];
  let fence = null;

  lines.forEach((line, index) => {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = { marker, length: fenceMatch[1].length };
      else if (fence.marker === marker && fenceMatch[1].length >= fence.length) fence = null;
      return;
    }
    if (fence) return;
    const match = /^(\s{0,3})(#{1,6})(\s+.+)$/.exec(line);
    if (match) headings.push({ index, prefix: match[1], depth: match[2].length, suffix: match[3] });
  });

  if (!headings.length) return lines.join('\n');
  const offset = Math.max(0, min - Math.min(...headings.map((heading) => heading.depth)));
  if (offset === 0) return lines.join('\n');

  for (const heading of headings) {
    const depth = Math.min(6, heading.depth + offset);
    lines[heading.index] = `${heading.prefix}${'#'.repeat(depth)}${heading.suffix}`;
  }
  return lines.join('\n');
}

/**
 * 组装要插入笔记的文本块。
 * @returns {{ text:string, sectionStarted:boolean }}
 */
function assembleBlock(draft, options = {}) {
  const body = demoteManagedHeadings(String(draft.markdown || '').trim());
  if (!body) throw new Error('草稿正文为空，拒绝组装');
  const section = draft.section || {};
  const start = section.action === SECTION_ACTION.START && section.title;
  // Keep the review callout after the segment body so it does not interrupt the explanation.
  const callout = uncertainClaimsCallout(draft.uncertainClaims);
  const suffix = callout ? `\n\n${callout}` : '';

  if (!start) {
    return { text: `${body}${suffix}\n`, sectionStarted: false };
  }
  const depth = Number.isInteger(options.depth) && options.depth >= 3 ? options.depth : 3;
  const hashes = '#'.repeat(Math.min(4, depth));
  // The model may repeat the section title in its body while the assembler also emits
  // section.title. Remove the duplicate first heading and keep the canonical assembler heading.
  const bodyWithoutTitle = body.replace(/^#{1,4}\s+([^\n]+)\n+/, (all, text) =>
    (String(text).trim() === String(section.title).trim() ? '' : all));
  return { text: `${hashes} ${String(section.title).trim()}\n\n${bodyWithoutTitle}${suffix}\n`, sectionStarted: true };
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
    return mergeNoteCallouts(`${next.trimEnd()}\n`);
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
  return mergeNoteCallouts([...merged, ...tail].join('\n'));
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
  // Consolidate review callouts across the full note; real-vault runs accumulated 26–39 blocks when handled per segment.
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
  const beforeLines = withoutUncertainCalloutLines(before).filter((l) => l.trim());
  const afterLines = withoutUncertainCalloutLines(after).filter((l) => l.trim());
  let index = 0;
  for (const line of afterLines) {
    if (index < beforeLines.length && line === beforeLines[index]) index += 1;
  }
  if (index < beforeLines.length) {
    return { ok: false, reason: '既有正文行被改动或删除' };
  }

  // Moving callouts is allowed, losing a claim is not.
  const afterItems = new Set(uncertainCalloutItems(after));
  for (const item of new Set(uncertainCalloutItems(before))) {
    if (!afterItems.has(item)) return { ok: false, reason: '既有待核实条目被删除或改写' };
  }
  return { ok: true };
}

module.exports = {
  NOTE_HEADING,
  UNCERTAIN_CALLOUT_TITLE,
  uncertainClaimsCallout,
  existingSections,
  titleKey,
  stripContinuationSuffix,
  CONTINUATION_SUFFIXES,
  demoteManagedHeadings,
  normalizeSection,
  assembleBlock,
  mergeIntoNote,
  uncertainCalloutItems,
  withoutUncertainCalloutLines,
  validateAssembly,
};
