'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getRecentMarkdownFiles, isMarkdownVaultChange, relativeTime } = require('../ui/home-model');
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
