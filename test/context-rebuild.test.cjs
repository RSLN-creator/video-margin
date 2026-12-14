'use strict';

/**
 * Rebuild the course index from note Markdown using course-context.rebuildFromMarkdown.
 *
 * Why this matters: the function has two consumers with different requirements.
 *
 * 1. PipelineCoordinator.generateAndCommit rebuilds the index from the persisted note before each segment
 *    to tell the model where the course has progressed. It needs only a term list and section titles.
 * 2. Review cards (issue #16) need the actual content: definitions, conditions, and formula expressions.
 *
 * The original defect was that the first implementation served only the first consumer: it collected bold terms as concepts
 * while definitionSummary remained empty. This did not affect the model context but made review cards unusable:
 * concept cards contained only a name and had an empty answer, so downstream validation discarded them,
 * leaving users with zero cards even though the note visibly contained definitions.
 *
 * These tests assert what can be recovered from real note structures, including cases where the correct result is empty.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { rebuildFromMarkdown, emptyContext, buildContextView } = require('../domain/course-context');
const { toStudyUnits } = require('../note/study-units');
const cards = require('../note/cards');

/** A representative course note containing headings, bold definitions, conditions, and standalone formula blocks. */
const NOTE = [
  '---',
  'video: "BV1xx411c7mD?p=3"',
  '---',
  '## 随堂笔记',
  '### 电通量',
  '**电通量**是电场强度在某个面上的面积分。适用条件：需明确面法向方向。',
  '### 高斯定理',
  '**高斯定理**：闭合面电通量等于面内净电荷除以真空介电常数。',
  '$$',
  '\\oint_S \\vec{E}\\cdot d\\vec{S} = \\dfrac{q}{\\varepsilon_0}',
  '$$',
  '',
].join('\n');

test('重建会带上术语的定义句，而不只是术语名', () => {
  const context = rebuildFromMarkdown(NOTE);
  const flux = context.concepts.find((c) => c.name === '电通量');
  assert.ok(flux, '必须提取到「电通量」');
  assert.match(flux.definitionSummary, /面积分/, `定义句必须带出来，实得 ${JSON.stringify(flux.definitionSummary)}`);
});

test('重建会带出适用条件（复习时要背的就是它）', () => {
  const context = rebuildFromMarkdown(NOTE);
  const flux = context.concepts.find((c) => c.name === '电通量');
  assert.match(flux.conditions, /面法向方向/, `条件必须带出来，实得 ${JSON.stringify(flux.conditions)}`);
  // Strip the presentation prefix from conditions; it is formatting, not part of the knowledge itself.
  assert.equal(/适用条件/.test(flux.conditions), false, '条件文本不该带前缀');
});

test('条件从定义句里被剥离，不混进定义', () => {
  const context = rebuildFromMarkdown(NOTE);
  const flux = context.concepts.find((c) => c.name === '电通量');
  assert.equal(/适用条件/.test(flux.definitionSummary), false,
    `定义里不该残留条件片段，实得 ${JSON.stringify(flux.definitionSummary)}`);
});

test('独立公式块被提取成公式条目', () => {
  const context = rebuildFromMarkdown(NOTE);
  assert.ok(context.formulas.length >= 1, `必须提取到公式，实得 ${context.formulas.length}`);
  assert.match(context.formulas[0].expression, /oint|varepsilon/, '公式内容必须完整保留');
});

test('没有显式符号说明、适用条件或推导的裸公式不被猜测成可考卡片', () => {
  const units = toStudyUnits(rebuildFromMarkdown(NOTE));
  assert.equal(units.filter((unit) => unit.kind === 'formula').length, 0,
    '正文只写一个裸公式时，不能臆造符号说明或适用条件');
});

test('章节标题仍然被记录（模型的上下文视图依赖它）', () => {
  const context = rebuildFromMarkdown(NOTE);
  assert.equal(context.currentSectionTitle, '高斯定理', '最后一个章节标题应被记录');
});

test('生成上下文包含已写概念定义、公式条件和符号，而不只有名称', () => {
  const context = emptyContext();
  context.currentSectionTitle = '电流镜';
  context.concepts.push({
    conceptId: 'concept-1',
    name: '镜像电流源',
    definitionSummary: '通过匹配三极管把参考支路电流复制到输出支路。',
    conditions: '两管参数匹配且工作在相同放大区。',
  });
  context.formulas.push({
    formulaId: 'formula-1',
    expression: 'I_O = β/(β+2) I_REF',
    conditions: '两管匹配，基极电流相等。',
    symbols: 'β 为三极管共射电流放大系数。',
  });

  const view = buildContextView(context);
  assert.match(view, /镜像电流源：通过匹配三极管把参考支路电流复制到输出支路/);
  assert.match(view, /两管参数匹配且工作在相同放大区/);
  assert.match(view, /I_O = β\/\(β\+2\) I_REF/);
  assert.match(view, /β 为三极管共射电流放大系数/);
});

test('上下文列出所有已有例题步骤，不把已完成条目误称为未完成', () => {
  const context = emptyContext();
  context.examples.push({
    exampleId: 'example-1',
    questionSummary: '已知 I_REF，求两管电流关系。',
    currentStep: '已列出参考节点 KCL：I_REF = I_C1 + 2I_B。',
    status: 'completed',
  });

  const view = buildContextView(context);
  assert.match(view, /已记录例题/);
  assert.match(view, /已知 I_REF，求两管电流关系/);
  assert.match(view, /已有步骤：已列出参考节点 KCL/);
  assert.doesNotMatch(view, /未完成例题/);
});

test('「随堂笔记」本身不算章节（它是固定的容器标题）', () => {
  const context = rebuildFromMarkdown('## 随堂笔记\n\n正文');
  assert.equal(context.currentSectionTitle, null, '容器标题不该被当成知识点章节');
});

test('没有定义句的术语：留空而不是编造', () => {
  const context = rebuildFromMarkdown('**孤立术语**\n\n下一段完全无关的内容。');
  const concept = context.concepts.find((c) => c.name === '孤立术语');
  assert.ok(concept);
  assert.equal(concept.definitionSummary, '', '没有定义就留空，不能把无关段落硬当定义');
});

test('空正文返回空上下文，不抛错', () => {
  for (const input of ['', null, undefined, '   ']) {
    const context = rebuildFromMarkdown(input);
    assert.deepEqual(context.concepts, [], `输入 ${JSON.stringify(input)} 不该产生概念`);
    assert.deepEqual(context.formulas, []);
  }
});

test('重建结果能被 toStudyUnits 转出可渲染的单元', () => {
  // This verifies that both consumers receive usable data: note body -> course index -> study units.
  const { toStudyUnits } = require('../note/study-units');
  const units = toStudyUnits(rebuildFromMarkdown(NOTE));
  assert.ok(units.length >= 2, `应至少转出概念与公式，实得 ${units.length}`);
  for (const unit of units) {
    assert.ok(unit.name, '单元必须有名字，否则无法去重');
  }
});

test('重复出现的同一术语只收一次（多次讲到不等于多个知识点）', () => {
  const context = rebuildFromMarkdown([
    '**电通量**是面积分。',
    '',
    '**电通量**这个概念后面又提了一次。',
  ].join('\n'));
  const occurrences = context.concepts.filter((c) => c.name === '电通量');
  assert.equal(occurrences.length, 1, `同一术语必须只收一次，实得 ${occurrences.length}`);
});

test('重建出的上下文仍满足 validateContext 的结构约束', () => {
  const { validateContext } = require('../domain/course-context');
  const context = rebuildFromMarkdown(NOTE);
  assert.doesNotThrow(() => validateContext(context), '重建结果必须是合法上下文');
});

/* ------------------------------------------------------------------ */
/* Five classes of spurious concepts found in real notes                    */
/* ------------------------------------------------------------------ */

/**
 * These cases use existing course notes from the vault's Video Notes folder,
 * exercised through the production pipeline; they are not fabricated edge cases.
 *
 * Each flawed extraction would create an unusable review card when the user invokes Generate Review Cards,
 * such as asking what a timestamp or a generic course topic means. This is worse than producing no card
 * because the plugin appears to have worked normally.
 */
const REAL_NOTE = [
  '## 随堂笔记',
  '',
  '- **11:11** [跳转](https://example.com?t=671) · <!-- vm -->',
  '',
  '  ### 电介质中的高斯定理与电位移矢量',
  '',
  '  #### 1. 物理背景与电荷分类',
  '  在电介质中，电场由**自由电荷**和**极化电荷**共同产生。',
  '  - **自由电荷**：由外部电荷或导体上的电荷产生。',
  '  - **极化电荷**：由于电介质极化产生的束缚电荷。',
  '',
  '  #### 2. 电位移矢量的引入',
  '  定义一个新的辅助物理量——**电位移矢量 $\\vec{D}$**：',
  '  $$',
  '  \\vec{D} = \\varepsilon_0 \\vec{E} + \\vec{P}',
  '  $$',
  '',
  '  #### 4. 核心结论',
  '  **有介质时的高斯定理**：引入 $\\vec{D}$ 后，高斯定理变为 $\\nabla \\cdot \\vec{D} = \\rho_f$。',
  '',
  '  **适用条件**：对各向同性线性介质成立。',
  '',
  '## 一、 课程基本信息',
  '*   **课程主题**：第三章 恒定电流',
  '*   **适用场景**：期末考前突击复习',
  '',
].join('\n');

test('时间戳不被当成概念（真实笔记里的 `**11:11**`）', () => {
  const context = rebuildFromMarkdown(REAL_NOTE);
  const stamps = context.concepts.filter((c) => /^\d{1,3}(:\d{1,2}){1,2}$/.test(c.name));
  assert.deepEqual(stamps.map((c) => c.name), [],
    '时间戳是插件自己写的条目头，收成概念会产出「11:11 是什么？」这种卡');
});

test('结构词不被当成概念（结论 / 适用条件 / 核心知识点）', () => {
  const context = rebuildFromMarkdown(REAL_NOTE);
  for (const word of ['结论', '适用条件', '核心知识点', '定义式', '要点']) {
    assert.equal(context.concepts.some((c) => c.name === word), false,
      `「${word}」是段落小标题，不是知识点`);
  }
});

test('元信息不被当成概念（课程主题 / 适用场景）', () => {
  const context = rebuildFromMarkdown(REAL_NOTE);
  for (const word of ['课程主题', '适用场景']) {
    assert.equal(context.concepts.some((c) => c.name === word), false,
      `「${word}」描述的是笔记本身，不是知识`);
  }
});

test('并列解释里两个词各拿到自己的定义，不张冠李戴', () => {
  const context = rebuildFromMarkdown(REAL_NOTE);
  const free = context.concepts.find((c) => c.name === '自由电荷');
  const bound = context.concepts.find((c) => c.name === '极化电荷');
  assert.ok(free && bound, '两个概念都应被提取');

  // In a phrase listing free charge and polarization charge together, the text after free charge is a parallel item,
  // not its definition. Leave the definition empty rather than treating the shared verb phrase as a definition.
  assert.equal(/共同产生/.test(free.definitionSummary), false,
    `自由电荷的定义不该是并列项残句，实得 ${JSON.stringify(free.definitionSummary)}`);
  // The following labeled sentence is the actual definition of polarization charge.
  assert.match(bound.definitionSummary, /束缚电荷/,
    `极化电荷应拿到自己的定义，实得 ${JSON.stringify(bound.definitionSummary)}`);
});

test('定义里的公式必须保留，不能被遮罩吞掉', () => {
  const context = rebuildFromMarkdown(REAL_NOTE);
  const gauss = context.concepts.find((c) => c.name === '有介质时的高斯定理');
  assert.ok(gauss, '应提取到「有介质时的高斯定理」');
  // Replacing a formula span with spaces once produced a sentence equivalent to "after introducing, Gauss's law becomes"; the formula itself is essential to the definition.
  assert.match(gauss.definitionSummary, /\$|\\vec|\\nabla/, `定义里的公式被吞掉了：${JSON.stringify(gauss.definitionSummary)}`);
});

test('术语名里的公式与多余空白被清理（`电位移矢量 $\\vec{D}$`）', () => {
  const context = rebuildFromMarkdown(REAL_NOTE);
  const d = context.concepts.find((c) => c.name.startsWith('电位移矢量'));
  assert.ok(d, '应提取到「电位移矢量」');
  assert.equal(/\s{2,}/.test(d.name), false, `术语名不该有长串空格：${JSON.stringify(d.name)}`);
});

test('同一概念以「含公式」与「不含公式」两种形态出现时只收一个', () => {
  const context = rebuildFromMarkdown([
    '**电位移矢量 $\\vec{D}$**：辅助物理量。',
    '',
    '**电位移矢量** 的源仅为自由电荷。',
  ].join('\n'));
  const hits = context.concepts.filter((c) => c.name.startsWith('电位移矢量'));
  assert.equal(hits.length, 1, `同一概念应收成一个，实得 ${JSON.stringify(hits.map((c) => c.name))}`);
});

test('太短的残句不作为定义（真实笔记里的「共同产生」）', () => {
  const context = rebuildFromMarkdown('**某术语**共同产生');
  const concept = context.concepts.find((c) => c.name === '某术语');
  assert.ok(concept);
  assert.equal(concept.definitionSummary, '', '少于 8 字的残句不足以作为定义');
});


test('从缩进 Markdown 章节恢复章节路径和视频时间戳', () => {
  const context = rebuildFromMarkdown(REAL_NOTE);
  const free = context.concepts.find((item) => item.name === '自由电荷');
  const bound = context.concepts.find((item) => item.name === '极化电荷');
  assert.deepEqual(free.sectionPath, ['电介质中的高斯定理与电位移矢量', '1. 物理背景与电荷分类']);
  assert.equal(free.firstSeenMs, 671000);
  assert.equal(bound.firstSeenMs, 671000);
});

test('从例题小节恢复题干、解题步骤、章节路径、原图和时间戳', () => {
  const note = [
    '## 随堂笔记',
    '',
    '- **11:11** [跳转](https://www.bilibili.com/video/BV1xx411c7mD?t=671) · <!-- vm -->',
    '  ### 静电场',
    '  #### 例题 1',
    '  题目：求点电荷在距离 r 处的电场强度。',
    '',
    '  解题步骤：',
    '  1. 利用球对称性选择以点电荷为球心的球面。',
    '  2. 使用高斯定理计算电通量并求得场强。',
    '  ![[Video Notes/_assets/BV1xx/question.png]]',
    '  #### 后续知识',
    '  **电通量**是电场强度在某个面上的面积分。',
  ].join('\n');
  const context = rebuildFromMarkdown(note);
  assert.equal(context.examples.length, 1);
  const example = context.examples[0];
  assert.match(example.questionSummary, /点电荷.*电场强度/);
  assert.match(example.currentStep, /球对称性/);
  assert.match(example.currentStep, /高斯定理/);
  assert.deepEqual(example.sectionPath, ['静电场']);
  assert.equal(example.firstSeenMs, 671000);
  assert.deepEqual(example.imagePaths, ['Video Notes/_assets/BV1xx/question.png']);
});

test('contextDelta 用证据时间映射和视觉资产关联知识单元', () => {
  const { applyDelta, emptyContext } = require('../domain/course-context');
  const context = emptyContext();
  const result = applyDelta(context, {
    concepts: [{
      name: '极化强度',
      definitionSummary: '单位体积内电偶极矩的矢量和',
      parentConceptName: '电介质',
      evidenceRefs: ['subtitle-1', 'frame-1'],
    }],
  }, {
    segmentId: 'segment-1',
    sectionPath: ['静电场', '电介质'],
    allowedEvidenceRefs: new Set(['subtitle-1', 'frame-1']),
    evidenceAtMs: { 'subtitle-1': 682000, 'frame-1': 671000 },
    visualAssets: [{
      path: 'Video Notes/_assets/BV1xx/polarization.png',
      sourceEvidenceRefs: ['frame-1'],
      relatedTopic: '极化强度',
    }],
  });
  assert.equal(result.ids.concepts.length, 1);
  const concept = context.concepts[0];
  assert.deepEqual(concept.sectionPath, ['静电场', '电介质']);
  assert.equal(concept.parentConceptName, '', '不存在的上位概念不得凭空写入');
  assert.equal(concept.firstSeenMs, 671000, '取最早的可信证据时间');
  assert.deepEqual(concept.imagePaths, ['Video Notes/_assets/BV1xx/polarization.png']);
});

test('同名概念在不同章节分别保留，同章节重复出现合并证据', () => {
  const { applyDelta, emptyContext } = require('../domain/course-context');
  const context = emptyContext();
  const apply = (sectionPath, evidenceRef, atMs) => applyDelta(context, {
    concepts: [{ name: '电势', definitionSummary: '某点单位正电荷的电势能', evidenceRefs: [evidenceRef] }],
  }, {
    segmentId: evidenceRef,
    sectionPath,
    atMs,
    allowedEvidenceRefs: new Set([evidenceRef]),
  });
  apply(['静电场'], 'e1', 1000);
  apply(['电介质'], 'e2', 2000);
  apply(['静电场'], 'e3', 3000);
  assert.equal(context.concepts.length, 2);
  const electrostatic = context.concepts.find((item) => item.sectionPath[0] === '静电场');
  assert.deepEqual(electrostatic.evidenceRefs, ['e1', 'e3']);
  assert.equal(electrostatic.firstSeenMs, 1000);
  assert.equal(electrostatic.lastSeenMs, 3000);
});


test('Markdown formulas restore only explicit symbols and conditions and become a matched Q/A card', () => {
  const markdown = [
    '## 随堂笔记',
    '### 高斯定理',
    '',
    '$$',
    '\\oint_S \\vec{E} \\cdot d\\vec{S} = \\dfrac{q_{in}}{\\varepsilon_0}',
    '$$',
    '',
    '符号说明：E 表示电场强度，dS 表示有向面积元，q_in 表示闭合面内净电荷。',
    '适用条件：静电场中，对闭合曲面积分。',
  ].join('\n');
  const context = rebuildFromMarkdown(markdown);
  assert.equal(context.formulas.length, 1);
  assert.match(context.formulas[0].symbols, /E 表示电场强度/);
  assert.match(context.formulas[0].conditions, /闭合曲面积分/);

  const units = toStudyUnits(context, { courseTitle: '电磁场', courseId: 'course-em' });
  const formula = units.find((unit) => unit.kind === 'formula');
  assert.ok(formula, '明确记录了符号或条件的公式必须进入复习单元');

  const built = cards.renderCards([formula], { deck: '电磁场', courseTitle: '电磁场' });
  const recall = built.cards.find((card) => card.kind === 'recall');
  assert.ok(recall, '应生成公式记忆卡');
  assert.match(recall.front, /各项的含义.*什么条件下成立/);
  assert.match(recall.back, /E 表示电场强度/);
  assert.match(recall.back, /适用条件：静电场中/);
});

test('formula cards that ask for applicability must include those conditions in the answer', () => {
  const unit = {
    kind: 'formula',
    name: 'F = ma',
    expression: 'F = ma',
    symbols: '',
    answerNote: '',
    conditions: '惯性参考系中，质量保持不变。',
    derivation: '',
  };
  const built = cards.renderCards([unit], { deck: '力学' });
  const recall = built.cards.find((card) => card.kind === 'recall');
  assert.match(recall.front, /什么条件下成立/);
  assert.match(recall.back, /适用条件：惯性参考系中/);
  assert.doesNotMatch(recall.back, /惯性参考系中.*\?/, '条件应在答案，而不能只出现在问题面');
});

test('the same formula in different Markdown chapters remains a separate unit per chapter', () => {
  const markdown = [
    '## 随堂笔记',
    '### 静电场',
    '',
    '$$',
    '\\oint_S \\vec{E} \\cdot d\\vec{S} = \\dfrac{q}{\\varepsilon_0}',
    '$$',
    '',
    '适用条件：对静电场闭合曲面积分。',
    '',
    '### 电介质',
    '',
    '$$',
    '\\oint_S \\vec{E} \\cdot d\\vec{S} = \\dfrac{q}{\\varepsilon_0}',
    '$$',
    '',
    '适用条件：在介质边界讨论时，需明确包围的自由电荷与极化电荷。',
  ].join('\n');
  const context = rebuildFromMarkdown(markdown);
  assert.equal(context.formulas.length, 2, '相同表达式在不同章节应保留两个学习上下文');
  assert.deepEqual(context.formulas.map((formula) => formula.sectionPath), [
    ['静电场'],
    ['电介质'],
  ]);
  const units = toStudyUnits(context, { courseTitle: '电磁场', courseId: 'course-em' })
    .filter((unit) => unit.kind === 'formula');
  assert.equal(units.length, 2);
  assert.notEqual(units[0].unitId, units[1].unitId);
});


test('Markdown-rebuilt concept, formula and example IDs stay stable when earlier notes are inserted', () => {
  const base = [
    '# 电磁场',
    '## 静电场',
    '**电场强度**：描述电荷在电场中受到的单位正试探电荷作用力。',
    '',
    '$$',
    'F = qE',
    '$$',
    '',
    '符号说明：F 表示电场力，q 表示试探电荷量，E 表示电场强度。',
    '适用条件：静电场中，试探电荷足够小且不扰动原电场。',
    '',
    '### 例题 1',
    '',
    '题目：已知试探电荷 q = 2 C，场强 E = 3 N/C，求电场力大小。',
    '',
    '解题步骤：代入 F = qE，得到 F = 2 × 3 = 6 N。',
  ].join('\n');
  const extended = [
    '# 电磁场',
    '## 预备知识',
    '**电荷量**：电荷量表示物体带电的多少，是电学计算中的基本物理量。',
    '',
    base.slice(base.indexOf('## 静电场')),
  ].join('\n');

  const first = rebuildFromMarkdown(base, { courseId: 'course-electromagnetism' });
  const afterInsertion = rebuildFromMarkdown(extended, { courseId: 'course-electromagnetism' });
  const anotherCourse = rebuildFromMarkdown(base, { courseId: 'course-optics' });

  const findConcept = (context) => context.concepts.find((item) => item.name === '电场强度');
  const findFormula = (context) => context.formulas.find((item) => item.expression === 'F = qE');
  const findExample = (context) => context.examples.find((item) => /已知试探电荷/.test(item.questionSummary));

  for (const find of [findConcept, findFormula, findExample]) {
    assert.ok(find(first), 'base note should include the expected entity');
    assert.ok(find(afterInsertion), 'extended note should retain the expected entity');
    assert.equal(find(first).conceptId || find(first).formulaId || find(first).exampleId,
      find(afterInsertion).conceptId || find(afterInsertion).formulaId || find(afterInsertion).exampleId,
      'adding an earlier section must not renumber an existing entity');
  }

  assert.notEqual(findConcept(first).conceptId, findConcept(anotherCourse).conceptId,
    'the same concept in different courses must not collide');
  assert.notEqual(findFormula(first).formulaId, findFormula(anotherCourse).formulaId,
    'the same formula in different courses must not collide');
  assert.notEqual(findExample(first).exampleId, findExample(anotherCourse).exampleId,
    'the same example in different courses must not collide');
});

test('Markdown-rebuilt IDs distinguish same-name concepts in different chapters', () => {
  const markdown = [
    '# 电磁场',
    '## 静电场',
    '**电势**：描述单位正电荷在电场中某点具有的电势能。',
    '',
    '## 电介质',
    '**电势**：在介质中仍表示单位正电荷对应的电势能。',
  ].join('\n');
  const context = rebuildFromMarkdown(markdown, { courseId: 'course-em' });
  const potentials = context.concepts.filter((item) => item.name === '电势');
  assert.equal(potentials.length, 2);
  assert.notEqual(potentials[0].conceptId, potentials[1].conceptId);
});

/* ------------------------------------------------------------------ */
/* Board images and worked examples: support both formats found in real notes (#38 / #17) */
/* ------------------------------------------------------------------ */

/*
 * Both cases previously failed on real notes while unit tests stayed green because tests covered only
 * ideal layouts where an image shares a paragraph with its definition and every example has its own heading.
 * In real notes, images are usually standalone paragraphs and examples often appear inline within prose.
 */

test('板书图片：wiki 嵌入与 Markdown 标准语法都要关联到概念', () => {
  const build = (imageLine) => rebuildFromMarkdown([
    '## 随堂笔记',
    '### 静电场',
    '**电场强度**：单位正电荷所受的力。',
    '',
    imageLine,
  ].join('\n'), { courseId: 'course-em' });

  assert.deepEqual(build('![[board-01.png]]').concepts[0].imagePaths, ['board-01.png'],
    '图片单独成段时也必须关联到上面的定义');
  assert.deepEqual(build('![[board-01.PNG]]').concepts[0].imagePaths, ['board-01.PNG'],
    '扩展名大小写不敏感：真机笔记两种都出现过');
  assert.deepEqual(build('![](assets/board-01.png)').concepts[0].imagePaths, ['assets/board-01.png'],
    '标准 Markdown 图片语法是最常见写法，不能只认 wiki 嵌入');
  assert.deepEqual(build('![板书](assets/b.png)').concepts[0].imagePaths, ['assets/b.png'],
    '带 alt 文本的图片同样要认');
});

test('板书图片：越界引用与跨节图片不得关联', () => {
  const build = (imageLine, extra = []) => rebuildFromMarkdown([
    '## 随堂笔记',
    '### 静电场',
    '**电场强度**：单位正电荷所受的力。',
    '',
    imageLine,
    ...extra,
  ].join('\n'), { courseId: 'course-em' });

  assert.deepEqual(build('![](../outside.png)').concepts[0].imagePaths, [],
    '父目录是越界引用，卡片不能把库外文件写进 Markdown');
  assert.deepEqual(build('![](/abs/x.png)').concepts[0].imagePaths, [],
    '绝对路径同样越界');
  assert.deepEqual(
    build('', ['### 下一节', '![[other.png]]']).concepts[0].imagePaths,
    [],
    '下一个标题之后的图片属于别的小节，不能错配到本节概念',
  );
});

test('例题：行内「例题：…」与独立标题两种写法都要重建', () => {
  const inline = rebuildFromMarkdown([
    '## 随堂笔记',
    '### 静电场',
    '例题：已知点电荷 q=2C，求距其 2m 处的电场强度。',
    '解：E=kq/r²=9e9*2/4=4.5e9 N/C。',
  ].join('\n'), { courseId: 'course-em' });
  assert.equal(inline.examples.length, 1, '行内例题是生成器的主要写法，必须识别');
  assert.match(inline.examples[0].questionSummary, /求距其 2m 处的电场强度/);
  assert.match(String(inline.examples[0].currentStep), /E=kq\/r²/, '课堂记录的解题步骤必须保留（字段是 currentStep）');
  assert.deepEqual(inline.examples[0].sectionPath, ['静电场']);

  const headed = rebuildFromMarkdown([
    '## 随堂笔记',
    '### 静电场',
    '#### 例题1',
    '已知 q=2C，求 2m 处 E。',
    '解：E=kq/r²。',
  ].join('\n'), { courseId: 'course-em' });
  assert.equal(headed.examples.length, 1, '独立标题写法不能被行内规则顶掉');
  assert.match(String(headed.examples[0].currentStep), /E=kq\/r²/);
});

test('例题：多道题各自成条，"例如"这类行文词不算例题', () => {
  const two = rebuildFromMarkdown([
    '## 随堂笔记',
    '### 静电场',
    '例题：求 E1，已知 q=2C。',
    '解：E1=kq/r²。',
    '',
    '例题：求 E2，已知 q=3C。',
    '解：E2=kq/r²。',
  ].join('\n'), { courseId: 'course-em' });
  assert.equal(two.examples.length, 2, '两道例题不能并成一条');
  assert.match(two.examples[0].questionSummary, /E1/);
  assert.match(two.examples[1].questionSummary, /E2/);

  const prose = rebuildFromMarkdown([
    '## 随堂笔记',
    '### 静电场',
    '例如我们可以取无穷远为零势点。',
    '这句话是讲解，不是题目。',
  ].join('\n'), { courseId: 'course-em' });
  assert.equal(prose.examples.length, 0, '"例如"是讲解用词，误判会让卡片里全是假例题');
});


/* ------------------------------------------------------------------ */
/* Knowledge hierarchy: child concepts must belong to a parent concept (#38) */
/* ------------------------------------------------------------------ */

/*
 * The requested hierarchy is course -> chapter -> knowledge module -> knowledge point.
 * The rebuild path previously hard-coded parentConceptId as empty; resolveParentConceptIds
 * was called only by the incremental path, never by rebuild. As a result, cards had only two levels
 * and child concepts were disconnected from their parent, leaving them as isolated cards.
 *
 * Parent inference must be conservative: accept only when one concept name is a prefix of another and is followed immediately by a delimiter.
 * Assigning the wrong parent places a card under an incorrect path and is worse than leaving it unparented.
 */
test('子概念按名称前缀挂到父概念下，并带出三级层级', () => {
  const context = rebuildFromMarkdown([
    '## 随堂笔记',
    '### 静电场',
    '**电感**：描述线圈储存磁场能量的能力。',
    '',
    '**电感的自感系数**：由线圈几何形状与介质决定，符号 L。',
  ].join('\n'), { courseId: 'course-em' });

  const parent = context.concepts.find((item) => item.name === '电感');
  const child = context.concepts.find((item) => item.name === '电感的自感系数');
  assert.ok(parent && child);
  assert.equal(child.parentConceptName, '电感');
  assert.equal(child.parentConceptId, parent.conceptId,
    '子概念必须指向真实存在的父概念 ID，否则层级只是字符串');
  assert.equal(parent.parentConceptId, '', '父概念自己不该有父');
});

test('同前缀但不是子概念时不猜父子关系', () => {
  const build = (lines) => rebuildFromMarkdown(
    ['## 随堂笔记', '### 静电场', ...lines].join('\n'), { courseId: 'course-em' },
  );

  // "Electric-field coupling coefficient" shares a prefix with "electric field" but has no delimiter, so it is a separate concept.
  const a = build(['**电场**：单位正电荷所受的力。', '', '**电场耦合系数**：独立的耦合量。']);
  assert.equal(a.concepts.find((x) => x.name === '电场耦合系数').parentConceptId, '',
    '无分隔符的同前缀词不能被当成子概念');

  // The same applies to permittivity: it is not a child concept of capacitance.
  const b = build(['**电容**：导体储存电荷的能力。', '', '**电容率**：介质属性。']);
  assert.equal(b.concepts.find((x) => x.name === '电容率').parentConceptId, '');

  // Accept the parent relationship only when a delimiter is present.
  const c = build(['**磁场**：磁力作用的区域。', '', '**磁场与电流**：右手螺旋关系。']);
  assert.equal(c.concepts.find((x) => x.name === '磁场与电流').parentConceptId,
    c.concepts.find((x) => x.name === '磁场').conceptId);
});

/* ------------------------------------------------------------------ */
/* Definition extraction: skip lead-ins, retain substantive content, and reject problem statements and classroom narration (#38) */
/* ------------------------------------------------------------------ */

/*
 * Each case below comes from a real course note tested in the isolated course vault.
 * Before the fix, the answer on the core Gauss's law card was
 *   "one of the important components of Maxwell's equations"
 * This stated only which larger system it belongs to and did not explain what the law is.
 */
test('第一句是引导句时，取后续实质定义而不是引导句', () => {
  const context = rebuildFromMarkdown([
    '**高斯定律**是麦克斯韦方程组中非常重要的组成部分之一。',
    '它说明的事情是：已知一个面上所有点的电场强度，把这些电场强度做积分加起来，',
    '得到的就是这个面所包含的那部分空间的总的电荷量。',
  ].join(''), { courseId: 'c' });
  const concept = context.concepts.find((c) => c.name === '高斯定律');
  assert.ok(concept);
  assert.match(concept.definitionSummary, /积分|电荷量/,
    '引导句之后的实质内容才是定义');
  assert.equal(/非常重要的组成部分之一$/.test(concept.definitionSummary), false,
    '不能把纯引导句当答案');
});

test('题干式的"已知…求…"不是定义，不能当答案', () => {
  const context = rebuildFromMarkdown('**余弦定理**已知 a=3,b=4，求 c。', { courseId: 'c' });
  const concept = context.concepts.find((c) => c.name === '余弦定理');
  assert.ok(concept);
  assert.equal(concept.definitionSummary, '',
    '求解任务的开头不是定义；没有定义就留空，别把题干当答案');
});

test('课堂叙述（"在讲…之前，老师先提出…"）不是定义', () => {
  const context = rebuildFromMarkdown(
    '**标量电位和电偶极子**在讲这两个概念之前，老师先提出静电场的保守性，于是直接给结论。',
    { courseId: 'c' },
  );
  const concept = context.concepts.find((c) => c.name === '标量电位和电偶极子');
  assert.ok(concept);
  assert.equal(concept.definitionSummary, '',
    '描述"老师怎么讲"的句子不是知识本身，不能当定义');
});

test('定义句尾的教学提示被裁掉，答案保持干净', () => {
  const context = rebuildFromMarkdown(
    '**电场强度**是单位正电荷所受的力——老师强调，这里要记住方向。',
    { courseId: 'c' },
  );
  const concept = context.concepts.find((c) => c.name === '电场强度');
  assert.ok(concept);
  assert.equal(/老师强调/.test(concept.definitionSummary), false, '教学提示不应进答案');
  assert.match(concept.definitionSummary, /单位正电荷/);
});


test('Markdown rebuild resolves repeated heading text at its actual occurrence', () => {
  const note = [
    '## 随堂笔记',
    '### 第一章',
    '#### 基本概念',
    '**电场强度**：描述电场中单位正电荷受到的力。',
    '',
    '### 第二章',
    '#### 基本概念',
    '**电位移**：描述电场中与自由电荷相关的矢量场。',
  ].join('\n');

  const context = rebuildFromMarkdown(note);
  assert.equal(context.currentSectionTitle, '基本概念');
  assert.deepEqual(context.currentSectionPath, ['第二章', '基本概念']);
  const displacement = context.concepts.find((item) => item.name === '电位移');
  assert.deepEqual(displacement.sectionPath, ['第二章', '基本概念']);
});

test('course-flow structured callouts produce usable concept, formula and example cards without label noise', () => {
  const { renderStructuredPoint } = require('../ai/course-flow');
  const body = renderStructuredPoint({
    oneLine: '直流稳压电源把交流电转换为稳定直流输出。',
    definition: '由整流、滤波和稳压环节组成。',
    conditions: ['输入为交流电', '负载变化时仍需保持输出电压稳定'],
    steps: ['先将交流电整流为脉动直流', '再滤波并稳压'],
    formulas: [{ formula: 'U_o = \\frac{R_L}{R_L+R_o} U_i', condition: '线性稳压模型，输出电流满足允许范围' }],
    examples: [{
      title: '整流滤波电路判断',
      problem: '判断桥式整流后加电容滤波时输出电压如何变化。',
      steps: ['接入滤波电容', '负载较轻时输出电压升高'],
      result: '输出直流电压升高且纹波减小',
    }],
    pitfalls: ['不要忽略负载变化对输出电压的影响'],
    evidence: [{ atMs: 75000, quote: '稳压环节' }],
  });
  const note = ['## 全课重点', '', '- 交流转稳定直流', '', '### 直流稳压电源', '', body, '', '回看：01:15'].join('\n');
  const context = rebuildFromMarkdown(note, { courseId: 'ep-structure' });
  assert.equal(context.concepts.length, 1, 'structured labels must not become extra concepts');
  const concept = context.concepts[0];
  assert.equal(concept.name, '直流稳压电源');
  assert.match(concept.definitionSummary, /交流电转换为稳定直流输出/);
  assert.match(concept.definitionSummary, /整流、滤波和稳压环节/);
  assert.match(concept.conditions, /输入为交流电/);
  assert.match(concept.conditions, /输出电压稳定/);
  assert.match(concept.derivation, /整流为脉动直流/);
  assert.match(concept.pitfalls, /不要忽略负载变化/);
  assert.equal(context.examples.length, 1);
  assert.equal(context.examples[0].name, '整流滤波电路判断');
  assert.match(context.examples[0].questionSummary, /桥式整流后加电容滤波/);
  assert.match(context.examples[0].currentStep, /负载较轻时输出电压升高/);
  assert.match(context.examples[0].currentStep, /结果：输出直流电压升高且纹波减小/);
  assert.equal(context.examples[0].status, 'completed');
  assert.equal(context.formulas.length, 1);
  assert.match(context.formulas[0].conditions, /线性稳压模型/);

  const units = toStudyUnits(context, { courseId: 'ep-structure', courseTitle: '直流稳压电源' });
  assert.deepEqual(units.map((unit) => unit.kind).sort(), ['concept', 'example', 'formula']);
  const rendered = cards.renderCards(units, { deck: '直流稳压电源', courseTitle: '直流稳压电源', courseId: 'ep-structure' }).cards;
  const conceptCards = rendered.filter((card) => card.unitKind === 'concept');
  assert.ok(conceptCards.length >= 1);
  assert.match(conceptCards[0].front, /成立条件/);
  assert.match(conceptCards[0].back, /输入为交流电/);
  assert.match(conceptCards[0].back, /推导与步骤/);
  assert.match(conceptCards[0].back, /不要忽略负载变化/);
  const exampleCards = rendered.filter((card) => card.unitKind === 'example');
  assert.ok(exampleCards.some((card) => card.kind === 'output'), 'completed example yields recall and output cards');
  assert.ok(exampleCards.every((card) => card.front && card.back));
  for (const forbidden of ['定义与核心', '成立条件', '推导与步骤', '公式与条件']) {
    assert.equal(units.some((unit) => unit.name === forbidden), false, `structural label ${forbidden} must not become a concept`);
  }
});
