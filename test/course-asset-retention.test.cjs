'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { JOB_STATUS, VISUAL_SOURCE } = require('../contracts');
const { finalizeObsidianCourseAssets } = require('../adapters/obsidian-pipeline');
const {
  RETENTION_POLICY,
  attachmentNotePath,
  collectReferencedAssetPaths,
  finalizeCourseAssets,
  mergeManagedSection,
} = require('../application/course-asset-retention');

const paths = [
  'Video Notes/_assets/course-a/sha256-0123456789abcdef.png',
  'Video Notes/_assets/course-a/audio-0-100.wav',
  'Video Notes/_assets/course-a/sha256-1111111111111111.png',
  'Video Notes/_assets/course-a/sha256-2222222222222222.png',
  'Video Notes/_assets/course-a/user-added.pdf',
];

function committedJob(visualAssets = []) {
  return {
    status: JOB_STATUS.COMMITTED,
    targetPath: 'Video Notes/课程.md',
    courseAssetKey: 'course-a',
    media: { url: 'https://www.bilibili.com/video/BV1xx' },
    draft: { visualAssets },
  };
}

function makeAssetStore(files = paths) {
  const removed = [];
  return {
    baseDir: 'Video Notes/_assets',
    removed,
    async listCourseAssets(key) {
      assert.equal(key, 'course-a');
      return files;
    },
    async removeAssets(candidates, key) {
      assert.equal(key, 'course-a');
      removed.push(...candidates);
      return { removed: candidates, failed: [] };
    },
  };
}

test('引用安全的清理只删除未引用的课程证据和临时文件', async () => {
  const store = makeAssetStore();
  const job = committedJob([{
    path: paths[2],
    source: VISUAL_SOURCE.EXTERNAL,
    relatedTopic: '核心图',
    atMs: 62000,
    provenance: { pageUrl: 'https://example.org/image', author: 'A' },
    license: { status: 'open', licenseUrl: 'https://example.org/license' },
  }]);

  const result = await finalizeCourseAssets({
    policy: RETENTION_POLICY.CLEANUP,
    courseAssetKeys: ['course-a'],
    targetPath: 'Video Notes/课程.md',
    jobs: [job],
    referencedPaths: [paths[2]],
    assetStore: store,
  });

  assert.deepEqual(store.removed, [paths[0], paths[1], paths[3]]);
  assert.equal(result.retained.includes(paths[2]), true);
  assert.equal(result.retained.includes(paths[4]), true, '未知类型的用户文件不得自动删除');
  assert.equal(result.skipped.length, 1);
  assert.equal(result.failed.length, 0);
});

test('清理保留同课程可恢复 Job 引用的帧和不连续音频', async () => {
  const store = makeAssetStore();
  const pending = {
    status: JOB_STATUS.BLOCKED,
    courseAssetKey: 'course-a',
    evidence: { bundle: {
      frames: [{ path: paths[0] }],
      audioSegments: [{ audioPath: paths[1] }],
    } },
  };

  await finalizeCourseAssets({
    policy: RETENTION_POLICY.CLEANUP,
    courseAssetKeys: ['course-a'],
    targetPath: 'Video Notes/课程.md',
    jobs: [committedJob()],
    allJobs: [committedJob(), pending],
    referencedPaths: [],
    assetStore: store,
  });

  assert.deepEqual(store.removed, [paths[2], paths[3]]);
});

test('清理保留同课程其他目标笔记下的可恢复 Job 证据', async () => {
  const files = new Map([
    ['Video Notes/课程.md', { path: 'Video Notes/课程.md', extension: 'md', basename: '课程' }],
  ]);
  const text = new Map([['Video Notes/课程.md', '课程内容']]);
  const app = {
    metadataCache: { resolvedLinks: {} },
    vault: {
      getAbstractFileByPath: (path) => files.get(path) || null,
      read: async (file) => text.get(file.path),
      modify: async () => {},
      create: async () => {},
    },
  };
  const committed = committedJob();
  const pending = {
    status: JOB_STATUS.BLOCKED,
    targetPath: 'Video Notes/其他课程笔记.md',
    courseAssetKey: 'course-a',
    evidence: { bundle: { frames: [{ path: paths[0] }], audioSegments: [{ audioPath: paths[1] }] } },
  };
  const assetStore = makeAssetStore();
  const jobStore = { async all() { return [committed, pending]; } };

  await finalizeObsidianCourseAssets({
    app, assetStore, jobStore, targetPath: 'Video Notes/课程.md', policy: RETENTION_POLICY.CLEANUP,
  });

  assert.deepEqual(assetStore.removed, [paths[2], paths[3]]);
});

test('清理不会把课程目录内任意图片误当成插件素材删除', async () => {
  const userImage = 'Video Notes/_assets/course-a/我的手动图片.png';
  const store = makeAssetStore([...paths, userImage]);
  const result = await finalizeCourseAssets({
    policy: RETENTION_POLICY.CLEANUP,
    courseAssetKeys: ['course-a'],
    targetPath: 'Video Notes/课程.md',
    jobs: [committedJob()],
    referencedPaths: [],
    assetStore: store,
  });

  assert.equal(store.removed.includes(userImage), false);
  assert.equal(result.retained.includes(userImage), true);
});

test('保留模式创建图片索引，保留最终图片并清理原始证据与未引用候选', async () => {
  const store = makeAssetStore();
  let written = null;
  const result = await finalizeCourseAssets({
    policy: RETENTION_POLICY.RETAIN_INDEX,
    courseAssetKeys: ['course-a'],
    targetPath: 'Video Notes/课程.md',
    courseTitle: '课程',
    jobs: [committedJob([{
      path: paths[2],
      source: VISUAL_SOURCE.EXTERNAL,
      relatedTopic: '核心图',
      atMs: 62000,
      provenance: { pageUrl: 'https://example.org/image', author: 'A' },
      license: { status: 'open', licenseUrl: 'https://example.org/license' },
    }])],
    assetStore: store,
    upsertAttachmentNote: async (notePath, section) => { written = { notePath, section }; },
  });

  assert.deepEqual(store.removed, [paths[0], paths[1], paths[3]]);
  assert.deepEqual(result.retained.sort(), [paths[2], paths[4]].sort());
  assert.equal(result.attachmentPath, 'Video Notes/课程的附件.md');
  assert.equal(written.notePath, 'Video Notes/课程的附件.md');
  assert.ok(written.section.includes(`![[${paths[2]}]]`));
  assert.match(written.section, /1:02/);
  assert.match(written.section, /https:\/\/example\.org\/image/);
  assert.match(written.section, /https:\/\/example\.org\/license/);
});

test('附件索引重复更新只替换插件拥有区块并保留用户正文', () => {
  const first = mergeManagedSection('用户写的说明。', '<!-- video-margin:course-attachments:start -->\n旧图\n<!-- video-margin:course-attachments:end -->');
  const second = mergeManagedSection(first, '<!-- video-margin:course-attachments:start -->\n新图\n<!-- video-margin:course-attachments:end -->');
  assert.match(second, /^用户写的说明。/);
  assert.match(second, /新图/);
  assert.doesNotMatch(second, /旧图/);
  assert.equal((second.match(/video-margin:course-attachments:start/g) || []).length, 1);
});

test('资产引用扫描合并 Obsidian 元数据与当前笔记中的相对链接', () => {
  const result = collectReferencedAssetPaths({
    resolvedLinks: { 'Video Notes/other.md': { 'Video Notes/_assets/course-a/shared.png': 1 } },
    markdownPath: 'Video Notes/课程.md',
    markdown: '![[../Video Notes/_assets/course-a/final.png]]\n![](../Video Notes/_assets/course-a/legacy.jpg)',
  });
  assert.ok(result.has('Video Notes/_assets/course-a/shared.png'));
  assert.ok(result.has('Video Notes/_assets/course-a/final.png'));
  assert.ok(result.has('Video Notes/_assets/course-a/legacy.jpg'));
});

test('附件索引与课程笔记放在同一目录', () => {
  assert.equal(attachmentNotePath('Video Notes/课程.md'), 'Video Notes/课程的附件.md');
});

test('Obsidian 适配器重复完成课程时更新同一附件索引并保留用户正文', async () => {
  const files = new Map([
    ['Video Notes/课程.md', { path: 'Video Notes/课程.md', extension: 'md', basename: '课程' }],
  ]);
  const text = new Map([
    ['Video Notes/课程.md', `---\ncourse_status: completed\n---\n\n![[${paths[2]}]]\n`],
  ]);
  const writes = [];
  const app = {
    metadataCache: { resolvedLinks: { 'Video Notes/课程.md': { [paths[2]]: 1 } } },
    vault: {
      getAbstractFileByPath: (path) => files.get(path) || null,
      read: async (file) => text.get(file.path),
      modify: async (file, value) => { text.set(file.path, value); writes.push(['modify', file.path]); },
      create: async (path, value) => {
        const file = { path, extension: 'md', basename: '课程的附件' };
        files.set(path, file);
        text.set(path, value);
        writes.push(['create', path]);
        return file;
      },
    },
  };
  const assetStore = makeAssetStore();
  const jobStore = {
    async all() {
      return [committedJob([{
        path: paths[2], source: VISUAL_SOURCE.EXTERNAL, relatedTopic: '核心图', atMs: 62000,
        provenance: { pageUrl: 'https://example.org/image', author: 'A' },
        license: { status: 'open', licenseUrl: 'https://example.org/license' },
      }])];
    },
  };

  await finalizeObsidianCourseAssets({
    app, assetStore, jobStore, targetPath: 'Video Notes/课程.md', courseTitle: '课程', policy: 'retain-index',
  });
  const first = text.get('Video Notes/课程的附件.md');
  text.set('Video Notes/课程的附件.md', `用户原有说明。\n\n${first}`);
  await finalizeObsidianCourseAssets({
    app, assetStore, jobStore, targetPath: 'Video Notes/课程.md', courseTitle: '课程', policy: 'retain-index',
  });
  const second = text.get('Video Notes/课程的附件.md');

  assert.match(second, /^用户原有说明。/);
  assert.ok(second.includes(`![[${paths[2]}]]`));
  assert.equal((second.match(/video-margin:course-attachments:start/g) || []).length, 1);
  assert.deepEqual(writes, [['create', 'Video Notes/课程的附件.md']], '重复完成且索引无变化时不重复写文件');
});

test('课程附件索引命名冲突时不改写用户已有笔记', async () => {
  const files = new Map([
    ['Video Notes/课程.md', { path: 'Video Notes/课程.md', extension: 'md', basename: '课程' }],
    ['Video Notes/课程的附件.md', { path: 'Video Notes/课程的附件.md', extension: 'md', basename: '课程的附件' }],
  ]);
  const userText = '这是用户自己的附件说明。';
  const text = new Map([
    ['Video Notes/课程.md', `![[${paths[2]}]]`],
    ['Video Notes/课程的附件.md', userText],
  ]);
  const app = {
    metadataCache: { resolvedLinks: {} },
    vault: {
      getAbstractFileByPath: (path) => files.get(path) || null,
      read: async (file) => text.get(file.path),
      modify: async () => assert.fail('用户笔记不得被覆盖或追加'),
      create: async () => assert.fail('同名文件已存在'),
    },
  };
  const jobStore = { async all() { return [committedJob([{ path: paths[2], source: VISUAL_SOURCE.VIDEO_CROP }])]; } };
  await assert.rejects(() => finalizeObsidianCourseAssets({
    app,
    assetStore: makeAssetStore(),
    jobStore,
    targetPath: 'Video Notes/课程.md',
    courseTitle: '课程',
    policy: 'retain-index',
  }), /名称已被用户笔记占用/);
  assert.equal(text.get('Video Notes/课程的附件.md'), userText);
});
