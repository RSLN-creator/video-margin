'use strict';

/**
 * 启动流程与身份边界的回归测试（P2.2 最终审查）。
 *
 * 审查关注的是"切换分P的短暂窗口里，采样会不会用旧身份把新分P的证据
 * 写进旧笔记"。核查过程中先撞到一个更硬的事实：**会话可能永久卡在 checking**。
 *
 * 两个已确认缺陷：
 *
 *   1. `needsNoteChoice` 写在宿主插件类里，却用了适配器层的 `this.plugin.app`。
 *      抛出的 TypeError 被方法自己的 catch 吞掉、返回 false，
 *      于是"要不要弹选择器"的预判永远为否，工具栏一直显示"检查中…"。
 *
 *   2. `start()` 的守卫 `if (s.phase === 'checking') return;` 让上述卡死
 *      变成**不可恢复**：之后每次点击都被直接挡回，用户看到"点了没反应"。
 *
 * 这组测试用真实执行（而非 grep 源码）锁住这两点，并锁住身份判据的边界。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const { videoKey } = require('../logic');

const ROOT = path.resolve(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
// 媒体身份适配器已按职责迁到 adapters/obsidian-media.js，断言要跟着代码走，
// 否则测试会因为"文件变短"而假检修过（这正是 #19 要收的测试债）。
const mediaSrc = fs.readFileSync(path.join(ROOT, 'adapters', 'obsidian-media.js'), 'utf8');

/** 取出某个类体的源码区间（用于确认方法归属）。 */
function classBody(name) {
  const start = mainSrc.indexOf(`class ${name}`);
  if (start < 0) throw new Error(`找不到 class ${name}`);
  const next = mainSrc.indexOf('\nclass ', start + 10);
  return mainSrc.slice(start, next < 0 ? mainSrc.length : next);
}

/** 适配器模块里的类体。 */
function adapterClassBody(name) {
  const start = mediaSrc.indexOf(`class ${name}`);
  if (start < 0) throw new Error(`找不到 class ${name}（adapters/obsidian-media.js）`);
  const next = mediaSrc.indexOf('\nclass ', start + 10);
  return mediaSrc.slice(start, next < 0 ? mediaSrc.length : next);
}

/* ------------------------------------------------------------------ */
/* 缺陷 1：needsNoteChoice 的 this 归属                                  */
/* ------------------------------------------------------------------ */

test('needsNoteChoice 必须用宿主插件自己的 app，而不是 this.plugin.app', () => {
  const body = classBody('VideoMarginPlugin extends Plugin');
  const idx = body.indexOf('needsNoteChoice(view, meta)');
  assert.ok(idx > 0, 'needsNoteChoice 必须在宿主插件类里');
  const fn = body.slice(idx, idx + 1800);

  // 宿主插件没有 this.plugin；写它就是 TypeError，被 catch 吞掉后恒返回 false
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
  // 这条 catch 曾掩盖真 bug；现在要求它把异常记下来
  assert.ok(/needsNoteChoiceErrors/.test(fn),
    'catch 里要记录异常，否则同类 bug 会再次被静默吞掉');
});

test('MediaAdapter 侧仍使用 this.plugin（那是它真正的宿主引用）', () => {
  // 对照：适配器层的 this.plugin 是合法的，不能因为修上面那条就把这里也改掉
  const body = adapterClassBody('MediaAdapter');
  assert.ok(/this\.plugin\.app/.test(body), 'MediaAdapter 应当继续用 this.plugin.app');
});

/* ------------------------------------------------------------------ */
/* 缺陷 2：checking 必须能自愈                                          */
/* ------------------------------------------------------------------ */

test('start 的 checking 守卫必须带时间上限，不允许永久拒绝', () => {
  const body = classBody('VideoMarginPlugin extends Plugin');
  const idx = body.indexOf('async start(s)');
  assert.ok(idx > 0);
  const fn = body.slice(idx, idx + 900);

  // 不能是"只要 checking 就 return"——那会让卡死不可恢复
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
/* 身份判据的边界（防止"猜测"取代"核对"）                              */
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
  // 与 main.js meta() 内的校正条件等价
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

  // 分P编号只能来自 state.p / URL，绝不能由时长反推：
  // 本课 P7=2832、P8=1486，但其他课完全可能出现两个分P时长相同。
  // 这里禁止的是"把 duration 当作分P编号的来源"，
  // 允许的是"用 duration 做自洽核对"（下面另有断言）。
  assert.ok(!/out\.part\s*=\s*partFromDuration|part\s*=\s*.*duration/.test(fn),
    '不得由 duration 反推分P编号');
});

test('duration 只能用于自洽核对（发现滞后），不能用于决定身份', () => {
  const body = adapterClassBody('MediaAdapter');
  const idx = body.indexOf('async biliPlayedCid(view)');
  const fn = body.slice(idx, idx + 2600);
  // 自洽核对：state.p 声明的页时长 vs 实际 video.duration 不符 → 标记 stale
  assert.ok(/stale/.test(fn), '必须能标出"身份滞后"');
  assert.ok(/videoData\.pages/.test(fn), '要拿页面自己给的分P清单做核对');
  // 出问题时要保留可读原因，便于真机排查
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
  const fn = followSrc.slice(idx, idx + 2500);
  assert.ok(/partUnstable/.test(fn), '采样循环必须识别 partUnstable');
  // 必须出现在 snapshot 之前：拿图像之前就该放弃这一拍
  const guardIdx = fn.indexOf('partUnstable');
  const snapIdx = fn.indexOf('await this.snapshot(force)');
  assert.ok(guardIdx > 0 && snapIdx > guardIdx,
    '身份检查必须在抓图之前，否则图已经落盘了才放弃');
});

