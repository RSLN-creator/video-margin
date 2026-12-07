const assert = require('node:assert/strict');
const { test } = require('node:test');
const { previousBody } = require('../application/pipeline-coordinator');

test('previousBody 只取随堂笔记小节，不混入 frontmatter 与其它小节', () => {
  const md = [
    '---',
    'video: "https://example.com/v"',
    '---',
    '',
    '## 随堂笔记',
    '',
    '  （用户手写的一句话）',
    '',
    '### 例题2',
    '',
    '老师先提出这个面应该怎么选。',
    '',
    '## 我的其他笔记',
    '',
    '这里不该被带进上下文。',
    '',
  ].join('\n');
  const body = previousBody(md);
  assert.ok(body.includes('这个面应该怎么选'), '要取到随堂笔记正文');
  assert.ok(!body.includes('video:'), '不能带 frontmatter');
  assert.ok(!body.includes('这里不该被带进上下文'), '不能带其它小节');
});

test('没有随堂笔记小节时返回空串，而不是整份文件', () => {
  const md = '# 标题\n\n随便写点东西。\n';
  assert.equal(previousBody(md), '');
});

test('空输入安全', () => {
  assert.equal(previousBody(''), '');
  assert.equal(previousBody(null), '');
  assert.equal(previousBody(undefined), '');
});
