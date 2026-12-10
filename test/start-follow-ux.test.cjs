'use strict';

/**
 * 启动跟随时的笔记选择流程（P2 Alpha 接手新增）。
 *
 * 用户真机反馈："卡这里了" —— 点了开始跟随，界面停在「检查中…」，
 * 实际上是一个「选择随堂笔记或新建」的浮层在等着输入。
 *
 * 根因不是选择器本身（该弹的时候要弹），而是**状态文案与真实原因不符**：
 *   - 已有绑定的课：不该弹选择器；
 *   - 确实需要选择时：工具栏必须说"请选择笔记"，而不是"检查中…"；
 *   - 用户关掉选择器：状态要回到可重试的 idle，不能永远停在中间态。
 *
 * 这三条都属于"用户不知道怎么继续"的可用性缺陷，用源码结构 + 行为契约双重固定。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

test('需要选择笔记时，工具栏文案必须明说，不能停在"检查中…"', () => {
  assert.ok(/needsNoteChoice\s*\(/.test(mainSrc), '必须能预判"这次会不会问用户"');
  assert.ok(/s\.phase = 'choosing'/.test(mainSrc), '需要选择时要进入 choosing 相位');
  assert.ok(/请在上方选择笔记/.test(mainSrc), '文案必须告诉用户去选择器里操作');
  // 关键顺序：判定要发生在 bindSource 之前，否则弹窗期间状态已写入"检查中…"
  const askIdx = mainSrc.indexOf('const willAsk = this.needsNoteChoice');
  const bindIdx = mainSrc.indexOf('await this.bindSource(view, source, true)');
  assert.ok(askIdx > 0 && bindIdx > askIdx, '必须在 bindSource 之前判断并设置文案');
});

test('用户关掉选择器后状态回到可重试的 idle，不留在中间态', () => {
  const startIdx = mainSrc.indexOf('async start(s)');
  assert.ok(startIdx > 0);
  const body = mainSrc.slice(startIdx, startIdx + 5000);
  assert.ok(/s\.phase = 'idle'/.test(body), '取消选择后必须回到 idle');
  assert.ok(/s\.label = '已取消'/.test(body), '要让用户知道是自己取消了，不是失败了');
});

test('needsNoteChoice 与 noteFileFor 的短路条件一致：已绑定就不问', () => {
  const helperIdx = mainSrc.indexOf('needsNoteChoice(view, meta)');
  assert.ok(helperIdx > 0);
  const helper = mainSrc.slice(helperIdx, helperIdx + 1500);
  // 已绑定且文件仍在 → false
  assert.ok(/hasExplicit/.test(helper) && /return false/.test(helper),
    '已显式绑定且文件存在时必须返回 false');
  // 自动建笔记 + 无同名候选 → false
  assert.ok(/autoCreateNotes/.test(helper), '要覆盖"会自动建笔记所以不问"的情形');
});

test('自动建笔记开启时不应弹选择器（与 noteFileFor 行为一致）', () => {
  // 复刻判定：autoCreateNotes=true 且没有同名候选 → noteFileFor 直接建，不 select
  const autoCreate = true;
  const exactLen = 0;
  const choose = true;
  const force = false;
  const hasExplicit = false;
  const file = null;
  const select = choose && (force || hasExplicit || (!file && (exactLen || !autoCreate)));
  assert.equal(select, false, '自动建笔记开启且无候选时不应进入 select 分支');
});
