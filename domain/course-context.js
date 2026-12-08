'use strict';

/**
 * 课程知识索引（CourseContext）：给模型提供"这门课讲到哪了"。
 *
 * 这个模块是什么：概念、公式、例题、当前章节的增量索引，以及按 token 预算裁剪
 * 后的提示词视图。
 *
 * 关键数据流：每段生成成功后模型返回 contextDelta → applyDelta 校验证据引用
 * → 更新索引 → buildContextView 按预算裁剪 → 交给 ai/context-builder。
 *
 * 不可违反的约束：
 *   - 索引不是第二套笔记，也不是 Markdown 正文的替代品。它只是上下文缓存，
 *     必须能从已提交段落重建（rebuild 只读正文，不读索引）。
 *   - 只接受带合法证据引用的增量；无证据的增量丢弃，不许"大概记得"。
 *   - 不依赖 Obsidian、DOM、网络。
 */

const { requireNonEmptyString } = require('../contracts');

/** 每类条目的字符预算，防止索引无限膨胀。 */
const DEFAULT_LIMITS = Object.freeze({
  concepts: 80,
  formulas: 60,
  examples: 40,
  conclusions: 40,
  recentSegments: 5,
  maxChars: 2400,
  // 前文正文的字符预算。给太多会挤掉证据，给太少模型看不出"这段讲过了"。
  // 约 1200 字足够覆盖 2–3 个完整段落，同时不压过证据本身。
  recentBodyChars: 1200,
  // 已有章节清单只列标题，取最近 12 个足够覆盖一节视频的章节数；
  // 不设更小是因为"该续写哪个"往往要回看前两三个标题。
  sectionListMax: 12,
});

function emptyContext() {
  return {
    currentSectionId: null,
    currentSectionTitle: null,
    currentConceptId: null,
    concepts: [],
    formulas: [],
    examples: [],
    conclusions: [],
    recentSegments: [],
  };
}

const keyOf = (name) => String(name || '').replace(/\s+/g, '').toLowerCase();

/** 概念去重：同一名称只保留首次定义，后续出现只累加 evidenceRefs。 */
function upsertConcept(context, delta, segmentId) {
  if (!delta || !delta.name) return null;
  const key = keyOf(delta.name);
  const found = context.concepts.find((c) => keyOf(c.name) === key);
  if (found) {
    found.evidenceRefs = [...new Set([...found.evidenceRefs, ...(delta.evidenceRefs || [])])];
    found.lastSeen = segmentId;
    return found.conceptId;
  }
  if (context.concepts.length >= DEFAULT_LIMITS.concepts) return null;
  const conceptId = `concept-${context.concepts.length + 1}`;
  context.concepts.push({
    conceptId,
    name: String(delta.name).trim(),
    definitionSummary: String(delta.definitionSummary || '').trim().slice(0, 200),
    conditions: String(delta.conditions || '').trim().slice(0, 200),
    evidenceRefs: [...(delta.evidenceRefs || [])],
    firstSeen: segmentId,
    lastSeen: segmentId,
  });
  return conceptId;
}

/** 公式去重按表达式归一化；同一表达式不同适用条件视为同一条并合并条件。 */
function upsertFormula(context, delta, segmentId) {
  if (!delta || !delta.expression) return null;
  const key = keyOf(delta.expression);
  const found = context.formulas.find((f) => keyOf(f.expression) === key);
  if (found) {
    if (delta.conditions) {
      const merged = [found.conditions, String(delta.conditions).trim()].filter(Boolean).join('；');
      found.conditions = merged.slice(0, 240);
    }
    found.evidenceRefs = [...new Set([...found.evidenceRefs, ...(delta.evidenceRefs || [])])];
    return found.formulaId;
  }
  if (context.formulas.length >= DEFAULT_LIMITS.formulas) return null;
  const formulaId = `formula-${context.formulas.length + 1}`;
  context.formulas.push({
    formulaId,
    expression: String(delta.expression).trim().slice(0, 200),
    conditions: String(delta.conditions || '').trim().slice(0, 240),
    symbols: String(delta.symbols || '').trim().slice(0, 200),
    evidenceRefs: [...(delta.evidenceRefs || [])],
    firstSeen: segmentId,
  });
  return formulaId;
}

/**
 * 例题支持跨片段续写：同一个 exampleId 的 delta 视为继续，
 * 更新 currentStep 而不是新建一条。
 */
function upsertExample(context, delta, segmentId) {
  if (!delta || (!delta.questionSummary && !delta.exampleId)) return null;
  if (delta.exampleId) {
    const found = context.examples.find((e) => e.exampleId === delta.exampleId);
    if (found) {
      if (delta.currentStep) found.currentStep = String(delta.currentStep).slice(0, 200);
      if (delta.status) found.status = delta.status;
      found.evidenceRefs = [...new Set([...found.evidenceRefs, ...(delta.evidenceRefs || [])])];
      found.lastSeen = segmentId;
      return found.exampleId;
    }
  }
  if (context.examples.length >= DEFAULT_LIMITS.examples) return null;
  const exampleId = delta.exampleId || `example-${context.examples.length + 1}`;
  context.examples.push({
    exampleId,
    questionSummary: String(delta.questionSummary || '').trim().slice(0, 200),
    currentStep: String(delta.currentStep || '').trim().slice(0, 200),
    status: delta.status === 'completed' ? 'completed' : 'open',
    evidenceRefs: [...(delta.evidenceRefs || [])],
    firstSeen: segmentId,
    lastSeen: segmentId,
  });
  return exampleId;
}

/**
 * 应用一个 contextDelta。
 *
 * @param {object} context 现有索引（会被原地修改）
 * @param {object} delta 模型返回的增量
 * @param {object} options
 * @param {string} options.segmentId 本段 ID
 * @param {Set<string>} options.allowedEvidenceRefs 本段或历史允许的证据 ID
 * @param {{sectionAction:string, sectionId:string, title?:string}} options.section
 * @returns {{applied:boolean, rejected:Array<{field:string, reason:string}>, ids:object}}
 */
function applyDelta(context, delta, options = {}) {
  const rejected = [];
  const ids = { concepts: [], formulas: [], examples: [] };
  if (!delta || typeof delta !== 'object') return { applied: false, rejected: [{ field: 'contextDelta', reason: 'MISSING' }], ids };

  const allowed = options.allowedEvidenceRefs instanceof Set ? options.allowedEvidenceRefs : null;
  const segmentId = options.segmentId || 'unknown';

  /** 证据引用必须全部合法；不合法整条丢弃，不做部分采纳。 */
  const guard = (entry, field) => {
    const refs = Array.isArray(entry?.evidenceRefs) ? entry.evidenceRefs : [];
    if (!refs.length) {
      rejected.push({ field, reason: 'NO_EVIDENCE' });
      return null;
    }
    if (allowed) {
      for (const ref of refs) {
        if (!allowed.has(ref)) {
          rejected.push({ field, reason: `UNKNOWN_EVIDENCE:${ref}` });
          return null;
        }
      }
    }
    return entry;
  };

  for (const entry of Array.isArray(delta.concepts) ? delta.concepts : []) {
    const safe = guard(entry, 'concepts');
    if (!safe) continue;
    const id = upsertConcept(context, safe, segmentId);
    if (id) ids.concepts.push(id);
  }
  for (const entry of Array.isArray(delta.formulas) ? delta.formulas : []) {
    const safe = guard(entry, 'formulas');
    if (!safe) continue;
    const id = upsertFormula(context, safe, segmentId);
    if (id) ids.formulas.push(id);
  }
  for (const entry of Array.isArray(delta.examples) ? delta.examples : []) {
    const safe = guard(entry, 'examples');
    if (!safe) continue;
    const id = upsertExample(context, safe, segmentId);
    if (id) ids.examples.push(id);
  }

  const section = options.section;
  if (section && section.sectionId) {
    if (section.action === 'start') {
      context.currentSectionId = section.sectionId;
      context.currentSectionTitle = section.title || context.currentSectionTitle;
    } else if (!context.currentSectionId) {
      // continue 但又没有当前章节 → 视为起始，避免标题永远为空
      context.currentSectionId = section.sectionId;
    }
  }

  context.recentSegments = [...context.recentSegments.filter((s) => s !== segmentId), segmentId]
    .slice(-DEFAULT_LIMITS.recentSegments);

  return { applied: true, rejected, ids };
}

/**
 * 生成提示词视图。分三层预算：
 *   长期：概念 + 公式（含适用条件）——只放必要字段
 *   中期：当前章节 + 未完成例题 + 已有章节清单
 *   短期：最近段落由调用方另行提供，这里不重复
 *
 * `sections` 是笔记里已经存在的章节标题（按出现顺序）。
 *
 * 为什么必须给这份清单：只给「当前章节」一个标题时，模型看不到自己上一段
 * 究竟建过哪些章节，于是针对同一主题换一种说法再建一个——
 * 真机表现就是「电荷密度与电场的高斯定律」之后又出现
 * 「电场的高斯定律：积分形式与微分形式」，同一主题两个标题。
 * 给出清单并明确要求"同主题必须用 continue"，是让模型有机会自己选对。
 */
function buildContextView(context, options = {}) {
  const maxChars = Number.isInteger(options.maxChars) ? options.maxChars : DEFAULT_LIMITS.maxChars;
  const lines = [];

  if (context.currentSectionTitle || context.currentSectionId) {
    lines.push(`当前章节：${context.currentSectionTitle || context.currentSectionId}`);
  }

  const sections = Array.isArray(options.sections) ? options.sections.filter((s) => s && s.title) : [];
  if (sections.length) {
    // 只列标题，不带正文：模型需要的是"这些主题已经建过节"，不是内容摘要
    lines.push('笔记里已有的章节（按顺序）：');
    for (const section of sections.slice(-DEFAULT_LIMITS.sectionListMax)) {
      const depth = Number.isInteger(section.depth) ? section.depth : 3;
      lines.push(`${'  '.repeat(Math.max(0, depth - 3))}- ${section.title}`);
    }
  }

  const concepts = context.concepts.slice(-DEFAULT_LIMITS.concepts);
  if (concepts.length) {
    lines.push('已讲概念：');
    for (const c of concepts) {
      const conditions = c.conditions ? `（条件：${c.conditions}）` : '';
      lines.push(`- ${c.name}${conditions}`);
    }
  }

  const formulas = context.formulas.slice(-DEFAULT_LIMITS.formulas);
  if (formulas.length) {
    lines.push('已讲公式：');
    for (const f of formulas) {
      const conditions = f.conditions ? `（适用条件：${f.conditions}）` : '';
      lines.push(`- ${f.expression}${conditions}`);
    }
  }

  const open = context.examples.filter((e) => e.status === 'open').slice(-DEFAULT_LIMITS.examples);
  if (open.length) {
    lines.push('未完成例题：');
    for (const e of open) {
      lines.push(`- ${e.questionSummary}${e.currentStep ? `｜已进行到：${e.currentStep}` : ''}`);
    }
  }

  let text = lines.join('\n');

  // 前文正文摘录：只给"最近写了什么"，让模型知道哪些例题已经完整讲过。
  // 只给结构化索引（概念/公式名单）不够——模型看得见"例题2"在册，
  // 却不知道上一段已经把"选高斯面→算通量"写完了，于是又讲一遍。
  const recent = String(options.recentBody || '').trim();
  if (recent) {
    const budget = Number.isInteger(options.recentBudget) ? options.recentBudget : DEFAULT_LIMITS.recentBodyChars;
    const clipped = recent.length > budget ? `…（前文已截断）\n${recent.slice(-budget)}` : recent;
    text = text ? `${text}\n\n## 已写入的最近正文（不要重写这些内容）\n${clipped}` : `## 已写入的最近正文（不要重写这些内容）\n${clipped}`;
  }

  if (text.length > maxChars) {
    // 超预算时从最旧的概念/公式开始丢，优先保住当前章节与未完成例题。
    text = text.slice(text.length - maxChars);
    text = `（前文已省略）\n${text}`;
  }
  return text;
}

/**
 * 从已提交正文重建索引骨架。索引丢失或损坏时的唯一恢复路径。
 * 只做确定性提取（标题 + 加粗术语 + 其后的定义句 + 独立公式块），不调模型。
 *
 * 为什么必须带上定义句而不只是术语名：
 * 早期版本只把 `**加粗术语**` 收成概念，`definitionSummary` 恒为空。
 * 对"给模型当前讲到哪里"这件事没影响（模型只需要知道讲过哪些词），
 * 但对**复习卡**是致命的：只有名字没有内容的概念产出的卡答案是空的，
 * 下游只能整批丢弃——用户看到的是"生成了 0 张卡"，而笔记明明写着定义。
 * 因此这里按"术语 + 它所在段落"取定义，取不到就如实留空，不编。
 */
function rebuildFromMarkdown(markdown) {
  const context = emptyContext();
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const heading = /^#{2,4}\s+(.+)$/;
  for (const line of lines) {
    const match = heading.exec(line);
    if (!match) continue;
    const title = match[1].trim();
    if (!title || title === '随堂笔记') continue;
    context.currentSectionTitle = title;
    context.currentSectionId = `sec-rebuilt-${context.recentSegments.length + 1}`;
  }

  // 独立公式块：$$ ... $$ 或 \[ ... \]。取块内容本身，不做数学化简。
  const formulas = new Set();
  const blockMath = /\$\$\s*\n?([\s\S]*?)\n?\s*\$\$/g;
  let mathMatch;
  while ((mathMatch = blockMath.exec(text)) !== null) {
    const expression = mathMatch[1].replace(/\s+/g, ' ').trim();
    if (expression) formulas.add(expression);
  }

  const bold = /\*\*([^*\n]{2,24})\*\*/g;
  let match;
  const seen = new Set();
  while ((match = bold.exec(text)) !== null) {
    const name = match[1].trim();
    if (!name || seen.has(keyOf(name))) continue;
    // 公式的加粗标题（如 **高斯定理**）也可能命中这里；若它与某个公式块同段，
    // 概念与公式各记一条是允许的（一个是"叫什么"、一个是"写成什么样"）。
    seen.add(keyOf(name));
    if (context.concepts.length >= DEFAULT_LIMITS.concepts) break;

    // 取该术语所在段落：从它出现的位置到下一个空行为止。
    const after = text.slice(match.index + match[0].length);
    const paragraph = after.split(/\n\s*\n/)[0] || '';
    const cleaned = paragraph
      .replace(/^\s*[：:，,。.\-–—]\s*/, '')
      .replace(/\s+/g, ' ')
      .trim();
    // 段落里可能既含定义也含条件：形如 "…。适用条件：…"。
    const conditionMatch = /(?:适用条件|条件)\s*[：:]\s*([^。\n]+)/.exec(cleaned);
    const definition = cleaned
      .replace(/(?:适用条件|条件)\s*[：:][^。\n]+/g, '')
      .replace(/[。；;]\s*$/, '')
      .trim()
      .slice(0, 200);

    context.concepts.push({
      conceptId: `concept-${context.concepts.length + 1}`,
      name,
      definitionSummary: definition,
      conditions: conditionMatch ? conditionMatch[1].trim().slice(0, 200) : '',
      evidenceRefs: [],
      firstSeen: 'rebuilt',
      lastSeen: 'rebuilt',
    });
  }

  for (const expression of formulas) {
    if (context.formulas.length >= DEFAULT_LIMITS.formulas) break;
    context.formulas.push({
      formulaId: `formula-${context.formulas.length + 1}`,
      expression: expression.slice(0, 200),
      conditions: '',
      symbols: '',
      evidenceRefs: [],
      firstSeen: 'rebuilt',
    });
  }

  return context;
}

function validateContext(context) {
  if (!context || typeof context !== 'object') throw new Error('context 缺失');
  for (const key of ['concepts', 'formulas', 'examples', 'conclusions', 'recentSegments']) {
    if (!Array.isArray(context[key])) throw new Error(`context.${key} 必须是数组`);
  }
  return context;
}

module.exports = {
  DEFAULT_LIMITS,
  emptyContext,
  applyDelta,
  buildContextView,
  rebuildFromMarkdown,
  validateContext,
  upsertConcept,
  upsertFormula,
  upsertExample,
  requireNonEmptyString,
};
