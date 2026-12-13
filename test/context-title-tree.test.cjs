'use strict';

/**
 * P1 title-tree contract: chapter hierarchy, item ownership, current chapter, and budget trimming.
 *
 * The title tree replaces three flat lists that repeated chapters, concepts, formulas, and examples.
 * It lets the model see what has already been covered in the current section before deciding whether to continue or introduce a new topic.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  buildContextView,
  buildTitleTree,
  emptyContext,
  formatTitleTree,
} = require('../domain/course-context');

test('标题树按 h3/h4 嵌套，概念/公式/例题归入对应章节', () => {
  const context = emptyContext();
  context.currentSectionPath = ['静电场', '高斯定律'];
  context.currentSectionTitle = '高斯定律';
  context.concepts.push({
    name: '高斯定律',
    definitionSummary: '通过任意闭合曲面的电通量等于内部电荷量除以介电常数。',
    conditions: '真空、闭合曲面',
    sectionPath: ['静电场', '高斯定律'],
  });
  context.formulas.push({
    expression: '∮E·dS = Q/ε0',
    conditions: '真空中的静电场',
    sectionPath: ['静电场', '高斯定律'],
  });
  context.examples.push({
    questionSummary: '求均匀带电球壳外的电场',
    currentStep: '选取与球壳同心的球面作为高斯面',
    sectionPath: ['静电场', '高斯定律'],
  });

  const view = buildContextView(context, {
    sections: [
      { depth: 3, title: '静电场' },
      { depth: 4, title: '高斯定律' },
      { depth: 4, title: '例题' },
    ],
    titleTree: true,
    treeBudget: 1600,
  });

  assert.match(view, /^- 静电场/m);
  assert.match(view, /^  - 高斯定律（当前章节）$/m);
  assert.ok(view.includes('概念：高斯定律'));
  assert.ok(view.includes('公式：∮E·dS = Q/ε0'));
  assert.ok(view.includes('例题：求均匀带电球壳外的电场'));
  assert.match(view, /^  - 例题$/m, '同级的下一节不能挂到高斯定律下面');
  assert.ok(!view.includes('已讲概念（含已有解释摘要）'), '标题树模式不再输出扁平清单');
});

test('找不到对应章节的条目进入显式"未归入"桶，不猜父节点', () => {
  const context = emptyContext();
  context.concepts.push({
    name: '磁场强度',
    definitionSummary: '描述磁场强弱的物理量。',
    sectionPath: ['恒定磁场'],
  });

  const view = buildContextView(context, {
    sections: [{ depth: 3, title: '静电场' }],
    titleTree: true,
    treeBudget: 1600,
  });

  assert.ok(view.includes('（未归入现有章节）'));
  assert.ok(view.includes('概念：磁场强度'));
  assert.match(view, /^- 静电场$/m, '不能把磁场强度硬挂到静电场下');
});

test('没有可用标题时按重建出的 sectionPath 建树', () => {
  const context = emptyContext();
  context.concepts.push({
    name: '镜像法',
    definitionSummary: '用虚拟电荷替代导体边界。',
    sectionPath: ['静电场', '镜像法'],
  });

  const view = buildContextView(context, { sections: [], titleTree: true, treeBudget: 1600 });
  assert.match(view, /^- 静电场$/m);
  assert.match(view, /^  - 镜像法$/m);
  assert.ok(view.includes('概念：镜像法'));
});

test('标题树超预算时保留最近的顶层章节，并明确标记省略', () => {
  const sections = ['一', '二', '三', '四', '五'].map((name) => ({ depth: 3, title: `章节${name}` }));
  const tree = buildTitleTree(emptyContext(), sections);
  const text = formatTitleTree(tree, { maxChars: 25 });

  assert.ok(text.includes('章节五'), '最近的章节必须保留');
  assert.ok(!text.includes('章节一'), '最早的章节应被预算裁掉');
  assert.ok(text.includes('已省略'), '省略时必须显式说明，不能静默丢章节');
});

test('预算不足时当前章节所在的较早根节点仍必须保留', () => {
  const context = emptyContext();
  context.currentSectionPath = ['章节一'];
  const sections = ['一', '二', '三', '四', '五'].map((name) => ({ depth: 3, title: `章节${name}` }));
  const tree = buildTitleTree(context, sections);
  const text = formatTitleTree(tree, { maxChars: 25, currentPath: ['章节一'] });

  assert.ok(text.includes('章节一（当前章节）'), '当前章节不能被最新章节挤掉');
  assert.ok(text.includes('已省略'), '省略其他章节时必须说明');
});

test('当前根节点自身超预算时退化为“根到当前节点”的路径，不丢当前标记', () => {
  const context = emptyContext();
  context.currentSectionPath = ['章节一', '小节'];
  context.concepts.push({
    name: '概念',
    definitionSummary: '很长的解释'.repeat(20),
    sectionPath: ['章节一', '小节'],
  });
  const sections = [
    { depth: 3, title: '章节一' },
    { depth: 4, title: '小节' },
    { depth: 3, title: '章节二' },
  ];
  const tree = buildTitleTree(context, sections);
  const text = formatTitleTree(tree, { maxChars: 50, currentPath: ['章节一', '小节'] });

  assert.ok(text.includes('小节（当前章节）'), '当前节点标记必须保留');
  assert.ok(text.includes('仅保留当前章节路径'), '退化路径必须显式说明');
});

test('最近正文区块带本次实际段数，截断时说明是预算截断', () => {
  const view = buildContextView(emptyContext(), {
    titleTree: true,
    recentBody: '最近一段正文。',
    recentMeta: { paragraphCount: 3, totalParagraphs: 8, truncated: true },
  });
  assert.ok(view.includes('已写入的最近正文'));
  assert.ok(view.includes('最近 3/8 段，受字符预算截断'));
});
