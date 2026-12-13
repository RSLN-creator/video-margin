'use strict';

/**
 * Production requests carry video identity and audience context without receiving
 * a predefined content shape from a rule engine. The course-level NotePlan, media
 * metadata, and evidence inform the model's knowledge/record/mixed classification.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildUserMessage } = require('../ai/prompts/follow-note');

test('视频元信息进入请求，但不再由生产规则预判架构', () => {
  const message = buildUserMessage({
    title: '翻唱「届かない恋」',
    videoMeta: { partition: '音乐', uploader: '某 UP', description: '现场翻唱' },
    sequence: '[00:12] 字幕：気づけば いつのまにか',
  });
  assert.match(message, /## 视频元信息/);
  assert.match(message, /分区：音乐/);
  assert.match(message, /UP 主：某 UP/);
  assert.doesNotMatch(message, /本门课的笔记形态建议/);
  assert.match(message, /自行决定本段真正适合的笔记结构/);
});

test('热门评论优先使用 hotComments，并明确不是课堂事实', () => {
  const message = buildUserMessage({
    title: '模电 第1课',
    videoMeta: {
      partition: '知识',
      comments: [{ text: '旧字段不应优先' }],
      hotComments: [{ text: '这块太难了' }, { text: '老师讲得好' }],
    },
    sequence: '[00:12] 字幕：参考方向',
  });
  assert.match(message, /## 热门评论/);
  assert.match(message, /这块太难了/);
  assert.doesNotMatch(message, /旧字段不应优先/);
  assert.match(message, /不是课堂事实/, '必须写明评论不是课堂事实');
});

test('没有评论时不产生空评论块', () => {
  const message = buildUserMessage({ title: 'x', videoMeta: { partition: '知识', comments: [] }, sequence: '[00:01] 字幕：x' });
  assert.doesNotMatch(message, /## 热门评论/);
});
