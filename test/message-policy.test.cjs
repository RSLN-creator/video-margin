'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { COPY_LIMITS, characterCount, normalizeText, compactErrorDetail, formatErrorNotice } = require('../ui/message-policy');

test('UI copy length counts Unicode code points and normalizes whitespace', () => {
  assert.equal(characterCount('课程🎓A'), 4);
  assert.equal(normalizeText('  打开\n媒体  '), '打开 媒体');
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

test('curated action and next-step text fail validation instead of being clipped', () => {
  assert.throws(() => formatErrorNotice('一个很长的错误动作名称', null, '查看诊断'), /error action exceeds/);
  assert.throws(() => formatErrorNotice('恢复播放', null, '请先检查网络和设置然后重新尝试'), /error next step exceeds/);
});
