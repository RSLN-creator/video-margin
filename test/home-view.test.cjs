'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { getRecentMarkdownFiles, getRecentCourseFiles, getDueReviewFiles, getQuickActionStates, chooseHomeLeaf, homeStatusViewModel, latestWriteViewModel, playbackResumeViewModel, formatPlaybackPosition, isMarkdownVaultChange, relativeTime } = require('../ui/home-model');
const { PlaybackCheckpointStore } = require('../infrastructure/playback-checkpoint-store');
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

test('Home latest-write view reports a real target and timestamp only when Pipeline is ready', () => {
  const now = 10_000_000;
  const ready = latestWriteViewModel({
    pipelineLink: { kind: 'ready' },
    pipelineSnapshot: {
      pipeline: {
        latestCommitted: { targetPath: '课程/电磁场与电磁波.md', updatedAtMs: now - 5 * 60_000 },
      },
    },
  }, now);
  assert.deepEqual(ready, {
    kind: 'ready',
    targetPath: '课程/电磁场与电磁波.md',
    noteName: '电磁场与电磁波.md',
    updatedAtMs: now - 5 * 60_000,
    relativeText: '5 分钟前',
  });

  const empty = latestWriteViewModel({
    pipelineLink: { kind: 'ready' },
    pipelineSnapshot: { pipeline: { latestCommitted: null } },
  }, now);
  assert.deepEqual(empty, { kind: 'empty', text: '暂无已提交写入记录' });

  const unavailable = latestWriteViewModel({
    pipelineLink: { kind: 'failed', detail: '账本不可用' },
    pipelineSnapshot: {
      pipeline: { latestCommitted: { targetPath: '课程/不可确认.md', updatedAtMs: now } },
    },
  }, now);
  assert.deepEqual(unavailable, { kind: 'unavailable', text: 'Pipeline 未就绪，暂时无法确认最近写入' });

  const loading = latestWriteViewModel({
    pipelineLink: { kind: 'ready' },
    pipelineSnapshot: null,
  }, now);
  assert.deepEqual(loading, { kind: 'loading', text: '正在读取最近写入状态…' });
});

test('Pipeline snapshot exposes only the latest committed note summary', async () => {
  const { PipelineCoordinator } = require('../application/pipeline-coordinator');
  const coordinator = Object.create(PipelineCoordinator.prototype);
  Object.assign(coordinator, {
    jobStore: {
      summary: async () => ({
        counts: { total: 2, pending: 1, blocked: 0, failed: 0, committed: 1 },
        latestCommitted: { targetPath: '课程/电磁场.md', updatedAtMs: 123456 },
      }),
    },
    generating: 0,
    running: 0,
    stateErrors: [],
    embedViolations: [],
  });
  const snapshot = await coordinator.snapshot();
  assert.deepEqual(snapshot.pipeline.latestCommitted, {
    targetPath: '课程/电磁场.md',
    updatedAtMs: 123456,
  });
  assert.equal(Object.hasOwn(snapshot.pipeline.latestCommitted, 'evidence'), false);
});

function makeHomeTestElement(tag = 'div', options = {}) {
  const element = {
    tagName: String(tag).toUpperCase(),
    className: String(options.cls || ''),
    title: String(options.title || ''),
    disabled: false,
    text: String(options.text || ''),
    attrs: Object.create(null),
    children: [],
    listeners: Object.create(null),
    isConnected: true,
    empty() { this.text = ''; this.children = []; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    addEventListener(name, callback) { this.listeners[name] = callback; },
    removeEventListener(name, callback) { if (this.listeners[name] === callback) delete this.listeners[name]; },
    addClass() { return this; },
    removeClass() { return this; },
    createEl(childTag, childOptions = {}) {
      const child = makeHomeTestElement(childTag, childOptions);
      this.children.push(child);
      return child;
    },
    createDiv(childOptions = {}) { return this.createEl('div', childOptions); },
    createSpan(childOptions = {}) { return this.createEl('span', childOptions); },
  };
  return element;
}

function findHomeElements(root, predicate) {
  const found = [];
  const visit = (node) => {
    for (const child of node.children || []) {
      if (predicate(child)) found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

test('Home opens the latest committed note and does not leave a dead button when the file is missing', () => {
  const loaded = loadSettingTab();
  try {
    const { VideoMarginHomeView } = require('../views/home-view');
    const file = { path: '课程/电磁场与电磁波.md', extension: 'md', basename: '电磁场与电磁波' };
    const opened = [];
    const makeView = (resolvedFile) => {
      const view = Object.create(VideoMarginHomeView.prototype);
      Object.assign(view, {
        pipelineStatusEl: makeHomeTestElement(),
        plugin: {
          pipelineLink: { kind: 'ready' },
          activeFollowCount: () => 0,
        },
        app: {
          vault: { getAbstractFileByPath: () => resolvedFile },
          workspace: { getLeaf: () => ({ openFile: (target) => { opened.push(target); } }) },
        },
      });
      return view;
    };
    const snapshot = {
      pipeline: {
        generating: 0, running: 0, pending: 0, blocked: 0, failed: 0, committed: 1,
        latestCommitted: { targetPath: file.path, updatedAtMs: 10_000_000 },
      },
    };

    const availableView = makeView(file);
    availableView.renderPipelineStatus(snapshot);
    const button = findHomeElements(availableView.pipelineStatusEl, (item) => item.tagName === 'BUTTON')[0];
    assert.ok(button, '已提交且文件存在时应有可点击入口');
    assert.match(button.children[0].text, /最近写入：电磁场与电磁波/);
    button.listeners.click();
    assert.deepEqual(opened, [file]);

    const missingView = makeView(null);
    missingView.renderPipelineStatus(snapshot);
    assert.equal(findHomeElements(missingView.pipelineStatusEl, (item) => item.tagName === 'BUTTON').length, 0);
    const unavailable = findHomeElements(missingView.pipelineStatusEl, (item) => item.text.includes('文件当前不可用'))[0];
    assert.ok(unavailable, '源文件不存在时显示不可用状态而不是死按钮');
  } finally {
    loaded.uninstall();
  }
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


test('Home places the media entry first and keeps all six quick-action descriptions compact', () => {
  const available = new Set(['file-explorer:new-file', 'video-margin:open-player']);
  const states = getQuickActionStates((id) => available.has(id));
  assert.deepEqual(states.map((item) => item.title), ['打开媒体', '新建笔记', '新建数据库', '新建白板', '打开文件', '网页浏览器']);
  assert.equal(states.length, 6);
  assert.equal(states[0].available, true);
  assert.equal(states[0].primary, true);
  assert.equal(states[1].available, true);
  assert.equal(states[2].available, false);
  assert.match(states[2].unavailableReason, /Bases/);
  assert.equal(states[5].available, false);
  assert.match(states[5].unavailableReason, /网页浏览器/);
  for (const action of states) {
    assert.ok([...action.description].length <= 8,
      `说明统一压短，避免窄卡片出现孤字行：「${action.title}」→「${action.description}」`);
    assert.ok(action.hint.length >= action.description.length,
      '完整说明放在 tooltip / aria-label，不挤占卡片排版');
  }
});

test('recent courses only include bound course notes or files with media metadata', () => {
  const files = [
    { path: 'notes/random.md', extension: 'md', stat: { mtime: 500 }, basename: 'random' },
    { path: 'courses/bound.md', extension: 'md', stat: { mtime: 400 }, basename: 'bound' },
    { path: 'courses/media.md', extension: 'md', stat: { mtime: 300 }, basename: 'media' },
    { path: 'courses/image.png', extension: 'png', stat: { mtime: 600 }, basename: 'image' },
  ];
  const cache = {
    getFileCache(file) {
      return file.path === 'courses/media.md' ? { frontmatter: { video: 'https://example.com/video' } } : { frontmatter: {} };
    },
  };
  const result = getRecentCourseFiles(
    { getMarkdownFiles: () => files.filter((file) => file.extension === 'md') },
    cache,
    { mediaKey: 'courses/bound.md' },
    8,
  );
  assert.deepEqual(result.map((file) => file.path), ['courses/bound.md', 'courses/media.md']);
});

test('Home view prefers a left workspace leaf while reusing an existing Home view', () => {
  const existing = { id: 'existing' }, left = { id: 'left' }, right = { id: 'right' };
  assert.equal(chooseHomeLeaf({
    getLeavesOfType: () => [existing],
    getLeftLeaf: () => left,
    getRightLeaf: () => right,
    getLeaf: () => right,
  }, 'video-margin-home'), existing);
  assert.equal(chooseHomeLeaf({
    getLeavesOfType: () => [],
    getLeftLeaf: () => left,
    getRightLeaf: () => right,
    getLeaf: () => right,
  }, 'video-margin-home'), left);
});


test('Home status reads real follow and Pipeline counts without inventing progress', () => {
  const ready = homeStatusViewModel({
    activeFollowCount: 1,
    pipelineLink: { kind: 'ready' },
    pipelineSnapshot: { pipeline: { generating: 1, pending: 3, blocked: 1, failed: 2, committed: 8 } },
  });
  assert.equal(ready.followText, '正在跟随 1 路媒体');
  assert.match(ready.queueText, /生成中/);
  assert.match(ready.queueText, /待处理 3/);
  assert.match(ready.queueText, /阻塞 1/);
  assert.match(ready.queueText, /失败 2/);
  assert.match(ready.queueText, /已提交 8/);
  assert.equal(ready.warning, true);

  const empty = homeStatusViewModel({
    pipelineLink: { kind: 'ready' },
    pipelineSnapshot: { pipeline: { generating: 0, pending: 0, blocked: 0, failed: 0, committed: 0 } },
  });
  assert.equal(empty.queueText, '队列为空');
  assert.equal(empty.warning, false);

  const unavailable = homeStatusViewModel({
    pipelineLink: { kind: 'failed', detail: 'store unavailable' },
  });
  assert.match(unavailable.queueText, /store unavailable/);
  assert.equal(unavailable.warning, true);
});

function withMockWindow(open, fn) {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = globalThis.window;
  globalThis.window = { open };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (hadWindow) globalThis.window = previous;
      else delete globalThis.window;
    });
}

test('Bilibili opens the registered Web Viewer without probing private internalPlugins state', async () => {
  const loaded = loadSettingTab();
  try {
    const { openVideo } = require('../player');
    let viewState = null;
    let revealed = null;
    let detached = false;
    const leaf = {
      setViewState: async (state) => { viewState = state; },
      detach: () => { detached = true; },
    };
    const app = {
      workspace: {
        getLeaf: () => leaf,
        revealLeaf: async (target) => { revealed = target; },
      },
      // Intentionally no app.internalPlugins: public view activation must still work.
    };

    const result = await openVideo(app, { kind: 'bilibili', url: 'https://www.bilibili.com/video/BV1xx411c7mD/' });

    assert.deepEqual(viewState, {
      type: 'webviewer',
      active: true,
      state: { url: 'https://www.bilibili.com/video/BV1xx411c7mD/', navigate: true },
    });
    assert.equal(revealed, leaf);
    assert.equal(detached, false);
    assert.deepEqual(result, { kind: 'webviewer' });
  } finally {
    loaded.uninstall();
  }
});

test('Bilibili falls back to Obsidian window.open when Web Viewer registration fails', async () => {
  const loaded = loadSettingTab();
  try {
    const { openVideo } = require('../player');
    let detached = 0;
    let fallbackUrl = '';
    const leaf = {
      setViewState: async () => { throw new Error('webviewer view is not registered'); },
      detach: () => { detached += 1; },
    };
    const app = { workspace: { getLeaf: () => leaf, revealLeaf: async () => assert.fail('failed leaf must not be revealed') } };

    const result = await withMockWindow((url) => { fallbackUrl = url; return {}; }, () =>
      openVideo(app, { kind: 'bilibili', url: 'https://www.bilibili.com/video/BV1xx411c7mD/' }));

    assert.equal(fallbackUrl, 'https://www.bilibili.com/video/BV1xx411c7mD/');
    assert.equal(detached, 1);
    assert.deepEqual(result, { kind: 'external' });
  } finally {
    loaded.uninstall();
  }
});

test('Bilibili reports a useful error if both Web Viewer and browser fallback fail', async () => {
  const loaded = loadSettingTab();
  try {
    const { openVideo } = require('../player');
    let detached = 0;
    const leaf = {
      setViewState: async () => { throw new Error('webviewer unavailable'); },
      detach: () => { detached += 1; },
    };
    const app = { workspace: { getLeaf: () => leaf } };

    await withMockWindow(() => { throw new Error('browser blocked'); }, async () => {
      await assert.rejects(
        openVideo(app, { kind: 'bilibili', url: 'https://www.bilibili.com/video/BV1xx411c7mD/' }),
        /webviewer unavailable.*browser blocked/,
      );
    });
    assert.equal(detached, 1);
  } finally {
    loaded.uninstall();
  }
});

test('Bilibili URL canonicalization accepts normal BV links and rejects non-Bilibili origins', () => {
  const loaded = loadSettingTab();
  try {
    const { biliURL } = require('../player');
    assert.equal(
      biliURL('https://www.bilibili.com/video/BV1xx411c7mD/?p=2&t=45&spm_id_from=abc'),
      'https://www.bilibili.com/video/BV1xx411c7mD/?p=2&t=45',
    );
    assert.equal(biliURL('https://example.com/video/BV1xx411c7mD/'), '');
    assert.equal(
      biliURL('https://m.bilibili.com/video/BV1xx411c7mD/?p=3'),
      'https://www.bilibili.com/video/BV1xx411c7mD/?p=3',
    );
    assert.equal(biliURL('https://b23.tv/AbC123x?share_source=copy_web'), 'https://b23.tv/AbC123x');
    assert.equal(biliURL('https://b23.tv/'), '');
  } finally {
    loaded.uninstall();
  }
});


test('playback checkpoint store validates paths and serializes saves without losing the latest position', async () => {
  let raw = null;
  const writes = [];
  const store = new PlaybackCheckpointStore({
    read: async () => raw,
    write: async (text) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      writes.push(text);
      raw = text;
    },
  });
  assert.equal(await store.load(), null);
  const first = { path: '课程/电磁场.mp4', positionMs: 12000, durationMs: 600000, updatedAtMs: 100 };
  const second = { path: '课程/电磁场.mp4', positionMs: 24000, durationMs: 600000, updatedAtMs: 200 };
  await Promise.all([store.save(first), store.save(second)]);
  assert.deepEqual(await store.load(), second);
  assert.equal(writes.length, 2);
  assert.throws(() => store.save({ ...second, path: '../outside.mp4' }), /无效的 Vault 路径/);
  assert.equal(writes.length, 2, 'invalid paths must never reach disk');
  await store.clear();
  assert.equal(await store.load(), null);
  assert.equal(writes.length, 3);
});

test('playback checkpoint store refuses unknown versions and damaged JSON without overwriting them', async () => {
  for (const raw of ['{broken json', JSON.stringify({ schemaVersion: 99, checkpoint: null })]) {
    let writes = 0;
    const store = new PlaybackCheckpointStore({ read: async () => raw, write: async () => { writes += 1; } });
    await assert.rejects(store.load(), /损坏|不支持/);
    assert.equal(writes, 0);
  }
});

test('Home resume view model distinguishes empty, missing, and genuinely restorable local videos', () => {
  const empty = playbackResumeViewModel();
  assert.equal(empty.kind, 'empty');
  assert.match(empty.text, /Bilibili \/ Web Viewer/);
  const missing = playbackResumeViewModel({
    checkpoint: { path: '课程/已移动.mp4', positionMs: 1000, updatedAtMs: Date.now() },
    fileAvailable: false,
  });
  assert.equal(missing.kind, 'missing');
  assert.match(missing.text, /已移动\.mp4/);
  const ready = playbackResumeViewModel({
    checkpoint: { path: '课程/电磁场.mp4', positionMs: 3723000, updatedAtMs: Date.now() },
    fileAvailable: true,
  });
  assert.equal(ready.kind, 'ready');
  assert.equal(ready.noteName, '电磁场.mp4');
  assert.equal(ready.positionText, '1:02:03');
  assert.equal(formatPlaybackPosition(45000), '0:45');
});

test('Home exposes a continue button only for an existing local video checkpoint', () => {
  const loaded = loadSettingTab();
  try {
    const { VideoMarginHomeView } = require('../views/home-view');
    const file = { path: '课程/电磁场.mp4', extension: 'mp4', basename: '电磁场' };
    let resumeCalls = 0;
    const view = Object.create(VideoMarginHomeView.prototype);
    Object.assign(view, {
      resumePlaybackEl: makeHomeTestElement(),
      plugin: {
        playbackCheckpoint: { path: file.path, positionMs: 125000, updatedAtMs: Date.now() },
        playbackCheckpointError: null,
        resumeLastPlayback: async () => { resumeCalls += 1; },
      },
      app: { vault: { getAbstractFileByPath: () => file } },
    });
    view.renderResumePlayback();
    const button = findHomeElements(view.resumePlaybackEl, (item) => item.tagName === 'BUTTON')[0];
    assert.ok(button);
    assert.match(button.children[0].text, /继续播放：电磁场/);
    assert.match(button.children[1].text, /2:05/);
    button.listeners.click();
    assert.equal(resumeCalls, 1);
    view.plugin.playbackCheckpoint = { path: '课程/缺失.mp4', positionMs: 1000, updatedAtMs: Date.now() };
    view.app.vault.getAbstractFileByPath = () => null;
    view.renderResumePlayback();
    assert.equal(findHomeElements(view.resumePlaybackEl, (item) => item.tagName === 'BUTTON').length, 0);
    assert.match(view.resumePlaybackEl.children[0].text, /当前不可用/);
  } finally {
    loaded.uninstall();
  }
});

test('local PlayerView persists paused position and clears the checkpoint after playback ends', async () => {
  const loaded = loadSettingTab();
  try {
    const { PlayerView } = require('../player');
    const file = { path: '课程/电磁场.mp4', extension: 'mp4', basename: '电磁场' };
    const saved = [];
    let cleared = 0;
    const view = Object.create(PlayerView.prototype);
    Object.assign(view, {
      contentEl: makeHomeTestElement(),
      source: { kind: 'file', path: file.path },
      app: { vault: { getFileByPath: () => file, getAbstractFileByPath: () => file, getResourcePath: () => 'app://local-video' } },
      plugin: {
        savePlaybackCheckpoint: async (checkpoint) => { saved.push(checkpoint); },
        clearPlaybackCheckpoint: async () => { cleared += 1; },
      },
    });
    view.renderPlayer();
    const video = findHomeElements(view.contentEl, (item) => item.tagName === 'VIDEO')[0];
    assert.ok(video);
    video.currentTime = 19.876;
    video.duration = 300;
    await view.persistPlaybackCheckpoint(true);
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], {
      path: file.path, positionMs: 19876, durationMs: 300000, updatedAtMs: saved[0].updatedAtMs,
    });
    await view.persistPlaybackCheckpoint(true);
    assert.equal(saved.length, 1, 'repeated pause at the same position must not cause duplicate writes');
    await view.onPlaybackEnded();
    assert.equal(cleared, 1);
    video.currentTime = 35;
    await view.persistPlaybackCheckpoint(true);
    assert.equal(saved.length, 1, 'ended media must not recreate a stale resume point');
    await view.onClose();
  } finally {
    loaded.uninstall();
  }
});

test('pausing a local video at zero seconds replaces an older resume position', async () => {
  const loaded = loadSettingTab();
  try {
    const { PlayerView } = require('../player');
    const file = { path: '课程/电磁场.mp4', extension: 'mp4' };
    const saved = [];
    const view = Object.create(PlayerView.prototype);
    Object.assign(view, {
      contentEl: makeHomeTestElement(),
      source: { kind: 'file', path: file.path },
      app: { vault: { getFileByPath: () => file, getAbstractFileByPath: () => file, getResourcePath: () => 'app://local-video' } },
      plugin: { savePlaybackCheckpoint: async (checkpoint) => { saved.push(checkpoint); } },
      lastPlaybackSaved: { positionMs: 180000, updatedAtMs: 0 },
    });
    view.renderPlayer();
    const video = findHomeElements(view.contentEl, (item) => item.tagName === 'VIDEO')[0];
    video.currentTime = 0;
    video.duration = 300;
    await view.persistPlaybackCheckpoint(true);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].positionMs, 0);
    await view.onClose();
  } finally {
    loaded.uninstall();
  }
});

test('local PlayerView clamps a restored position to the media duration', () => {
  const loaded = loadSettingTab();
  try {
    const { PlayerView } = require('../player');
    const file = { path: '课程/电磁场.mp4', extension: 'mp4' };
    const view = Object.create(PlayerView.prototype);
    Object.assign(view, {
      contentEl: makeHomeTestElement(),
      source: { kind: 'file', path: file.path, position: 500 },
      app: { vault: { getFileByPath: () => file, getAbstractFileByPath: () => file, getResourcePath: () => 'app://local-video' } },
      plugin: {},
    });
    view.renderPlayer();
    const video = findHomeElements(view.contentEl, (item) => item.tagName === 'VIDEO')[0];
    video.duration = 120;
    video.listeners.loadedmetadata();
    assert.equal(video.currentTime, 120);
    view.detachVideoListeners();
  } finally {
    loaded.uninstall();
  }
});


test('ending a local video still clears the previous checkpoint after the final save fails', async () => {
  const loaded = loadSettingTab();
  try {
    const { PlayerView } = require('../player');
    const errors = [];
    let cleared = 0;
    const view = Object.create(PlayerView.prototype);
    Object.assign(view, {
      playbackEnded: false,
      pendingPlaybackCheckpoint: { path: '课程/电磁场.mp4', positionMs: 40000, durationMs: 300000, updatedAtMs: 1 },
      lastPlaybackSaved: { positionMs: 30000, updatedAtMs: 0 },
      playbackCheckpointDrain: Promise.reject(new Error('disk write failed')),
      plugin: {
        clearPlaybackCheckpoint: async () => { cleared += 1; },
        reportPlaybackCheckpointError: (error) => { errors.push(error.message); },
      },
    });
    await view.onPlaybackEnded();
    assert.equal(cleared, 1);
    assert.equal(view.playbackEnded, true);
    assert.equal(view.lastPlaybackSaved, null);
    assert.equal(view.pendingPlaybackCheckpoint, null);
    assert.deepEqual(errors, ['disk write failed']);
  } finally {
    loaded.uninstall();
  }
});

/*
 * 核心命令 id 会随 Obsidian 版本改名，写死一个就在别的版本上变成灰按钮。
 *
 * 真机实测（Obsidian 1.15.1）：`bases:create-new-base` 不存在，
 * 该版本实际是 `bases:new-file`。于是「新建数据库」长期不可用，
 * 而界面只表现为"点不动"，不查命令表根本看不出原因。
 *
 * 修复方式不是把字符串改成我这台机器上的那个——那会在别的版本上重新变灰。
 * 而是每个操作给一组候选，按序取第一个真实命中的命令。
 * 下面四种宿主形态都必须得到正确结果。
 */
test('quick actions resolve version-specific command ids instead of hard-coding one', () => {
  const resolve = (ids) => {
    const set = new Set(ids);
    return getQuickActionStates((id) => (set.has(id) ? { id } : null));
  };
  const basesOf = (states) => states.find((item) => item.title === '新建数据库');

  // 1.15.1 的真实形态
  const modern = resolve([
    'file-explorer:new-file', 'bases:new-file', 'canvas:new-file',
    'app:open-file', 'webviewer:open', 'video-margin:open-player',
  ]);
  assert.equal(basesOf(modern).available, true, '1.15.1 用的是 bases:new-file，必须命中');
  assert.equal(basesOf(modern).id, 'bases:new-file', '点击必须执行真实存在的那个 id');
  assert.equal(modern.filter((item) => item.available).length, 6, '六项都要可用');

  // 旧版本形态：只有旧名也算可用
  const legacy = resolve([
    'file-explorer:new-file', 'bases:create-new-base', 'canvas:new-file',
    'app:open-file', 'webviewer:open', 'video-margin:open-player',
  ]);
  assert.equal(basesOf(legacy).id, 'bases:create-new-base', '旧名仍要能用，不能只为新版本写死');

  // 两个都存在时优先新的（顺序即优先级）
  const both = resolve([
    'file-explorer:new-file', 'bases:new-file', 'bases:create-new-base', 'canvas:new-file',
    'app:open-file', 'webviewer:open', 'video-margin:open-player',
  ]);
  assert.equal(basesOf(both).id, 'bases:new-file');

  // 完全没有 Bases：如实说需要启用核心插件，而不是笼统"命令未注册"
  const none = resolve(['file-explorer:new-file', 'canvas:new-file', 'app:open-file', 'webviewer:open', 'video-margin:open-player']);
  assert.equal(basesOf(none).available, false);
  assert.match(basesOf(none).unavailableReason, /Bases|数据库/, '不可用原因要指出该启用哪个核心功能');
});


/* ------------------------------------------------------------------ */
/* Shared UI foundation: static CSS contract for the real plugin UI.  */
/* ------------------------------------------------------------------ */

/*
 * 换行统一成 LF 再断言。
 *
 * 本仓库 `.gitattributes` 没有钉住 eol，本机 core.autocrlf=true 时工作区是 CRLF，
 * CI 检出是 LF。上一版把这些契约按字面 LF 硬编码，于是同一份 CSS 在 CI 绿、
 * 在本机红——测试守的变成了"检出的换行符"，不是样式契约。
 */
const UI_STYLES = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8').replace(/\r\n/g, '\n');

test('Home, Settings and player surfaces share one Obsidian-aware token set', () => {
  for (const token of [
    '--vm-ui-space-1', '--vm-ui-space-2', '--vm-ui-space-3',
    '--vm-ui-radius-sm', '--vm-ui-radius-md', '--vm-ui-radius-lg',
    '--vm-ui-border', '--vm-ui-surface', '--vm-ui-accent', '--vm-ui-focus',
    '--vm-ui-success', '--vm-ui-warning', '--vm-ui-danger', '--vm-ui-info',
  ]) {
    assert.ok(UI_STYLES.includes(token), `missing shared UI token: ${token}`);
  }
  const surfaces = UI_STYLES.match(/^\.vm-home,\n\.vm-settings,\n\.vm-panel,\n\.vm-panel-settings,\n\.vm-bar \{/m);
  assert.ok(surfaces, 'shared tokens must be scoped to the actual product surfaces');
  assert.ok(UI_STYLES.includes('--vm-ui-accent: var(--interactive-accent)'),
    'accent must follow the host Obsidian theme');
});

test('shared UI styling covers Home actions, Settings tabs and player popover', () => {
  for (const selector of [
    '.vm-home-action:hover:not(:disabled)',
    '.vm-home-review-selected:hover:not(:disabled)',
    'button.vm-settings-nav-link.is-active',
    '.vm-panel:not([data-style="liquid"])',
  ]) {
    assert.ok(UI_STYLES.includes(selector), `missing styled interaction/surface: ${selector}`);
  }
  assert.ok(UI_STYLES.includes('.vm-home-action-icon .svg-icon {'));
  assert.ok(UI_STYLES.includes('.vm-settings-panel .setting-item-description'));
});

test('Home 课程行的“选择”按钮不被通用 recent-button 宽度规则撑满', () => {
  // 真机缺陷：`.vm-home-recent button { width:100% }` 同时命中了课程行里的
  // “已选/选择”按钮，导致它占满整行、把课程标题挤成 25px，并在 150% 缩放下
  // 横向溢出 28px。这里守住两条：通用规则只作用于直属按钮与课程主按钮；
  // 选择按钮自己必须是 auto 宽。
  assert.equal(
    /\.vm-home-recent button\s*\{[^}]*width:\s*100%/s.test(UI_STYLES),
    false,
    'recent 的通用宽度规则不得命中课程行内的按钮',
  );
  assert.match(
    UI_STYLES,
    /\.vm-home-course-select\s*\{[^}]*width:\s*auto\s*!important/s,
    '课程选择按钮必须按内容宽度，不能被撑满整行',
  );
});

test('accessibility has input-specific touch sizing and non-visual-mode fallbacks', () => {
  for (const media of [
    '@media (pointer: coarse)',
    '@media (prefers-reduced-motion: reduce)',
    '@media (prefers-reduced-transparency: reduce)',
    '@media (forced-colors: active)',
  ]) assert.ok(UI_STYLES.includes(media), `missing accessibility mode: ${media}`);
  assert.ok(UI_STYLES.includes(':focus-visible'), 'keyboard focus must remain visible');
  assert.ok(UI_STYLES.includes('.vm-bar button.vm-step-btn'),
    'touch mode must include toolbar controls');
});

test('toolbar sizing uses CSS pixels and a single desktop hit-size token', () => {
  // 断言声明的"值"与"唯一性"，不把行内注释逐字锁死：
  // 注释可以改，"--vm-hit 只在一处定义"这条契约不能。
  const hitDeclarations = UI_STYLES.split('\n')
    .map((line) => line.match(/^\s*--vm-hit:\s*([^;]+);/))
    .filter(Boolean)
    .map((match) => match[1].trim());
  assert.deepEqual(hitDeclarations, ['36px'],
    '36px is the single source of truth for the desktop icon hit size');
  assert.equal(/44\s*[×x]\s*44\s*pt/.test(UI_STYLES), false,
    'CSS px must not be mislabeled as Apple typographic points');
});


test('已完成的课程在 Home 显示已完成徽标', () => {
  const loaded = loadSettingTab();
  try {
    const { VideoMarginHomeView } = require('../views/home-view');
    const course = {
      path: '课程/完成课.md', extension: 'md', basename: '完成课', stat: { mtime: 1_000_000 },
    };
    const view = Object.create(VideoMarginHomeView.prototype);
    Object.assign(view, {
      recentCoursesEl: makeHomeTestElement(),
      plugin: { settings: { noteBindings: {} } },
      app: {
        vault: {
          getMarkdownFiles: () => [course],
          getAbstractFileByPath: () => null,
        },
        metadataCache: {
          getFileCache: () => ({ frontmatter: { video: 'BV1xx', course_status: 'completed' } }),
        },
        workspace: { getLeaf: () => ({ openFile() {} }) },
      },
    });
    view.renderRecentCourses();
    const badge = findHomeElements(view.recentCoursesEl, (el) => el.className === 'vm-home-course-badge')[0];
    assert.ok(badge, '已完成课程必须有可见状态');
    assert.equal(badge.text, '已完成');
  } finally {
    loaded.uninstall();
  }
});

test('review_due 到期课程按日期排序，未来日期不出现', () => {
  const now = new Date('2026-12-09T12:00:00').getTime();
  const files = [
    { path: 'a.md', stat: { mtime: 1 } },
    { path: 'b.md', stat: { mtime: 2 } },
    { path: 'c.md', stat: { mtime: 3 } },
  ];
  const frontmatter = {
    'a.md': { review_due: '2026-12-08' },
    'b.md': { review_due: '2026-12-10' },
    'c.md': { review_due: '2026-12-01' },
  };
  const due = getDueReviewFiles(
    { getMarkdownFiles: () => files },
    { getFileCache: (file) => ({ frontmatter: frontmatter[file.path] }) },
    now,
    5,
  );
  assert.deepEqual(due.map((item) => item.file.path), ['c.md', 'a.md']);
  assert.deepEqual(due.map((item) => item.due), ['2026-12-01', '2026-12-08']);
});

test('待复习总数不被展示上限截断', () => {
  const now = new Date('2026-12-09T12:00:00').getTime();
  const files = Array.from({ length: 6 }, (_, i) => ({ path: `due-${i}.md`, stat: { mtime: i } }));
  const due = getDueReviewFiles(
    { getMarkdownFiles: () => files },
    { getFileCache: (file) => ({ frontmatter: { review_due: '2026-12-08' } }) },
    now,
    Infinity,
  );
  assert.equal(due.length, 6, 'Home 的“待复习 · N”必须是总数，不是前 5 条');
});

test('Home 的 vault 连续事件合并成一次列表刷新', async () => {
  const loaded = loadSettingTab();
  try {
    const { VideoMarginHomeView } = require('../views/home-view');
    const view = Object.create(VideoMarginHomeView.prototype);
    let recent = 0;
    let courses = 0;
    Object.assign(view, {
      contentEl: { isConnected: true },
      renderRecent: () => { recent += 1; },
      renderRecentCourses: () => { courses += 1; },
    });
    view.scheduleRecentRefresh();
    view.scheduleRecentRefresh();
    view.scheduleRecentRefresh();
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(recent, 1, '连续 create/modify/rename 不应各扫一遍全库');
    assert.equal(courses, 1);
  } finally {
    loaded.uninstall();
  }
});

test('最近课程只显示一个复习卡动作，选择课程后顶部动作切换到对应笔记', async () => {
  const loaded = loadSettingTab();
  try {
    const { VideoMarginHomeView } = require('../views/home-view');
    const first = { path: '课程/电磁场.md', extension: 'md', basename: '电磁场', stat: { mtime: 300 } };
    const second = { path: '课程/高斯定理.md', extension: 'md', basename: '高斯定理', stat: { mtime: 200 } };
    const files = [first, second];
    const existingCards = new Set(['课程/高斯定理.md · 复习卡.md']);
    const calls = [];
    const view = Object.create(VideoMarginHomeView.prototype);
    Object.assign(view, {
      recentCoursesEl: makeHomeTestElement(),
      selectedCoursePath: null,
      plugin: {
        settings: { noteBindings: { first: first.path, second: second.path } },
        reviewCardsPath: (file) => `${file.path} · 复习卡.md`,
        makeReviewCards: (file) => { calls.push(['generate', file.path]); existingCards.add(file.path + ' · 复习卡.md'); },
        openReviewCards: (file) => calls.push(['open', file.path]),
      },
      app: {
        vault: {
          getMarkdownFiles: () => files,
          getAbstractFileByPath: (path) => existingCards.has(path)
            ? { path, extension: 'md', basename: '复习卡' }
            : null,
        },
        metadataCache: { getFileCache: () => ({ frontmatter: {} }) },
        workspace: { getLeaf: () => ({ openFile() {} }) },
      },
    });

    view.renderRecentCourses();
    assert.equal(view.selectedCoursePath, first.path, '默认选择最近更新的课程');
    const rows = findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-course-row'));
    assert.equal(rows.length, 2);
    assert.equal(findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-course-review')).length, 0,
      '每一行不再重复摆一颗生成按钮');
    const actions = findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-review-actions'));
    assert.equal(actions.length, 1);
    let review = findHomeElements(actions[0], (el) => el.className.includes('vm-home-review-selected'))[0];
    assert.equal(review.textContent, '生成复习卡');
    await review.listeners.click();
    assert.deepEqual(calls, [['generate', first.path]]);
    const generatedActions = findHomeElements(view.recentCoursesEl, (el) =>
      el.className.includes('vm-home-review-actions'))[0];
    const generatedReview = findHomeElements(generatedActions, (el) =>
      el.className.includes('vm-home-review-selected'))[0];
    assert.equal(generatedReview.textContent, '打开复习卡',
      '生成完成后首页必须立即识别出卡片文件并切换为打开动作');

    const selectors = findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-course-select'));
    assert.equal(selectors.length, 2);
    selectors[1].listeners.click();
    assert.equal(view.selectedCoursePath, second.path);
    const updatedActions = findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-review-actions'))[0];
    review = findHomeElements(updatedActions, (el) => el.className.includes('vm-home-review-selected'))[0];
    assert.equal(review.textContent, '打开复习卡');
    await review.listeners.click();
    assert.deepEqual(calls[1], ['open', second.path]);
    const selectedRows = findHomeElements(view.recentCoursesEl, (el) =>
      el.className.includes('vm-home-course-row') && el.className.includes('is-selected'));
    assert.equal(selectedRows.length, 1);
  } finally {
    loaded.uninstall();
  }
});

test('Home CSS provides an explicit primary action and one-line supporting copy', () => {
  const styles = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
  assert.ok(styles.includes('.vm-home-action.is-primary'));
  assert.ok(styles.includes('.vm-home-action-desc'));
  assert.ok(styles.includes('.vm-home-review-actions'));
  assert.ok(styles.includes('.vm-home-review-selected'));
  assert.ok(styles.includes('container-name: vm-home'));
});

