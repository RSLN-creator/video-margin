'use strict';

/**
 * 提交前的跨段图片去重（2026-12-11 真机缺陷）。
 *
 * 真机样例：一篇 5.7KB 的随堂笔记里 18 处图片引用，只有 11 张唯一图片；
 * 同一张 `sha256-33128c894be8caf0` 出现两次、`sha256-b0383aca98d3261a` 三次。
 *
 * 根因不是程序重复插入，而是**模型照抄了历史正文里的 `![[...]]`**：
 * 这些引用路径合法，能通过白名单校验，但 models 看不到"这张图已经在笔记里"，
 * 于是每段又写一遍。insertImages 的去重只覆盖它自己按 visualRequests 插入的资产。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { dropExistingEmbeds } = require('../note/visual-embedder');

const NOTE = [
  '## 随堂笔记',
  '',
  '课程框架由三部分组成。',
  '',
  '![[Video Notes/_assets/c/sha256-aaaaaaaaaaaaaaaa.png]]',
  '',
  '第二段正文。',
].join('\n');

test('草稿里与笔记重复的图片引用会被删掉', () => {
  const draft = [
    '这套速成课覆盖 39 篇真题。',
    '',
    '![[Video Notes/_assets/c/sha256-aaaaaaaaaaaaaaaa.png]]',
  ].join('\n');
  const result = dropExistingEmbeds(draft, NOTE);
  assert.equal(result.markdown.includes('sha256-aaaaaaaaaaaaaaaa'), false);
  assert.equal(result.removed.length, 1);
  assert.match(result.removed[0].reason, /已在笔记中/);
  assert.equal(result.markdown.includes('39 篇真题'), true, '正文不能被误删');
  assert.equal(result.markdown.includes('\n\n\n'), false, '不能留下成堆空行');
});

test('同一段里重复的图片只留第一处', () => {
  const draft = [
    '![[Video Notes/_assets/c/sha256-bbbbbbbbbbbbbbbb.png]]',
    '',
    '中间正文。',
    '',
    '![[Video Notes/_assets/c/sha256-bbbbbbbbbbbbbbbb.png]]',
  ].join('\n');
  const result = dropExistingEmbeds(draft, '## 随堂笔记');
  assert.equal((result.markdown.match(/sha256-bbbbbbbbbbbbbbbb/g) || []).length, 1);
  assert.equal(result.removed.length, 1);
  assert.match(result.removed[0].reason, /本段重复/);
});

test('笔记里没有的图片保持原样，不影响第一次插入', () => {
  const draft = '正文。\n\n![[Video Notes/_assets/c/sha256-cccccccccccccccc.png]]';
  const result = dropExistingEmbeds(draft, NOTE);
  assert.equal(result.markdown, draft);
  assert.equal(result.removed.length, 0);
});

test('非 sha256 命名的引用不动（没有稳定身份可判定重复）', () => {
  const draft = '正文。\n\n![[some-other-image.png]]';
  const result = dropExistingEmbeds(draft, '![[some-other-image.png]]');
  assert.equal(result.markdown, draft);
});
