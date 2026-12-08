'use strict';

/**
 * 架构收口测试：只能用一条执行链路，且不能因为收口丢功能。
 *
 * 这组用例读源码而不跑 Obsidian，因为要验的是"结构事实"：
 * 采岔分支是否还在、旧写入路径是否还有调用方、迁过来的功能是否真的被调用。
 * 这类判据用行为测试表达不出来——它在运行时只会表现为"某天突然没效果"。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

/** 去掉注释，只留代码：注释里提到旧实现是合法的（记录历史根因）。 */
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
  // P1 起采集只负责"落盘入队"，生成由独立的后台账本泵负责（见下一条用例）。
  // 断言方向因此从"采集链上有 generate"改成"采集链上只有 persist"：
  // 把生成挂回采集链，就会重新出现"模型慢 → 队列满 → 丢段"的旧缺陷。
  assert.match(code, /persist:\s*\(job\)\s*=>\s*this\.persistSegment\(job\)/,
    '采集必须直接指向落盘入口');
  assert.match(code, /async persistSegment\(job,\s*signal\)\s*\{/, '落盘入口必须存在');
  // 落盘与生成都必须经过同一个 coordinator，不允许出现第二条写入口。
  assert.match(code, /coordinator\.ingest\(/, '落盘必须走 coordinator.ingest');
  assert.equal(/coordinator\.process\(/.test(code), false,
    '不得在采集链上直接 process：那会把生成速度绑到采集速度上');
});

test('旧链路专用方法已删除，不留死代码', () => {
  const code = codeOnly(MAIN);
  assert.equal(/async generateSegment\s*\(/.test(code), false, '旧生成入口必须删掉');
  // contextOf / write 只被旧 generateSegment 使用；留着就是没人调的旧实现
  assert.equal(/async contextOf\s*\(/.test(code), false, '只服务旧链路的 contextOf 必须删掉');
  assert.equal(/async write\s*\(\s*binding/.test(code), false, '只服务旧链路的 write 必须删掉');
});

test('旧链路的两项用户功能已迁到成功路径上（不能随旧代码一起消失）', () => {
  const code = codeOnly(MAIN);
  // 迁入点必须是"这一段真的写成功了"之后。
  // P1 之后这个点从"采集链上 process 返回 ok"移到了生成泵里：
  // 泵按 run 的结果逐个调用收尾。判据是"只有成功结果才收尾"。
  const pumpIdx = code.indexOf('pumpGeneration(signal = null) {');
  assert.ok(pumpIdx > 0, '必须有独立的后台生成泵');
  const pump = code.slice(pumpIdx);
  assert.match(pump, /if\s*\(result\.ok\)\s*this\.afterSegmentCommitted/, '只有成功的段才调用收尾');
  assert.match(code, /afterSegmentCommitted\(jobId, signal\)\s*\{/, '收尾入口必须存在');
  // 两项功能都要在里面被真正调用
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
  // 收口只改变"链路数量"，不改变"能不能写正式库"这条安全边界
  const pipeline = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'obsidian-pipeline.js'), 'utf8');
  assert.match(pipeline, /pipeline2AllowRealVault/, '正式库仍需显式授权');
  // 授权开关的 UI 在设置页模块里（Issue #19 起与插件壳分离），断言要跟着代码走。
  const settingsTab = fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings-tab.js'), 'utf8');
  assert.match(settingsTab, /pipeline2AllowRealVault/, '设置项必须仍在');
});
