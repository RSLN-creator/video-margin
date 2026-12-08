'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');

test('zero-width host selects micro without caching hidden measurements', () => {
  const { PluginClass } = loadSettingTab();
  const widths = { full: 360, compact: 320, tight: 280, mini: 220, micro: 64 };
  let hostWidth = 0;
  let measurements = 0;
  const bar = {
    dataset: { fit: 'full' },
    parentElement: {
      get clientWidth() { return hostWidth; },
      getBoundingClientRect: () => ({ width: hostWidth }),
    },
    get offsetWidth() {
      measurements += 1;
      return widths[this.dataset.fit];
    },
    get scrollWidth() {
      measurements += 1;
      return widths[this.dataset.fit];
    },
  };
  const session = { bar, fitWidths: null, fit: 'full' };

  PluginClass.prototype.fitBar.call({}, session);

  assert.equal(bar.dataset.fit, 'micro');
  assert.equal(session.fit, 'micro');
  assert.equal(session.fitWidths, null);
  assert.equal(measurements, 0, 'a hidden host must not seed the cache with zero-width measurements');

  hostWidth = 300;
  PluginClass.prototype.fitBar.call({}, session);

  assert.equal(session.fit, 'tight');
  assert.deepEqual({ ...session.fitWidths }, widths);
  assert.equal(measurements, 10, 'measure each of the five fit states once, then cache');
});


test('paintStatus keeps full dynamic status and queue details available when CSS ellipsizes them', () => {
  const { PluginClass } = loadSettingTab();
  const makeNode = () => ({
    textContent: '',
    title: '',
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
    removeAttribute(name) { delete this.attributes[name]; },
  });
  const statusEl = makeNode();
  const subEl = makeNode();
  const session = {
    bar: {},
    statusEl,
    subEl,
    enabled: true,
    label: '连接失败：课程目录/电磁场与电磁波/课堂录屏/2026-12-08.mp4 无法写入，磁盘空间不足',
    pendingSegments: 17,
  };
  const pluginState = { lastPipelineState: { pipeline: { pending: 128 } } };

  PluginClass.prototype.paintStatus.call(pluginState, session);

  assert.equal(statusEl.textContent, session.label);
  assert.equal(statusEl.title, session.label);
  assert.equal(statusEl.attributes['aria-label'], session.label);
  assert.equal(subEl.textContent, '待整理 128 段 · 采集中断 17 段');
  assert.equal(subEl.title, subEl.textContent);
  assert.equal(subEl.attributes['aria-label'], subEl.textContent);

  pluginState.lastPipelineState = { pipeline: { pending: 0 } };
  session.pendingSegments = 0;
  PluginClass.prototype.paintStatus.call(pluginState, session);
  assert.equal(subEl.textContent, '');
  assert.equal(subEl.title, '');
  assert.equal(Object.hasOwn(subEl.attributes, 'aria-label'), false);
});
