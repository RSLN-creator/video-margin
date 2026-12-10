'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { COPY_LIMITS, characterCount, compactText, compactErrorDetail, formatErrorNotice } = require('../ui/message-policy');

test('UI copy length counts Unicode code points and normalizes whitespace', () => {
  assert.equal(characterCount('课程🎓A'), 4);
  assert.equal(compactText('  打开\n媒体  ', 8), '打开 媒体');
});

test('error detail is single-line and bounded', () => {
  const detail = compactErrorDetail(new Error('网络\n连接失败'.repeat(8)));
  assert.ok(characterCount(detail) <= COPY_LIMITS.errorDetail);
  assert.ok(!detail.includes('\n'));
  assert.equal(compactErrorDetail(new Error('磁盘已满')), '磁盘已满');
});

test('error Notice follows action, reason and next-step order within the global limit', () => {
  const notice = formatErrorNotice('生成复习卡', new Error('模型连接超时，请检查网络与服务状态'.repeat(3)), '检查网络后重试');
  assert.match(notice, /^生成复习卡失败：/);
  assert.match(notice, /；检查网络后重试$/);
  assert.ok(characterCount(notice) <= COPY_LIMITS.notice);
});

test('error Notice uses a fallback and bounds overlong action labels', () => {
  const notice = formatErrorNotice('一个很长的错误动作名称', null, '查看诊断');
  assert.match(notice, /失败：未知错误；查看诊断$/);
  assert.ok(characterCount(notice) <= COPY_LIMITS.notice);
});
