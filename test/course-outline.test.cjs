'use strict';

/**
 * 课程大纲：全局先规划，再按段写。
 *
 * 真实问题：分段生成时每段只看到自己那几分钟，同一门课的框架被反复介绍、
 * 章节名各写各的。给一份全课大纲，比在提示词里加十条"不要重复"更有效。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const outline = require('../ai/course-outline');
const { buildUserMessage } = require('../ai/prompts/follow-note');

const rows = Array.from({ length: 24 }, (_, i) => ({ startMs: i * 15000, text: `第${i}句字幕，讲 KCL` }));

test('字幕太少时不值得单独规划一次大纲', () => {
  assert.equal(outline.shouldBuildOutline(rows.slice(0, 5)), false);
  assert.equal(outline.shouldBuildOutline(rows), true);
});

test('大纲请求只包含真实字幕与输出格式，不夹带学科提示', () => {
  const message = outline.buildOutlineMessage(rows, '模电 第1课');
  assert.match(message, /课程：模电 第1课/);
  assert.match(message, /第0句字幕/);
  assert.match(message, /"outline"/);
  assert.match(message, /"plan"/);
  assert.match(message, /"visualPolicy"/);
  assert.match(message, /不要按学科常识补/);
});

test('大纲解析：结构不对时返回空串，绝不抛错', () => {
  assert.equal(outline.formatOutline('not json'), '');
  assert.equal(outline.formatOutline(JSON.stringify({ outline: [] })), '');
  assert.equal(outline.formatOutline(JSON.stringify({ outline: [{ points: ['没有标题'] }] })), '');
});

test('大纲渲染成可读条目，带时间与要点', () => {
  const text = outline.formatOutline(JSON.stringify({
    outline: [{ title: 'KCL', points: ['流入=流出', '列方程'], startSec: 20, endSec: 60 }],
  }));
  assert.match(text, /^- KCL（20–60s）：流入=流出；列方程/);
});

test('课程级笔记计划进入同一份大纲参考，但不是固定模板', () => {
  const text = outline.formatOutline(JSON.stringify({
    plan: {
      noteType: 'knowledge',
      organization: '按电路模型、定律和例题推进',
      length: 'medium',
      visualPolicy: 'internal-first',
      visualFocus: ['电路结构', '题图'],
    },
    outline: [{ title: 'KCL', points: ['流入=流出'], startSec: 20, endSec: 60 }],
  }));
  assert.match(text, /课程笔记计划/);
  assert.match(text, /笔记类型：knowledge/);
  assert.match(text, /图片策略：internal-first/);
  assert.match(text, /KCL/);
});

test('大纲进入用户消息，但不是硬性结构', () => {
  const message = buildUserMessage({
    title: '模电 第1课',
    sequence: '[字幕] KCL 流入等于流出',
    outline: '- KCL（20–60s）：流入=流出',
  });
  assert.match(message, /## 课程笔记计划与大纲/);
  assert.match(message, /KCL（20–60s）/);
  assert.match(message, /优先遵循/);
});

test('大纲 JSON 被截断时保留已完整的部分，不整份丢弃', () => {
  const truncated = '{"outline":[{"title":"课程导学","points":["九节"],"startSec":1,"endSec":108},{"title":"复习范围","points":["五个方面"';
  const text = outline.formatOutline(truncated);
  assert.match(text, /课程导学/, '已完整的条目要保留');
  assert.ok(text.length > 0, '不能因为尾部截断就返回空');
});

test('输出里夹着说明文字时仍能抽出标题', () => {
  const messy = '好的，大纲如下：{"outline": [ {"title":"参考方向" , "points": ["p"]';
  assert.match(outline.formatOutline(messy), /参考方向/);
});

