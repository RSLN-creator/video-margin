'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MediaAdapter } = require('../adapters/obsidian-media');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');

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
