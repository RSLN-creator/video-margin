'use strict';

/**
 * Course outline: plan globally before generating individual segments.
 *
 * Observed problem: when generating segments independently, each segment sees only its own few minutes, so the course framework is repeatedly introduced
 * and chapter titles become inconsistent. A course-wide outline is more effective than adding ten "do not repeat" instructions to the prompt.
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

test('大纲请求包含课程身份、跨时间字幕与输出格式，不夹带学科提示', () => {
  const message = outline.buildOutlineMessage(rows, '模电 第1课', {
    partition: '知识',
    uploader: 'CharlieIC',
    description: '模电期末速成，覆盖所有考点',
    partTitle: '1. 引言与电路基础',
    comments: ['希望讲一下三极管'],
  });
  assert.match(message, /课程：模电 第1课/);
  assert.match(message, /分区：知识/);
  assert.match(message, /UP 主：CharlieIC/);
  assert.match(message, /简介：模电期末速成/);
  assert.match(message, /热门评论/);
  assert.match(message, /第0句字幕/);
  assert.match(message, /"outline"/);
  assert.match(message, /"plan"/);
  assert.match(message, /"visualPolicy"/);
  assert.match(message, /不要按学科常识补/);
});

test('长课程字幕按首中尾采样，不把预算全花在开场', () => {
  const longRows = Array.from({ length: 600 }, (_, index) => ({
    startMs: index * 30000,
    text: `MARK-${index} ${'课程内容'.repeat(50)}`,
  }));
  const message = outline.buildOutlineMessage(longRows, '六小时课程');
  assert.match(message, /MARK-0 /);
  assert.match(message, /MARK-300 /);
  assert.match(message, /MARK-599 /);
  assert.ok(message.length < 70000);
  assert.match(message, /跨时间段省略/);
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
  assert.match(text, /### 知识框架/);
  assert.match(text, /^- \*\*KCL\*\*（20–60s）：流入=流出；列方程/m);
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
  assert.match(text, /课程笔记结构基线/);
  assert.match(text, /笔记类型：knowledge/);
  assert.match(text, /图片策略：internal-first/);
  assert.match(text, /KCL/);
});

test('明显身份冲突会被纠正：模电不能落成记录型，搞笑短片不能落成知识型', () => {
  const knowledge = outline.formatOutline(JSON.stringify({
    plan: { noteType: 'record', organization: '按发生顺序记录' },
    outline: [{ title: '参考方向' }],
  }), {
    title: '模电期末速成',
    videoMeta: { description: '模拟电子技术基础，覆盖电路定理与公式推导' },
  });
  assert.match(knowledge, /笔记类型：knowledge/);

  const record = outline.formatOutline(JSON.stringify({
    plan: { noteType: 'knowledge', organization: '按知识点讲解' },
    outline: [{ title: '考试开始' }],
  }), {
    title: '第一次毫无准备参加四六级考试be like',
    videoMeta: { partition: '搞笑', description: 'AI生成的恶搞短片' },
  });
  assert.match(record, /笔记类型：record/);
});

test('大纲进入用户消息，并作为必须沿用的硬结构', () => {
  const message = buildUserMessage({
    title: '模电 第1课',
    sequence: '[字幕] KCL 流入等于流出',
    outline: '- KCL（20–60s）：流入=流出',
  });
  assert.match(message, /## 课程笔记结构基线/);
  assert.match(message, /KCL（20–60s）/);
  assert.match(message, /不得改名或另起同义标题/);
});

test('NotePlan 优先读取 hotComments，并兼容旧 comments 字段', () => {
  const current = outline.buildOutlineMessage(
    Array.from({ length: 20 }, (_, i) => ({ startMs: i * 1000, text: `第 ${i + 1} 句` })),
    '课程',
    { hotComments: [{ text: '观众说这部分很难' }], comments: [{ text: '旧评论' }] },
  );
  assert.match(current, /观众说这部分很难/);
  assert.doesNotMatch(current, /旧评论/);

  const legacy = outline.buildOutlineMessage(
    Array.from({ length: 20 }, (_, i) => ({ startMs: i * 1000, text: `第 ${i + 1} 句` })),
    '课程',
    { comments: [{ text: '旧评论仍兼容' }] },
  );
  assert.match(legacy, /旧评论仍兼容/);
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

test('合法 JSON 包在 Markdown 代码围栏里也必须完整解析', () => {
  const fenced = '```json\n' + JSON.stringify({
    plan: { noteType: 'knowledge', organization: '按反馈类型' },
    outline: [{ title: '反馈的基本概念', points: ['正反馈与负反馈'], startSec: 0, endSec: 80 }],
  }) + '\n```';
  const text = outline.formatOutline(fenced);
  assert.match(text, /笔记类型：knowledge/);
  assert.match(text, /\*\*反馈的基本概念\*\*/);
});

test('字幕足够但模型大纲失败时有非空兜底基线', () => {
  const text = outline.fallbackOutline({ title: '反馈', rows });
  assert.match(text, /反馈/);
  assert.match(text, /\*\*反馈\*\*/);
  assert.equal(outline.fallbackOutline({ title: '反馈', rows: rows.slice(0, 3) }), '');
});
