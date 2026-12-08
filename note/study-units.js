'use strict';

/**
 * 课程上下文 → 复习单元。
 *
 * 这个模块是什么：把 `domain/course-context` 已经校验过的结构化增量
 * （概念 / 公式 / 例题）翻译成 `note/cards` 能渲染的单元清单。
 *
 * 为什么需要它（Issue #16）：`note/cards.js` 一直是"输入现成单元、输出卡片文件"
 * 的纯函数，但**没有任何生产路径给它喂单元**。它接收的 `units` 从来只有测试构造过。
 * 于是"复习卡"这件事在仓库里表现为：功能存在、测试通过、用户永远碰不到。
 *
 * 关键数据流：
 *   每个已提交片段的 contextDelta（经 applyDelta 校验证据引用）
 *   → course-context 的 concepts / formulas / examples 累加索引
 *   → **本模块** toStudyUnits() → [{kind, name, definition, conditions, ...}]
 *   → note/cards.renderCards() → 独立复习卡文件 → 用户选定的复习插件
 *
 * 不可违反的约束：
 *   - 只从**已校验**的上下文索引取单元。没有证据引用的条目在 applyDelta
 *     阶段就被丢弃了，这里不再二次"猜"内容。
 *   - 不发明内容。缺字段就留空，`cards.js` 会据此决定出不出输出卡；
 *     这里绝不为了"每种单元都能出两张卡"而编造适用条件或推导。
 *   - 单元的 name 必须稳定（同一概念跨片段只出一个单元），否则去重失效，
 *     用户的复习卡会随每次重新生成而膨胀。
 *   - 不依赖 Obsidian / DOM / 网络，可离线穷举。
 */

const { UNIT_KIND } = require('../note/cards');

const FORMULA_KIND = 'formula';
const CONCEPT_KIND = 'concept';
const EXAMPLE_KIND = 'example';

/** 概念名归一化：与 course-context 的去重口径一致（去空白、小写）。 */
const keyOf = (value) => String(value || '').replace(/\s+/g, '').toLowerCase();

/**
 * 概念 → 记忆/输出单元。
 *
 * `relations` 只从定义或条件里已有的事实合成，不做语义推断：
 * 例如"条件：仅适用于线性介质"会原样进 conditions，而"与 XX 的关系"
 * 只有上下文里真的记了 relation 才会出现。
 */
function conceptUnit(concept) {
  const name = String(concept.name || '').trim();
  if (!name) return null;
  const definition = String(concept.definitionSummary || '').trim();
  const conditions = String(concept.conditions || '').trim();
  // 定义与条件都空 = 只剩一个名字。这种单元只能出"XX 是什么"，
  // 而答案为空 → cards.js 会丢弃并记 EMPTY_RECALL_CARD。留在这里没有意义。
  if (!definition && !conditions) return null;
  return {
    kind: UNIT_KIND.CONCEPT,
    name,
    definition,
    conditions,
    relations: String(concept.relations || '').trim(),
    derivation: String(concept.derivation || '').trim(),
    atMs: Number.isInteger(concept.firstSeenMs) ? concept.firstSeenMs : null,
  };
}

/** 公式 → 单元。条件缺失时只出记忆卡（cards.js 的 deservesOutputCard 负责判断）。 */
function formulaUnit(formula) {
  const expression = String(formula.expression || '').trim();
  if (!expression) return null;
  return {
    kind: UNIT_KIND.FORMULA,
    // 公式的"名字"就是表达式本身：它是唯一的稳定标识，
    // 用一句自然语言标题会让同一公式在不同片段被当成两张卡。
    name: expression,
    expression,
    conditions: String(formula.conditions || '').trim(),
    derivation: String(formula.derivation || '').trim(),
    answerNote: String(formula.symbols || '').trim() ? `物理量：${String(formula.symbols).trim()}` : '',
    atMs: Number.isInteger(formula.firstSeenMs) ? formula.firstSeenMs : null,
  };
}

/** 例题 → 单元。已完成与未完成的都保留：未完成也应复习"怎么下手"。 */
function exampleUnit(example) {
  const question = String(example.questionSummary || '').trim();
  if (!question) return null;
  return {
    kind: UNIT_KIND.EXAMPLE,
    name: question.slice(0, 40),
    question,
    steps: String(example.currentStep || '').trim(),
    answerNote: example.status === 'completed' ? '' : '（课堂上未讲完，复习时注意补齐推导）',
    atMs: Number.isInteger(example.firstSeenMs) ? example.firstSeenMs : null,
  };
}

/**
 * 上下文索引 → 单元清单。
 *
 * 顺序：概念 → 公式 → 例题。这不是随意排的：复习一门课时先认概念、
 * 再用公式、最后过例题，与课程本身的推进一致，也让"按权重截断"时
 * 例题（权重最高）不会因为顺序靠后而被整类丢掉。
 *
 * @param {object} context `course-context.emptyContext()` 的形状
 * @param {object} [options]
 * @param {number} [options.maxUnits] 单元数上限；截断时优先保留例题与公式
 * @returns {Array<object>}
 */
function toStudyUnits(context, options = {}) {
  if (!context || typeof context !== 'object') return [];
  const seen = new Set();
  const units = [];

  const push = (unit, kindKey) => {
    if (!unit) return;
    // 同一概念/公式跨片段只保留一次：用 kind + 归一化名字做键。
    // 不做这一步的话，课件里重复出现的定义会产生多张一样的卡。
    const key = `${kindKey}:${keyOf(unit.name)}`;
    if (seen.has(key)) return;
    seen.add(key);
    units.push(unit);
  };

  for (const concept of Array.isArray(context.concepts) ? context.concepts : []) push(conceptUnit(concept), CONCEPT_KIND);
  for (const formula of Array.isArray(context.formulas) ? context.formulas : []) push(formulaUnit(formula), FORMULA_KIND);
  for (const example of Array.isArray(context.examples) ? context.examples : []) push(exampleUnit(example), EXAMPLE_KIND);

  const max = Number.isInteger(options.maxUnits) && options.maxUnits > 0 ? options.maxUnits : 0;
  if (max && units.length > max) {
    // 截断时按"值不值得考"排序：例题 > 公式 > 概念，同类保持原顺序。
    // 直接 slice 会把最后面的例题整类砍掉，而例题恰恰是最该复习的。
    const rank = (unit) => (unit.kind === UNIT_KIND.EXAMPLE ? 0 : unit.kind === UNIT_KIND.FORMULA ? 1 : 2);
    const kept = units
      .map((unit, index) => ({ unit, index, rank: rank(unit) }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .slice(0, max)
      .sort((a, b) => a.index - b.index)
      .map((row) => row.unit);
    return kept;
  }
  return units;
}

/**
 * 复习卡牌组名。
 *
 * 用笔记文件名而不是完整路径：`#flashcards/Video Notes/课程 3` 里的 `/`
 * 会让 Spaced Repetition 把层级拆成嵌套牌组，而路径中的空格与中文
 * 在牌组标签里既难读也容易与同名文件冲突。
 */
function deckNameFor(courseTitle, { fallback = 'video-margin' } = {}) {
  const base = String(courseTitle || '').trim() || fallback;
  return base
    .replace(/[\\/:*?"<>|#^[\]]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60) || fallback;
}

module.exports = {
  toStudyUnits,
  deckNameFor,
  conceptUnit,
  formulaUnit,
  exampleUnit,
};
