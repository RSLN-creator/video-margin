'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  PATTERNS,
  selectOutputPatterns,
  buildOutputPatternReference,
} = require('../ai/prompts/output-pattern-catalog');
const { buildUserMessage, PROMPT_VERSION, SYSTEM } = require('../ai/prompts/follow-note');

test('output pattern catalogue exposes content and layout families', () => {
  const ids = PATTERNS.map((item) => item.id);
  for (const expected of [
    'knowledge-positioning', 'narrative', 'formula', 'worked-example',
    'comparison', 'process', 'timeline', 'visual-near-text',
    'visual-side-by-side', 'visual-grid', 'visual-sequence', 'priority-tags',
    'podcast', 'music', 'review',
  ]) assert.ok(ids.includes(expected), `missing reference pattern: ${expected}`);
  assert.equal(new Set(ids).size, ids.length, 'pattern identifiers must be unique');
});

test('first-pass selection uses evidence shape to shortlist only relevant templates', () => {
  const selected = selectOutputPatterns({
    title: '模电：KCL 与节点电流',
    sequence: [
      '[00:01.0] 字幕（sub-1）：根据 KCL 的推导步骤列出节点方程',
      '[00:02.0] 画面（evidence-frame-2000）：见紧随其后的图片',
      '[00:03.0] 画面（evidence-frame-3000）：见紧随其后的图片',
    ].join('\n'),
  });
  assert.ok(selected.includes('knowledge-positioning'));
  assert.ok(selected.includes('formula'));
  assert.ok(selected.includes('visual-near-text'));
  assert.ok(selected.includes('visual-sequence') || selected.includes('visual-grid'));
  assert.equal(selected.includes('music'), false);
  assert.equal(selected.includes('podcast'), false);
});

test('comparison cues choose side-by-side visuals and explicit priority cues allow sparse tags', () => {
  const selected = selectOutputPatterns({
    title: '模电器件比较',
    sequence: [
      '[00:01.0] 字幕（sub-1）：比较两种接法的区别，重点看输出变化',
      '[00:02.0] 画面（evidence-frame-2000）：见紧随其后的图片',
      '[00:03.0] 画面（evidence-frame-3000）：见紧随其后的图片',
    ].join('\n'),
  });
  assert.ok(selected.includes('comparison'));
  assert.ok(selected.includes('visual-side-by-side'));
  assert.ok(selected.includes('priority-tags'));
});

test('catalogue explains optional selection and the semantic label rules', () => {
  const reference = buildOutputPatternReference({
    title: '模电课程',
    sequence: '[00:01.0] 字幕（sub-1）：KCL 公式',
  });
  assert.match(reference, /可选模板库与本段推荐/);
  assert.match(reference, /初筛推荐/);
  assert.match(reference, /图文就近/);
  assert.match(reference, /左右并列/);
  assert.match(reference, /三至四张/);
  assert.match(reference, /#重点/);
  assert.match(reference, /颜色只是语义提示/);
  assert.match(reference, /不要固定标题数量/);
  const processReference = buildOutputPatternReference({
    title: '信号处理步骤流程',
    sequence: '首先读取输入，接着完成转换，最后输出结果。',
  });
  assert.match(processReference, /Mermaid/, '流程模板的示例应包含可选 Mermaid 形式');
});

test('every generation request receives evidence-aware template recommendations', () => {
  const message = buildUserMessage({
    title: '模电测试课程',
    sequence: '[00:01.0] 字幕（sub-1）：KCL 节点电流方程',
  });
  assert.equal(PROMPT_VERSION, '3.11.0');
  assert.match(message, /可选模板库与本段推荐/);
  assert.match(message, /本段初筛推荐/);
  assert.match(message, /本段直接证据/);
  assert.match(message, /不能为套模板增加字段/);
  assert.match(SYSTEM, /先理解，再筛选模板，再形成成品/);
  assert.match(SYSTEM, /visualRequests.relatedTopic/);
  assert.match(SYSTEM, /visualRequests.alt/);
  assert.match(SYSTEM, /可验证的媒体时间/);
  assert.match(SYSTEM, /JSON 的 markdown 字段可以按需使用标准 Markdown，包括 Mermaid 代码围栏/);
});
