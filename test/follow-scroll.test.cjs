'use strict';

/**
 * Automatic scrolling during follow mode: **scroll without stealing focus**.
 *
 * This is a hard constraint, not a UX preference. During follow mode, users may seek or switch parts in the video,
 * or read in another pane. Calling `setActiveLeaf` or `focus()` would take the cursor away from them,
 * and interrupting typing is worse than not scrolling automatically.
 *
 * Protect four invariants:
 *   1. If the editor's leaf is not active, do nothing; the user is not viewing it, so scrolling would be pointless.
 *   2. If the user has scrolled upward and the viewport is not at the bottom, do not scroll; they are reading older content.
 *   3. When the conditions are met, call only `editor.scrollIntoView`; **never call** `setActiveLeaf` or `focus`.
 *   4. If cancelled, unloading, or scrolling throws, do not affect persistence or interrupt the user.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');

const FILE = { path: 'Video Notes/课程.md', basename: '课程', extension: 'md' };

/** Create a plugin instance with a controllable editor. */
function makePlugin({ active = true, cursorLine = 100, lineCount = 101, throwOnScroll = false, scrollTop = null } = {}) {
  const { PluginClass } = loadSettingTab();
  const plugin = Object.create(PluginClass.prototype);
  const calls = { scrollIntoView: 0, setActiveLeaf: 0, focus: 0, centerArg: null };
  const editor = {
    lineCount: () => lineCount,
    getCursor: () => ({ line: cursorLine, ch: 0 }),
    // Real Editor API: `getDoc().height` returns the full document height, and `getScrollInfo()` returns the viewport position.
    getDoc: () => ({ height: 5000 }),
    getScrollInfo: () => (scrollTop === null ? undefined : { top: scrollTop, height: 800 }),
    scrollIntoView: (_range, center) => {
      calls.scrollIntoView += 1;
      calls.centerArg = center;
      if (throwOnScroll) throw new Error('模拟滚动失败');
    },
  };
  const leaf = { view: { file: FILE, editor } };
  const otherLeaf = { view: { file: { path: '别的.md' }, editor: null } };
  plugin.app = {
    workspace: {
      getLeavesOfType: (type) => (type === 'markdown' ? [otherLeaf, leaf] : []),
      get activeLeaf() { return active ? leaf : otherLeaf; },
      setActiveLeaf: () => { calls.setActiveLeaf += 1; },
    },
  };
  plugin.unloading = false;
  plugin.settings = { followScroll: true };
  return { plugin, calls, leaf, otherLeaf };
}

test('编辑器是活动叶子且光标在末尾 → 滚到末尾', () => {
  const { plugin, calls } = makePlugin({ active: true, cursorLine: 100, lineCount: 101 });
  plugin.revealLatestSegment(FILE, null);
  assert.equal(calls.scrollIntoView, 1, '满足条件时必须真的滚');
});

test('编辑器不是活动叶子 → 完全不动，也不激活它', () => {
  const { plugin, calls } = makePlugin({ active: false });
  plugin.revealLatestSegment(FILE, null);
  assert.equal(calls.scrollIntoView, 0, '用户没在这个分栏工作，不该滚');
  assert.equal(calls.setActiveLeaf, 0, '绝不能为了滚动而切换活动叶子——那会抢走焦点');
});

test('用户往上翻了（视口在顶部）→ 不滚', () => {
  const { plugin, calls } = makePlugin({ active: true, cursorLine: 10, lineCount: 200, scrollTop: 0 });
  plugin.revealLatestSegment(FILE, null);
  assert.equal(calls.scrollIntoView, 0, '光标离末尾 190 行且视口在顶部，用户正在读旧内容');
});

/**
 * Cursor position is not scroll position. Protect both failure directions:
 *   - Appending content does not move the cursor. When users scroll to the top to read older content, the cursor remains at the end;
 *     checking only the cursor would pull them back to the bottom.
 *   - If the note has never been focused, the cursor remains on line 0 and the growing body would never scroll (a silent failure).
 */
test('视口在顶部但光标在末尾 → 不滚（不能被拽回底部）', () => {
  const { plugin, calls } = makePlugin({ active: true, cursorLine: 499, lineCount: 500, scrollTop: 0 });
  plugin.revealLatestSegment(FILE, null);
  assert.equal(calls.scrollIntoView, 0, '用户滚到顶部在看旧内容，光标在末尾也不该滚');
});

test('光标在第 0 行但视口已在底部 → 仍要滚（否则自动滚动静默失效）', () => {
  const { plugin, calls } = makePlugin({ active: true, cursorLine: 0, lineCount: 200, scrollTop: 4200 });
  plugin.revealLatestSegment(FILE, null);
  assert.equal(calls.scrollIntoView, 1, '从没点过这篇笔记时也要能跟着滚');
});

test('视口在底部且光标在末尾 → 滚，且不把末行居中', () => {
  const { plugin, calls } = makePlugin({ active: true, cursorLine: 199, lineCount: 200, scrollTop: 4200 });
  plugin.revealLatestSegment(FILE, null);
  assert.equal(calls.scrollIntoView, 1);
  assert.equal(calls.centerArg, false, 'center=true 会在末尾留半屏空白');
});

test('滚动失败不抛出——不能影响已完成的写入', () => {
  const { plugin } = makePlugin({ active: true, throwOnScroll: true });
  assert.doesNotThrow(() => plugin.revealLatestSegment(FILE, null));
});

test('已取消或正在卸载时不滚动', () => {
  const aborted = makePlugin({ active: true });
  aborted.plugin.revealLatestSegment(FILE, { aborted: true });
  assert.equal(aborted.calls.scrollIntoView, 0, '取消后不该再触发副作用');

  const unloading = makePlugin({ active: true });
  unloading.plugin.unloading = true;
  unloading.plugin.revealLatestSegment(FILE, null);
  assert.equal(unloading.calls.scrollIntoView, 0, '卸载过程中操作视图是危险的');
});

test('阅读模式（无 editor）安全跳过，不做半成品', () => {
  const { plugin } = makePlugin({ active: true });
  plugin.app.workspace.getLeavesOfType = () => [{ view: { file: FILE, editor: null } }];
  assert.doesNotThrow(() => plugin.revealLatestSegment(FILE, null));
});

test('源码里不得出现为了滚动而抢焦点的写法', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = src.indexOf('revealLatestSegment(file, signal) {');
  assert.ok(start > 0, '必须存在 revealLatestSegment');
  // Extract the method body by matching braces so subsequent methods are not included.
  const open = src.indexOf('{', start);
  let depth = 0;
  let end = open;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  const body = src.slice(start, end);
  assert.ok(body.includes('scrollIntoView'), '方法体提取失败（没找到滚动调用）');
  assert.doesNotMatch(body, /setActiveLeaf|\.focus\(\)/, '滚动实现里绝不允许切换活动叶子或主动聚焦');
});

test('跟随收尾会把新段落滚进视野，且开关关闭时不做', async () => {
  const { PluginClass } = loadSettingTab();
  const make = (followScroll) => {
    const plugin = Object.create(PluginClass.prototype);
    const scrolled = [];
    plugin.unloading = false;
    plugin.settings = { followScroll, linkDailyNotes: false, ttsEnabled: false };
    plugin.pipeline2 = {
      jobStore: { get: async () => ({ targetPath: FILE.path }) },
    };
    plugin.app = {
      vault: { getAbstractFileByPath: () => FILE },
    };
    plugin.revealLatestSegment = (file) => { scrolled.push(file.path); };
    return { plugin, scrolled };
  };

  const on = make(true);
  on.plugin.afterSegmentCommitted('job-1', null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(on.scrolled, [FILE.path], '开关默认开时必须滚');

  const off = make(false);
  off.plugin.afterSegmentCommitted('job-1', null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(off.scrolled, [], '用户关掉开关后不得滚动');
});
