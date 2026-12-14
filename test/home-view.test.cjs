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
    assert.doesNotMatch(unavailable.text, /电磁场/, '已删除课程的名称不能继续留在最近写入提示里');
  } finally {
    loaded.uninstall();
  }
});

test('最近课程的单一复习入口根据复习卡文件切换生成/打开方法', async () => {
  const loaded = loadSettingTab();
  try {
    const { VideoMarginHomeView } = require('../views/home-view');
    const course = {
      path: '课程/电磁场.md',
      extension: 'md',
      basename: '电磁场',
      stat: { mtime: 1_000_000 },
    };
    const calls = [];
    let cardsExist = false;
    const view = Object.create(VideoMarginHomeView.prototype);
    const cardsPath = '课程/电磁场 · 复习卡.md';
    Object.assign(view, {
      recentCoursesEl: makeHomeTestElement(),
      plugin: {
        settings: { noteBindings: { course: course.path } },
        reviewCardsPath: () => cardsPath,
        makeReviewCards: (file) => {
          calls.push(['generate', file]);
          cardsExist = true;
        },
        openReviewCards: (file) => calls.push(['open', file]),
      },
      app: {
        vault: {
          getMarkdownFiles: () => [course],
          getAbstractFileByPath: (path) => path === cardsPath && cardsExist ? { path, extension: 'md' } : null,
        },
        metadataCache: { getFileCache: () => ({ frontmatter: {} }) },
        workspace: { getLeaf: () => ({ openFile() {} }) },
      },
    });

    view.renderRecentCourses();
    let review = findHomeElements(view.recentCoursesEl, (item) => item.className === 'vm-home-review-selected')[0];
    assert.ok(review);
    assert.equal(review.textContent, '生成复习卡');
    await review.listeners.click();
    assert.deepEqual(calls, [['generate', course]]);

    view.renderRecentCourses();
    review = findHomeElements(view.recentCoursesEl, (item) => item.className === 'vm-home-review-selected')[0];
    assert.equal(review.textContent, '打开复习卡');
    await review.listeners.click();
    assert.deepEqual(calls[1], ['open', course]);
    assert.equal(findHomeElements(view.recentCoursesEl, (item) => item.className === 'vm-home-course-review').length, 0,
      '复习卡按钮不应在每一门课程旁重复出现');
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

  // `onunload` removes panels that the plugin attached to the DOM; Node has no `document` object.
  // Temporarily provide the minimal DOM shape here. The test verifies that other leaves are not detached, not DOM implementation details.
  withGlobalDom(() => plugin.onunload());

  assert.equal(detachCalls, 0, 'Obsidian should manage registered view leaves across plugin unload/reload');
  assert.equal(plugin.unloading, true);
});


test('Home lists all seven quick actions and clearly disables unavailable host commands', () => {
  const available = new Set(['file-explorer:new-file', 'video-margin:open-player']);
  const states = getQuickActionStates((id) => available.has(id));
  assert.deepEqual(states.map((item) => item.title), ['打开媒体', '精简重写', '新建笔记', '新建数据库', '新建白板', '打开文件', '网页浏览器']);
  assert.equal(states.length, 7);
  assert.equal(states[0].available, true);
  assert.equal(states[0].primary, true);
  assert.match(states[0].hint, /本地视频/);
  assert.equal(states[3].available, false);
  assert.match(states[3].unavailableReason, /Bases/);
  assert.equal(states[6].available, false);
  assert.match(states[6].unavailableReason, /网页浏览器/);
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
 * Core command IDs can change between Obsidian versions. Hard-coding one ID can leave the action disabled on another version.
 *
 * Real-device observation (Obsidian 1.15.1): `bases:create-new-base` does not exist.
 * That version uses `bases:new-file`, leaving the "Create database" action unavailable for a long time.
 * The UI merely appeared unresponsive; the cause was not apparent without inspecting the command registry.
 *
 * The fix is not to replace the ID with the one used on this machine, which would disable the action again on other versions.
 * Instead, provide an ordered list of candidate IDs for each action and select the first command that actually exists.
 * The following host configurations must all resolve correctly.
 */
test('quick actions resolve version-specific command ids instead of hard-coding one', () => {
  const resolve = (ids) => {
    const set = new Set(ids);
    return getQuickActionStates((id) => (set.has(id) ? { id } : null));
  };
  const basesOf = (states) => states.find((item) => item.title === '新建数据库');

  // The command configuration observed in version 1.15.1.
  const modern = resolve([
    'file-explorer:new-file', 'bases:new-file', 'canvas:new-file',
    'app:open-file', 'webviewer:open', 'video-margin:open-player',
  ]);
  assert.equal(basesOf(modern).available, true, 'Version 1.15.1 uses `bases:new-file`; it must be resolved.');
  assert.equal(basesOf(modern).id, 'bases:new-file', 'A click must execute the ID that actually exists.');
  assert.equal(modern.filter((item) => item.available).length, 6, '六项都要可用');

  // Legacy host configuration: the old ID must remain supported.
  const legacy = resolve([
    'file-explorer:new-file', 'bases:create-new-base', 'canvas:new-file',
    'app:open-file', 'webviewer:open', 'video-margin:open-player',
  ]);
  assert.equal(basesOf(legacy).id, 'bases:create-new-base', 'The legacy ID must remain usable; do not hard-code only the newer version.');

  // When both IDs exist, prefer the newer one; candidate order defines priority.
  const both = resolve([
    'file-explorer:new-file', 'bases:new-file', 'bases:create-new-base', 'canvas:new-file',
    'app:open-file', 'webviewer:open', 'video-margin:open-player',
  ]);
  assert.equal(basesOf(both).id, 'bases:new-file');

  // When Bases is unavailable, report that the core plugin must be enabled instead of showing the generic "command not registered" message.
  const none = resolve(['file-explorer:new-file', 'canvas:new-file', 'app:open-file', 'webviewer:open', 'video-margin:open-player']);
  assert.equal(basesOf(none).available, false);
  assert.match(basesOf(none).unavailableReason, /Bases|数据库/, '不可用原因要指出该启用哪个核心功能');
});


test('review_due parsing is calendar-valid, due-only, sorted, and honors the display limit', () => {
  const now = new Date('2026-12-09T12:00:00').getTime();
  const files = [
    { path: 'future.md', stat: { mtime: 1 } },
    { path: 'old.md', stat: { mtime: 2 } },
    { path: 'invalid.md', stat: { mtime: 3 } },
    { path: 'bad-date.md', stat: { mtime: 4 } },
    { path: 'today.md', stat: { mtime: 5 } },
  ];
  const frontmatter = {
    'future.md': { review_due: '2026-12-10' },
    'old.md': { review_due: '2026-12-01', review_plan: '1,3,7,14' },
    'invalid.md': { review_due: 'not-a-date' },
    'bad-date.md': { review_due: '2026-02-30' },
    'today.md': { review_due: '2026-12-09' },
  };
  const vault = { getMarkdownFiles: () => files };
  const cache = { getFileCache: (file) => ({ frontmatter: frontmatter[file.path] }) };

  const due = getDueReviewFiles(vault, cache, now, 1);
  assert.equal(due.length, 1);
  assert.equal(due[0].file.path, 'old.md');
  assert.equal(due[0].plan, '1,3,7,14');
  assert.equal(getDueReviewFiles(vault, cache, now, Infinity).length, 2);
});

test('Home coalesces repeated markdown vault events and clears the scheduled refresh on close', async () => {
  const loaded = loadSettingTab();
  try {
    const { VideoMarginHomeView } = require('../views/home-view');
    const view = Object.create(VideoMarginHomeView.prototype);
    let recent = 0;
    let courses = 0;
    let due = 0;
    Object.assign(view, {
      unsubscribePipeline: null,
      unsubscribePlaybackCheckpoint: null,
      renderRecent: () => { recent += 1; },
      renderRecentCourses: () => { courses += 1; },
      renderReviewDue: () => { due += 1; },
      contentEl: { isConnected: true, empty() {}, removeClass() {} },
    });
    view.scheduleRecentRefresh();
    view.scheduleRecentRefresh();
    view.scheduleRecentRefresh();
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.deepEqual([recent, courses, due], [1, 1, 1]);

    view.scheduleRecentRefresh();
    await view.onClose();
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.deepEqual([recent, courses, due], [1, 1, 1], 'closed Home must not run a pending vault refresh');
  } finally {
    loaded.uninstall();
  }
});

test('Home review controls operate on one selected course and update after card generation', async () => {
  const loaded = loadSettingTab();
  try {
    const { VideoMarginHomeView } = require('../views/home-view');
    const first = { path: '课程/电磁场.md', extension: 'md', basename: '电磁场', stat: { mtime: 300 } };
    const second = { path: '课程/高斯定理.md', extension: 'md', basename: '高斯定理', stat: { mtime: 200 } };
    const files = [first, second];
    const existingCards = new Set();
    const calls = [];
    const view = Object.create(VideoMarginHomeView.prototype);
    Object.assign(view, {
      recentCoursesEl: makeHomeTestElement(),
      selectedCoursePath: null,
      plugin: {
        settings: { noteBindings: { first: first.path, second: second.path } },
        reviewCardsPath: (file) => `${file.path} · 复习卡.md`,
        makeReviewCards: (file) => {
          calls.push(['generate', file.path]);
          existingCards.add(`${file.path} · 复习卡.md`);
        },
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
    assert.equal(view.selectedCoursePath, first.path);
    const rows = findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-course-row'));
    assert.equal(rows.length, 2);
    assert.equal(findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-course-review')).length, 0);
    const actions = findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-review-actions'));
    assert.equal(actions.length, 1);
    let review = findHomeElements(actions[0], (el) => el.className.includes('vm-home-review-selected'))[0];
    assert.equal(review.textContent, '生成复习卡');
    await review.listeners.click();
    assert.deepEqual(calls, [['generate', first.path]]);

    const generatedActions = findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-review-actions'))[0];
    review = findHomeElements(generatedActions, (el) => el.className.includes('vm-home-review-selected'))[0];
    assert.equal(review.textContent, '打开复习卡');

    const selectors = findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-course-select'));
    selectors[1].listeners.click();
    assert.equal(view.selectedCoursePath, second.path);
    const nextActions = findHomeElements(view.recentCoursesEl, (el) => el.className.includes('vm-home-review-actions'))[0];
    review = findHomeElements(nextActions, (el) => el.className.includes('vm-home-review-selected'))[0];
    assert.equal(review.textContent, '生成复习卡');
    await review.listeners.click();
    assert.deepEqual(calls[1], ['generate', second.path]);

    const selectedRows = findHomeElements(view.recentCoursesEl, (el) =>
      el.className.includes('vm-home-course-row') && el.className.includes('is-selected'));
    assert.equal(selectedRows.length, 1);
  } finally {
    loaded.uninstall();
  }
});

test('Home renders due courses at the top with a real open-file action', () => {
  const loaded = loadSettingTab();
  try {
    const { VideoMarginHomeView } = require('../views/home-view');
    const file = { path: '课程/电磁场.md', extension: 'md', basename: '电磁场', stat: { mtime: 3 } };
    let opened = null;
    const view = Object.create(VideoMarginHomeView.prototype);
    Object.assign(view, {
      reviewDueEl: makeHomeTestElement(),
      app: {
        vault: { getMarkdownFiles: () => [file] },
        metadataCache: { getFileCache: () => ({ frontmatter: { review_due: '2026-12-09' } }) },
        workspace: { getLeaf: () => ({ openFile: (target) => { opened = target; } }) },
      },
    });
    const originalNow = Date.now;
    Date.now = () => new Date('2026-12-09T12:00:00').getTime();
    try {
      view.renderReviewDue();
    } finally {
      Date.now = originalNow;
    }
    assert.equal(view.reviewDueEl.hidden, false);
    const button = findHomeElements(view.reviewDueEl, (el) => el.className === 'vm-home-due-item')[0];
    assert.ok(button);
    button.listeners.click();
    assert.equal(opened, file);
  } finally {
    loaded.uninstall();
  }
});

test('Home CSS exposes primary action, due review, and non-duplicated course actions', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
  for (const selector of [
    '.vm-home-action.is-primary',
    '.vm-home-due',
    '.vm-home-review-actions',
    '.vm-home-review-selected',
    '.vm-home-course-select',
  ]) assert.ok(source.includes(selector), `Missing Home style: ${selector}`);
});
