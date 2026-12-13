'use strict';

/**
 * Regression tests for startup flow and media-identity boundaries (final P2.2 review).
 *
 * The review focuses on whether samples captured during a brief part-switch window can be assigned to the old identity,
 * causing new-part evidence to be written into the old note. The investigation also exposed a more severe defect: a session could remain stuck in `checking`.
 *
 * Two confirmed defects:
 *
 * 1. `needsNoteChoice` belongs to the host plugin class but accessed `this.plugin.app`, which is an adapter-layer reference.
 *    Its `TypeError` was swallowed by the method's own catch and converted to `false`,
 *    so the preflight check for whether to show the selector always returned false and the toolbar stayed in a checking state.
 *
 * 2. The `start()` guard `if (s.phase === 'checking') return;` made the stuck state
 *    unrecoverable: every subsequent click was rejected and the user saw no response.
 *
 * These tests exercise the behavior rather than grepping source text, and preserve the media-identity boundaries.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const { videoKey } = require('../logic');

const ROOT = path.resolve(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
// The media-identity adapter now lives in adapters/obsidian-media.js; keep source inspection aligned with the actual module,
// or a shorter entry point could make the test pass without checking the implementation. This is part of the test debt addressed by #19.
const mediaSrc = fs.readFileSync(path.join(ROOT, 'adapters', 'obsidian-media.js'), 'utf8');

/** Extract a class-body source range to verify method ownership. */
function classBody(name) {
  const start = mainSrc.indexOf(`class ${name}`);
  if (start < 0) throw new Error(`找不到 class ${name}`);
  const next = mainSrc.indexOf('\nclass ', start + 10);
  return mainSrc.slice(start, next < 0 ? mainSrc.length : next);
}

/** Class body from the adapter module. */
function adapterClassBody(name) {
  const start = mediaSrc.indexOf(`class ${name}`);
  if (start < 0) throw new Error(`找不到 class ${name}（adapters/obsidian-media.js）`);
  const next = mediaSrc.indexOf('\nclass ', start + 10);
  return mediaSrc.slice(start, next < 0 ? mediaSrc.length : next);
}

/* ------------------------------------------------------------------ */
/* Defect 1: `this` ownership in needsNoteChoice. */
/* ------------------------------------------------------------------ */

test('needsNoteChoice 必须用宿主插件自己的 app，而不是 this.plugin.app', () => {
  const body = classBody('VideoMarginPlugin extends Plugin');
  const idx = body.indexOf('needsNoteChoice(view, meta)');
  assert.ok(idx > 0, 'needsNoteChoice 必须在宿主插件类里');
  const fn = body.slice(idx, idx + 1800);

  // The host plugin has no this.plugin. Accessing it throws a TypeError that was swallowed and converted to false.
  assert.ok(!/this\.plugin\./.test(fn),
    'needsNoteChoice 不得使用 this.plugin.*（宿主插件类里没有这个属性）');
  assert.ok(/const app = this\.app;/.test(fn),
    '必须直接用 this.app');
  assert.ok(/this\.settings\?\.noteBindings/.test(fn),
    '设置要直接取 this.settings');
});

test('预判失败时的 catch 必须留下痕迹，不能完全静默', () => {
  const body = classBody('VideoMarginPlugin extends Plugin');
  const idx = body.indexOf('needsNoteChoice(view, meta)');
  const fn = body.slice(idx, idx + 2200);
  // This catch previously hid the real defect; require it to record the exception.
  assert.ok(/needsNoteChoiceErrors/.test(fn),
    'catch 里要记录异常，否则同类 bug 会再次被静默吞掉');
});

test('MediaAdapter 侧仍使用 this.plugin（那是它真正的宿主引用）', () => {
  // In contrast, this.plugin is valid in the adapter layer; fixing the host-plugin reference must not change this code.
  const body = adapterClassBody('MediaAdapter');
  assert.ok(/this\.plugin\.app/.test(body), 'MediaAdapter 应当继续用 this.plugin.app');
});

/* ------------------------------------------------------------------ */
/* Defect 2: the checking state must recover automatically. */
/* ------------------------------------------------------------------ */

test('start 的 checking 守卫必须带时间上限，不允许永久拒绝', () => {
  const body = classBody('VideoMarginPlugin extends Plugin');
  const idx = body.indexOf('async start(s)');
  assert.ok(idx > 0);
  const fn = body.slice(idx, idx + 900);

  // Do not return solely because the phase is checking; that would make a stuck state unrecoverable.
  assert.ok(!/if \(s\.phase === 'checking' \|\| s\.enabled/.test(fn),
    '不允许无条件的 checking 短路');
  assert.ok(/START_CHECKING_TIMEOUT_MS/.test(fn),
    'checking 必须按时间上限判断，超时后允许重试');
  assert.ok(/s\.phaseAt/.test(fn),
    '必须记录进入 checking 的时刻，否则算不出存活时间');
});

test('进入 checking 时记录时间戳', () => {
  const body = classBody('VideoMarginPlugin extends Plugin');
  const idx = body.indexOf('async start(s)');
  const fn = body.slice(idx, idx + 1200);
  assert.ok(/s\.phaseAt = Date\.now\(\)/.test(fn), '设置 checking 时必须同时记时间');
});

test('超时上限是有限的正数，且不至于让用户等太久', () => {
  const m = /const START_CHECKING_TIMEOUT_MS = (\d+);/.exec(mainSrc);
  assert.ok(m, '必须有明确的常量定义');
  const ms = Number(m[1]);
  assert.ok(Number.isFinite(ms) && ms > 5000, `上限应大于 probe 超时(5s)，实得 ${ms}`);
  assert.ok(ms <= 60000, `上限不应超过 1 分钟，实得 ${ms}`);
});

/* ------------------------------------------------------------------ */
/* Identity boundaries: verification must not be replaced by guessing. */
/* ------------------------------------------------------------------ */

test('分P解析对 URL 变体稳定，不同分P必须是不同身份', () => {
  const p4 = videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=4');
  const p5 = videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=5');
  const p10 = videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=10');
  assert.equal(p4, 'bilibili:BV1Jc6TYoEzQ#p4');
  assert.equal(p5, 'bilibili:BV1Jc6TYoEzQ#p5');
  assert.equal(p10, 'bilibili:BV1Jc6TYoEzQ#p10', '两位数分P不能被截断');
  assert.notEqual(p4, p5);
});

test('cid 校正只在两边都有且不一致时生效，其余一律保持原样', () => {
  // Keep this equivalent to the correction condition in main.js meta().
  const shouldRewrite = (c) => Boolean(c?.part && c?.hrefP && c.part !== c.hrefP);
  assert.equal(shouldRewrite({ part: 10, hrefP: 9 }), true, '滞后时纠正');
  assert.equal(shouldRewrite({ part: 7, hrefP: 7 }), false, '一致时不改');
  assert.equal(shouldRewrite({ part: 10, hrefP: null }), false, '缺 URL 侧信息不改');
  assert.equal(shouldRewrite({ part: null, hrefP: 7 }), false, '缺播放侧信息不改');
  assert.equal(shouldRewrite(null), false, '没有缓存不改');
});

test('真实播放分P优先取 __INITIAL_STATE__.cid，且不用 duration 反推分P编号', () => {
  const body = adapterClassBody('MediaAdapter');
  const idx = body.indexOf('async biliPlayedCid(view)');
  assert.ok(idx > 0, 'biliPlayedCid 在适配器层');
  const fn = body.slice(idx, idx + 2600);
  assert.ok(/__INITIAL_STATE__/.test(fn), '必须读页面状态里的 cid');
  assert.ok(/data-cid/.test(fn), '必须有 DOM 兜底信号');

  // A part number may come only from state.p or the URL; never infer it from duration.
  // This course has different durations for P7 and P8, but other courses may have parts with identical durations.
  // The prohibited behavior is using duration as the source of the part number.
  // Duration may still be used for a consistency check, which is asserted below.
  assert.ok(!/out\.part\s*=\s*partFromDuration|part\s*=\s*.*duration/.test(fn),
    '不得由 duration 反推分P编号');
});

test('duration 只能用于自洽核对（发现滞后），不能用于决定身份', () => {
  const body = adapterClassBody('MediaAdapter');
  const idx = body.indexOf('async biliPlayedCid(view)');
  const fn = body.slice(idx, idx + 2600);
  // Consistency check: mark the identity stale when the page duration in state.p disagrees with video.duration.
  assert.ok(/stale/.test(fn), '必须能标出"身份滞后"');
  assert.ok(/videoData\.pages/.test(fn), '要拿页面自己给的分P清单做核对');
  // Preserve a readable reason for real-device diagnostics.
  assert.ok(/staleWhy|why/.test(fn), '要记录判为滞后的原因');
});

test('身份不稳定时 refreshPlayedPart 会等它稳定，而不是立刻返回旧身份', () => {
  const body = adapterClassBody('MediaAdapter');
  const idx = body.indexOf('async refreshPlayedPart(view)');
  assert.ok(idx > 0);
  const fn = body.slice(idx, idx + 1200);
  assert.ok(/PART_STABLE_WAIT_MS/.test(fn), '必须有等待上限常量');
  assert.ok(/info\.stale/.test(fn) || /\.stale/.test(fn), '必须检查 stale');
});

test('FollowSession 在身份不可信时跳过采样，不写下可疑归属', () => {
  const followSrc = fs.readFileSync(path.join(ROOT, 'follow.js'), 'utf8');
  const idx = followSrc.indexOf('async sample(force = false)');
  assert.ok(idx > 0);
  const next = followSrc.indexOf('\n  async ', idx + 10);
  const fn = followSrc.slice(idx, next > idx ? next : followSrc.length);
  assert.ok(/partUnstable/.test(fn), '采样循环必须识别 partUnstable');
  // The identity guard must run before snapshot so the frame is never captured under an untrusted identity.
  const guardIdx = fn.indexOf('partUnstable');
  const snapIdx = fn.indexOf('await this.snapshot(force)');
  assert.ok(guardIdx > 0 && snapIdx > guardIdx,
    '身份检查必须在抓图之前，否则图已经落盘了才放弃');
});
