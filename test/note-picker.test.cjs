'use strict';

/**
 * 笔记选择器必须能实例化。
 *
 * 真实故障（用户真机）：删掉已绑定的随堂笔记后重新跟随，弹
 * 「启动失败：FuzzySuggestModal is not defined」，而且**无法新开笔记**。
 *
 * 根因：`pickNote()` 里直接 `class NotePicker extends FuzzySuggestModal`，
 * 但文件从未 import 它——靠宿主把类挂到全局。平时不报错，因为只有
 * "走到选择笔记"那条路才会实例化；一旦那条路被触发就整条启动流程死掉。
 *
 * 这类"没 import、靠全局"的缺陷不能靠代码评审发现，必须用真跑守住。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { MediaAdapter } = require('../adapters/obsidian-media');

/** 造一个够用的 plugin 桩：pickNote 只用到 app。 */
function makeAdapter() {
  const adapter = new MediaAdapter({ app: {} });
  adapter.plugin = { app: {} };
  return adapter;
}

test('pickNote 在纯 Node 环境也能实例化并回调（不再依赖全局类）', async () => {
  const adapter = makeAdapter();
  // 兜底桩不会自动 resolve，这里用 timer 手动走 onClose 路径取消
  const pending = adapter.pickNote([]);
  // 给一个短超时：桩的 open() 是空实现，说明"能实例化"就够了；
  // 真实环境由用户关闭弹窗触发 resolve。
  const result = await Promise.race([
    pending,
    new Promise((r) => setTimeout(() => r('still-pending'), 50)),
  ]);
  assert.equal(result, 'still-pending', '实例化不应抛错；未关闭时保持等待是正确行为');
});

test('源码里不得再出现未声明的 FuzzySuggestModal 直接引用', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'obsidian-media.js'), 'utf8');
  // 允许出现在注释与 suggestModalBase 内部（它是从 require('obsidian') 取的）
  const body = src
    .split('\n')
    .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
    .join('\n');
  const extendsDirect = /class\s+\w+\s+extends\s+FuzzySuggestModal/.test(body);
  assert.equal(extendsDirect, false,
    '不能再直接 extends 一个未 import 的全局类——那会在真机触发「启动失败」');
  assert.match(body, /require\('obsidian'\)/, '必须显式从 obsidian 取基类');
});

test('取不到 FuzzySuggestModal 时退回 Modal，而不是让启动失败', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'obsidian-media.js'), 'utf8');
  assert.match(src, /obsidian\.FuzzySuggestModal/, '优先用 FuzzySuggestModal');
  assert.match(src, /obsidian\.Modal/, '拿不到时退回 Modal，保证选择器还能打开');
});
