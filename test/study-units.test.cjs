'use strict';

/**
 * Convert course context into review units (the missing step identified in issue #16).
 *
 * Production defect: note/cards.js could accept existing units and generate card files, but no production
 * path supplied those units; its units input was populated only by tests. As a result, review cards existed in the repository as
 * code that passed tests but could never be reached by users.
 *
 * These tests protect the missing production step: convert concepts, formulas, and examples already validated by course-context into study units,
 * without inventing definitions, conditions, or derivations merely to make every category produce a card.
 *
 * Acceptance criteria:
 * 1. All three source types convert successfully with correct field mapping.
 * 2. Entries with a name but no content are discarded because they would produce empty answers that downstream code must reject.
 * 3. The same concept or formula produces only one unit across segments; otherwise replay would inflate the deck.
 * 4. Truncation prioritizes examples and formulas rather than dropping an entire category because it appears later.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { toStudyUnits, deckNameFor, conceptUnit, formulaUnit, exampleUnit } = require('../note/study-units');
const { emptyContext } = require('../domain/course-context');

/** A representative course index containing several concepts, formulas, and examples. */
function sampleContext() {
  const context = emptyContext();
  context.concepts.push(
    {
      conceptId: 'concept-1',
      name: '电通量',
      definitionSummary: '电场强度在某个面上的面积分',
      conditions: '需明确面法向方向',
      evidenceRefs: ['sub-001'],
      firstSeen: 'seg-1',
      lastSeen: 'seg-1',
    },
    {
      conceptId: 'concept-2',
      name: '高斯定理',
      definitionSummary: '闭合面电通量等于面内电荷除以真空介电常数',
      conditions: '',
      evidenceRefs: ['sub-002'],
      firstSeen: 'seg-1',
      lastSeen: 'seg-1',
    },
  );
  context.formulas.push({
    formulaId: 'formula-1',
    expression: '\\oint_S \\vec{E}\\cdot d\\vec{S} = \\dfrac{q}{\\varepsilon_0}',
    conditions: '静电场，闭合面',
    symbols: 'E 电场强度，q 面内净电荷',
    evidenceRefs: ['sub-003'],
    firstSeen: 'seg-1',
  });
  context.examples.push(
    {
      exampleId: 'example-1',
      questionSummary: '求点电荷的电场强度分布',
      currentStep: '选取以点电荷为心的球面',
      status: 'open',
      evidenceRefs: ['sub-004'],
      firstSeen: 'seg-2',
      lastSeen: 'seg-2',
    },
    {
      exampleId: 'example-2',
      questionSummary: '求无限长带电直线的场',
      currentStep: '取圆柱形高斯面',
      status: 'completed',
      evidenceRefs: ['sub-005'],
      firstSeen: 'seg-3',
      lastSeen: 'seg-3',
    },
  );
  return context;
}

test('三类知识单元都能从课程索引转出', () => {
  const units = toStudyUnits(sampleContext());
  const kinds = units.map((u) => u.kind);
  assert.ok(kinds.includes('concept'), '概念必须能转');
  assert.ok(kinds.includes('formula'), '公式必须能转');
  assert.ok(kinds.includes('example'), '例题必须能转');
  assert.equal(units.length, 5, `应转出 2 概念 + 1 公式 + 2 例题，实际 ${units.length}：${JSON.stringify(kinds)}`);
});

test('概念映射：定义与条件原样带过去，不做语义加工', () => {
  const unit = conceptUnit({
    name: '电通量',
    definitionSummary: '电场强度在某个面上的面积分',
    conditions: '需明确面法向方向',
  });
  assert.equal(unit.kind, 'concept');
  assert.equal(unit.name, '电通量');
  assert.equal(unit.definition, '电场强度在某个面上的面积分');
  assert.equal(unit.conditions, '需明确面法向方向');
  // Leave relation/derivation empty when absent; do not invent a relationship to another concept.
  assert.equal(unit.relations, '');
  assert.equal(unit.derivation, '');
});

test('只有名字、没有定义与条件的概念被丢弃', () => {
  assert.equal(conceptUnit({ name: '某个术语' }), null,
    '这种单元只会产出"XX 是什么"→ 空答案，下游必然丢弃，不该制造噪声');
  assert.equal(conceptUnit({ definitionSummary: '没有名字' }), null);
});

test('公式用表达式本身作为稳定标识', () => {
  const unit = formulaUnit({ expression: 'E = mc^2', conditions: '真空' });
  assert.equal(unit.kind, 'formula');
  assert.equal(unit.name, 'E = mc^2', '公式的 name 必须是表达式：换一句自然语言标题会让同一公式被当成两张卡');
  assert.equal(unit.expression, 'E = mc^2');
  assert.equal(unit.conditions, '真空');
});

test('公式的符号说明进 answerNote，而不是被丢掉', () => {
  const unit = formulaUnit({ expression: 'F = ma', symbols: 'F 力，m 质量，a 加速度' });
  assert.match(unit.answerNote, /F 力，m 质量，a 加速度/, '符号含义是复习时要背的内容，不能在转换中丢失');
});

test('例题缺少课堂步骤时不生成卡；有步骤时标记完整性', () => {
  assert.equal(exampleUnit({ questionSummary: '求场强', status: 'open' }), null,
    '只有题干没有课堂步骤时，不能把题干或状态文案伪装成答案');
  const open = exampleUnit({ questionSummary: '求场强', currentStep: '利用球对称性选择高斯面', status: 'open' });
  assert.match(open.answerNote, /尚未覆盖完整推导/);
  assert.equal(open.status, 'open');
  const done = exampleUnit({ questionSummary: '求场强', currentStep: '由高斯定理得到场强表达式', status: 'completed' });
  assert.equal(done.answerNote, '', '已讲完不应加提示噪声');
  assert.equal(done.status, 'completed');
});

test('同一概念跨片段只出一个单元（重播不让卡组膨胀）', () => {
  const context = emptyContext();
  // The same concept appears once in each of two segments, as repeated definitions are common in lecture slides.
  for (const seg of ['seg-1', 'seg-2']) {
    context.concepts.push({
      conceptId: `concept-${seg}`,
      name: '电通量',
      definitionSummary: '电场强度在某面上的面积分',
      evidenceRefs: ['sub-1'],
      firstSeen: seg,
      lastSeen: seg,
    });
  }
  const units = toStudyUnits(context);
  assert.equal(units.length, 1, `同一概念必须只算一个可考单元，实际 ${units.length}`);
});

test('名字只差空白的同一概念也被去重', () => {
  const context = emptyContext();
  // Use a complete definition-like sentence. Short fragments are rejected by the quality gate (see the conceptUnit comments);
  // otherwise this test would measure content sufficiency rather than deduplication.
  context.concepts.push(
    { name: '电 通 量', definitionSummary: '电场强度在某个面上的面积分', evidenceRefs: ['s'], firstSeen: 'a', lastSeen: 'a' },
    { name: '电通量', definitionSummary: '电场强度对某个面的面积分', evidenceRefs: ['s'], firstSeen: 'b', lastSeen: 'b' },
  );
  assert.equal(toStudyUnits(context).length, 1, '排版差异不该产生两张重复卡');
});

test('截断时优先保留例题与公式，不因顺序靠后整类砍掉', () => {
  const units = toStudyUnits(sampleContext(), { maxUnits: 2 });
  assert.equal(units.length, 2);
  // Examples have the highest priority, so at least one must survive truncation.
  assert.ok(units.some((u) => u.kind === 'example'), `截断后必须保留例题，实得 ${JSON.stringify(units.map((u) => u.kind))}`);
});

test('空上下文返回空数组，不抛错', () => {
  assert.deepEqual(toStudyUnits(emptyContext()), []);
  assert.deepEqual(toStudyUnits(null), []);
  assert.deepEqual(toStudyUnits({}), []);
});

test('牌组名不含路径分隔符（否则 SR 会拆成嵌套牌组）', () => {
  assert.equal(deckNameFor('Video Notes/课程 3'), 'Video-Notes-课程-3');
  assert.equal(deckNameFor('基础  电路'), '基础-电路');
  assert.equal(deckNameFor(''), 'video-margin', '空标题要有可用的兜底名');
  const name = deckNameFor('a\\b:c*d?"e<f>g|h#i^j[k]l');
  assert.equal(/[\\/:*?"<>|#^[\]]/.test(name), false, `牌组名仍含非法字符：${name}`);
});

test('转出的单元能被 cards.renderCards 直接渲染出卡', () => {
  // This is the final acceptance criterion for the missing integration step: both ends of the production path are connected.
  const { renderCards } = require('../note/cards');
  const units = toStudyUnits(sampleContext());
  const built = renderCards(units, { deck: 'test' });
  assert.ok(built.cards.length >= 5, `应至少产出与单元数相当的卡，实际 ${built.cards.length}`);
  for (const card of built.cards) {
    assert.ok(card.front.length > 0, '卡片问题不能为空');
    assert.ok(card.back.length > 0, '卡片答案不能为空');
  }
});

/* ------------------------------------------------------------------ */
/* Real-device data corrections: content that should not produce cards        */
/* ------------------------------------------------------------------ */

/**
 * These checks are based on real course notes from an isolated vault, including the first E1 playback, P3 course validation,
 * final P6 validation, and a Bilibili P7 case without subtitle/ASR text, across 17 notes.
 *
 * The first version produced ten cards from these notes, eight of which were unusable:
 * - An example-label question answered by the problem statement itself (repeated prompt material).
 * - A concept question answered by a solution instruction (an action step, not a definition).
 * - A question about symbol meanings answered with the same formula (question and answer point in the same direction).
 * - A fragment split by a formula boundary and therefore unable to answer the question.
 *
 * The governing rule is simple: prefer one fewer card over a card that does not answer its question.
 * Cards are for memorization; each incorrect card teaches a false association that users may not notice.
 */

test('例题这类容器名不出概念卡（内容由例题单元承载）', () => {
  assert.equal(conceptUnit({ name: '例题1', definitionSummary: '求点电荷的电场强度分布' }), null);
  assert.equal(conceptUnit({ name: '例题 2', definitionSummary: '求无限长带电直线的场' }), null);
});

test('题干不是定义：以「求/已知/设/解」开头的内容不出卡', () => {
  assert.equal(conceptUnit({ name: '镜像电荷', definitionSummary: '求两个导体平面间点电荷的镜像' }), null);
  assert.equal(conceptUnit({ name: '电势', definitionSummary: '已知两点间的电场分布' }), null);
});

test('动作指令不是定义：以「把/将/令/代入」开头的内容不出卡', () => {
  // Real-note example: the sentence after the bolded cosine-law term was an instruction to express R and R'.
  assert.equal(conceptUnit({ name: '余弦定理', definitionSummary: "把 R 和 R' 表示出来" }), null);
  assert.equal(conceptUnit({ name: '边界条件', definitionSummary: '代入上式即可得到结果' }), null);
});

test('残句不是定义：以标点或连接词开头的片段不出卡', () => {
  assert.equal(conceptUnit({ name: '面电荷密度', definitionSummary: '；如果是二维、三维空间，就有面电荷密度' }), null);
  assert.equal(conceptUnit({ name: '无限长', definitionSummary: '的。这意味着在 P 点下方还能找到对称的一段' }), null);
});

test('太短的定义不出卡（与 course-context 的门槛一致）', () => {
  assert.equal(conceptUnit({ name: '某术语', definitionSummary: '共同产生' }), null);
});

test('像定义的内容照常出卡（不能因为收紧而把正常内容也拦掉）', () => {
  const unit = conceptUnit({
    name: '电通量',
    definitionSummary: '电场强度在某个面上的面积分',
    conditions: '需明确面法向方向',
  });
  assert.ok(unit, '正常定义必须仍能出卡');
  assert.equal(unit.name, '电通量');
});

test('公式缺符号与条件时不出卡：否则问答同向', () => {
  // Real-note example: a question asking for the meaning of the terms was answered by repeating the same formula,
  // so it did not test any retrievable knowledge.
  assert.equal(formulaUnit({ expression: 'E=mc^2' }), null, '没有符号/条件/推导的公式不该出卡');
  // Any meaningful explanatory content is sufficient to create the unit.
  assert.ok(formulaUnit({ expression: 'E=mc^2', conditions: '静止质量参照系' }), '有适用条件应出卡');
  assert.ok(formulaUnit({ expression: 'E=mc^2', symbols: 'E 能量，m 质量' }), '有符号说明应出卡');
});

test('省略式公式不出卡（\\cdots 说明这一行本身是残的）', () => {
  assert.equal(
    formulaUnit({ expression: "R'^2=r^2+d'^2-\\cdots", conditions: '某条件' }),
    null,
    '被省略号截断的公式不是完整知识，没法拿来考',
  );
});

test('公式记忆卡在缺符号时不问「各项含义」', () => {
  const { renderCards } = require('../note/cards');
  const units = [formulaUnit({ expression: 'F=ma', conditions: '惯性系' })].filter(Boolean);
  const built = renderCards(units, { deck: 't' });
  assert.ok(built.cards.length >= 1, '应至少出一张卡');
  // A recall card asks for meaning or conditions; an output card asks the learner to derive or reproduce the result.
  // Filter only recall cards here: without symbol definitions, asking for term meanings would necessarily produce a same-direction question and answer.
  const recall = built.cards.filter((c) => c.kind === 'recall');
  assert.ok(recall.length >= 1, '应当有记忆卡');
  for (const card of recall) {
    assert.equal(/中各项的含义/.test(card.front), false,
      `缺符号说明时不该问「各项含义」，实得：${card.front}`);
  }
});


test('复习单元保留课程名称与章节路径，重复概念按章节语境区分', () => {
  const context = emptyContext();
  context.concepts.push(
    { conceptId: 'a', name: '电势', definitionSummary: '电场中某点单位正电荷的电势能', sectionPath: ['静电场'], evidenceRefs: ['a'] },
    { conceptId: 'b', name: '电势', definitionSummary: '电场中某点单位正电荷的电势能', sectionPath: ['电介质'], evidenceRefs: ['b'] },
  );
  const units = toStudyUnits(context, { courseTitle: '电磁场与电磁波' });
  assert.equal(units.length, 2);
  assert.ok(units.every((unit) => unit.courseTitle === '电磁场与电磁波'));
  assert.deepEqual(units.map((unit) => unit.sectionPath), [['静电场'], ['电介质']]);
});

test('从 Markdown 重建时，为知识点保留所在章节，不用最后一个章节覆盖全部知识', () => {
  const { rebuildFromMarkdown } = require('../domain/course-context');
  const context = rebuildFromMarkdown([
    '## 随堂笔记',
    '### 静电场',
    '**电通量**是电场强度在某个面上的面积分。',
    '',
    '### 电介质',
    '**极化强度**是单位体积内电偶极矩的矢量和。',
  ].join('\n'));
  const rows = Object.fromEntries(context.concepts.map((concept) => [concept.name, concept.sectionPath]));
  assert.deepEqual(rows['电通量'], ['静电场']);
  assert.deepEqual(rows['极化强度'], ['电介质']);
});


test('课程章节与概念父子 ID 从已校验增量贯穿到复习单元', () => {
  const { applyDelta } = require('../domain/course-context');
  const context = emptyContext();
  const applied = applyDelta(context, {
    concepts: [
      { name: '电介质', definitionSummary: '能够发生极化现象的物质介质', evidenceRefs: ['parent-evidence'] },
      {
        name: '极化强度',
        definitionSummary: '单位体积内电偶极矩的矢量和',
        parentConceptName: '电介质',
        evidenceRefs: ['child-evidence'],
      },
    ],
    formulas: [{
      expression: 'P = p / V',
      symbols: 'P 极化强度，p 电偶极矩，V 体积',
      parentConceptName: '电介质',
      evidenceRefs: ['formula-evidence'],
    }],
  }, {
    segmentId: 'segment-hierarchy',
    section: { action: 'start', sectionId: 'sec-course-dielectric', title: '电介质' },
    sectionPath: ['电磁场与电磁波', '电介质'],
    allowedEvidenceRefs: new Set(['parent-evidence', 'child-evidence', 'formula-evidence']),
  });

  assert.equal(applied.applied, true);
  assert.ok(context.concepts.every((item) => item.sectionId === 'sec-course-dielectric'));
  assert.ok(context.formulas.every((item) => item.sectionId === 'sec-course-dielectric'));
  assert.equal(context.concepts[0].parentConceptId, '');
  assert.equal(context.concepts[1].parentConceptId, 'concept-1');
  assert.equal(context.formulas[0].parentConceptId, 'concept-1');

  const units = toStudyUnits(context, { courseTitle: '电磁场与电磁波', courseId: 'course-1' });
  const child = units.find((unit) => unit.name === '极化强度');
  const formula = units.find((unit) => unit.kind === 'formula');
  assert.equal(child.courseId, 'course-1');
  assert.equal(child.sectionId, 'sec-course-dielectric');
  assert.equal(child.conceptId, 'concept-2');
  assert.equal(child.parentConceptId, 'concept-1');
  assert.equal(child.unitId, 'concept-2');
  assert.equal(formula.sectionId, 'sec-course-dielectric');
  assert.equal(formula.parentConceptId, 'concept-1');
  assert.equal(formula.unitId, 'formula-1');
});

test('父概念同名且不唯一时不猜测 parentConceptId', () => {
  const context = emptyContext();
  const { applyDelta } = require('../domain/course-context');
  context.concepts.push(
    { conceptId: 'parent-1', name: '介质', sectionPath: ['第一章'] },
    { conceptId: 'parent-2', name: '介质', sectionPath: ['第二章'] },
  );
  applyDelta(context, {
    concepts: [{
      name: '极化强度',
      definitionSummary: '单位体积内电偶极矩的矢量和',
      parentConceptName: '介质',
      evidenceRefs: ['child'],
    }],
  }, {
    segmentId: 'segment-ambiguous-parent',
    section: { action: 'start', sectionId: 'sec-current', title: '复习' },
    sectionPath: ['复习'],
    allowedEvidenceRefs: new Set(['child']),
  });
  const child = context.concepts.find((item) => item.name === '极化强度');
  assert.equal(child.parentConceptName, '介质');
  assert.equal(child.parentConceptId, '');
});

test('旧 Markdown 重建的章节 ID 由章节路径稳定生成', () => {
  const { rebuildFromMarkdown } = require('../domain/course-context');
  const markdown = [
    '## 随堂笔记',
    '### 静电场',
    '**电通量**是电场强度在某个面上的面积分。',
    '',
    '### 电介质',
    '**极化强度**是单位体积内电偶极矩的矢量和。',
  ].join('\n');
  const first = rebuildFromMarkdown(markdown);
  const second = rebuildFromMarkdown(markdown);
  const byName = (context, name) => context.concepts.find((item) => item.name === name);
  assert.match(byName(first, '电通量').sectionId, /^sec-rebuilt-[a-f0-9]{12}$/);
  assert.equal(byName(first, '电通量').sectionId, byName(second, '电通量').sectionId);
  assert.equal(byName(first, '极化强度').sectionId, byName(second, '极化强度').sectionId);
  assert.notEqual(byName(first, '电通量').sectionId, byName(first, '极化强度').sectionId);
});

test('没有旧版单元 ID 时生成按课程/章节稳定的回退 ID', () => {
  const context = emptyContext();
  context.concepts.push({
    name: '电通量',
    definitionSummary: '电场强度在某个面上的面积分',
    sectionPath: ['静电场'],
  });
  const first = toStudyUnits(context, { courseId: 'course-a' })[0];
  const second = toStudyUnits(context, { courseId: 'course-a' })[0];
  const otherCourse = toStudyUnits(context, { courseId: 'course-b' })[0];
  assert.match(first.sectionId, /^sec-[a-f0-9]{16}$/);
  assert.match(first.conceptId, /^concept-[a-f0-9]{16}$/);
  assert.equal(first.unitId, first.conceptId);
  assert.equal(second.sectionId, first.sectionId);
  assert.equal(second.unitId, first.unitId);
  assert.notEqual(otherCourse.sectionId, first.sectionId);
  assert.notEqual(otherCourse.unitId, first.unitId);
});

test('复习单元保留原图、真实时间和课程来源 URL', () => {
  const context = emptyContext();
  context.concepts.push({
    conceptId: 'concept-image',
    name: '电介质极化强度',
    definitionSummary: '单位体积内电偶极矩的矢量和',
    sectionPath: ['静电场', '电介质'],
    imagePaths: ['Video Notes/_assets/diagram.png'],
    firstSeenMs: 671000,
    lastSeenMs: 720000,
    evidenceRefs: ['frame-1'],
  });
  const units = toStudyUnits(context, {
    courseTitle: '电磁场与电磁波',
    courseId: 'course-1',
    sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=3',
  });
  assert.equal(units[0].courseId, 'course-1');
  assert.equal(units[0].sourceUrl, 'https://www.bilibili.com/video/BV1xx411c7mD?p=3');
  assert.deepEqual(units[0].imagePaths, ['Video Notes/_assets/diagram.png']);
  assert.equal(units[0].atMs, 671000);
  assert.equal(units[0].firstSeenMs, 671000);
  assert.equal(units[0].lastSeenMs, 720000);
});


test('distinct long example questions sharing the first 60 characters are not merged', () => {
  const context = emptyContext();
  const commonPrefix = '已知一均匀带电的长直导线处于真空中，要求根据给定边界条件计算空间某点的电场强度分布，其中需要注意观察点与导线的相对位置关系，并且';
  assert.ok(commonPrefix.length > 60);
  const firstQuestion = commonPrefix + '第一问：观察点位于导线外侧，求场强大小。';
  const secondQuestion = commonPrefix + '第二问：观察点位于另一距离，比较场强变化。';
  context.examples.push(
    {
      exampleId: 'example-long-a',
      questionSummary: firstQuestion,
      currentStep: '先根据第一问的距离条件选择圆柱形高斯面。',
      sectionPath: ['静电场', '无限长带电导线'],
    },
    {
      exampleId: 'example-long-b',
      questionSummary: secondQuestion,
      currentStep: '第二问应重新代入观察点距离并比较结果。',
      sectionPath: ['静电场', '无限长带电导线'],
    },
  );

  const units = toStudyUnits(context);
  assert.equal(units.length, 2, '不同完整题干不能因展示名截断而误去重');
  assert.equal(units[0].name, units[1].name, '展示名可以相同，但完整问题必须保留');
  assert.equal(units[0].question, firstQuestion);
  assert.equal(units[1].question, secondQuestion);
  assert.notEqual(units[0].unitId, units[1].unitId, '完整题干生成的稳定 ID 必须区分两道题');
});

test('the same full example question repeated in a chapter is still deduplicated', () => {
  const context = emptyContext();
  const question = '求无限长带电直线在距导线 r 处的电场强度，并说明采用高斯面的理由。';
  context.examples.push(
    {
      exampleId: 'example-repeat-a',
      questionSummary: question,
      currentStep: '根据圆柱对称性选取高斯面。',
      sectionPath: ['静电场', '无限长带电导线'],
      firstSeenMs: 1000,
    },
    {
      exampleId: 'example-repeat-b',
      questionSummary: question,
      currentStep: '再次根据圆柱对称性选取高斯面。',
      sectionPath: ['静电场', '无限长带电导线'],
      firstSeenMs: 2000,
    },
  );

  const units = toStudyUnits(context);
  assert.equal(units.length, 1, '同一完整题干再次出现仍只保留一个单元');
  assert.equal(units[0].question, question);
});

/* ------------------------------------------------------------------ */
/* Card-quality gate for real course notes (#38)                               */
/* ------------------------------------------------------------------ */

/*
 * The following three criteria come from notes generated during real course sessions in an isolated vault
 * (the E1 first-playback note, 7,257 characters). Before the fix, it generated 18 cards,
 * including six unusable cards with no answer or with subtitle annotations as the answer.
 *
 * The rule is concise: no answer means no card.
 */
test('没有答案内容的概念不出卡（真实笔记里的"极性相反""总的电荷量"）', () => {
  const context = emptyContext();
  context.concepts.push(
    // These are emphasized terms with no definition sentence afterward, matching the 17 empty concept shells found on the real device.
    { conceptId: 'j1', name: '极性相反', definitionSummary: '', conditions: '', sectionPath: ['远场近似'] },
    { conceptId: 'j2', name: '总的电荷量', definitionSummary: '', conditions: '', sectionPath: ['高斯定律'] },
    // Concepts with actual definitions still produce cards.
    { conceptId: 'ok', name: '电偶极矩', definitionSummary: '$\\vec{p}=q\\vec{l}$', sectionPath: ['远场近似'] },
  );
  const units = toStudyUnits(context, { courseTitle: '电磁场' });
  assert.deepEqual(units.map((u) => u.name), ['电偶极矩'],
    '拿不出答案的概念不能变成"XX 是什么？"→ 空白的卡');
});

test('章节标题的去重键忽略编号与副标题，显示名保持原文', () => {
  const { rebuildFromMarkdown } = require('../domain/course-context');
  // Transcription may render the same chapter title in two variants; preserve the original display label because users locate source notes by their numbering.
  const context = rebuildFromMarkdown([
    '## 随堂笔记',
    '### 2.3 标量电位和电偶极子',
    '**电偶极子**是一对极性相反、相距很近的等量电荷。',
    '',
    '### 2.3 标量电位和电偶极子：电偶极子的定义与远场近似',
    '**电偶极子**是对极性相反、相距很近的等量电荷。',
  ].join('\n'), { courseId: 'c' });
  const paths = context.concepts.map((c) => c.sectionPath.join('/'));
  // Keep the section number in the display label.
  assert.ok(paths.every((p) => p.startsWith('2.3 标量电位和电偶极子')),
    `显示名应保留笔记原文，实得 ${JSON.stringify(paths)}`);
});

test('同名同答案且同章节只出一张，跨章节各留一张', () => {
  const context = emptyContext();
  context.concepts.push(
    // Two transcriptions of the same section should be merged.
    { conceptId: 'a1', name: '电偶极子', definitionSummary: '是一对极性相反、相距很近的等量电荷', sectionPath: ['2.3 标量电位和电偶极子'] },
    { conceptId: 'a2', name: '电偶极子', definitionSummary: '为一对极性相反、相距很近的等量电荷', sectionPath: ['2.3 标量电位和电偶极子：电偶极子的定义与远场近似'] },
    // The same concept taught in different chapters represents two distinct teaching contexts; retain both cards.
    { conceptId: 'b1', name: '电势', definitionSummary: '电场中某点单位正电荷的电势能', sectionPath: ['静电场'] },
    { conceptId: 'b2', name: '电势', definitionSummary: '电场中某点单位正电荷的电势能', sectionPath: ['电介质'] },
  );
  const units = toStudyUnits(context, { courseTitle: '电磁场' });
  const byName = (n) => units.filter((u) => u.name === n);
  assert.equal(byName('电偶极子').length, 1, '同一节的两次转录只该出一张');
  assert.equal(byName('电势').length, 2, '不同章节的同名概念必须各留一张');
});

test('答案差异明显的同名概念不当成重复（不同章节）', () => {
  // Same-name units within one chapter are already merged by the existing key (kind:chapter:name),
  // so this case uses different chapters to exercise the answer-similarity rule itself:
  // when the answers are unrelated, matching names alone must not cause a merge.
  const context = emptyContext();
  context.concepts.push(
    { conceptId: 'x1', name: '场强', definitionSummary: '单位正电荷在电场中受到的力，方向与电场方向一致', sectionPath: ['静电场'] },
    { conceptId: 'x2', name: '场强', definitionSummary: '介质中电位移矢量与介电常数的比值，与极化强度有关', sectionPath: ['电介质'] },
  );
  const units = toStudyUnits(context, { courseTitle: '电磁场' });
  assert.equal(units.filter((u) => u.name === '场强').length, 2,
    '内容不同的同名概念必须各留一张——宁可多一张，不可少一张');
});
