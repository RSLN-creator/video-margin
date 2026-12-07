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

/* ------------------------------------------------------------------------ */
/* 章节续写：确定性拦截的盲区                                              */
/* ------------------------------------------------------------------------ */
/*
 * 真实缺陷（docs/p2-course-regression.md）：
 *   `电荷密度与电场的高斯定律` 之后，模型又建了
 *   `电场的高斯定律：积分形式与微分形式`。
 * 原有规则只拦"归一化后完全相同"，这两个标题字面不同，于是漏过。
 *
 * 下面同时锁住两个方向，缺一不可：
 *   - 该并的必须并（续写后缀、包含关系）
 *   - 不该并的绝不能并（同词不同节）
 * 第二条更重要：误并会把两节内容塞进一个标题，读者再也分不清讲到哪。
 */

const SECTIONS = [
  { depth: 3, title: '电荷密度与电场的高斯定律' },
  { depth: 3, title: '静电场边界条件' },
  { depth: 3, title: '镜像法' },
];

const start = (title) => ({
  section: { action: SECTION_ACTION.START, sectionId: 'sec-new', title },
  markdown: '正文',
  evidenceRefs: ['e1'],
});

const normalize = (title, sections = SECTIONS) => normalizeSection(start(title), { sections });

test('续写后缀：括号形式与直接追加都必须并入既有节', () => {
  for (const title of [
    '电场的高斯定律（续）',
    '电场的高斯定律(续写)',
    '电场的高斯定律 续',
    '电荷密度与电场的高斯定律续',
  ]) {
    const result = normalize(title);
    assert.equal(result.section.action, SECTION_ACTION.CONTINUE, `${title} 应并入既有章节`);
  }
});

test('包含关系：子话题标题并入覆盖它的既有节', () => {
  const result = normalize('静电场边界条件与本构关系');
  assert.equal(result.section.action, SECTION_ACTION.CONTINUE);
  assert.equal(result.mergedInto, '静电场边界条件');
  assert.equal(result.mergeReason, 'contained-title');
});

test('同词不同节绝不能并：恒定磁场的高斯定律是新章节', () => {
  // 与 `电荷密度与电场的高斯定律` 共享"高斯定律"，但这是另一节内容。
  // 若此处被并掉，磁场的整节内容会挂到电场标题下，属于丢内容。
  const result = normalize('恒定磁场的高斯定律');
  assert.equal(result.section.action, SECTION_ACTION.START, '不同主题必须允许新建');
});

test('短标题不触发包含判断（避免"边界"吃掉一切）', () => {
  const result = normalize('边界');
  assert.equal(result.section.action, SECTION_ACTION.START, '过短的标题不足以判为同一节');
});

test('完全独立的新主题正常新建', () => {
  for (const title of ['安培环路定理', '泊松方程', '镜像法例题']) {
    assert.equal(normalize(title).section.action, SECTION_ACTION.START, `${title} 应新建`);
  }
});

test('续写后缀剥离可识别且不误剥离正常词', () => {
  const { stripContinuationSuffix } = require('../note/markdown-assembler');
  assert.equal(stripContinuationSuffix('电场的高斯定律（续）'), '电场的高斯定律');
  assert.equal(stripContinuationSuffix('电场 续写'), '电场');
  // `继续`/`后续` 是正常词，不该被当作续写后缀
  assert.equal(stripContinuationSuffix('继续讨论'), null);
  assert.equal(stripContinuationSuffix('后续章节'), null);
  assert.equal(stripContinuationSuffix('续'), null, '只剩后缀时没有主体，不剥');
});

test('并入时保留既有标题，不改写历史', () => {
  const draft = normalize('静电场边界条件与本构关系');
  const assembled = assembleBlock(draft);
  assert.equal(assembled.sectionStarted, false, '并入既有节不得再写标题');
  assert.ok(!assembled.text.includes('### 静电场边界条件与本构关系'), '模型给的新标题不得出现在正文');
});
