'use strict';

/**
 * 相邻片段知识去重（任务 C）。
 *
 * 与重播去重不同：这里两个片段是**连续**的、不同时间的内容，
 * 要解决的是"同一道例题被完整讲两遍"。判据不能是时间重叠（它们不重叠）。
 *
 * 实现分两层：
 *   1. 上下文层：把已写入的最近正文交给模型（buildContextView 的 recentBody）。
 *   2. 提示词层：明确要求只写新增步骤，同时禁止过度去重。
 * 本文件验证这两层都到位，且前文提取不会把 frontmatter / 手写内容混进去。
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
  // 截断后保留的正文不应超过预算太多（不含标记与标题）
  const body = view.split('前文已截断）')[1] || '';
  assert.ok(body.length < 260, `截断后正文应接近预算，实得 ${body.length} 字符`);
  assert.ok(!view.includes('旧内容'.repeat(300)), '不能把整段旧内容都带上');
});

test('提示词要求只写新增步骤，明确禁止重复整题', () => {
  const p = buildSystemPrompt();
  assert.ok(/已写入的最近正文/.test(p), '提示词要引用这个区块名');
  assert.ok(/只写.*新增/.test(p) || /只写\*\*新增/.test(p), '必须要求只写新增');
  assert.ok(/不要.*复述|不要.*重写/.test(p), '必须禁止复述已写内容');
  assert.ok(/例题/.test(p), '必须点名例题场景');
});

test('提示词同时禁止过度去重，保护完整推导链', () => {
  const p = buildSystemPrompt();
  // 2026-12-11 做过一次提示词减法：不再单列小节，规则并入流程第 2 步。
  // 判据从"有没有这个标题"改成"这条约束还在不在"。
  assert.ok(/不同推导步骤不是重复/.test(p), '不同推导步骤必须保留');
  assert.ok(/不得为了去重丢掉推导链/.test(p), '明确禁止为去重丢内容');
  // 需求 C4 明确点名的四段推导，提示词里要能对上
  assert.ok(/选面|选.*面/.test(p), '提示词应体现"选面"这一步的存在');
});

test('纯重复片段允许极短连接说明，而不是重写整段', () => {
  const p = buildSystemPrompt();
  assert.ok(/没有新增内容|极短的连接说明/.test(p), '纯重复时应允许简短说明');
});

test('老师纠正前文时必须标注修正关系', () => {
  const p = buildSystemPrompt();
  assert.ok(/更正前文|纠正/.test(p), '纠正关系必须显式标注');
});
