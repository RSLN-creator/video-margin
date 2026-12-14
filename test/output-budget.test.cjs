'use strict';

/**
 * The request output budget has one source of truth: ai/model-request-config.
 * Retired pipeline adapters were removed; these assertions protect the shared
 * configuration consumed by the active course-flow model adapter.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { resolveModelRequestConfig, TASK_PROFILES } = require('../ai/model-request-config');

test('生产任务与思考模式统一使用同一预算', () => {
  const none = resolveModelRequestConfig({ task: 'follow', settings: { effort: 'none' } });
  const high = resolveModelRequestConfig({ task: 'follow', settings: { effort: 'high' } });
  assert.equal(none.task, 'follow');
  assert.ok(none.maxTokens > 0);
  assert.equal(none.maxTokens, high.maxTokens, '思考与非思考分支必须同预算');
});

test('未知任务类型显式失败，不静默退回默认档', () => {
  assert.throws(() => resolveModelRequestConfig({ task: '不存在的任务' }), /未知的模型任务类型/);
});

test('maxTokens 不接受调用方覆盖', () => {
  assert.throws(() => resolveModelRequestConfig({ task: 'follow', overrides: { maxTokens: 99999 } }), /只能由模型预算解析层决定/);
});

test('每个档位都写明正整数预算及数值依据', () => {
  for (const [name, profile] of Object.entries(TASK_PROFILES)) {
    assert.ok(Number.isInteger(profile.maxTokens) && profile.maxTokens > 0, `${name} 必须有正整数预算`);
    assert.ok(typeof profile.source === 'string' && profile.source.length > 10, `${name} 必须写明来源`);
  }
});

test('全仓受控源码里 max_tokens 数字字面量只出现在配置工厂内', () => {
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
  assert.deepEqual(offenders, [], `预算字面量必须只留在 ai/model-request-config.js，发现：${JSON.stringify(offenders, null, 2)}`);
});
