'use strict';

/**
 * Note-shape classification: the same rules should produce different structures for different courses; do not hard-code a single template.
 *
 * Course titles come from real Bilibili courses (linear algebra crash course, advanced mathematics crash course, and CET-4 translation).
 * They verify that language lessons produce phrase lists, STEM lessons produce definitions and formulas, humanities lessons produce arguments, and tutorials produce steps.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { SHAPES, decideNoteShape, shapeSuggestion } = require('../domain/note-shape');

test('线性代数速成课 → 定义/公式形态，短笔记', () => {
  const result = decideNoteShape({
    title: '《线性代数》4小时速成课 | 翰林苑长',
    partTitles: ['1.1 行列式的概念', '1.3 行列式按行（列）展开公式', '2.1 矩阵的运算'],
  });
  assert.equal(result.shape, SHAPES.DEFINITION_FORMULA);
  assert.equal(result.length, 'short');
  assert.ok(result.confidence > 0.5, `置信度应可解释，实得 ${result.confidence}`);
  assert.ok(result.reasons.some((line) => line.includes('线性代数')));
});

test('四级翻译课 → 短语表，而不是散文', () => {
  const result = decideNoteShape({
    title: '30分钟速成，四级翻译（考前10天救命）！',
    sequence: '第一个高频短语是 attach great importance to，中文就是重视',
  });
  assert.equal(result.shape, SHAPES.PHRASE_TABLE);
  assert.equal(result.length, 'short');
});

test('法制史串讲 → 论证形态', () => {
  const result = decideNoteShape({
    title: '法制史 期末串讲 2小时',
    partTitles: ['夏商西周的法律', '秦汉法制', '唐宋变革'],
  });
  assert.equal(result.shape, SHAPES.ARGUMENT);
});

test('软件安装教程 → 步骤形态', () => {
  const result = decideNoteShape({
    title: 'Obsidian 插件安装与配置教程',
    partTitles: ['安装', '配置同步', '排查报错'],
  });
  assert.equal(result.shape, SHAPES.STEPS);
});

test('娱乐/翻唱类没有学科信号 → 通用形态，不硬套模板', () => {
  const result = decideNoteShape({ title: '又到了白色相簿的季节——翻唱「届かない恋」' });
  assert.equal(result.shape, SHAPES.GENERAL);
  assert.equal(result.confidence, 0);
  assert.match(shapeSuggestion(result), /通用形态/);
});

test('搞笑/娱乐分区优先识别为记录型，不被标题里的考试词带成知识课', () => {
  const result = decideNoteShape({
    title: '第一次毫无准备参加四六级考试be like',
    sequence: '英语听力 四级 考试 听力开始',
    partition: '搞笑',
  });
  assert.equal(result.noteType, 'record');
  assert.equal(result.shape, SHAPES.RECORD);
});

test('英文关键词按词边界匹配，不能被别的单词前缀带偏', () => {
  // `gre` must not match `great`; classify a note as language-focused only when strong English-language signals are present.
  const result = decideNoteShape({ title: 'Great Expectations 读书会', sequence: 'we talked about great expectations' });
  assert.notEqual(result.domain, 'language');
});

test('形态建议必须写清依据与篇幅，不能只给一个标签', () => {
  const result = decideNoteShape({ title: '高等数学（上）期末速成', partTitles: ['第一课 极限', '导数与微分'] });
  const text = shapeSuggestion(result);
  assert.match(text, /定义 \/ 公式/);
  assert.match(text, /依据：/);
  assert.match(text, /篇幅建议/);
});
