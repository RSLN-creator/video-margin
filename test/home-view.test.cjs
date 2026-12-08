'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getRecentMarkdownFiles, getRecentCourseFiles, getQuickActionStates, chooseHomeLeaf, homeStatusViewModel, latestWriteViewModel, isMarkdownVaultChange, relativeTime } = require('../ui/home-model');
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

test('最近课程行提供生成/打开复习卡入口，并调用对应的生产方法', () => {
  const loaded = loadSettingTab();
  try {
    const { VideoMarginHomeView } = require('../views/home-view');
    const course = {
      path: '课程/电磁场.md',
      extension: 'md',
      basename: '电磁场',
      stat: { mtime: 1_000_000 },
    };
    const runCase = (existingCards) => {
      const calls = [];
      const view = Object.create(VideoMarginHomeView.prototype);
      const cardsPath = '课程/电磁场 · 复习卡.md';
      Object.assign(view, {
        recentCoursesEl: makeHomeTestElement(),
        plugin: {
          settings: { noteBindings: { course: course.path } },
          reviewCardsPath: () => cardsPath,
          makeReviewCards: (file) => { calls.push(['generate', file]); },
          openReviewCards: (file) => { calls.push(['open', file]); },
        },
        app: {
          vault: {
            getMarkdownFiles: () => [course],
            getAbstractFileByPath: (path) => path === cardsPath && existingCards ? { path, extension: 'md' } : null,
          },
          metadataCache: { getFileCache: () => ({ frontmatter: {} }) },
          workspace: { getLeaf: () => ({ openFile() {} }) },
        },
      });
      view.renderRecentCourses();
      const review = findHomeElements(view.recentCoursesEl, (item) => item.className === 'vm-home-course-review')[0];
      return { review, calls };
    };

    const noCards = runCase(false);
    assert.ok(noCards.review);
    assert.equal(noCards.review.children[0].text, '生成复习卡');
    noCards.review.listeners.click();
    assert.deepEqual(noCards.calls, [['generate', course]]);

    const hasCards = runCase(true);
    assert.ok(hasCards.review);
    assert.equal(hasCards.review.children[0].text, '打开复习卡');
    hasCards.review.listeners.click();
    assert.deepEqual(hasCards.calls, [['open', course]]);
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


test('Home lists all six quick actions and clearly disables unavailable host commands', () => {
  const available = new Set(['file-explorer:new-file', 'video-margin:open-player']);
  const states = getQuickActionStates((id) => available.has(id));
  assert.deepEqual(states.map((item) => item.title), ['新建笔记', '新建数据库', '新建白板', '打开文件', '网页浏览器', '打开媒体']);
  assert.equal(states.length, 6);
  assert.equal(states[0].available, true);
  assert.equal(states[1].available, false);
  assert.match(states[1].unavailableReason, /Bases/);
  assert.equal(states[4].available, false);
  assert.match(states[4].unavailableReason, /网页浏览器/);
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
