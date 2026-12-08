'use strict';

/**
 * 复习调度器的**只读状态显示**（Issue #16 的明确要求）。
 *
 * issue 原文：「在设置/状态中明确当前调度器名称和算法（FSRS / SM-2 / FSRS-6），
 * 以及是否真正启用」「没有启用 FSRS 时，UI 不得显示"FSRS 已启用"」。
 *
 * 真机实测得到的事实：Spaced Repetition 1.15.4 的默认算法是 `SM-2-OSR`，
 * `fsrsDesiredRetention` 字段存在但 algorithm 仍是 SM-2——**FSRS 要用户自己切**。
 * 这正是 issue 警告的那个陷阱：生成卡 ≠ 在用 FSRS。
 *
 * 这一组守三件事：
 *   1. 检测到插件时显示出它**真实的**算法名；
 *   2. 算法是 SM-2 时**明确说不 是 FSRS**，不能含糊；
 *   3. 读不到算法时如实说读不到，**绝不默认填 FSRS**；
 *   4. 没装插件时给的是"怎么开始"，不是假装已可用。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { render, FakeEl } = require('./helpers/settings-sandbox.cjs');

/** 取设置页里所有 description 文本，用关键词定位复习状态那一行。 */
function descriptions(container) {
  return container.findAll((el) => el.hasClass('setting-item-description')).map((el) => el.text);
}

/** 造一个 SR 插件替身，结构照 1.15.4 的真实层级。 */
function srPlugin({ algorithm = null } = {}) {
  return {
    _dataManager: {
      _osrCore: {
        settings: algorithm ? { algorithm, fsrsDesiredRetention: 0.9 } : { fsrsDesiredRetention: 0.9 },
      },
    },
  };
}

/** 把插件替身塞进 app.plugins.plugins。 */
function withPlugins(map) {
  return { plugin: { app: { plugins: { plugins: map } } } };
}

test('算法是 SM-2 时必须明说不 是 FSRS', () => {
  // 这是真机实测到的默认状态：algorithm = 'SM-2-OSR'
  const { container } = render({
    plugin: { app: { plugins: { plugins: { 'obsidian-spaced-repetition': srPlugin({ algorithm: 'SM-2-OSR' }) } } } },
    settings: {},
  });
  const text = descriptions(container).join('\n');
  assert.match(text, /SM-2-OSR/, '必须显示真实算法名，不能只说"已启用"');
  assert.match(text, /不是\s*FSRS|不是 FSRS/i, 'SM-2 状态下必须明确说这不是 FSRS');
  assert.equal(/FSRS 已启用/.test(text), false, '不得谎称 FSRS 已启用');
});

test('算法是 FSRS 时才可以说按 FSRS 排期', () => {
  const { container } = render({
    plugin: { app: { plugins: { plugins: { 'obsidian-spaced-repetition': srPlugin({ algorithm: 'FSRS' }) } } } },
    settings: {},
  });
  const text = descriptions(container).join('\n');
  assert.match(text, /FSRS/, '必须显示 FSRS');
  assert.match(text, /按 FSRS 排期/, 'FSRS 状态下可以说按它排期');
});

test('读不到算法字段时如实说读不到，不猜也不默认 FSRS', () => {
  // 装了插件、但它的内部结构变了（或版本不同）→ 不能编一个算法名
  const { container } = render({
    plugin: { app: { plugins: { plugins: { 'obsidian-spaced-repetition': srPlugin({ algorithm: null }) } } } },
    settings: {},
  });
  const text = descriptions(container).join('\n');
  assert.match(text, /读不到|未检测到/, '必须如实说读不到');
  assert.equal(/FSRS 已启用|按 FSRS 排期/.test(text), false,
    '读不到算法时绝不能声称按 FSRS 排期');
});

test('没装复习插件时给的是"怎么开始"，不是假装可用', () => {
  const { container } = render({
    plugin: { app: { plugins: { plugins: {} } } },
    settings: {},
  });
  // 只看**复习状态那一行**：设置页其它区块（例如跟随链路）本来就有"已启用"字样，
  // 用整页文本断言会把它们算进来，测出一个假失败。
  const reviewLine = descriptions(container).find((t) => /复习插件|未检测到复习插件/.test(t)) || '';
  assert.match(reviewLine, /未检测到复习插件/, '必须说清没装');
  assert.match(reviewLine, /Spaced Repetition|FSRS for Obsidian/, '要告诉用户装哪个');
  assert.equal(/已启用/.test(reviewLine), false, '没装就不能说已启用');
});

test('设置页不提供"启用调度算法"的开关（调度归外部插件）', () => {
  // Video Margin 只产出卡片。若这里出现算法开关，就会变成两个调度器抢同一份卡。
  const { records } = render({
    plugin: { app: { plugins: { plugins: { 'obsidian-spaced-repetition': srPlugin({ algorithm: 'SM-2-OSR' }) } } } },
    settings: {},
  });
  const algoToggles = records.filter((r) => r.controls.some((c) => c.kind === 'toggle')
    && /FSRS|SM-2|调度|算法/.test(`${r.name} ${r.desc}`));
  assert.deepEqual(algoToggles.map((r) => r.name), [],
    '不得出现"启用 FSRS / 调度算法"这类开关');
});
