'use strict';

/**
 * 分区驱动的笔记架构：音乐/游戏/生活等分区按记录写，知识区按知识写。
 *
 * 真实问题：同一份提示词对翻唱视频也要求"只写知识点"，模型只能写出
 * 「本段暂无学科知识」或者把歌词当知识点；反过来，知识区视频又会被写成
 * 流水账。分区是平台给出的免费信号，先看它再决定架构。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { SHAPES, decideNoteShape } = require('../domain/note-shape');
const { buildUserMessage } = require('../ai/prompts/follow-note');

test('音乐分区按记录型组织，不按学科形态', () => {
  const result = decideNoteShape({ title: '又到了白色相簿的季节——翻唱「届かない恋」', partition: '音乐' });
  assert.equal(result.shape, SHAPES.RECORD);
  assert.equal(result.noteType, 'record');
});

test('游戏分区同样走记录型', () => {
  assert.equal(decideNoteShape({ title: '某游戏实况 第 3 期', partition: '游戏' }).noteType, 'record');
});

test('知识区仍然按学科形态，不被记录型覆盖', () => {
  const result = decideNoteShape({ title: '《线性代数》4小时速成课', partition: '知识', partTitles: ['1.1 行列式的概念'] });
  assert.equal(result.shape, SHAPES.DEFINITION_FORMULA);
  assert.equal(result.noteType, 'knowledge');
});

test('视频元信息进入请求，分区与 UP 主决定架构', () => {
  const message = buildUserMessage({
    title: '翻唱「届かない恋」',
    videoMeta: { partition: '音乐', uploader: '某 UP', description: '现场翻唱' },
    sequence: '[00:12] 字幕：気づけば いつのまにか',
  });
  assert.match(message, /## 视频元信息/);
  assert.match(message, /分区：音乐/);
  assert.match(message, /UP 主：某 UP/);
  assert.match(message, /记录/, '音乐分区应给记录型建议');
});

test('热门评论进入请求，但明确不是课堂事实', () => {
  const message = buildUserMessage({
    title: '模电 第1课',
    videoMeta: { partition: '知识', comments: [{ text: '这块太难了' }, { text: '老师讲得好' }] },
    sequence: '[00:12] 字幕：参考方向',
  });
  assert.match(message, /## 热门评论/);
  assert.match(message, /这块太难了/);
  assert.match(message, /不是课堂事实/, '必须写明评论不是课堂事实');
});

test('没有评论时不产生空评论块', () => {
  const message = buildUserMessage({ title: 'x', videoMeta: { partition: '知识', comments: [] }, sequence: '[00:01] 字幕：x' });
  assert.doesNotMatch(message, /## 热门评论/);
});

test('多领域矩阵：知识区细分不被判成记录型', () => {
  const cases = [
    { title: '计算机 · Python 变量与类型', partition: '知识', expect: 'knowledge' },
    { title: '历史 · 明朝灭亡的原因', partition: '知识', expect: 'knowledge' },
    { title: '日语 N2 语法 ばかり', partition: '知识', expect: 'knowledge' },
    { title: '四级阅读 段落匹配', partition: '知识', expect: 'knowledge' },
    { title: '模电 单级放大电路', partition: '知识', expect: 'knowledge' },
    { title: '翻唱 届かない恋', partition: '音乐', expect: 'record' },
    { title: '家常菜 红烧肉', partition: '美食', expect: 'record' },
  ];
  for (const item of cases) {
    const result = decideNoteShape({ title: item.title, partition: item.partition });
    assert.equal(result.noteType, item.expect, `${item.title} 应判为 ${item.expect}`);
  }
});
