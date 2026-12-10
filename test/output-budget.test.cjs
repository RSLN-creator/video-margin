'use strict';

/**
 * 输出预算必须够用，且**只有一个来源**（Issue #6）。
 *
 * 真实缺陷三次：
 *   1. effort=high 时 reasoning token 也计入 max_tokens=1200，思考一长正文就没空间；
 *   2. 即使 effort=none，一段 12–13 条字幕 + JSON 外壳也会超过 1200；
 *   3. 预算散落在三处（生产适配器、整理链路、Golden Set），改一次只改一处，
 *      文档里"生产=1200"因此变成假事实。
 *
 * 因此这里的断言方向从"源码里那个数字够大"改为"那个数字只能来自配置工厂"：
 * 数字本身由 `ai/model-request-config` 的档位表决定，测试断言**解析结果**与
 * **没有第二处字面量**。前者是用户可见的后果，后者是 issue 的验收条件。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'adapters', 'obsidian-pipeline.js'), 'utf8');
const { resolveModelRequestConfig, TASK_PROFILES } = require('../ai/model-request-config');

test('生产跟随的 max_tokens 不低于 4000（历史触顶下限）', () => {
  const config = resolveModelRequestConfig({ task: 'follow', settings: { effort: 'none' } });
  assert.ok(config.maxTokens >= 4000, `生产预算不能低于 4000，实得 ${config.maxTokens}`);
});

test('思考模式与非思考模式用同一个预算（不许只改一条分支）', () => {
  // 曾出现过 max_tokens 只在 thinking 分支设置，非思考分支仍是 1200。
  // 现在预算不按分支走，两条分支必须得到同一个值。
  const none = resolveModelRequestConfig({ task: 'follow', settings: { effort: 'none' } });
  const high = resolveModelRequestConfig({ task: 'follow', settings: { effort: 'high' } });
  assert.equal(none.maxTokens, high.maxTokens,
    `两条分支必须同预算，实得 none=${none.maxTokens} / high=${high.maxTokens}`);
});

test('适配器不再自己写 max_tokens 字面量，而是走配置工厂', () => {
  // issue 的验收条件："全仓受版本控制的源码里，max_tokens 字面量只出现在配置工厂内"。
  assert.equal(/max_tokens:\s*\d+/.test(src), false,
    '适配器里不应再有 max_tokens 数字字面量；预算归 ai/model-request-config');
  assert.match(src, /resolveModelRequestConfig\(\{\s*task:\s*'follow'/, '必须通过工厂解析预算');
});

test('未知任务类型显式失败，不静默退回默认档', () => {
  // 静默默认正是"某条新链路悄悄用了错的预算"的成因。
  assert.throws(
    () => resolveModelRequestConfig({ task: '不存在的任务' }),
    /未知的模型任务类型/,
  );
});

test('maxTokens 不接受调用方覆盖（否则单一来源退化成默认值 + 例外）', () => {
  assert.throws(
    () => resolveModelRequestConfig({ task: 'follow', overrides: { maxTokens: 99999 } }),
    /只能由模型预算解析层决定/,
  );
});

test('每个档位都写明了数值依据', () => {
  // issue 要求"每档数值必须有依据：要么是当前值，要么给出实测对照"。
  for (const [name, profile] of Object.entries(TASK_PROFILES)) {
    assert.ok(Number.isInteger(profile.maxTokens) && profile.maxTokens > 0, `${name} 必须有正整数预算`);
    assert.ok(typeof profile.source === 'string' && profile.source.length > 10,
      `${name} 必须写明该数值的来源，不能只是数字`);
  }
});

test('整理与 Golden Set 用各自档位，而不是跟随档', () => {
  const tidy = resolveModelRequestConfig({ task: 'tidy' });
  const golden = resolveModelRequestConfig({ task: 'golden' });
  assert.equal(tidy.task, 'tidy');
  assert.equal(golden.task, 'golden');
  assert.ok(tidy.maxTokens > 0 && golden.maxTokens > 0);
});

test('截断识别与 BLOCKED 保护仍在', () => {
  const coordinator = fs.readFileSync(path.join(ROOT, 'application', 'pipeline-coordinator.js'), 'utf8');
  assert.ok(/TRUNCATED/.test(coordinator), '截断必须仍被识别');
  assert.ok(/BLOCK_REASON\.TRUNCATED|'truncated'/.test(coordinator), '截断必须仍能进入 BLOCKED');
});

test('全仓受控源码里 max_tokens 数字字面量只出现在配置工厂内', () => {
  // issue #6 的验收条件原文："全仓受版本控制的源码里，max_tokens / maxTokens
  // 字面量只出现在配置工厂内（可用 grep 断言）"。
  //
  // 排除范围都是"不是源码"的目录：依赖、构建产物、打包副本。
  // 测试文件本身也排除——它要引用这些数字才能断言（本文件里的 4000 是判据不是配置）。
  const skip = new Set(['node_modules', 'dist.main.js', 'release', '.git', 'docs', 'test', '_backup', '_work', '_diag']);
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(abs); continue; }
      if (!/\.(c?js)$/.test(entry.name)) continue;
      if (abs.endsWith(path.join('ai', 'model-request-config.js'))) continue;
      const text = fs.readFileSync(abs, 'utf8');
      for (const match of text.matchAll(/(?:max_tokens|maxTokens)\s*:\s*(\d+)/g)) {
        const line = text.slice(0, match.index).split('\n').length;
        offenders.push(`${path.relative(ROOT, abs)}:${line} → ${match[0]}`);
      }
    }
  };
  walk(ROOT);
  assert.deepEqual(offenders, [],
    `预算字面量必须只留在 ai/model-request-config.js，发现：${JSON.stringify(offenders, null, 2)}`);
});

test('公式护栏已接入生成流程', () => {
  const coordinator = fs.readFileSync(path.join(__dirname, '..', 'application', 'pipeline-coordinator.js'), 'utf8');
  assert.ok(/guardFormula/.test(coordinator), 'coordinator 必须调用护栏');
  const adapter = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'obsidian-pipeline.js'), 'utf8');
  assert.ok(/formulaGuard\.checkDifferentialEvidence/.test(adapter), '装配层必须提供护栏实现');
});

test('覆盖索引已接入 ingest 与提交', () => {
  const coordinator = fs.readFileSync(path.join(__dirname, '..', 'application', 'pipeline-coordinator.js'), 'utf8');
  assert.ok(/this\.coverage\.find/.test(coordinator), 'ingest 必须查覆盖');
  assert.ok(/recordCoverage/.test(coordinator), '提交后必须记覆盖');
  // 记录必须在 COMMITTED 之后
  const commitIdx = coordinator.indexOf('JOB_STATUS.COMMITTED');
  const recIdx = coordinator.indexOf('this.recordCoverage(job)');
  assert.ok(commitIdx > 0 && recIdx > commitIdx, '覆盖记录必须发生在提交成功之后');
});
