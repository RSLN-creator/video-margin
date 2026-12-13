'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { AssetStore, decodeDataUrl, DEFAULT_QUOTA_BYTES, sha256 } = require('../infrastructure/asset-store');
const { createFsStores } = require('../adapters/fs-store');

const PNG_1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function memoryStore({ used = 0, quota = DEFAULT_QUOTA_BYTES } = {}) {
  const files = new Map();
  const dirs = new Set();
  const store = new AssetStore({
    exists: async (dir) => dirs.has(dir) || files.has(dir),
    mkdir: async (dir) => { dirs.add(dir); },
    writeBinary: async (path, buffer) => { files.set(path, buffer); },
    readBinary: async (path) => files.get(path) || null,
    listFiles: async (dir) => [...files.keys()].filter((path) => path.startsWith(`${dir}/`)),
    deleteFile: async (path) => { files.delete(path); },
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

test('同课程同区间的不同音频内容拥有不同路径且 SHA 与落盘字节一致', async () => {
  const { store, files } = memoryStore();
  const firstBytes = Buffer.from('first audio');
  const secondBytes = Buffer.from('second audio');
  const first = await store.saveAudio({ courseKey: 'course-a', startMs: 1000, endMs: 2000, buffer: firstBytes });
  const retry = await store.saveAudio({ courseKey: 'course-a', startMs: 1000, endMs: 2000, buffer: firstBytes });
  const second = await store.saveAudio({ courseKey: 'course-a', startMs: 1000, endMs: 2000, buffer: secondBytes });

  assert.equal(first.path, retry.path);
  assert.equal(first.sha256, retry.sha256);
  assert.equal(first.sha256, sha256(files.get(first.path)));
  assert.notEqual(first.path, second.path);
  assert.equal(second.sha256, sha256(files.get(second.path)));
  assert.equal(files.size, 2);
});

test('课程附件列举和删除只作用于指定课程目录', async () => {
  const { store, files } = memoryStore();
  const frame = await store.saveFrame({ courseKey: 'course-a', atMs: 1000, dataUrl: PNG_1x1 });
  const other = await store.saveFrame({ courseKey: 'course-b', atMs: 2000, dataUrl: PNG_1x1 });

  assert.deepEqual(await store.listCourseAssets('course-a'), [frame.path]);
  const result = await store.removeAssets([frame.path, other.path, 'Video Notes/_assets/course-a/../course-b/x.png'], 'course-a');
  assert.deepEqual(result.removed, [frame.path]);
  assert.equal(files.has(other.path), true, '其他课程的附件必须保留');
  assert.equal(result.failed.length, 2, '越界路径和其他课程路径都必须拒绝');
  const recreated = await store.saveFrame({ courseKey: 'course-a', atMs: 1000, dataUrl: PNG_1x1 });
  assert.equal(recreated.path, frame.path);
  assert.equal(files.has(frame.path), true, '删除后的内存缓存不得阻止重建附件');
});

test('真实文件系统附件适配器列出并删除课程附件', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-margin-assets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stores = createFsStores({ root, baseDir: 'Video Notes/_assets' });
  const frame = await stores.assetStore.saveFrame({ courseKey: 'course-a', atMs: 1500, dataUrl: PNG_1x1 });

  assert.deepEqual(await stores.assetStore.listCourseAssets('course-a'), [frame.path]);
  const result = await stores.assetStore.removeAssets([frame.path], 'course-a');
  assert.deepEqual(result.removed, [frame.path]);
  assert.equal(await stores.assetStore.has(frame.path), false);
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

test('listCourseAssets and removeAssets stay inside the course directory', async () => {
  const removed = [];
  const store = new AssetStore({
    exists: async () => true,
    mkdir: async () => {},
    writeBinary: async () => {},
    usedBytes: async () => 0,
    baseDir: 'Video Notes/_assets',
    listDir: async () => ({ files: ['Video Notes/_assets/c/sha256-a.png', 'Video Notes/_assets/other/x.png'] }),
    removePath: async (path) => { removed.push(path); },
  });
  assert.deepEqual(await store.listCourseAssets('c'), ['Video Notes/_assets/c/sha256-a.png']);
  const result = await store.removeAssets([
    'Video Notes/_assets/c/sha256-a.png',
    'Video Notes/_assets/other/x.png',
  ], 'c');
  assert.deepEqual(result.removed, ['Video Notes/_assets/c/sha256-a.png']);
  assert.equal(result.failed.length, 1);
  assert.deepEqual(removed, ['Video Notes/_assets/c/sha256-a.png']);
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
