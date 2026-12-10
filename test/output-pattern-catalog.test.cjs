'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PATTERNS, buildOutputPatternReference } = require('../ai/prompts/output-pattern-catalog');
const { buildUserMessage, PROMPT_VERSION, SYSTEM } = require('../ai/prompts/follow-note');

test('output pattern catalogue exposes distinct useful presentation families', () => {
  const ids = PATTERNS.map((item) => item.id);
  for (const expected of [
    'narrative', 'formula', 'worked-example', 'comparison', 'process',
    'timeline', 'visual', 'podcast', 'music', 'review',
  ]) assert.ok(ids.includes(expected), `missing reference pattern: ${expected}`);
  assert.equal(new Set(ids).size, ids.length, 'pattern identifiers must be unique');
});

test('catalogue explains examples are optional and must not become a fixed template', () => {
  const reference = buildOutputPatternReference();
  assert.match(reference, /不是固定模板/);
  assert.match(reference, /不必逐项覆盖/);
  assert.match(reference, /不要固定标题数量/);
  assert.match(reference, /Mermaid/);
  assert.match(reference, /语义时间轴/);
});

test('every generation request receives the compact output-format reference', () => {
  const message = buildUserMessage({
    title: '测试课程',
    sequence: '[00:01] 证据',
  });
  assert.match(PROMPT_VERSION, /^3\.8\.0$/);
  assert.match(message, /输出呈现方式参考/);
  assert.match(message, /完整例题/);
  assert.match(message, /原图/);
  assert.match(message, /不得把参考目录变成固定模板/);
  assert.match(message, /本段直接证据/);
  assert.match(SYSTEM, /可验证的媒体时间/);
  assert.match(SYSTEM, /JSON 的 markdown 字段可以按需使用标准 Markdown，包括 Mermaid 代码围栏/);
});
