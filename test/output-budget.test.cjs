'use strict';

/**
 * The output budget must be sufficient and have **a single source of truth** (Issue #6).
 *
 * Three observed regressions:
 *   1. With `effort=high`, reasoning tokens also counted toward `max_tokens=1200`, leaving no room for the response when reasoning was long.
 *   2. Even with `effort=none`, 12–13 caption entries plus the JSON wrapper could exceed 1,200 tokens.
 *   3. The budget was duplicated in three places (production adapter, note pipeline, and Golden Set), so changing one copy left the others untouched.
 *      The documented claim that production used 1,200 tokens therefore became false.
 *
 * The assertions therefore changed from checking that a source-code number is large enough to requiring that the value come only from the configuration factory:
 * The value itself is determined by the profiles in `ai/model-request-config`; tests assert the **resolved value** and
 * **the absence of a second literal**. The former is user-visible behavior; the latter is the issue's acceptance criterion.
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
  // Previously, `max_tokens` was set only in the thinking branch, leaving the non-thinking branch at 1,200.
  // The budget is no longer branch-dependent; both paths must resolve to the same value.
  const none = resolveModelRequestConfig({ task: 'follow', settings: { effort: 'none' } });
  const high = resolveModelRequestConfig({ task: 'follow', settings: { effort: 'high' } });
  assert.equal(none.maxTokens, high.maxTokens,
    `两条分支必须同预算，实得 none=${none.maxTokens} / high=${high.maxTokens}`);
});

test('适配器不再自己写 max_tokens 字面量，而是走配置工厂', () => {
  // Issue acceptance criterion: the `max_tokens` literal may appear only in the configuration factory across tracked source files.
  assert.equal(/max_tokens:\s*\d+/.test(src), false,
    '适配器里不应再有 max_tokens 数字字面量；预算归 ai/model-request-config');
  assert.match(src, /resolveModelRequestConfig\(\{\s*task:\s*'follow'/, '必须通过工厂解析预算');
});

test('未知任务类型显式失败，不静默退回默认档', () => {
  // A silent default is exactly how a new path can quietly use the wrong budget.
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
  // The issue requires evidence for every profile value: either the current documented value or a measured comparison.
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
  // Issue #6 acceptance criterion: across tracked source files, `max_tokens` / `maxTokens`
  // literals may appear only in the configuration factory (verifiable with grep).
  //
  // Exclude directories that do not contain source: dependencies, build artifacts, and bundled copies.
  // Exclude test files themselves because they must reference numeric values for assertions; the 4,000 in this file is a threshold, not configuration.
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
  // The record must be written after the task reaches `COMMITTED`.
  const commitIdx = coordinator.indexOf('JOB_STATUS.COMMITTED');
  const recIdx = coordinator.indexOf('this.recordCoverage(job)');
  assert.ok(commitIdx > 0 && recIdx > commitIdx, '覆盖记录必须发生在提交成功之后');
});
