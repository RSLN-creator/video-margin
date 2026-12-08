'use strict';

/**
 * 从笔记正文重建课程索引（`course-context.rebuildFromMarkdown`）。
 *
 * 为什么这一组重要：这个函数有**两个消费者**，且对它们的要求不同。
 *
 *   1. `PipelineCoordinator.generateAndCommit` —— 每段生成前都从磁盘正文重建，
 *      用来告诉模型"这门课讲到哪了"。它只需要术语清单与章节标题。
 *   2. 复习卡（Issue #16）—— 需要**内容**：定义、条件、公式表达式。
 *
 * 真正的缺陷是早期实现只做了第 1 类需求：`**加粗术语**` 收进概念，
 * `definitionSummary` 恒为空。对模型无影响，对复习卡是致命的——
 * 只有名字没有内容的概念产出的卡答案是空的，下游只能整批丢弃，
 * 用户看到"生成了 0 张卡"，而笔记里明明写着定义。
 *
 * 这里断言的是"从真实笔记形态里能拿到什么"，包括拿不到时如实留空。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { rebuildFromMarkdown, emptyContext } = require('../domain/course-context');

/** 一份真实形态的课程笔记：标题、加粗定义、条件、独立公式块。 */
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
  // 条件不应残留"适用条件："前缀——那是排版符号，不是知识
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

test('章节标题仍然被记录（模型的上下文视图依赖它）', () => {
  const context = rebuildFromMarkdown(NOTE);
  assert.equal(context.currentSectionTitle, '高斯定理', '最后一个章节标题应被记录');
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
  // 这是"两个消费者都对得上"的判据：正文 → 索引 → 单元，链路真的通。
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
