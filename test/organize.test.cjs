'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { countOccurrences, validatePlan, applyDeletions, validateOrganize, buildDiffPreview } = require('../note/organize');

const NOTE = `## 随堂笔记

- **00:34** [跳转](x)

  ### 与运算

  与运算要求两者都为 1。

  $$Y = A\\cdot B$$

- **01:12** [跳转](x)

  ### 或运算

  或运算只要一个为 1。

  与运算要求两者都为 1。

- **02:00** [跳转](x)

  ### 非运算

  非运算取反。
`;

test('精确出现次数统计，超过一次即返回 2', () => {
  assert.equal(countOccurrences('abcabc', 'abc'), 2);
  assert.equal(countOccurrences('abc', 'x'), 0);
  assert.equal(countOccurrences('abc', ''), 0);
});

test('只出现一次的删除建议被接受', () => {
  const plan = { deletions: [{ exact: '非运算取反。', segmentId: 'seg-c', reason: '与前面重复' }] };
  const result = validatePlan(NOTE, plan);
  assert.equal(result.ok, true);
  assert.equal(result.accepted.length, 1);
});

test('出现两次的删除建议被拒绝——includes 无法区分该删哪一处', () => {
  const plan = { deletions: [{ exact: '与运算要求两者都为 1。', segmentId: 'seg-b' }] };
  const result = validatePlan(NOTE, plan);
  assert.equal(result.ok, false);
  assert.equal(result.rejected[0].reason, 'MATCH_NOT_UNIQUE');
});

test('找不到的删除建议被拒绝', () => {
  const plan = { deletions: [{ exact: '这句话原文里没有。' }] };
  const result = validatePlan(NOTE, plan);
  assert.equal(result.rejected[0].reason, 'MATCH_NOT_FOUND');
});

test('不属于插件所有的内容不做删除——手写段落受保护', () => {
  const plan = { deletions: [{ exact: '手写批注。' }] };
  const raw = `${NOTE}\n手写批注。\n`;
  const result = validatePlan(raw, plan, { ownedText: NOTE });
  assert.equal(result.ok, false);
  assert.equal(result.rejected[0].reason, 'NOT_OWNED_BY_PLUGIN');
});

test('空 exact 与非法标题被拒绝', () => {
  const result = validatePlan(NOTE, {
    deletions: [{ exact: '   ' }],
    chapters: [{ title: '', sections: ['seg-a'] }, { title: '含\n换行', sections: ['seg-a'] }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.rejected.filter((r) => r.reason === 'EMPTY').length, 1);
  assert.equal(result.rejected.filter((r) => r.reason === 'INVALID_TITLE').length, 1);
});

test('没有任何可执行建议时不算成功', () => {
  const result = validatePlan(NOTE, { deletions: [], chapters: [] });
  assert.equal(result.ok, false);
  assert.ok(result.rejected.some((r) => r.reason === 'NO_ACTIONABLE_SUGGESTION'));
});

test('应用删除后正文减少且不残留空行', () => {
  const plan = validatePlan(NOTE, { deletions: [{ exact: '非运算取反。' }] });
  const after = applyDeletions(NOTE, plan.accepted);
  assert.ok(!after.includes('非运算取反。'));
  assert.ok(after.includes('或运算只要一个为 1。'));
  assert.ok(!/\n{3,}/.test(after), '不应残留连续空行');
});

test('校验门：字数变化超过 10% 被拒绝', () => {
  const after = NOTE.replace('非运算取反。', '').repeat(3);
  const result = validateOrganize(NOTE, after);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.includes('字数变化')));
});

test('校验门：时间锚数量变化被拒绝', () => {
  const after = NOTE.replace('- **02:00** [跳转](x)\n\n', '');
  const result = validateOrganize(NOTE, after);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.includes('时间锚')));
});

test('校验门：公式块数量变化被拒绝', () => {
  const after = NOTE.replace('$$Y = A\\cdot B$$', 'Y = A*B');
  const result = validateOrganize(NOTE, after);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.includes('公式块')));
});

test('校验门：正常删除通过，并记录前后摘要', () => {
  const after = applyDeletions(NOTE, [{ exact: '非运算取反。' }]);
  const result = validateOrganize(NOTE, after, { maxCharDeltaRatio: 0.2 });
  assert.equal(result.ok, true);
  assert.notEqual(result.beforeDigest, result.afterDigest);
});

test('差异预览给出上下文，便于用户确认删什么', () => {
  const preview = buildDiffPreview(NOTE, [{ exact: '非运算取反。', segmentId: 'seg-c', reason: '重复' }]);
  assert.equal(preview[0].exact, '非运算取反。');
  assert.ok(preview[0].context.includes('非运算'));
});

test('空结果被拒绝，绝不用空文件覆盖', () => {
  const result = validateOrganize(NOTE, '   ');
  assert.equal(result.ok, false);
  assert.ok(result.reasons.includes('结果为空'));
});
