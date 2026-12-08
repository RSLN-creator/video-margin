'use strict';

/**
 * 课程上下文 → 复习单元的转换（Issue #16 的缺失环节）。
 *
 * 真实缺陷：`note/cards.js` 一直能"输入现成单元、输出卡片文件"，但**没有任何生产
 * 路径给它喂单元**——它接收的 `units` 只有测试构造过。于是"复习卡"在仓库里的
 * 表现是：代码存在、测试通过、用户永远碰不到。
 *
 * 这一组守的是补上的那一环：把 `course-context` 已校验的概念/公式/例题翻译成单元，
 * 且不许为了"让每类都能出卡"而编造定义、条件、推导。
 *
 * 判据：
 *   1. 三个来源都能转，字段映射正确；
 *   2. 只有名字、没有内容的条目被丢掉（它产出的卡答案为空，下游必然丢弃）；
 *   3. 同一概念/公式跨片段只出一个单元（否则重播会让卡组膨胀）；
 *   4. 截断时优先保例题与公式，不因顺序靠后整类砍掉。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { toStudyUnits, deckNameFor, conceptUnit, formulaUnit, exampleUnit } = require('../note/study-units');
const { emptyContext } = require('../domain/course-context');

/** 一份贴近真实的课程索引：概念、公式、例题各若干。 */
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
  // 没有 relation/derivation 就留空，不能凭空写"与 XX 的关系"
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

test('未讲完的例题标注提示，已讲完的不标', () => {
  const open = exampleUnit({ questionSummary: '求场强', status: 'open' });
  assert.match(open.answerNote, /未讲完|补齐/, '未讲完要提醒复习时补齐，否则用户以为自己漏学了');

  const done = exampleUnit({ questionSummary: '求场强', status: 'completed' });
  assert.equal(done.answerNote, '', '已讲完不应加提示噪声');
});

test('同一概念跨片段只出一个单元（重播不让卡组膨胀）', () => {
  const context = emptyContext();
  // 同一概念在两段里各出现一次（课件重复讲定义是常态）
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
  context.concepts.push(
    { name: '电 通 量', definitionSummary: 'A', evidenceRefs: ['s'], firstSeen: 'a', lastSeen: 'a' },
    { name: '电通量', definitionSummary: 'B', evidenceRefs: ['s'], firstSeen: 'b', lastSeen: 'b' },
  );
  assert.equal(toStudyUnits(context).length, 1, '排版差异不该产生两张重复卡');
});

test('截断时优先保留例题与公式，不因顺序靠后整类砍掉', () => {
  const units = toStudyUnits(sampleContext(), { maxUnits: 2 });
  assert.equal(units.length, 2);
  // 例题权重最高 → 必须留下至少一个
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
  // 这是"补上缺失环节"的最终判据：两端真的接得上。
  const { renderCards } = require('../note/cards');
  const units = toStudyUnits(sampleContext());
  const built = renderCards(units, { deck: 'test' });
  assert.ok(built.cards.length >= 5, `应至少产出与单元数相当的卡，实际 ${built.cards.length}`);
  for (const card of built.cards) {
    assert.ok(card.front.length > 0, '卡片问题不能为空');
    assert.ok(card.back.length > 0, '卡片答案不能为空');
  }
});
