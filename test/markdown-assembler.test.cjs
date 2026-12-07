'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  existingSections, titleKey, normalizeSection, assembleBlock, mergeIntoNote, validateAssembly, NOTE_HEADING,
} = require('../note/markdown-assembler');
const { SECTION_ACTION } = require('../contracts');

const NOTE = `---
video: x
---

## 随堂笔记

- **00:34** [跳转](x)

  ### 2.1 与运算

  与运算要求两者都为 1。

- **01:12** [跳转](x)

  ### 2.2 或运算

  或运算只要一个为 1。
`;

test('提取随堂笔记之下的章节，不越界到其他二级标题', () => {
  const md = `${NOTE}\n## 其他小节\n\n### 不属于随堂笔记\n`;
  const sections = existingSections(md);
  assert.deepEqual(sections.map((s) => s.title), ['2.1 与运算', '2.2 或运算']);
});

test('标题归一化忽略编号、空白与标点', () => {
  assert.equal(titleKey('2.1 与运算'), titleKey('与运算'));
  assert.equal(titleKey('2.1、与运算。'), titleKey('与 运 算'));
  assert.notEqual(titleKey('与运算'), titleKey('或运算'));
});

test('重复标题被强制改为 continue——这是确定性拦截，不指望模型自觉', () => {
  const draft = {
    section: { action: SECTION_ACTION.START, sectionId: 'sec-2', title: '2.1 与运算' },
    markdown: '继续讲',
    evidenceRefs: ['sub-001'],
  };
  const normalized = normalizeSection(draft, { sections: existingSections(NOTE), currentSectionId: 'sec-1' });
  assert.equal(normalized.section.action, SECTION_ACTION.CONTINUE);
  assert.equal(normalized.section.sectionId, 'sec-1');
  assert.equal(normalized.mergedInto, '2.1 与运算');
});

test('新标题不被改写', () => {
  const draft = {
    section: { action: SECTION_ACTION.START, sectionId: 'sec-3', title: '2.3 非运算' },
    markdown: '新章节',
    evidenceRefs: ['sub-001'],
  };
  const normalized = normalizeSection(draft, { sections: existingSections(NOTE) });
  assert.equal(normalized.section.action, SECTION_ACTION.START);
});

test('continue 时不写标题', () => {
  const block = assembleBlock({
    section: { action: SECTION_ACTION.CONTINUE, sectionId: 'sec-1' },
    markdown: '接着讲',
    evidenceRefs: ['sub-001'],
  });
  assert.equal(block.sectionStarted, false);
  assert.equal(block.text, '接着讲\n');
});

test('start 时写三级标题 + 空行', () => {
  const block = assembleBlock({
    section: { action: SECTION_ACTION.START, sectionId: 'sec-3', title: '2.3 非运算' },
    markdown: '正文',
    evidenceRefs: ['sub-001'],
  });
  assert.equal(block.text, '### 2.3 非运算\n\n正文\n');
});

test('空正文拒绝组装，不产生空章节', () => {
  assert.throws(
    () => assembleBlock({ section: { action: SECTION_ACTION.CONTINUE, sectionId: 's' }, markdown: '   ', evidenceRefs: ['x'] }),
    /草稿正文为空/,
  );
});

test('合并进已有章节只追加，不改动历史行', () => {
  const block = assembleBlock({
    section: { action: SECTION_ACTION.CONTINUE, sectionId: 'sec-2' },
    markdown: '这是新增内容。',
    evidenceRefs: ['sub-001'],
  });
  const merged = mergeIntoNote(NOTE, block);
  assert.ok(merged.includes('这是新增内容。'));
  assert.ok(merged.includes('2.1 与运算'));
  assert.ok(merged.includes('或运算只要一个为 1。'));
  for (const line of NOTE.split('\n').filter((l) => l.trim())) {
    assert.ok(merged.includes(line), `历史行被改动：${line}`);
  }
});

test('没有随堂笔记章节时创建它', () => {
  const empty = '---\nvideo: x\n---\n';
  const merged = mergeIntoNote(empty, { text: '正文\n' });
  assert.ok(merged.includes(NOTE_HEADING));
  assert.ok(merged.includes('正文'));
});

test('后方还有二级标题时，新内容插在随堂笔记内部而不是文件末尾', () => {
  const md = `${NOTE}\n## 课后总结\n\n手写总结。\n`;
  const merged = mergeIntoNote(md, { text: '新段落\n' });
  const notesIndex = merged.indexOf('新段落');
  const summaryIndex = merged.indexOf('## 课后总结');
  assert.ok(notesIndex < summaryIndex, '新内容不得跑到后续章节之后');
  assert.ok(merged.includes('手写总结。'));
});

test('组装校验拦截章节重复', () => {
  const bad = `${NOTE}\n### 与运算\n\n重复章节\n`;
  const result = validateAssembly(NOTE, bad);
  assert.equal(result.ok, false);
  assert.match(result.reason, /章节标题重复/);
});

test('组装校验拦截历史行改动', () => {
  const tampered = NOTE.replace('与运算要求两者都为 1。', '与运算要求至少一个为 1。');
  const result = validateAssembly(NOTE, tampered);
  assert.equal(result.ok, false);
});

test('组装校验拦截章节数减少', () => {
  const shrunk = NOTE.replace(/  ### 2\.2 或运算\n\n  或运算只要一个为 1。\n/, '');
  const result = validateAssembly(NOTE, shrunk);
  assert.equal(result.ok, false);
  assert.match(result.reason, /章节|丢失|保留率/);
});

test('正常的追加通过校验', () => {
  const merged = mergeIntoNote(NOTE, { text: '### 2.3 非运算\n\n非运算取反。\n' });
  const result = validateAssembly(NOTE, merged);
  assert.equal(result.ok, true);
});
