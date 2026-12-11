'use strict';

/**
 * 标题兜底：模型给出"复习导入"这类弱标题时，用正文补成可检索的标题。
 * 真实问题：连续三版提示词都没能把这类标题稳定改掉；标题来自 section.title，
 * 提示词改的是正文，两套机制并存，所以放在装配层做。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { improveSectionTitle, isWeakTitle, deriveTitle } = require('../domain/section-title');

test('常见的空标题被识别为弱标题', () => {
  for (const title of ['复习导入', '本段整理', '小结', '总结', '内容整理']) {
    assert.equal(isWeakTitle(title), true, `${title} 应判为弱标题`);
  }
  assert.equal(isWeakTitle('关联参考方向与欧姆定律'), false);
  assert.equal(isWeakTitle('KCL：节点电流'), false);
});

test('弱标题用正文首个小标题替换', () => {
  const draft = {
    section: { action: 'start', title: '复习导入' },
    markdown: '## 三个必考章节\n正文……',
  };
  const result = improveSectionTitle(draft);
  assert.equal(result.replaced, true);
  assert.equal(result.draft.section.title, '三个必考章节');
  assert.equal(draft.section.title, '复习导入', '不得修改传入对象');
});

test('没有小标题时用首句，且截断得可读', () => {
  const draft = {
    section: { action: 'start', title: '本段内容' },
    markdown: '电流的参考方向可以任意假定，两种标法都成立，不影响结论。',
  };
  const title = improveSectionTitle(draft).draft.section.title;
  assert.ok(title.startsWith('电流的参考方向可以任意假定'));
  assert.ok(title.length <= 22);
});

test('有实质内容的标题一个字都不改', () => {
  const draft = { section: { action: 'start', title: '电容与电感的伏安关系' }, markdown: '## 别的标题\n……' };
  const result = improveSectionTitle(draft);
  assert.equal(result.replaced, false);
  assert.equal(result.draft.section.title, '电容与电感的伏安关系');
});

test('continue 动作不参与标题兜底', () => {
  const draft = { section: { action: 'continue', title: '复习导入' }, markdown: '## 三个必考章节' };
  assert.equal(improveSectionTitle(draft).replaced, false);
});

test('正文没有可用信息时保持原样', () => {
  assert.equal(deriveTitle('随便。'), '');
  const draft = { section: { action: 'start', title: '小结' }, markdown: '' };
  assert.equal(improveSectionTitle(draft).replaced, false);
});
