'use strict';

/**
 * Architecture-consolidation tests: use one execution path without losing functionality.
 *
 * These tests inspect source rather than running Obsidian because they verify structural facts:
 * whether capture side branches remain, whether legacy write paths still have callers, and whether migrated features are actually invoked.
 * Behavior tests cannot express these checks; at runtime, a regression would simply appear as something unexpectedly stopping working.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

/** Remove comments and keep code only; references to old implementations in comments are valid historical context. */
function codeOnly(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

test('采集事件只有一条去向，不再按开关切链路', () => {
  const code = codeOnly(MAIN);
  assert.equal(/pipeline2\s*\n?\s*\?\s*this\.ingestIntoSegment/.test(code), false,
    '不得再保留 pipeline2 ? A : B 的双链路分岔');
  // Since P1, capture is responsible only for persistence and queueing; generation is handled by a separate background ledger pump (see the next test).
  // The assertion therefore changes from requiring `generate` in the capture path to requiring `persist` only:
  // Reattaching generation to capture would reintroduce the old failure: a slow model fills the queue and causes segment loss.
  assert.match(code, /persist:\s*\(job(?:,\s*signal)?\)\s*=>\s*this\.persistSegment\(job(?:,\s*signal)?\)/,
    '采集必须直接指向落盘入口');
  assert.match(code, /async persistSegment\(job,\s*signal\)\s*\{/, '落盘入口必须存在');
  // Persistence and generation must both go through the same coordinator; do not introduce a second write entry point.
  assert.match(code, /coordinator\.ingest\(/, '落盘必须走 coordinator.ingest');
  assert.equal(/coordinator\.process\(/.test(code), false,
    '不得在采集链上直接 process：那会把生成速度绑到采集速度上');
});

test('旧链路专用方法已删除，不留死代码', () => {
  const code = codeOnly(MAIN);
  assert.equal(/async generateSegment\s*\(/.test(code), false, '旧生成入口必须删掉');
  // `contextOf` and `write` were used only by the legacy `generateSegment`; retaining them would leave dead code with no callers.
  assert.equal(/async contextOf\s*\(/.test(code), false, '只服务旧链路的 contextOf 必须删掉');
  assert.equal(/async write\s*\(\s*binding/.test(code), false, '只服务旧链路的 write 必须删掉');
});

test('旧链路的两项用户功能已迁到成功路径上（不能随旧代码一起消失）', () => {
  const code = codeOnly(MAIN);
  // The migration point must occur only after the segment has actually been written successfully.
  // After P1, this point moved from `process` returning `ok` in the capture path into the generation pump.
  // The pump finalizes each item based on its run result. Only successful results may be finalized.
  const pumpIdx = code.indexOf('pumpGeneration(signal = null) {');
  assert.ok(pumpIdx > 0, '必须有独立的后台生成泵');
  const pump = code.slice(pumpIdx);
  assert.match(pump, /if\s*\(result\.ok\)\s*this\.afterSegmentCommitted/, '只有成功的段才调用收尾');
  assert.match(code, /afterSegmentCommitted\(jobId, signal\)\s*\{/, '收尾入口必须存在');
  // Both features must actually be invoked inside this path.
  const body = code.slice(code.indexOf('afterSegmentCommitted(jobId, signal) {'));
  const scoped = body.slice(0, body.indexOf('\n  }\n'));
  assert.match(scoped, /this\.linkToDailyNote\(/, '每日笔记关联必须仍在');
  assert.match(scoped, /this\.speak\(/, '朗读必须仍在');
});

test('收尾是副作用：失败不改变任务状态、不当成写入失败', () => {
  const code = codeOnly(MAIN);
  const body = code.slice(code.indexOf('afterSegmentCommitted(jobId, signal) {'));
  const scoped = body.slice(0, body.indexOf('\n  }\n'));
  assert.equal(/JOB_STATUS\.(FAILED|BLOCKED)/.test(scoped), false,
    '收尾失败不得把已完成任务标成失败');
  assert.match(scoped, /catch/, '失败必须有处理，不能空跑');
});

test('唯一链路装配失败时要明确告知用户', () => {
  const code = codeOnly(MAIN);
  const body = code.slice(code.indexOf('async setupPipeline2() {'));
  const scoped = body.slice(0, body.indexOf('\n  }\n'));
  assert.match(scoped, /new Notice/, '装配失败必须有用户可见提示');
  assert.match(scoped, /启动失败|装配失败/, '提示要说清是启动失败');
});

test('正式库授权边界在收口后仍然存在', () => {
  // Consolidation changes only the number of execution paths; it must not change the security boundary controlling writes to the production vault.
  const pipeline = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'obsidian-pipeline.js'), 'utf8');
  assert.match(pipeline, /pipeline2AllowRealVault/, '正式库仍需显式授权');
  // The authorization toggle UI lives in the settings-page module (separated from the plugin shell since Issue #19); assertions must follow the implementation.
  const settingsTab = fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings-tab.js'), 'utf8');
  assert.match(settingsTab, /pipeline2AllowRealVault/, '设置项必须仍在');
});
