'use strict';

/**
 * Cross-segment image deduplication before commit (real-device regression observed on 2026-12-11).
 *
 * Real-device sample: a 5.7 KB in-class note contained 18 image references but only 11 unique images.
 * `sha256-33128c894be8caf0` appeared twice, and `sha256-b0383aca98d3261a` appeared three times.
 *
 * The cause was not duplicate insertion by the program; the **model copied existing `![[...]]` embeds from the prior note body**.
 * These paths are valid and pass the allowlist, but the model does not know that the image is already in the note.
 * It therefore repeats the embed in every segment. `insertImages` deduplicates only assets it inserts from `visualRequests`.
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
