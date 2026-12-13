'use strict';

/**
 * Knowledge deduplication across adjacent segments (Task C).
 *
 * Unlike replay deduplication, these two segments are **continuous** and cover different time ranges.
 * The goal is to prevent the same worked example from being explained twice in full. Time overlap cannot be the criterion because the segments do not overlap.
 *
 * The implementation has two layers:
 *   1. Context layer: provide the recently written body to the model through `buildContextView`'s `recentBody`.
 *   2. Prompt layer: explicitly request only new steps while preventing over-aggressive deduplication.
 * This file verifies both layers and ensures that previous-content extraction does not include frontmatter or handwritten content.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { buildContextView, emptyContext } = require('../domain/course-context');
const { buildSystemPrompt } = require('../ai/prompts/follow-note');

test('前文正文进入上下文，并明确标注"不要重写"', () => {
  const ctx = emptyContext();
  ctx.currentSectionId = 'sec-1';
  ctx.currentSectionTitle = '例题2：用高斯定律求无限长带电直线的电场';
  const view = buildContextView(ctx, {
    recentBody: '老师先提出，处理这道例题的第一个问题是这个面应该怎么选。做法是选择圆柱的表面。',
  });
  assert.ok(view.includes('已写入的最近正文'), '必须有一段明确的"已写入"区块');
  assert.ok(view.includes('不要重写'), '必须明确告诉模型不要重写这些内容');
  assert.ok(view.includes('选择圆柱的表面'), '前文内容本身要在');
});

test('没有前文时不产生空的"最近正文"区块', () => {
  const view = buildContextView(emptyContext(), { recentBody: '' });
  assert.ok(!view.includes('已写入的最近正文'), '首次生成不该出现空的已写入区块');
});

test('前文超预算时保留尾部（最近内容更相关）', () => {
  const long = `${'旧内容'.repeat(500)}最新一句`;
  const view = buildContextView(emptyContext(), { recentBody: long, recentBudget: 200 });
  assert.ok(view.includes('前文已截断'), '超预算要有明确标记');
  assert.ok(view.includes('最新一句'), '必须保住最近的内容');
  // After truncation, the retained body should not exceed the budget by much, excluding markers and headings.
  const body = view.split('前文已截断）')[1] || '';
  assert.ok(body.length < 260, `截断后正文应接近预算，实得 ${body.length} 字符`);
  assert.ok(!view.includes('旧内容'.repeat(300)), '不能把整段旧内容都带上');
});

test('提示词要求只写新增步骤，明确禁止重复整题', () => {
  const p = buildSystemPrompt();
  assert.ok(/完整笔记/.test(p), '提示词要引用完整笔记区块');
  assert.ok(/只写新增内容/.test(p), '必须要求只写新增');
  assert.ok(/不得复述/.test(p), '必须禁止复述已写内容');
  assert.ok(/例题/.test(p), '必须点名例题场景');
});

test('提示词同时禁止过度去重，保护完整推导链', () => {
  const p = buildSystemPrompt();
  // A prompt simplification on 2026-12-11 removed the standalone subsection and moved the rule into step 2 of the workflow.
  // The assertion changed from checking whether a heading exists to checking whether the constraint remains.
  assert.ok(/不同推导步骤不是重复/.test(p), '不同推导步骤必须保留');
  assert.ok(/不得为了去重丢掉推导链/.test(p), '明确禁止为去重丢内容');
  // The prompt must still address the four-step derivation explicitly required by C4.
  assert.ok(/推导/.test(p), '提示词应覆盖推导场景');
});

test('纯重复片段允许极短连接说明，而不是重写整段', () => {
  const p = buildSystemPrompt();
  assert.ok(/一句衔接/.test(p), '纯重复时应允许简短说明');
});

test('老师纠正前文时必须标注修正关系', () => {
  const p = buildSystemPrompt();
  assert.ok(/更正/.test(p), '纠正关系必须显式标注');
});

test('大纲是结构基线，不是可选建议', () => {
  const p = buildSystemPrompt();
  assert.match(p, /课程大纲是这门课的结构基线/);
  assert.match(p, /沿用该节标题与顺序/);
});
