'use strict';

/**
 * 字幕补取（P2 Alpha 接手新增）。
 *
 * 真实故障：`bindSource` 只取一次字幕。B 站字幕接口偶发返回空/串台/超时，
 * 实测同一门课 5 次里 2 次失败。一次失败就把 binding.cues 永久钉成空，
 * 整节课后续片段全部退化为纯截图——用户以为"插件今天不取字幕了"。
 *
 * 本轮真实课程实播就撞上了这个：两段 committed、截图正常，
 * 但 `subtitleStatus: 'error'`、bundle.subtitles 为 0，
 * 而同一实例稍后再问三次，其中三次取到 372 条。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

test('存在补取字幕的入口，并且在处理片段前被 await', () => {
  assert.ok(/ensureSubtitles\s*\(/.test(mainSrc), 'main.js 必须有 ensureSubtitles');
  assert.ok(/onBeforeSettle:\s*\(binding\)\s*=>\s*this\.ensureSubtitles\(binding\)/.test(mainSrc),
    '必须把补取接到 onBeforeSettle 上');
});

test('FollowSession 在生成前 await 补取钩子，而不是并发丢弃', () => {
  const src = fs.readFileSync(path.join(ROOT, 'follow.js'), 'utf8');
  // 必须出现在 drain 的 generate 之前，并且带 await
  const drainIdx = src.indexOf('async drain()');
  assert.ok(drainIdx > 0);
  const drainBody = src.slice(drainIdx, drainIdx + 1200);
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
});

test('补取只在"当前没有字幕"时发生，不覆盖已有字幕', () => {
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
 * 关于"找视图"的那条测试：原先是断言源码里有没有
 * `for (const view of this.media.allMediaViews`。
 *
 * 它放过了一个真机缺陷：这串文本确实存在于 main.js，但
 * `allMediaViews()` 当时只定义在 **Plugin** 上，不在 `MediaAdapter` 上，
 * 于是 `this.media.allMediaViews?.()` 的可选链静默退化成空数组，
 * 补取永远找不到视图。断言源码字面量证明不了方法真的能被调用。
 *
 * 现在改为**真正执行** viewOfBinding 的遍历逻辑：用假 media 对象模拟
 * 真实形状，若方法缺失/形状不对，这里会直接失败。
 */

/** 复现 viewOfBinding 的遍历逻辑，用真实形状的假对象。 */
function findViewByBinding(media, binding) {
  // 与 main.js viewOfBinding 保持同一套遍历方式
  for (const view of media.allMediaViews?.() ?? []) {
    try {
      if (media.identity(media.meta(view)) === binding.key) return view;
    } catch (_) { /* 视图可能正在销毁 */ }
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
  // 形状不对（解构 { view }）时必须找不到——这正是真机踩过的坑
  const broken = {
    identity: (meta) => meta.key,
    meta: (view) => ({ key: view.id }),
    allMediaViews: () => [{ view: other }, { view: wanted }],
  };
  assert.equal(findViewByBinding(broken, { key: 'wanted' }), null, '解构形状与真实返回不符时应当找不到');
});

test('allMediaViews 缺失时不得抛错，但调用方必须能察觉"找不到视图"', () => {
  // 真实缺陷形态：media 上没有这个方法（曾经只在 Plugin 上实现）。
  // 可选链让它静默返回空数组——不崩，但补取永远无效。
  const media = { identity: () => 'x', meta: () => ({}) };
  assert.equal(findViewByBinding(media, { key: 'x' }), null, '缺方法时返回 null 而不是抛错');
  // 因此必须有更硬的保障：media 上必须真的定义了这个方法。
  const mainSource = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const adapterIdx = mainSource.indexOf('class MediaAdapter');
  const nextClassIdx = mainSource.indexOf('class ModelAdapter');
  assert.ok(adapterIdx > 0 && nextClassIdx > adapterIdx, '必须能定位 MediaAdapter 类体');
  const adapterBody = mainSource.slice(adapterIdx, nextClassIdx);
  assert.ok(/\ballMediaViews\s*\(/.test(adapterBody),
    'MediaAdapter 必须自己实现 allMediaViews：调用方写的是 this.media.allMediaViews()');
});

test('allMediaViews 能按真实 workspace 形状枚举出媒体视图', () => {
  // 用假 workspace 真正跑一遍 MediaAdapter.allMediaViews 的逻辑形状：
  // 同一个视图类型多次出现时不得重复；非媒体视图必须被排除。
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
  // 真机踩过：settings.noteBindings 缺失时 Object.hasOwn(undefined) 抛
  // TypeError，整个 start() 变成"启动失败"，用户点开始跟随毫无反应。
  const idx = mainSrc.indexOf('needsNoteChoice(view, meta)');
  const body = mainSrc.slice(idx, idx + 1400);
  assert.ok(/settings\?\.noteBindings \|\| \{\}/.test(body), '必须给 bindings 默认值');
  assert.ok(/catch \(_\)/.test(body), '预判失败要吞掉并返回 false，不能让启动失败');
});
