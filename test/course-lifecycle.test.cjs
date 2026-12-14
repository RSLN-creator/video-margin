'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { JOB_STATUS, VISUAL_SOURCE } = require('../contracts');
const {
  RETENTION_POLICY,
  stripManagedSection,
  INDEX_START,
  INDEX_END,
} = require('../application/course-asset-retention');
const {
  finalizeObsidianCourseAssets,
  cleanupDeletedObsidianCourseArtifacts,
} = require('../adapters/obsidian-pipeline');
const { AssetStore } = require('../infrastructure/asset-store');
const { MediaAdapter } = require('../adapters/obsidian-media');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');

const target = 'Video Notes/课程.md';
const attachment = 'Video Notes/课程的附件.md';
const assets = [
  'Video Notes/_assets/course-a/sha256-0123456789abcdef.png',
  'Video Notes/_assets/course-a/audio-0-100.wav',
  'Video Notes/_assets/course-a/sha256-1111111111111111.png',
  'Video Notes/_assets/course-a/sha256-2222222222222222.png',
];

function managedIndex(userText = '') {
  return `${userText ? `${userText}\n\n` : ''}${INDEX_START}\n# 课程的附件\n\n![[${assets[2]}]]\n${INDEX_END}\n`;
}

function committedJob(extra = {}) {
  return {
    status: JOB_STATUS.COMMITTED,
    targetPath: target,
    courseAssetKey: 'course-a',
    media: { url: 'https://www.bilibili.com/video/BV1xx' },
    draft: { visualAssets: [{ path: assets[2], source: VISUAL_SOURCE.VIDEO_CROP }] },
    ...extra,
  };
}

function makeStore(files = assets) {
  const removed = [];
  const pruned = [];
  return {
    baseDir: 'Video Notes/_assets',
    removed,
    pruned,
    async listCourseAssets() { return files; },
    async removeAssets(candidates) { removed.push(...candidates); return { removed: candidates, failed: [] }; },
    async pruneEmptyCourseDir(key) { pruned.push(key); return true; },
  };
}

function makeVault(initial = {}) {
  const files = new Map();
  const texts = new Map();
  for (const [path, value] of Object.entries(initial)) {
    const extension = path.split('.').pop();
    files.set(path, { path, extension, basename: path.split('/').pop().replace(/\.md$/, '') });
    texts.set(path, value);
  }
  return {
    files,
    texts,
    vault: {
      getAbstractFileByPath: (path) => files.get(path) || null,
      read: async (file) => texts.get(file.path),
      modify: async (file, value) => { texts.set(file.path, value); },
      create: async (path, value) => {
        const file = { path, extension: 'md', basename: path.split('/').pop().replace(/\.md$/, '') };
        files.set(path, file);
        texts.set(path, value);
        return file;
      },
      delete: async (file) => { files.delete(file.path); texts.delete(file.path); },
    },
  };
}

test('附件索引区块移除保留用户正文，纯插件区块可整体删除', () => {
  const onlyPlugin = stripManagedSection(managedIndex());
  assert.equal(onlyPlugin.managed, true);
  assert.equal(onlyPlugin.hasUserContent, false);
  assert.equal(onlyPlugin.text, '');

  const mixed = stripManagedSection(managedIndex('我自己的复习说明。'));
  assert.equal(mixed.managed, true);
  assert.equal(mixed.hasUserContent, true);
  assert.equal(mixed.text, '我自己的复习说明。\n');

  const userOnly = stripManagedSection('用户自己的附件笔记。');
  assert.equal(userOnly.managed, false);
  assert.equal(userOnly.text, '用户自己的附件笔记。');
});

test('清理模式会删除纯插件附件索引并保留正文引用图片', async () => {
  const fake = makeVault({
    [target]: `![[${assets[2]}]]\n`,
    [attachment]: managedIndex(),
  });
  const store = makeStore([assets[0], assets[2]]);
  const result = await finalizeObsidianCourseAssets({
    app: { vault: fake.vault, metadataCache: { resolvedLinks: {} } },
    assetStore: store,
    jobStore: { async all() { return [committedJob()]; } },
    targetPath: target,
    policy: RETENTION_POLICY.CLEANUP,
  });

  assert.deepEqual(store.removed, [assets[0]]);
  assert.equal(fake.files.has(attachment), false, '本次完成后不应再留下旧附件索引');
  assert.equal(result.attachmentPath, null);
  assert.equal(result.attachmentRemoved, true);
  assert.deepEqual(store.pruned, ['course-a']);
});

test('清理模式只剥离附件索引中的插件区块，不删除用户写的内容', async () => {
  const fake = makeVault({
    [target]: '正文。',
    [attachment]: managedIndex('用户保留的说明。'),
  });
  const store = makeStore([assets[2]]);
  const result = await finalizeObsidianCourseAssets({
    app: { vault: fake.vault, metadataCache: { resolvedLinks: {} } },
    assetStore: store,
    jobStore: { async all() { return [committedJob()]; } },
    targetPath: target,
    policy: RETENTION_POLICY.CLEANUP,
  });

  assert.equal(fake.files.has(attachment), true);
  assert.equal(fake.texts.get(attachment), '用户保留的说明。\n');
  assert.equal(result.attachmentRemoved, false);
  assert.equal(result.attachmentStripped, true);
  assert.doesNotMatch(fake.texts.get(attachment), /video-margin:course-attachments/);
});

test('删除课程笔记会释放未被其他笔记引用的附件与生成的附件索引', async () => {
  const fake = makeVault({
    [attachment]: managedIndex(),
    'Video Notes/另一篇.md': `![[${assets[2]}]]`,
  });
  const pending = {
    status: JOB_STATUS.BLOCKED,
    targetPath: 'Video Notes/其他目标.md',
    courseAssetKey: 'course-a',
    evidence: { bundle: { frames: [{ path: assets[3] }] } },
  };
  const store = makeStore();
  const result = await cleanupDeletedObsidianCourseArtifacts({
    app: {
      vault: fake.vault,
      metadataCache: {
        resolvedLinks: {
          [target]: { [assets[2]]: 1 },
          [attachment]: { [assets[2]]: 1 },
          'Video Notes/另一篇.md': { [assets[2]]: 1 },
        },
      },
    },
    assetStore: store,
    jobStore: { async all() { return [committedJob(), pending]; } },
    targetPath: target,
  });

  assert.deepEqual(store.removed, [assets[0], assets[1]]);
  assert.ok(result.retained.includes(assets[2]), '其他笔记仍引用的图片必须保留');
  assert.ok(result.retained.includes(assets[3]), '可恢复待办任务的证据必须保留');
  assert.equal(fake.files.has(attachment), false);
  assert.deepEqual(store.pruned, ['course-a']);
});

test('AssetStore 清理空课程目录后会继续尝试清理空的附件根目录', async () => {
  const removedDirs = [];
  const store = new AssetStore({
    exists: async () => true,
    mkdir: async () => {},
    writeBinary: async () => {},
    removeEmptyDir: async (dir) => { removedDirs.push(dir); return true; },
    usedBytes: async () => 0,
    baseDir: 'Video Notes/_assets',
  });
  assert.equal(await store.pruneEmptyCourseDir('course-a'), true);
  assert.deepEqual(removedDirs, ['Video Notes/_assets/course-a', 'Video Notes/_assets']);
});

test('删除笔记会删掉绑定键而不是留下 null 墓碑，并请求清理对应附件', async () => {
  const { PluginClass } = loadSettingTab();
  const deletedPath = 'Video Notes/已删除课程.md';
  const saved = [];
  const cleanupCalls = [];
  const cached = new Map([
    ['bilibili:BV1xx#p1', { path: deletedPath }],
    ['bilibili:BV1yy#p1', { path: 'Video Notes/保留课程.md' }],
  ]);
  const plugin = Object.create(PluginClass.prototype);
  Object.assign(plugin, {
    unloading: false,
    playbackCheckpoint: null,
    settings: {
      noteBindings: {
        'bilibili:BV1xx#p1': deletedPath,
        'bilibili:BV1yy#p1': 'Video Notes/保留课程.md',
      },
      noteRollupState: { [deletedPath]: { done: 2 } },
    },
    media: { noteBindings: cached },
    pipeline2: {
      cleanupDeletedCourseAssets: async (args) => {
        cleanupCalls.push(args);
        return { removed: ['asset.png'], failed: [], retained: [] };
      },
    },
    saveData: async (settings) => { saved.push(JSON.parse(JSON.stringify(settings))); },
    notifyError: () => {},
  });

  const result = await plugin.handleDeletedNote({ path: deletedPath, extension: 'md' });

  assert.equal(Object.hasOwn(plugin.settings.noteBindings, 'bilibili:BV1xx#p1'), false);
  assert.equal(plugin.settings.noteBindings['bilibili:BV1yy#p1'], 'Video Notes/保留课程.md');
  assert.equal(Object.hasOwn(plugin.settings.noteRollupState, deletedPath), false);
  assert.deepEqual([...cached.keys()], ['bilibili:BV1yy#p1']);
  assert.deepEqual(saved.at(-1).noteBindings, { 'bilibili:BV1yy#p1': 'Video Notes/保留课程.md' });
  assert.deepEqual(cleanupCalls, [{ targetPath: deletedPath }]);
  assert.deepEqual(result.removed, ['asset.png']);
});

test('旧配置里的 null 绑定不再被当成显式绑定，也不会阻止自动新建', () => {
  const { PluginClass } = loadSettingTab();
  const key = 'bilibili:BV1xx#p1';
  const plugin = Object.create(PluginClass.prototype);
  Object.assign(plugin, {
    settings: { autoCreateNotes: true, noteBindings: { [key]: null } },
    app: { vault: { getFileByPath: () => null, getMarkdownFiles: () => [] } },
    media: {
      identity: () => key,
      noteKey: () => key,
      notePathCollision: () => false,
      noteBindings: new Map(),
    },
  });
  assert.equal(PluginClass.prototype.needsNoteChoice.call(plugin, {}, { video: 'https://www.bilibili.com/video/BV1xx' }), false);
});

test('noteFileFor 不把空值绑定当作显式目标，自动新建路径保持可用', async () => {
  const key = 'bilibili:BV1xx#p1';
  const created = [];
  const plugin = {
    app: {
      vault: {
        getMarkdownFiles: () => [],
        getAbstractFileByPath: () => null,
        getFolderByPath: () => null,
      },
      metadataCache: { getFileCache: () => null },
    },
    settings: { noteFolder: 'Video Notes', noteNameTemplate: '', noteGrouping: 'per-part', noteBindings: { [key]: null }, autoCreateNotes: true },
    saveData: async () => {},
  };
  const media = new MediaAdapter(plugin);
  media.identity = () => key;
  media.noteKey = () => key;
  media.createMediaNote = async (meta, noteKey) => {
    const file = { path: 'Video Notes/新课程.md', extension: 'md' };
    created.push(file);
    return file;
  };
  const file = await media.noteFileFor(null, { choose: true, meta: { video: 'https://www.bilibili.com/video/BV1xx', title: '新课程' } });
  assert.equal(file, created[0]);
  assert.equal(plugin.settings.noteBindings[key], 'Video Notes/新课程.md');
});
