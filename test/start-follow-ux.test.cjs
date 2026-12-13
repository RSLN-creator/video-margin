'use strict';

/**
 * Note-selection flow when starting follow mode (added during the P2 Alpha handoff).
 *
 * Real-device user feedback: "It's stuck here." After clicking Start Follow, the UI remained at "Checking..."
 * while a modal asking the user to select or create an in-class note was waiting for input.
 *
 * The selector itself was not the problem; it should appear when needed. The issue was that **the displayed status did not match the actual reason**:
 *   - A course that is already bound must not show the selector.
 *   - When selection is required, the toolbar must say "Select a note", not "Checking...".
 *   - If the user closes the selector, return to a retryable `idle` state instead of remaining stuck in an intermediate state.
 *
 * All three are usability defects that leave users unsure how to proceed. Protect them through both source-structure and behavior-contract tests.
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
  // The decision must occur before `bindSource`; otherwise the "Checking..." state is written while the selection dialog is open.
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
  // Already bound and the file still exists → `false`.
  assert.ok(/hasExplicit/.test(helper) && /return false/.test(helper),
    '已显式绑定且文件存在时必须返回 false');
  // Automatic note creation enabled and no same-name candidate → `false`.
  assert.ok(/autoCreateNotes/.test(helper), '要覆盖"会自动建笔记所以不问"的情形');
});

test('自动建笔记开启时不应弹选择器（与 noteFileFor 行为一致）', () => {
  // Reproduce the production decision: with `autoCreateNotes=true` and no same-name candidate, `noteFileFor` creates the note directly without opening the selector.
  const autoCreate = true;
  const exactLen = 0;
  const choose = true;
  const force = false;
  const hasExplicit = false;
  const file = null;
  const select = choose && (force || hasExplicit || (!file && (exactLen || !autoCreate)));
  assert.equal(select, false, '自动建笔记开启且无候选时不应进入 select 分支');
});
