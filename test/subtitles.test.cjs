'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { join } = require('node:path');

// Load the production adapter with host-only modules replaced by inert stand-ins.
const root = join(__dirname, '..');
const sandbox = { module: { exports: {} }, require(id) {
  if (id === 'obsidian') return Object.fromEntries(['Plugin', 'PluginSettingTab', 'Modal'].map(key => [key, class {}]));
  if (id === './player') return { VIEW_TYPE: 'video-margin-player' };
  return require(id.startsWith('./') ? join(root, id) : id);
} };
runInNewContext(readFileSync(join(root, 'main.js'), 'utf8') + '\nmodule.exports = MediaAdapter;', sandbox);
const MediaAdapter = sandbox.module.exports;
const video = 'https://www.bilibili.com/video/BV1mL4y1H7oc/?p=2';

test('B站字幕接口缺轨时，不把通用轨的其他视频内容当作课堂证据', async () => {
  let genericReads = 0;
  const adapter = new MediaAdapter({ capture: { remote: true, webContentsFor: () => ({
    executeJavaScript: async () => { genericReads++; return [{ start: 1, text: '其他视频' }]; },
  }) } });
  adapter.meta = () => ({ video });
  adapter.biliSubtitle = async () => Object.assign([], { status: 'empty' });
  const view = { containerEl: { querySelectorAll: () => [] } };
  const cues = await adapter.cues(view);
  assert.equal(genericReads, 0);
  assert.equal(cues.length, 0);
  assert.equal(cues.status, 'empty');
});

test('分P切换后丢弃在途字幕，而不是返回旧身份的结果', async () => {
  const adapter = new MediaAdapter({});
  adapter.meta = () => ({ video: video.replace('p=2', 'p=3') });
  adapter.biliSubtitle = async () => [{ start: 0, end: 2, text: '第2集字幕' }];
  const cues = await adapter.cues({ containerEl: {} }, { video });
  assert.equal(cues.length, 0);
});
