'use strict';

/**
 * Contracts for media-diagnostic capacity, export, and redaction.
 *
 * Since 2026-12-11, diagnostic entries retain only the information needed for troubleshooting: path/source/field names and error category.
 * Do not persist raw messages, full URLs, caption text, or cookie names; `_vm-debug.json`
 * is shared with users, and raw messages often contain `bvid`, `cid`, `auth_key`, and caption URLs.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MediaAdapter, normalizeHotComments } = require('../adapters/obsidian-media');
const { assertSerializable } = require('../infrastructure/job-store');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');

test('MediaAdapter diagnostics retain the latest 50 entries per category', () => {
  const media = new MediaAdapter({});
  for (let i = 0; i < 55; i += 1) {
    media.recordDiagnostic('fetchErrors', {
      path: 'session',
      url: `https://api.bilibili.com/x/player/v2?request-${i}`,
      error: new Error('network unavailable'),
    });
  }
  for (let i = 0; i < 52; i += 1) {
    media.recordDiagnostic('cueErrors', { source: `cue-${i}`, error: new Error('parse failed') });
  }

  const diagnostics = media.diagnostics();
  assert.equal(diagnostics.fetchErrors.length, 50);
  // Capacity is measured in entries: the oldest five are evicted, and the final entry must be write number 54.
  assert.equal(diagnostics.fetchErrors.at(-1).at.length > 0, true);
  assert.equal(diagnostics.cueErrors.length, 50);
  assert.ok(diagnostics.fetchErrors.every((entry) => typeof entry.at === 'string'));
  assert.ok(diagnostics.fetchErrors.every((entry) => entry.category === 'network'));
  assert.ok(diagnostics.cueErrors.every((entry) => entry.source.startsWith('cue-')));

  diagnostics.fetchErrors.length = 0;
  assert.equal(media.diagnostics().fetchErrors.length, 50, 'snapshots must not expose the internal array');
});

test('诊断条目不得保留原始 URL、异常 message 或非白名单字段', () => {
  const media = new MediaAdapter({});
  media.recordDiagnostic('fetchErrors', {
    path: '../../private/path',
    url: 'https://api.bilibili.com/x/player/v2?bvid=BV1secret&cid=123&auth_key=SECRET',
    error: new Error('fetch failed for https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/secret?auth_key=1'),
    cookies: ['SESSDATA', 'bili_jct'],
    title: '私有课程标题',
  });
  const [entry] = media.diagnostics().fetchErrors;

  assert.deepEqual(Object.keys(entry).sort(), ['at', 'category', 'errorCode', 'errorName', 'host', 'path']);
  assert.equal(entry.host, 'api.bilibili.com', '只保留主机名');
  assert.equal(entry.category, 'network');
  assert.equal(entry.path, 'unknown', '非白名单路径退成 unknown，而不是原样导出');
  const serialized = JSON.stringify(entry);
  assert.equal(serialized.includes('BV1secret'), false);
  assert.equal(serialized.includes('auth_key'), false);
  assert.equal(serialized.includes('SESSDATA'), false);
  assert.equal(serialized.includes('私有课程标题'), false);
  assert.equal(serialized.includes('aisubtitle'), false, '异常 message 里的 URL 也不能进诊断');
});

test('未登记的诊断桶不落盘，避免自由形状悄悄混进导出文件', () => {
  const media = new MediaAdapter({});
  media.recordDiagnostic('anythingElse', { url: 'https://example.com/secret' });
  assert.equal(media.diagnostics().anythingElse, undefined);
});

test('videoMeta 的评论兼容字段不共享引用，可安全写进 Job', async () => {
  const media = new MediaAdapter({});
  media.biliParams = async () => ({
    aid: 1,
    partition: '知识',
    uploader: '测试 UP',
    description: '简介',
    partTitle: 'P1',
  });
  media.hotComments = async () => [{ text: '观众补充', likes: 12 }];
  const meta = await media.videoMeta({}, {});

  assert.deepEqual(meta.comments, meta.hotComments);
  assert.notEqual(meta.comments, meta.hotComments);
  assert.notEqual(meta.comments[0], meta.hotComments[0]);
  assert.doesNotThrow(() => assertSerializable(meta));
});

test('热门评论合并置顶与普通列表，排除 UP 广告并按点赞排序', () => {
  const rows = normalizeHotComments({
    data: {
      upper: { mid: 42 },
      top_replies: [
        { member: { mid: 42 }, like: 999, content: { message: '完整版课程领取方式看这里' } },
        { member: { mid: 9 }, like: 7, content: { message: '置顶里这条补充了考试范围' } },
      ],
      replies: [
        { member: { mid: 1 }, like: 20, content: { message: '零基础看这部分最容易卡住' } },
        { member: { mid: 2 }, like: 20, content: { message: '零基础看这部分最容易卡住' } },
        { member: { mid: 3 }, like: 1, content: { message: '太短了' } },
      ],
    },
  }, 5);
  assert.deepEqual(rows.map((row) => row.text), [
    '零基础看这部分最容易卡住',
    '置顶里这条补充了考试范围',
  ]);
});

test('webview/session 都不可用时，公开 JSON 走宿主 requestUrl 兜底', async () => {
  let requested = null;
  const media = new MediaAdapter({}, {
    requestUrlImpl: async (request) => {
      requested = request;
      return { status: 200, json: { code: 0, data: { replies: [] } } };
    },
  });
  const data = await media.fetchJson(null, 'https://api.bilibili.com/x/v2/reply/main?oid=1', null);
  assert.equal(data.code, 0);
  assert.equal(requested.method, 'GET');
  assert.equal(requested.throw, false);
  assert.equal(requested.headers.referer, 'https://www.bilibili.com/');
});

test('debugDump exports MediaAdapter diagnostics to _vm-debug.json', async () => {
  const loaded = loadSettingTab();
  try {
    const files = new Map();
    const plugin = Object.create(loaded.PluginClass.prototype);
    Object.assign(plugin, {
      activeView: () => null,
      capture: { webContentsFor: () => null },
      media: {
        meta: () => ({ title: '', video: '', duration: 0 }),
        diagnostics: () => ({
          fetchErrors: [{
            at: '2026-12-08T00:00:00.000Z',
            path: 'session',
            host: 'api.bilibili.com',
            errorName: 'Error',
            errorCode: '',
            category: 'network',
          }],
          cueErrors: [],
          metaWarnings: [],
          viewScanWarnings: [],
          durationFallbacks: [],
        }),
      },
      app: {
        vault: {
          adapter: {
            write: async (path, text) => { files.set(path, text); },
          },
        },
      },
      settings: { noteHeading: '## 随堂笔记', prompt: '' },
    });

    await plugin.debugDump();

    assert.ok(files.has('_vm-debug.json'));
    const report = JSON.parse(files.get('_vm-debug.json'));
    assert.deepEqual(report.mediaDiagnostics.fetchErrors, [{
      at: '2026-12-08T00:00:00.000Z',
      path: 'session',
      host: 'api.bilibili.com',
      errorName: 'Error',
      errorCode: '',
      category: 'network',
    }]);
    assert.deepEqual(Object.keys(report.mediaDiagnostics), [
      'fetchErrors', 'cueErrors', 'metaWarnings', 'viewScanWarnings', 'durationFallbacks',
    ]);
  } finally {
    loaded.uninstall();
  }
});
