'use strict';

/**
 * Course context -> review units.
 *
 * This module converts validated structured deltas from `domain/course-context`
 * (concepts, formulas, and examples) into a study-unit list that `note/cards` can render.
 *
 * Why it is needed (Issue #16): `note/cards.js` has always accepted ready-made units and produced card files, but
 * **no production path supplied those units**. Its `units` input had only ever been constructed by tests.
 * As a result, review cards existed in the code and passed tests, but users could never reach the feature.
 *
 * Data flow:
 *   contextDelta from each committed segment (with evidence references validated by applyDelta)
 *   -> accumulated concepts / formulas / examples indexes in course-context
 *   -> **this module** toStudyUnits() -> [{kind, name, definition, conditions, ...}]
 *   -> note/cards.renderCards() -> standalone review-card file -> the user's chosen review plugin
 *
 * Invariants:
 *   - Read units only from **validated** context indexes. Entries without evidence references are already discarded by applyDelta,
 *     so this module must not guess or reconstruct their content.
 *   - Do not invent content. Leave missing fields empty; `cards.js` uses them to decide whether an output card is warranted.
 *     Never fabricate conditions or derivations just to produce two cards for every unit.
 *   - Unit names must be stable so the same concept produces only one unit across segments; otherwise deduplication fails, and
 *     the user's review deck grows every time it is regenerated.
 *   - Do not depend on Obsidian, the DOM, or the network; keep the logic exhaustively testable offline.
 */

const { UNIT_KIND } = require('../note/cards');
const { createHash } = require('node:crypto');

const FORMULA_KIND = 'formula';
const CONCEPT_KIND = 'concept';
const EXAMPLE_KIND = 'example';

/** Normalize concept names using the same deduplication rules as course-context (trim whitespace and lowercase). */
const keyOf = (value) => String(value || '').replace(/\s+/g, '').toLowerCase();

/** 章节路径的去重键：忽略编号前缀与副标题（只看"是不是同一节"）。 */
function chapterDedupeKey(sectionPath) {
  return (Array.isArray(sectionPath) ? sectionPath : [])
    .map((title) => String(title || '')
      .replace(/^\s*(?:第\s*[\d一二三四五六七八九十]+\s*(?:讲|节|章|部分)\s*[：:、.]?\s*)/, '')
      .replace(/^\s*[\d一二三四五六七八九十]+(?:\.\d+)*\s*[.、)]?\s+/, '')
      .replace(/[：:].*$/, '')
      .replace(/\s+/g, ''))
    .join('/');
}

/** 取单元的答案主干并去掉标点，供 sameAnswer 比较。 */
function normalizeAnswerText(unit) {
  const raw = [unit.definition, unit.conditions, unit.answerNote].filter(Boolean).join(' ');
  return String(raw)
    .replace(/\\[a-zA-Z]+/g, '')   // LaTeX 命令
    .replace(/[\s，,。；;：:、（）()【】\[\]{}"'“”‘’]/g, '')
    .toLowerCase();
}

/**
 * 答案是不是"在说同一件事"。
 *
 * 不用严格相等：转录会把同一句话写成略有差异的版本
 * （`从负电荷指向正电荷` / `从负电荷到正电荷`、`为一对…` / `是一对…`）。
 * 严格比较永远漏判，而漏判的代价是用户在 SR 里背两个几乎相同的概念。
 *
 * 判据（两步都要过）：
 *   1. 短的一侧必须几乎完整地出现在长的一侧（最长公共子串 ≥90%）；
 *   2. 短句不能只是长句的一小部分（占比 ≥0.6），否则
 *      "X 是 A" 会把 "X 是 A，且 B" 吞掉——那是两条不同的知识。
 *
 * 为什么不用双字片段命中率：中文短句里"的""与""是"这类高频双字，
 * 能让两句完全不同的定义也拿到 0.8 命中。实测把
 * `单位正电荷在电场中受到的力…` 与 `介质中电位移矢量与介电常数的比值…`
 * 误判成同一条，直接吞掉一张卡。
 */
function sameAnswer(a, b) {
  if (!a || !b) return false;
  const [shortStr, longStr] = a.length <= b.length ? [a, b] : [b, a];
  if (shortStr.length < 8) return false;      // 太短无从比较，保守起见不合并
  if (longStr.includes(shortStr)) {
    return shortStr.length / longStr.length >= 0.6;
  }
  // 允许个别字差异：最长公共子串占短句 ≥90%
  let best = 0;
  for (let i = 0; i < shortStr.length; i += 1) {
    for (let j = i + best + 1; j <= shortStr.length; j += 1) {
      if (longStr.includes(shortStr.slice(i, j))) best = j - i;
      else break;
    }
  }
  if (best / shortStr.length < 0.9) return false;
  return shortStr.length / longStr.length >= 0.6;
}
function stableId(prefix, parts) {
  const digest = createHash('sha256').update(parts.map((part) => String(part || '')).join('\u0000')).digest('hex').slice(0, 16);
  return prefix + '-' + digest;
}

function sectionIdFor(entity, courseId, sectionPath) {
  const existing = String(entity.sectionId || '').trim();
  if (existing) return existing;
  if (!sectionPath.length) return '';
  return stableId('sec', [courseId, sectionPath.map(keyOf).join('/')]);
}

function uniqueParentConceptId(parentConceptName, concepts, ownConceptId = '') {
  const key = keyOf(parentConceptName);
  if (!key) return '';
  const matches = (Array.isArray(concepts) ? concepts : []).filter((concept) => keyOf(concept.name) === key
    && String(concept.conceptId || '') !== String(ownConceptId || ''));
  return matches.length === 1 ? String(matches[0].conceptId || '') : '';
}

function unitIdFor(prefix, sourceId, courseId, sectionPath, name) {
  const existing = String(sourceId || '').trim();
  if (existing) return existing;
  return stableId(prefix, [courseId, sectionPath.map(keyOf).join('/'), keyOf(name)]);
}

/**
 * 概念 → 记忆/输出单元。
 *
 * 真机数据（隔离库 P6）暴露的问题：从正文按"术语 + 紧跟其后的句子"提取定义时，
 * 有些术语后面跟的**不是定义**，而是：
 *   - 题目重述（`**例题1**：求…的镜像` → 卡问"例题1 是什么？"答"求…"）；
 *   - 步骤残句（`**余弦定理**` 后面是"把 R 和 R' 表示出来"）；
 *   - 以破折号/连接词开头的续句（"——所以这个镜像电荷应当放在球内"）。
 *
 * 这些卡问答同向或答非所问，是噪声。判据用确定性规则：
 *   1. 术语本身是"例题/题目/练习"这类**容器名** → 不出概念卡（它由例题单元负责）；
 *   2. 定义以"求 / 已知 / 设 / ——/ 所以"等开头 → 是题干或续句，不是定义；
 *   3. 定义太短（<8 字）→ 不足以作为答案（与 course-context 的门槛一致）。
 *
 * `relations` 只从上下文已有事实合成，不做语义推断。
 */
function conceptUnit(concept, options = {}) {
  const name = String(concept.name || '').trim();
  if (!name) return null;
  // 容器名：例题/题目/练习/思考 本身不是知识点，它们的内容由例题单元承载。
  if (/^(?:例题|题目|练习|思考|习题|例)\s*\d*$/.test(name)) return null;
  const definition = String(concept.definitionSummary || '').trim();
  const conditions = String(concept.conditions || '').trim();
  // 定义与条件都空 = 只剩一个名字。这种单元只能出"XX 是什么"，
  // 而答案为空 → cards.js 会丢弃并记 EMPTY_RECALL_CARD。留在这里没有意义。
  if (!definition && !conditions) return null;
  // 题干/续句不是定义：问答会同向或答非所问。
  if (definition && /^(?:求|已知|设|解|试|请|——|--|—|所以|因此|于是|则)/.test(definition)) return null;
  // 残句：以标点或连接词开头（`；如果是…`、`的。这意味着…`、`和…`）。
  // 这类文本在正文里很常见——加粗术语常出现在句子中间，
  // "术语后面的第一句"于是从半个句子的尾巴开始。course-context 已拦过一次，
  // 但 study-units 也可能被直接喂上下文（例如别的调用方），这道门必须自己也有。
  if (definition && /^[；;，,。、）)】」』的和与及或]/.test(definition)) return null;
  if (definition && definition.replace(/\s+/g, '').length < 8) return null;
  // 动作句不是定义：`把 R 和 R' 表示出来`、`令 …`、`代入 …` 是解题步骤，
  // 回答"XX 是什么"会得到一句操作指令。真实笔记里「余弦定理」就落在这里。
  if (definition && /^(?:把|将|令|代入|利用|根据|通过|借助)/.test(definition)) return null;
  const courseId = String(options.courseId || '').trim();
  const sectionPath = Array.isArray(concept.sectionPath) ? concept.sectionPath.slice() : (concept.sectionTitle ? [concept.sectionTitle] : []);
  const conceptId = unitIdFor('concept', concept.conceptId, courseId, sectionPath, name);
  return {
    kind: UNIT_KIND.CONCEPT,
    name,
    definition,
    conditions,
    relations: String(concept.relations || '').trim(),
    derivation: String(concept.derivation || '').trim(),
    courseTitle: String(options.courseTitle || '').trim(),
    sectionPath,
    sectionId: sectionIdFor(concept, courseId, sectionPath),
    conceptId,
    parentConceptName: String(concept.parentConceptName || concept.parentName || '').trim(),
    parentConceptId: String(concept.parentConceptId || '').trim(),
    imagePath: String(concept.imagePath || '').trim(),
    imagePaths: Array.isArray(concept.imagePaths) ? concept.imagePaths.filter(Boolean).slice() : (concept.imagePath ? [concept.imagePath] : []),
    courseId,
    sourceUrl: String(options.sourceUrl || '').trim(),
    firstSeenMs: Number.isInteger(concept.firstSeenMs) ? concept.firstSeenMs : null,
    lastSeenMs: Number.isInteger(concept.lastSeenMs) ? concept.lastSeenMs : null,
    unitId: conceptId,
    atMs: Number.isInteger(concept.firstSeenMs) ? concept.firstSeenMs : null,
  };
}

/**
 * 公式 → 单元。
 *
 * 真机数据（隔离库 P6 的 10 张卡）暴露了三个只有真实笔记才会出现的问题：
 *
 * 1. **"中各项的含义是什么？"没内容可答。** `cards.js` 给公式出的记忆卡问
 *    "各项的含义"，答案只能来自 `symbols`；正文重建拿不到符号说明，
 *    于是卡背只剩公式本身——等于把问题原样还回去。
 * 2. **"写出并说明用在什么场合"同样没内容。** 若 `conditions` 也空，
 *    答案仍只有公式，问答同向，考不出东西。
 * 3. **`\cdots` 截断的公式被收录。** 省略写法不是完整公式。
 *
 * 因此：公式只有**带符号说明或适用条件**之一时才成为可考单元。
 * 宁可不出这张卡，也不要一张"问题有要求、答案只有原式"的卡。
 */
function formulaUnit(formula, options = {}) {
  const expression = String(formula.expression || '').trim();
  if (!expression) return null;
  // 省略式不算完整公式：`\cdots` / `...` 说明这一行本身就是残的。
  if (/\\cdots|\\dots|\.\.\./.test(expression)) return null;
  const symbols = String(formula.symbols || '').trim();
  const conditions = String(formula.conditions || '').trim();
  const derivation = String(formula.derivation || '').trim();
  // 没有可解释内容就不出卡：问答同向的卡不算复习材料。
  if (!symbols && !conditions && !derivation) return null;
  // 公式的"名字"就是表达式本身：它是唯一的稳定标识，
  // 用一句自然语言标题会让同一公式在不同片段被当成两张卡。
  const courseId = String(options.courseId || '').trim();
  const sectionPath = Array.isArray(formula.sectionPath) ? formula.sectionPath.slice() : (formula.sectionTitle ? [formula.sectionTitle] : []);
  const formulaId = unitIdFor('formula', formula.formulaId, courseId, sectionPath, expression);
  return {
    kind: UNIT_KIND.FORMULA,
    name: expression,
    expression,
    conditions,
    derivation,
    symbols,
    answerNote: symbols ? `物理量：${symbols}` : '',
    courseTitle: String(options.courseTitle || '').trim(),
    sectionPath,
    sectionId: sectionIdFor(formula, courseId, sectionPath),
    conceptId: '',
    parentConceptName: String(formula.parentConceptName || formula.parentName || '').trim(),
    parentConceptId: String(formula.parentConceptId || '').trim(),
    imagePath: String(formula.imagePath || '').trim(),
    imagePaths: Array.isArray(formula.imagePaths) ? formula.imagePaths.filter(Boolean).slice() : (formula.imagePath ? [formula.imagePath] : []),
    courseId,
    sourceUrl: String(options.sourceUrl || '').trim(),
    firstSeenMs: Number.isInteger(formula.firstSeenMs) ? formula.firstSeenMs : null,
    lastSeenMs: Number.isInteger(formula.lastSeenMs) ? formula.lastSeenMs : null,
    unitId: formulaId,
    atMs: Number.isInteger(formula.firstSeenMs) ? formula.firstSeenMs : null,
  };
}

/** 例题 → 单元。已完成与未完成的都保留：未完成也应复习"怎么下手"。 */
function exampleUnit(example, options = {}) {
  const question = String(example.questionSummary || '').trim();
  const steps = String(example.currentStep || example.steps || '').trim();
  if (!question || !steps || /^(?:待补充|尚未开始|未讲解|无|暂无)$/i.test(steps)) return null;
  const courseId = String(options.courseId || '').trim();
  const sectionPath = Array.isArray(example.sectionPath) ? example.sectionPath.slice() : (example.sectionTitle ? [example.sectionTitle] : []);
  const exampleId = unitIdFor('example', example.exampleId, courseId, sectionPath, question);
  return {
    kind: UNIT_KIND.EXAMPLE,
    name: question.slice(0, 60),
    question,
    steps,
    status: example.status === 'completed' ? 'completed' : 'open',
    answerNote: example.status === 'completed' ? '' : '课堂记录尚未覆盖完整推导；以上只表示已记录的步骤，不代表完整解答。',
    courseTitle: String(options.courseTitle || '').trim(),
    sectionPath,
    sectionId: sectionIdFor(example, courseId, sectionPath),
    conceptId: '',
    parentConceptName: String(example.parentConceptName || example.parentName || '').trim(),
    parentConceptId: String(example.parentConceptId || '').trim(),
    imagePath: String(example.imagePath || '').trim(),
    imagePaths: Array.isArray(example.imagePaths) ? example.imagePaths.filter(Boolean).slice() : (example.imagePath ? [example.imagePath] : []),
    courseId,
    sourceUrl: String(options.sourceUrl || '').trim(),
    firstSeenMs: Number.isInteger(example.firstSeenMs) ? example.firstSeenMs : null,
    lastSeenMs: Number.isInteger(example.lastSeenMs) ? example.lastSeenMs : null,
    unitId: exampleId,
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
  const seenAnswers = new Map();
  const units = [];

  const push = (unit, kindKey) => {
    if (!unit) return;
    /*
     * 拿不出答案的单元不出卡。
     *
     * 真机实测（`课程/E1 首次播放.md`，7257 字符）：25 个加粗术语里有 17 个
     * 在重建阶段既无定义也无条件——它们只是正文里被强调的词
     * （`极性相反`、`总的电荷量`、`对静电场、时变场均成立…`）。
     *
     * 重建层有意保留它们（"忠实记录笔记里出现过哪些术语"，见
     * `test/context-rebuild.test.cjs`），所以过滤必须放在卡片层：
     * 概念没有任何答案内容时直接跳过，而不是生成
     * "XX 的定义与物理意义是什么？"→ 空白的卡。
     *
     * 这正是用户说的"没有答案、没有实际考查价值的卡片"。
     * 例题与公式不适用这条：例题有题干本身就是可考的，公式有表达式本身就是答案。
     */
    if (kindKey === CONCEPT_KIND) {
      const hasAnswer = Boolean(
        String(unit.definition || '').trim()
        || String(unit.conditions || '').trim()
        || String(unit.answerNote || '').trim(),
      );
      if (!hasAnswer) return;
    }
    // 同一知识点跨片段只保留一次。例题的展示名为了 UI 会截到 60 字，
    // 不能拿这个短名去重：两道题共享长前缀时会被误合并、静默丢题。
    // 例题使用完整题干；概念/公式仍按其完整名称（公式表达式）归一化。
    const chapter = Array.isArray(unit.sectionPath) ? unit.sectionPath.join('/') : '';
    const identityText = kindKey === EXAMPLE_KIND ? unit.question : unit.name;
    const key = `${kindKey}:${chapter}:${keyOf(identityText)}`;
    if (seen.has(key)) return;
    seen.add(key);

    /*
     * 同名 + 同答案 + **同章节** → 同一节课讲了两次，只留一张。
     *
     * 真机实测（`课程/E1 首次播放.md`）：
     *   「电偶极子」在 `2.3 标量电位和电偶极子` 与 `电偶极子与远场（偶极）近似`
     *   两节各出一次，定义是同一句话的两种转录。
     *
     * 为什么必须要求同章节：同名跨章节常常是真两处独立教学。
     * `电势` 在「静电场」与「电介质」各讲一次是两节课，
     * 既有契约要求两条都保留（见 `test/study-units.test.cjs`
     * "重复概念按章节语境区分"）。合并它们会丢掉后一节的内容。
     *
     * 章节比较用去重键：转录会把同一节写成
     * `2.3 标量电位和电偶极子` 与 `2.3 标量电位和电偶极子：…` 两个变体。
     */
    if (kindKey !== EXAMPLE_KIND) {
      const answerText = normalizeAnswerText(unit);
      if (answerText) {
        const scopeKey = `${keyOf(unit.name)}\u0000${chapterDedupeKey(unit.sectionPath)}`;
        const prior = seenAnswers.get(scopeKey) || [];
        if (prior.some((existing) => sameAnswer(existing, answerText))) return;
        prior.push(answerText);
        seenAnswers.set(scopeKey, prior);
      }
    }

    units.push(unit);
  };

  const metadata = {
    courseTitle: String(options.courseTitle || '').trim(),
    courseId: String(options.courseId || '').trim(),
    sourceUrl: String(options.sourceUrl || '').trim(),
  };
  for (const concept of Array.isArray(context.concepts) ? context.concepts : []) push(conceptUnit(concept, metadata), CONCEPT_KIND);
  for (const formula of Array.isArray(context.formulas) ? context.formulas : []) push(formulaUnit(formula, metadata), FORMULA_KIND);
  for (const example of Array.isArray(context.examples) ? context.examples : []) push(exampleUnit(example, metadata), EXAMPLE_KIND);

  // Older saved contexts may not yet carry parentConceptId. Resolve only an unambiguous
  // explicit parentConceptName; same-name concepts in multiple chapters remain unlinked.
  for (const unit of units) {
    if (!unit.parentConceptId) {
      unit.parentConceptId = keyOf(unit.name) === keyOf(unit.parentConceptName)
        ? ''
        : uniqueParentConceptId(unit.parentConceptName, context.concepts, unit.conceptId);
    }
  }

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
