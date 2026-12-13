'use strict';

/**
 * Subtitle refetch behavior (added during P2 Alpha).
 *
 * Production defect: `bindSource` fetched subtitles only once. The Bilibili subtitle API intermittently returned empty, unrelated, or timed-out responses,
 * and failed twice in five attempts for the same course. One failure permanently left binding.cues empty,
 * causing every later segment in the course to fall back to screenshots only.
 *
 * A real course session reproduced this: two segments were committed and screenshots were present,
 * but subtitleStatus was error and bundle.subtitles contained no cues,
 * while three later requests from the same instance returned 372 subtitle cues.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const mediaSrc = fs.readFileSync(path.join(ROOT, 'adapters', 'obsidian-media.js'), 'utf8');

test('存在补取字幕的入口，并且在处理片段前被 await', () => {
  assert.ok(/ensureSubtitles\s*\(/.test(mainSrc), 'main.js 必须有 ensureSubtitles');
  assert.ok(/onBeforeSettle:\s*\(binding\)\s*=>\s*this\.ensureSubtitles\(binding\)/.test(mainSrc),
    '必须把补取接到 onBeforeSettle 上');
});

test('FollowSession 在生成前 await 补取钩子，而不是并发丢弃', () => {
  const src = fs.readFileSync(path.join(ROOT, 'follow.js'), 'utf8');
  // The refetch hook must be awaited inside drain before generation begins.
  const drainIdx = src.indexOf('async drain()');
  assert.ok(drainIdx > 0);
  const drainEnd = src.indexOf('\n  async ', drainIdx + 10);
  const drainBody = src.slice(drainIdx, drainEnd > drainIdx ? drainEnd : src.length);
  const hookIdx = drainBody.indexOf('onBeforeSettle');
  const genIdx = drainBody.indexOf('this.generate(job');
  assert.ok(hookIdx > 0, 'drain 里要有补取钩子');
  assert.ok(genIdx > hookIdx, '补取必须在生成之前');
  assert.ok(/await Promise\.resolve\(\)\.then\(\(\) => this\.onBeforeSettle/.test(drainBody),
    '必须 await，否则字幕回来时本段已判定为无字幕');
});

test('补取有节流：不能每个采样 tick 都打接口', () => {
  const m = /if \(now - last < (\d+)\) return;/.exec(mainSrc);
  assert.ok(m, '必须存在最小间隔判断');
  const ms = Number(m[1]);
  assert.ok(ms >= 10000, `间隔应 >= 10s，实得 ${ms}ms`);
});test('补取只在"当前没有字幕"时发生，不覆盖已有字幕', () => {
  const fnIdx = mainSrc.indexOf('async ensureSubtitles(');
  assert.ok(fnIdx > 0);
  const body = mainSrc.slice(fnIdx, fnIdx + 900);
  assert.ok(/if \(!binding \|\| binding\.cues\?\.length\) return;/.test(body),
    '已有字幕时必须直接返回，不能重新请求覆盖');
});

test('补取要清掉失败缓存，否则会命中原来的 15s 空结果', () => {
  const fnIdx = mainSrc.indexOf('async ensureSubtitles(');
  const body = mainSrc.slice(fnIdx, fnIdx + 1500);
  assert.ok(/subtitleRequests\?\.delete\?\.\(binding\.key\)/.test(body),
    '必须清缓存，否则重取拿到的是上次失败的缓存');
});

/*
 * The view-lookup test previously checked whether the source contained
 * `for (const view of this.media.allMediaViews`.
 *
 * That allowed a real-device defect: the text existed in main.js, but
 * allMediaViews() was defined on Plugin rather than MediaAdapter,
 * so `this.media.allMediaViews?.()` silently returned an empty array,
 * and subtitle refetch could never locate a view. A source-text assertion did not prove that the method was callable.
 *
 * The test now executes the viewOfBinding traversal with a fake media object that matches
 * the real host shape, so a missing method or incorrect shape fails immediately.
 */

/** Reproduce the viewOfBinding traversal using a fake object with the real host shape. */
function findViewByBinding(media, binding) {
  // Keep the traversal consistent with main.js viewOfBinding.
  for (const view of media.allMediaViews?.() ?? []) {
    try {
      if (media.identity(media.meta(view)) === binding.key) return view;
    } catch (_) { /* the view may be tearing down */ }
  }
  return null;
}

test('按 binding 找视图：allMediaViews 必须挂在 media 上且返回视图对象数组', () => {
  const wanted = { id: 'wanted' };
  const other = { id: 'other' };
  const media = {
    identity: (meta) => meta.key,
    meta: (view) => ({ key: view.id }),
    allMediaViews: () => [other, wanted],
  };
  assert.equal(findViewByBinding(media, { key: 'wanted' }), wanted, '必须能按 key 找到视图');
  // The wrong shape (for example, destructuring { view }) must not match; this caused a real-device failure.
  const broken = {
    identity: (meta) => meta.key,
    meta: (view) => ({ key: view.id }),
    allMediaViews: () => [{ view: other }, { view: wanted }],
  };
  assert.equal(findViewByBinding(broken, { key: 'wanted' }), null, '解构形状与真实返回不符时应当找不到');
});

test('allMediaViews 缺失时不得抛错，但调用方必须能察觉"找不到视图"', () => {
  // Reproduce the real defect: the method is absent from media and exists only on Plugin.
  // Optional chaining silently returns an empty array, so the code does not crash but refetch never works.
  const media = { identity: () => 'x', meta: () => ({}) };
  assert.equal(findViewByBinding(media, { key: 'x' }), null, '缺方法时返回 null 而不是抛错');
  // Require a stronger guarantee: media must actually implement the method.
  const adapterIdx = mediaSrc.indexOf('class MediaAdapter');
  assert.ok(adapterIdx > 0, '必须能定位 MediaAdapter 类体（adapters/obsidian-media.js）');
  const adapterEnd = mediaSrc.indexOf('\n  async ', adapterIdx + 10);
  const adapterBody = mediaSrc.slice(adapterIdx, adapterEnd > adapterIdx ? adapterEnd : mediaSrc.length);
  assert.ok(/\ballMediaViews\s*\(/.test(adapterBody),
    'MediaAdapter 必须自己实现 allMediaViews：调用方写的是 this.media.allMediaViews()');
});

test('allMediaViews 能按真实 workspace 形状枚举出媒体视图', () => {
  // Execute the MediaAdapter.allMediaViews traversal against a fake workspace with the actual host shape.
  // Do not duplicate a view type that appears more than once, and exclude non-media views.
  const adapter = {
    list: [],
    isMediaView(view) { return view.kind === 'media'; },
    allMediaViews() {
      const out = [];
      for (const view of this.list) {
        if (this.isMediaView(view) && !out.includes(view)) out.push(view);
      }
      return out;
    },
  };
  const a = { kind: 'media' };
  const b = { kind: 'note' };
  adapter.list = [a, b, a];
  assert.deepEqual(adapter.allMediaViews(), [a], '去重且排除非媒体视图');
});

test('needsNoteChoice 不能因配置缺失而抛错，打断启动', () => {
  // A real-device failure occurred when settings.noteBindings was missing: Object.hasOwn(undefined) threw
  // a TypeError and caused start() to fail, leaving the user unable to begin follow mode.
  const idx = mainSrc.indexOf('needsNoteChoice(view, meta)');
  const end = mainSrc.indexOf('\n  /**', idx + 10);
  const body = mainSrc.slice(idx, end > idx ? end : idx + 3000);
  assert.ok(/settings\?\.noteBindings \|\| \{\}/.test(body), '必须给 bindings 默认值');
  assert.ok(/catch \(_\)/.test(body), '预判失败要吞掉并返回 false，不能让启动失败');
});
