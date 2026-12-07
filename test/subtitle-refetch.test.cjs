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

test('按 binding 找视图时必须按 allMediaViews 的真实返回形状遍历', () => {
  // 真机踩过：写成 `for (const { view } of allMediaViews())`，
  // 而它返回的是视图对象数组。解构拿不到东西也不抛错，
  // 表现为"补取永远找不到视图"，字幕一直是空的。
  const idx = mainSrc.indexOf('viewOfBinding(binding)');
  assert.ok(idx > 0);
  const body = mainSrc.slice(idx, idx + 700);
  assert.ok(/for \(const view of this\.media\.allMediaViews/.test(body),
    '必须直接遍历视图对象；不要再解构 { view }');
  assert.ok(!/for \(const \{ view \} of this\.media\.allMediaViews/.test(body),
    '不允许解构 { view }');
});

test('needsNoteChoice 不能因配置缺失而抛错，打断启动', () => {
  // 真机踩过：settings.noteBindings 缺失时 Object.hasOwn(undefined) 抛
  // TypeError，整个 start() 变成"启动失败"，用户点开始跟随毫无反应。
  const idx = mainSrc.indexOf('needsNoteChoice(view, meta)');
  const body = mainSrc.slice(idx, idx + 1400);
  assert.ok(/settings\?\.noteBindings \|\| \{\}/.test(body), '必须给 bindings 默认值');
  assert.ok(/catch \(_\)/.test(body), '预判失败要吞掉并返回 false，不能让启动失败');
});
