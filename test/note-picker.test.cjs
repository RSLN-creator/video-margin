'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MediaAdapter } = require('../adapters/obsidian-media');

function makeAdapter() {
  const adapter = new MediaAdapter({ app: {} });
  adapter.plugin = { app: {} };
  return adapter;
}

test('pickNote 在纯 Node 环境也能实例化，不再依赖全局 FuzzySuggestModal', async () => {
  const adapter = makeAdapter();
  const pending = adapter.pickNote([]);
  const result = await Promise.race([
    pending,
    new Promise((resolve) => setTimeout(() => resolve('still-pending'), 50)),
  ]);
  assert.equal(result, 'still-pending');
});

test('笔记选择器从 obsidian 模块读取基类', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'obsidian-media.js'), 'utf8');
  const body = src.split('\n').filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
  assert.equal(/class\s+\w+\s+extends\s+FuzzySuggestModal/.test(body), false);
  assert.match(body, /require\('obsidian'\)/);
  assert.match(body, /obsidian\.FuzzySuggestModal/);
});
