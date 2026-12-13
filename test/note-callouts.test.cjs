'use strict';

/** Verify note-level consolidation into one callout, with exact deduplication and limit-based summarization. */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mergeNoteCallouts } = require('../note/note-callouts');

const sample = [
  '## 随堂笔记',
  '',
  '### A',
  '',
  '正文A',
  '',
  '> [!question]- 待核实',
  '> - 疑点1',
  '',
  '### B',
  '',
  '正文B',
  '',
  '> [!question]- 待核实',
  '> - 疑点2',
  '> - 疑点1',
  '',
].join('\n');

test('多个 callout 收拢成一条，条目去重', () => {
  const out = mergeNoteCallouts(sample);
  assert.equal((out.match(/\[!question\]/g) || []).length, 1);
  assert.equal((out.match(/疑点1/g) || []).length, 1, '重复条目要去重');
  assert.match(out, /疑点2/);
});

test('正文一个字不动', () => {
  const out = mergeNoteCallouts(sample);
  for (const keep of ['## 随堂笔记', '### A', '正文A', '### B', '正文B']) {
    assert.ok(out.includes(keep), `应保留 ${keep}`);
  }
});

test('没有 callout 时原样返回', () => {
  const plain = '## 随堂笔记\n\n正文';
  assert.equal(mergeNoteCallouts(plain), plain);
});

test('条目再多也只收进一个 callout，且不丢任何原始疑点', () => {
  const many = ['> [!question]- 待核实', ...Array.from({ length: 20 }, (_, i) => `> - 第${i}类问题内容 ${i}`)].join('\n');
  const out = mergeNoteCallouts(many);
  const items = out.split('\n').filter((l) => l.startsWith('> - '));
  assert.equal(items.length, 20, '收拢块数不等于删除疑点');
  assert.match(out, /第0类问题内容 0/);
  assert.match(out, /第19类问题内容 19/);
  assert.doesNotMatch(out, /另有 \d+ 处/);
});
