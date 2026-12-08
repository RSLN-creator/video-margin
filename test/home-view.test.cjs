'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getRecentMarkdownFiles, isMarkdownVaultChange, relativeTime } = require('../ui/home-model');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');
const { withGlobalDom } = require('./helpers/obsidian-stub.cjs');

test('recent learning lists markdown notes newest first without mutating vault files', () => {
  const files = [
    { path: 'old.md', stat: { mtime: 100 }, basename: 'old' },
    { path: 'new.md', stat: { mtime: 300 }, basename: 'new' },
    { path: 'middle.md', stat: { mtime: 200 }, basename: 'middle' },
  ];
  const result = getRecentMarkdownFiles({ getMarkdownFiles: () => files }, 2);
  assert.deepEqual(result.map((file) => file.path), ['new.md', 'middle.md']);
  assert.deepEqual(files.map((file) => file.path), ['old.md', 'new.md', 'middle.md']);
});

test('recent learning handles non-positive limits', () => {
  assert.deepEqual(getRecentMarkdownFiles({ getMarkdownFiles: () => [] }, 0), []);
  assert.deepEqual(getRecentMarkdownFiles({ getMarkdownFiles: () => [] }, -1), []);
});

test('recent-note refresh ignores non-Markdown assets but tracks Markdown renames', () => {
  assert.equal(isMarkdownVaultChange({ extension: 'md' }), true);
  assert.equal(isMarkdownVaultChange({ extension: 'png' }), false);
  assert.equal(isMarkdownVaultChange({ extension: 'png' }, 'lesson.md'), true);
  assert.equal(isMarkdownVaultChange({ extension: 'md' }, 'lesson.png'), true);
  assert.equal(isMarkdownVaultChange({ extension: 'png' }, 'image.PNG'), false);
});

test('relative time uses compact localized buckets', () => {
  const now = 10_000_000;
  assert.equal(relativeTime(now - 10_000, now), '刚刚');
  assert.equal(relativeTime(now - 5 * 60_000, now), '5 分钟前');
  assert.equal(relativeTime(now - 3 * 3_600_000, now), '3 小时前');
  assert.equal(relativeTime(now - 2 * 86_400_000, now), '2 天前');
});

test('recent timestamps in the future are clamped to just now', () => {
  const now = 10_000_000;
  assert.equal(relativeTime(now + 60_000, now), '刚刚');
  assert.deepEqual(getRecentMarkdownFiles({ getMarkdownFiles: () => [] }, -1), []);
});

test('plugin unload preserves Obsidian-managed workspace leaves', () => {
  const { PluginClass } = loadSettingTab();
  let detachCalls = 0;
  const plugin = Object.create(PluginClass.prototype);
  Object.assign(plugin, {
    app: { workspace: { detachLeavesOfType: () => { detachCalls += 1; } } },
    pipeline2: null,
    notePreview: null,
    followers: new Set(),
    sessions: new Map(),
    audio: null,
    destroy() {},
  });

  // onunload 会清掉自己挂到 DOM 上的面板；Node 里没有 document，
  // 这里临时补最小形状（测的是"不拆别人的叶子"，不是 DOM 细节）。
  withGlobalDom(() => plugin.onunload());

  assert.equal(detachCalls, 0, 'Obsidian should manage registered view leaves across plugin unload/reload');
  assert.equal(plugin.unloading, true);
});
