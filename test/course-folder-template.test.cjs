'use strict';

/**
 * `{{course}}` in the note-folder template must expand to the real course name on the create path.
 *
 * The regression this guards: `noteTargetPath()` (collision check) resolved the template with
 * `resolveNoteFolderPath()`, but `createMediaNote()` (the actual writer) used `noteFolderPath()`,
 * which does no placeholder expansion. A user with `Video Notes/{{course}}` therefore got a folder
 * literally named `{{course}}`, while the collision check looked at the expanded path.
 *
 * These assertions pin the two call sites to one resolver by exercising the real adapter methods
 * against a fake vault, so the test fails if either side changes resolver independently.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MediaAdapter } = require('../adapters/obsidian-media');

const BV = 'bilibili:BV1xx411c7mD';

/** Minimal fake Obsidian vault: records created folders/files, answers path lookups. */
function fakeVault() {
  const folders = new Set();
  const files = new Map();
  return {
    folders,
    files,
    getAbstractFileByPath(p) {
      if (files.has(p)) return files.get(p);
      if (folders.has(p)) return { path: p, children: [] };
      return null;
    },
    getFolderByPath(p) {
      return folders.has(p) ? { path: p } : null;
    },
    async createFolder(p) {
      folders.add(p);
      return { path: p };
    },
    async create(p, body) {
      const file = { path: p, extension: 'md', body };
      files.set(p, file);
      return file;
    },
  };
}

function makeMedia({ noteFolder, noteNameTemplate = '', noteGrouping = 'per-part' } = {}) {
  const vault = fakeVault();
  const plugin = {
    app: {
      vault,
      metadataCache: { getFileCache: () => null },
    },
    settings: {
      noteFolder,
      noteNameTemplate,
      noteGrouping,
      noteBindings: {},
      autoCreateNotes: true,
    },
    saveData: async () => {},
  };
  const media = new MediaAdapter(plugin);
  media.identity = () => BV;
  media.noteKey = () => BV;
  media.meta = () => ({ video: 'https://www.bilibili.com/video/BV1xx411c7mD', title: '3. 高斯定理与电通量' });
  return { media, vault };
}

test('{{course}} 模板在建笔记时展开成真实课程名，而不是留下字面量', async () => {
  const { media, vault } = makeMedia({
    noteFolder: 'Video Notes/{{course}}',
    noteNameTemplate: '{{title}}',
  });
  const meta = { video: 'https://www.bilibili.com/video/BV1xx411c7mD', title: '3. 高斯定理与电通量', courseTitle: '模电' };

  const file = await media.createMediaNote(meta, BV);

  assert.ok(file.path.startsWith('Video Notes/模电/'), `实际路径：${file.path}`);
  assert.equal(file.path.includes('{{course}}'), false, '不能出现未展开的占位符');
  assert.ok(vault.folders.has('Video Notes'), '父目录必须建出来');
  assert.ok(vault.folders.has('Video Notes/模电'), '展开后的目录必须建出来');
});

test('建笔记路径与 noteTargetPath 的碰撞判定用的是同一个解析结果', async () => {
  const { media } = makeMedia({
    noteFolder: 'Video Notes/{{course}}',
    noteNameTemplate: '{{title}}',
  });
  const meta = { video: 'https://www.bilibili.com/video/BV1xx411c7mD', title: '3. 高斯定理与电通量', courseTitle: '模电' };

  const target = media.noteTargetPath(meta);
  const created = await media.createMediaNote(meta, BV);

  assert.equal(created.path, `${target}.md`, '写入路径必须与碰撞检查路径一致');
});

test('没有 courseTitle 时退回未命名课程，仍然不留占位符', async () => {
  const { media } = makeMedia({
    noteFolder: 'Video Notes/{{course}}',
    noteNameTemplate: '{{title}}',
  });
  const meta = { video: 'https://www.bilibili.com/video/BV1xx411c7mD', title: '3. 高斯定理与电通量' };

  const file = await media.createMediaNote(meta, BV);

  assert.equal(file.path.includes('{{'), false, `实际路径：${file.path}`);
  assert.ok(file.path.startsWith('Video Notes/'), `实际路径：${file.path}`);
});
