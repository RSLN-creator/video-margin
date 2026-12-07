'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { AssetStore, decodeDataUrl, DEFAULT_QUOTA_BYTES } = require('../infrastructure/asset-store');

const PNG_1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function memoryStore({ used = 0, quota = DEFAULT_QUOTA_BYTES } = {}) {
  const files = new Map();
  const dirs = new Set();
  const store = new AssetStore({
    exists: async (dir) => dirs.has(dir) || files.has(dir),
    mkdir: async (dir) => { dirs.add(dir); },
    writeBinary: async (path, buffer) => { files.set(path, buffer); },
    usedBytes: async () => used + [...files.values()].reduce((s, b) => s + b.length, 0),
    baseDir: 'Video Notes/_assets',
    quotaBytes: quota,
  });
  return { store, files, dirs };
}

test('data URL 解码，非法格式抛错', () => {
  const { mime, buffer } = decodeDataUrl(PNG_1x1);
  assert.equal(mime, 'image/png');
  assert.ok(buffer.length > 0);
  assert.throws(() => decodeDataUrl('not-a-data-url'), /不是合法的 base64 data URL/);
});

test('截图落盘返回路径与哈希，并创建目录', async () => {
  const { store, files } = memoryStore();
  const frame = await store.saveFrame({ courseKey: 'BV1xx', atMs: 120000, dataUrl: PNG_1x1 });
  assert.match(frame.path, /^Video Notes\/_assets\/BV1xx\/.+\.png$/);
  assert.equal(frame.sha256.length, 64);
  assert.equal(frame.atMs, 120000);
  assert.ok(files.has(frame.path));
});

test('相同内容重复保存按哈希去重，不产生副本', async () => {
  const { store, files } = memoryStore();
  const a = await store.saveFrame({ courseKey: 'c', atMs: 1000, dataUrl: PNG_1x1 });
  const b = await store.saveFrame({ courseKey: 'c', atMs: 1000, dataUrl: PNG_1x1 });
  assert.equal(a.path, b.path);
  assert.equal(files.size, 1);
});

test('不同时间点相同画面也复用同一文件（内容哈希去重）', async () => {
  const { store, files } = memoryStore();
  const a = await store.saveFrame({ courseKey: 'c', atMs: 1000, dataUrl: PNG_1x1 });
  const b = await store.saveFrame({ courseKey: 'c', atMs: 2000, dataUrl: PNG_1x1 });
  assert.equal(a.path, b.path);
  assert.equal(files.size, 1);
});

test('超出配额时抛错并标记 QUOTA_EXCEEDED，不静默丢弃', async () => {
  const { store } = memoryStore({ quota: 10 });
  await assert.rejects(
    () => store.saveFrame({ courseKey: 'c', atMs: 0, dataUrl: PNG_1x1 }),
    (error) => error.code === 'QUOTA_EXCEEDED',
  );
});

test('配额状态分级：80% 警告，100% 超限', async () => {
  const ok = memoryStore({ quota: 1000 });
  assert.equal((await ok.store.quotaStatus()).level, 'ok');

  const warning = memoryStore({ used: 850, quota: 1000 });
  assert.equal((await warning.store.quotaStatus()).level, 'warning');

  const exceeded = memoryStore({ used: 1000, quota: 1000 });
  assert.equal((await exceeded.store.quotaStatus()).level, 'exceeded');
});

test('不支持的图片格式拒绝写入', async () => {
  const { store } = memoryStore();
  await assert.rejects(
    () => store.saveFrame({ courseKey: 'c', atMs: 0, dataUrl: 'data:image/tiff;base64,AAAA' }),
    /不支持的图片格式/,
  );
});
