'use strict';

/**
 * Production-path integration test: title fallback, numeric safeguards, and assembly must work together through the real assembly path.
 *
 * Each module has unit tests, but there was no evidence that all three still work when connected:
 * Title fallback changes `section.title`; numeric safeguards update Markdown and `uncertainClaims`.
 * Assembly renders titles as `###` headings and verification items as callouts. If any stage is disconnected, users will not see the result.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const assembler = require('../note/markdown-assembler');
const sectionTitle = require('../domain/section-title');
const numberGuard = require('../domain/number-guard');

test('弱标题与无出处数字在装配后都可见', () => {
  const draft = {
    section: { action: 'start', title: '复习导入' },
    markdown: '两年共 6 道题，2024 年考过。',
    uncertainClaims: [],
  };
  const titled = sectionTitle.improveSectionTitle(draft);
  const numbered = numberGuard.annotateUnsupportedNumbers(titled.draft, '2025年12月 三套题');
  const normalized = assembler.normalizeSection(numbered.draft, { sections: [] });
  const { text } = assembler.assembleBlock(normalized);

  assert.match(text, /^###\s+\S/m, '标题要被渲染成三级标题');
  assert.doesNotMatch(text, /复习导入/, '弱标题不应出现在成品里');
  assert.match(text, /〔未核实〕/, '无出处的数字要就地标记');
  assert.match(text, /待核实/, '待核实清单要被渲染成 callout');
});

test('正文里重复写的小节标题会被去掉，只留装配生成的标题', () => {
  const draft = { section: { action: 'start', title: '参考方向与关联参考方向' }, markdown: '## 参考方向与关联参考方向\n\n正文一段。', uncertainClaims: [] };
  const { text } = assembler.assembleBlock(draft);
  const count = (text.match(/参考方向与关联参考方向/g) || []).length;
  assert.equal(count, 1, '同一标题只能出现一次');
});

test('正文首个小标题与本节标题不同时保留它', () => {
  const draft = { section: { action: 'start', title: '参考方向' }, markdown: '## 关联与非关联\n\n正文。', uncertainClaims: [] };
  const { text } = assembler.assembleBlock(draft);
  assert.match(text, /## 关联与非关联/);
});
