'use strict';

/**
 * 输出预算必须够用：两条分支都要给足。
 *
 * 真实缺陷两次：
 *   1. effort=high 时 reasoning token 也计入 max_tokens=1200，思考一长正文就没空间；
 *   2. 即使 effort=none，一段 12–13 条字幕 + JSON 外壳也会超过 1200。
 * 第 2 次是因为只改了思考分支才漏掉的——所以这里两条分支都要断言。
 *
 * 同时守住：截断识别与 BLOCKED 保护不能被"预算给足"顺带取消。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'obsidian-pipeline.js'), 'utf8');

test('请求体默认 max_tokens 不低于 4000', () => {
  const m = /max_tokens:\s*(\d+)/.exec(src);
  assert.ok(m, '必须显式设置 max_tokens');
  assert.ok(Number(m[1]) >= 4000, `max_tokens 不能低于 4000，实得 ${m[1]}`);
});

test('思考模式下不把 max_tokens 调回小值', () => {
  // 曾出现过 body.max_tokens = 4000 只在 thinking 分支设置，
  // 非思考分支仍是 1200 的写法。这里防止回退成"只覆盖一条分支"。
  const assigns = [...src.matchAll(/body\.max_tokens\s*=\s*(\d+)/g)];
  for (const m of assigns) {
    assert.ok(Number(m[1]) >= 4000, `分支内赋值不得低于 4000，实得 ${m[1]}`);
  }
});

test('截断识别与 BLOCKED 保护仍在', () => {
  const coordinator = fs.readFileSync(path.join(__dirname, '..', 'application', 'pipeline-coordinator.js'), 'utf8');
  assert.ok(/TRUNCATED/.test(coordinator), '截断必须仍被识别');
  assert.ok(/BLOCK_REASON\.TRUNCATED|'truncated'/.test(coordinator), '截断必须仍能进入 BLOCKED');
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
