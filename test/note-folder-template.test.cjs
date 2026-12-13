'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolveNoteFolderPath } = require('../logic');

test('课程目录模板：{{course}} 用清洗后的课程名建子目录', () => {
  assert.equal(resolveNoteFolderPath('Video Notes', '模电'), 'Video Notes');
  assert.equal(resolveNoteFolderPath('Video Notes/{{course}}', '模电/速成'), 'Video Notes/模电-速成');
  assert.equal(resolveNoteFolderPath('{{course}}', ''), '未命名课程');
});

test('未知或未闭合占位符整条拒绝，不静默删掉', () => {
  assert.throws(() => resolveNoteFolderPath('Video Notes/{{titel}}', '模电'), /占位符/);
  assert.throws(() => resolveNoteFolderPath('Video Notes/{{course', '模电'), /占位符/);
});
