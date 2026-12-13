'use strict';

/**
 * Pure-function contract for the P1 follow-context strategy.
 *
 * Behavior: `compact` = latest 2 segments; `balanced` = latest 5; `full` = the entire note, subject to a character budget.
 * These values come from the product plan; they are not arbitrary implementation defaults.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  DEFAULT_CONTEXT_STRATEGY,
  STRATEGY_LIST,
  normalizeContextStrategy,
  selectNearContext,
  fitNearContextToInputBudget,
  splitParagraphs,
  noteBody,
} = require('../domain/follow-context');

const note = (body) => `---\nvideo: BV1xx\n---\n\n## 随堂笔记\n\n${body}\n`;

test('默认使用整篇上下文，未知或缺失的策略也回退到整篇', () => {
  assert.equal(DEFAULT_CONTEXT_STRATEGY, 'full');
  assert.deepEqual(STRATEGY_LIST, ['compact', 'balanced', 'full']);
  assert.equal(normalizeContextStrategy(undefined), 'full');
  assert.equal(normalizeContextStrategy('BALANCED'), 'balanced');
  assert.equal(normalizeContextStrategy('no-context'), 'full');
  assert.equal(normalizeContextStrategy('compact'), 'compact');
});

test('noteBody 只取随堂笔记小节，不混入 frontmatter 与用户其他小节', () => {
  const markdown = [
    '---',
    'video: BV1xx',
    '---',
    '',
    '## 随堂笔记',
    '',
    '正文第一段。',
    '',
    '## 我的其他笔记',
    '',
    '这里不该被带进上下文。',
    '',
  ].join('\n');
  const body = noteBody(markdown);
  assert.ok(body.includes('正文第一段'));
  assert.ok(!body.includes('video:'));
  assert.ok(!body.includes('这里不该被带进上下文'));
  assert.equal(noteBody('# 只有标题\n\n普通段落。'), '');
});

test('段落切分不切断围栏代码块，并跳过待核实 callout', () => {
  const body = [
    '第一段正文。',
    '',
    '```mermaid',
    'graph TD',
    '  A --> B',
    '```',
    '',
    '> [!question]- 待核实',
    '> - 这一步的符号没看清。',
    '',
    '最后一段正文。',
  ].join('\n');
  const paragraphs = splitParagraphs(body);
  assert.equal(paragraphs[0], '第一段正文。');
  assert.ok(paragraphs[1].includes('graph TD'), '围栏块必须保持完整');
  assert.ok(!paragraphs.some((paragraph) => paragraph.includes('待核实')), '核对元信息不回灌给模型');
  assert.equal(paragraphs[paragraphs.length - 1], '最后一段正文。');
});

test('三档策略分别回传 2 / 5 / 全部段落', () => {
  const body = Array.from({ length: 7 }, (_, index) => `第 ${index + 1} 段。`).join('\n\n');
  const markdown = note(body);

  const compact = selectNearContext(markdown, 'compact');
  assert.equal(compact.paragraphCount, 2);
  assert.ok(compact.text.includes('第 7 段'));
  assert.ok(compact.text.includes('第 6 段'));
  assert.ok(!compact.text.includes('第 5 段'));

  const balanced = selectNearContext(markdown, 'balanced');
  assert.equal(balanced.paragraphCount, 5);
  assert.ok(balanced.text.includes('第 3 段'));
  assert.ok(!balanced.text.includes('第 2 段'));

  const full = selectNearContext(markdown, 'full');
  assert.equal(full.paragraphCount, 7);
  assert.ok(full.text.includes('第 1 段'));
  assert.equal(full.truncated, false);
});

test('超出字符预算时从最早处裁剪，保留最近内容并标记截断', () => {
  const old = `${'旧内容'.repeat(100)}。`;
  const recent = '最新一段必须留下。';
  const result = selectNearContext(note(`${old}\n\n${recent}`), 'compact', { maxChars: 80 });
  assert.ok(result.text.includes('最新一段必须留下'));
  assert.ok(!result.text.includes('旧内容'.repeat(20)), '不能把超预算旧文全部带上');
  assert.equal(result.truncated, true);
  assert.equal(result.paragraphCount, 1);
});

test('空笔记与没有随堂笔记小节时返回空上下文', () => {
  assert.equal(selectNearContext('', 'balanced').text, '');
  assert.equal(selectNearContext('# 标题\n\n正文。', 'balanced').text, '');
});

test('full 不设隐藏字符上限，只有输入预算不足时才降级并记录', () => {
  const paragraphs = Array.from({ length: 40 }, (_, index) => (
    `第${index + 1}段${'完整上下文'.repeat(80)}。`
  )).join('\n\n');
  const markdown = note(paragraphs);
  const unlimited = fitNearContextToInputBudget({
    markdown,
    strategy: 'full',
    inputBudgetTokens: null,
    estimate: () => 1,
  });
  assert.equal(unlimited.paragraphCount, 40);
  assert.equal(unlimited.truncated, false);
  assert.equal(unlimited.budgetLimited, false);

  const limited = fitNearContextToInputBudget({
    markdown,
    strategy: 'full',
    inputBudgetTokens: 1200,
    estimate: (candidate) => candidate.text.length,
  });
  assert.equal(limited.requestedStrategy, 'full');
  assert.equal(limited.budgetLimited, true);
  assert.ok(limited.text.length < unlimited.text.length);
  assert.ok(limited.text.includes('第40段'), '预算裁剪必须优先保留最近内容');
  assert.equal(limited.fitsInputBudget, true);
});
