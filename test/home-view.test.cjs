'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getRecentMarkdownFiles, relativeTime } = require('../ui/home-model');

test('recent learning lists markdown notes newest first without mutating vault files', () => {
  const files = [
    { path: 'old.md', stat: { mtime: 100 }, basename: 'old' },
    { path: 'invalid.md', stat: {} },
    { path: 'new.md', stat: { mtime: 300 }, basename: 'new' },
    { path: 'middle.md', stat: { mtime: 200 }, basename: 'middle' },
  ];
  const result = getRecentMarkdownFiles({ getMarkdownFiles: () => files }, 2);
  assert.deepEqual(result.map((file) => file.path), ['new.md', 'middle.md']);
  assert.equal(files[0].path, 'old.md');
});

test('recent learning handles missing vault data and non-positive limits', () => {
  assert.deepEqual(getRecentMarkdownFiles(null), []);
  assert.deepEqual(getRecentMarkdownFiles({ getMarkdownFiles: () => [] }, 0), []);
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
