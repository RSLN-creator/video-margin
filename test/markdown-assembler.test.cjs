'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  existingSections, titleKey, normalizeSection, assembleBlock, mergeIntoNote, validateAssembly, collapseDuplicateHeadings, NOTE_HEADING,
  uncertainClaimsCallout, demoteManagedHeadings,
} = require('../note/markdown-assembler');
const { noteBody } = require('../domain/follow-context');
const { SECTION_ACTION, INLINE_CLAIM_ID_PREFIX } = require('../contracts');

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

test('continue 正文的 H2 降为 H3，仍留在随堂笔记全文上下文', () => {
  const block = assembleBlock({
    section: { action: SECTION_ACTION.CONTINUE, sectionId: 'sec-1' },
    markdown: '## 参考方向\n\n电流从正端流入。',
    evidenceRefs: ['sub-001'],
  });
  assert.ok(block.text.startsWith('### 参考方向'));
  const merged = mergeIntoNote(NOTE, block);
  assert.match(noteBody(merged), /参考方向[\s\S]*电流从正端流入/);
});

test('标题降级不改代码围栏中的 Markdown 示例', () => {
  const text = '```md\n## 示例\n```\n\n## 实际标题';
  assert.equal(demoteManagedHeadings(text), '```md\n## 示例\n```\n\n### 实际标题');
});

test('标题归一化保留模型生成的父子层级', () => {
  const input = '## Parent\n### Child\n#### Detail';
  assert.equal(
    demoteManagedHeadings(input),
    '### Parent\n#### Child\n##### Detail',
  );
});

test('标题归一化将整棵标题树移到最低层级并将超深标题限制为 H6', () => {
  const input = '# Root\n## Branch\n###### Deep';
  assert.equal(
    demoteManagedHeadings(input),
    '### Root\n#### Branch\n###### Deep',
  );
});

test('标题归一化不处理围栏中的标题并识别不同长度的结束围栏', () => {
  const input = '## Parent\n~~~md\n## Example\n~~~~\n### Child';
  assert.equal(
    demoteManagedHeadings(input),
    '### Parent\n~~~md\n## Example\n~~~~\n#### Child',
  );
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

test('待核实 callout 收拢允许移动，但不能丢疑点', () => {
  const before = [
    '## 随堂笔记',
    '',
    '### A',
    '',
    '正文 A',
    '',
    '> [!question]- 待核实',
    '> - 疑点 A',
    '',
    '### B',
    '',
    '正文 B',
    '',
    '> [!question]- 待核实',
    '> - 疑点 B',
    '',
  ].join('\n');
  const after = mergeIntoNote(before, { text: '正文 C\n' });
  assert.equal((after.match(/\[!question\]/g) || []).length, 1);
  assert.equal(validateAssembly(before, after).ok, true);

  const lost = after.replace('> - 疑点 A\n', '');
  const result = validateAssembly(before, lost);
  assert.equal(result.ok, false);
  assert.match(result.reason, /待核实条目/);
});

/* ------------------------------------------------------------------------ */
/* Section continuation: blind spots in deterministic matching                */
/* ------------------------------------------------------------------------ */
/*
 * Real defect documented in docs/p2-course-regression.md:
 * After a section on Gauss's law for charge density and electric fields, the model created another section titled
 * Gauss's law for electric fields: integral and differential forms.
 * The previous rule caught only exact matches after normalization, so these differently worded headings were not merged.
 *
 * Protect both directions; neither is optional:
 * - Merge sections that should continue (continuation suffixes and containment relationships).
 * - Never merge sections that share a term but represent different topics.
 * The second rule is more important: a false merge combines two chapters under one heading and makes the learning sequence impossible to follow.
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
  // This heading shares the term "Gauss's law" with the earlier section but represents a different topic.
  // Merging it would place an entire magnetic-field section under an electric-field heading and lose the distinction.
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
  // Words meaning "continue" or "subsequent" in ordinary titles must not be treated as continuation suffixes.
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

/* ------------------------------------------------------------------------ */
/* Rendering of `uncertainClaims` (F-01)                                       */
/* ------------------------------------------------------------------------ */
/*
 * Defect background: this field existed from version 2.0 but had neither a rendering path nor a place in the note body,
 * so review items that the model correctly returned under the prompt were stored somewhere users never saw.
 * It now has a defined output: a collapsed callout immediately after the current segment body. Use a callout rather than
 * a plugin-only UI panel because notes must remain readable after the plugin is disabled or closed.
 */

const CLAIM = {
  claim: '板书只写到 $d\\varphi$，未见 $dz$',
  evidenceRefs: ['evidence-frame-1021765'],
  reason: '画面下沿被遮挡',
  impact: '积分式是否含 $dz$ 影响通量结果',
  verificationHint: '回看 17:01 板书右下角',
};

test('待核实项渲染成折叠 callout，紧跟本段正文而不是插进正文中间', () => {
  const block = assembleBlock({
    section: { action: SECTION_ACTION.CONTINUE, sectionId: 'sec-1' },
    markdown: '正文段落。',
    evidenceRefs: ['sub-001'],
    uncertainClaims: [CLAIM],
  });
  const lines = block.text.split('\n');
  assert.equal(lines[0], '正文段落。', '正文必须在最前，区块不得挡住知识');
  assert.ok(block.text.includes('> [!question]- 待核实'), '必须是折叠 callout，默认收起不打断阅读');
  assert.ok(block.text.includes(CLAIM.claim), '待核实内容本身要能读到');
  assert.ok(block.text.includes(CLAIM.verificationHint), '核对提示要一起渲染，否则用户不知道回看哪里');
  assert.ok(block.text.indexOf('正文段落。') < block.text.indexOf('> [!question]-'), '区块在正文之后');
});

test('没有待核实项时不产生空区块', () => {
  const block = assembleBlock({
    section: { action: SECTION_ACTION.CONTINUE, sectionId: 'sec-1' },
    markdown: '正文段落。',
    evidenceRefs: ['sub-001'],
    uncertainClaims: [],
  });
  assert.equal(block.text, '正文段落。\n', '空清单不得留下一个空 callout');
});

test('start 章节同样带上待核实区块', () => {
  const block = assembleBlock({
    section: { action: SECTION_ACTION.START, sectionId: 'sec-3', title: '2.3 非运算' },
    markdown: '正文',
    evidenceRefs: ['sub-001'],
    uncertainClaims: [CLAIM],
  });
  assert.ok(block.text.startsWith('### 2.3 非运算\n\n正文'), '标题与正文结构不变');
  assert.ok(block.text.includes('> [!question]- 待核实'));
});

test('缺可选字段时只渲染存在的信息，不补"未知"占位词', () => {
  const callout = uncertainClaimsCallout([{ claim: '这处符号无法辨认', evidenceRefs: [] }]);
  assert.ok(callout.includes('这处符号无法辨认'));
  assert.ok(!/影响：|核对：/.test(callout), '没给影响与核对提示就不要凭空补字段');
  assert.ok(!/未知/.test(callout), '不得用占位词凑版式');
});

test('公式护栏的行内说明不重复进末尾区块', () => {
  // The formula guard (ai/formula-guard) has already placed the rewrite explanation beside the affected body passage.
  // Adding it again would duplicate the same event and detach the explanation from the specific formula.
  const guarded = {
    id: `${INLINE_CLAIM_ID_PREFIX}guard-dz`,
    claim: '板书中的 dz 在证据里找不到',
    evidenceRefs: [],
  };
  const modelClaim = { claim: '字幕中的符号可能被误读', evidenceRefs: [] };
  const callout = uncertainClaimsCallout([guarded, modelClaim]);
  assert.ok(callout.includes('字幕中的符号可能被误读'), '模型提出的待核实项必须保留');
  assert.ok(!callout.includes('板书中的 dz'), '护栏条目已原位交代，不再汇总');
  assert.equal(uncertainClaimsCallout([guarded]), '', '只有护栏条目时不产生区块');
});

/* ------------------------------------------------------------------------ */
/* Regression coverage for body placeholders (F-01 acceptance criterion)       */
/* ------------------------------------------------------------------------ */
/*
 * The user-facing defect was placeholder narration inserted into knowledge sentences to say that a board expression was unclear and needed review.
 * This behavior came from explicit prompt instructions in an older version of follow-note.js,
 * not from an occasional model preference. These assertions protect two requirements:
 * 1. Placeholder narration must not appear in the body after the full assembly pipeline runs.
 * 2. Valid gap markers (`\cdots`) and review callouts must not be removed.
 * Checking only the first condition could turn the fix into deleting all review information as well.
 */

const PLACEHOLDER_PATTERN = /此处板书不清|待核对|图没看清/;

test('真实链路组装出的正文不含"此处板书不清/待核对/图没看清"', () => {
  const draft = {
    section: { action: SECTION_ACTION.START, sectionId: 'sec-3', title: '静电场的高斯定律' },
    // Under the current policy, preserve unreadable portions in place with `\cdots` rather than inserting narration.
    markdown: [
      '对于球对称的电荷分布，电场方向沿径向，因此可选择同心球面作为高斯面。',
      '板书给出的积分式为 $\\oint \\vec{E}\\cdot d\\vec{S}=\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,d\\cdots$，',
      '由此可得 $E_r=\\frac{\\rho_L L}{2\\pi\\varepsilon_0 r}$。',
    ].join(''),
    evidenceRefs: ['evidence-frame-1021765'],
    uncertainClaims: [CLAIM],
  };
  const block = assembleBlock(draft);
  const merged = mergeIntoNote(NOTE, block);

  assert.equal(PLACEHOLDER_PATTERN.test(block.text), false, `正文里仍有占位语：${block.text}`);
  assert.equal(PLACEHOLDER_PATTERN.test(merged), false, '合并进笔记后同样不得出现占位语');
  // Negative protection: preserve both the gap marker and review information; placeholder cleanup must not remove them.
  assert.ok(block.text.includes('\\cdots'), '缺口保留写法不能被误杀');
  assert.ok(block.text.includes('> [!question]- 待核实'), '待核实区块必须存在');
  assert.ok(block.text.includes('未见 $dz$'), '待核实内容要完整');
  assert.equal(validateAssembly(NOTE, merged).ok, true, '组装校验仍须通过');
});

test('待核实区块里的"待核对"式措辞不会被误判为正文占位语', () => {
  // Callout text is a natural-language rendering of structured review data; it is not placeholder narration in the body.
  // Apply this assertion only to the knowledge body; otherwise someone could make the test pass by deleting the review information.
  const draft = {
    section: { action: SECTION_ACTION.CONTINUE, sectionId: 'sec-1' },
    markdown: '这一段推导完整，可以直接读懂。',
    evidenceRefs: ['sub-001'],
    uncertainClaims: [{ claim: '该处符号需人工核对', evidenceRefs: [] }],
  };
  const block = assembleBlock(draft);
  const bodyOnly = block.text.split('> [!question]-')[0];
  assert.equal(PLACEHOLDER_PATTERN.test(bodyOnly), false, '正文主体必须干净');
  assert.ok(block.text.includes('需人工核对'), '待核实文字本身可以出现，不得为过断言而删除');
});

test('新块重复既有章节标题时不再制造第二个同名标题', () => {
  const before = '## 随堂笔记\n\n### 共集电极电路\n\n第一段。\n';
  const after = mergeIntoNote(before, { text: '### 共集电极电路\n\n第二段。\n' });
  assert.equal((after.match(/### 共集电极电路/g) || []).length, 1);
  assert.ok(after.includes('第二段。'));
  assert.deepEqual(validateAssembly(before, after), { ok: true });
});

test('同一新块内部重复标题也只保留一个', () => {
  const before = '## 随堂笔记\n\n### 开头\n\n甲。\n';
  const after = mergeIntoNote(before, { text: '### 乙\n\n乙一。\n\n### 乙\n\n乙二。\n' });
  assert.equal((after.match(/### 乙/g) || []).length, 1);
  assert.ok(after.includes('乙一。') && after.includes('乙二。'));
});

test('公式定界符统一成 Obsidian 可渲染的 $ / $$', () => {
  const { normalizeMathDelimiters } = require('../note/markdown-assembler');
  const input = '行内 \\(a^2+b^2\\) 与块级 \\[\\frac{a}{b}\\]。\n\n```\n\\(代码里不动\\)\n```\n';
  const out = normalizeMathDelimiters(input);
  assert.ok(out.includes('$a^2+b^2$'));
  assert.ok(out.includes('$$\n\\frac{a}{b}\n$$'));
  assert.ok(out.includes('\\(代码里不动\\)'));
});

test('标点或空格不同但归一化相同的标题按同一标准去重，正文全部保留', () => {
  const before = '## 随堂笔记\n\n### 共射电路实例：增益与输入电阻\n\n原有用。\n';
  const incoming = '### 共射电路实例: 增益与输入电阻\n\n新推导。\n\n新的正文第二段。\n';
  const after = mergeIntoNote(before, { text: incoming });
  assert.equal((after.match(/增益与输入电阻/g) || []).length, 1, '只保留一个标题');
  assert.ok(after.includes('新推导。'), '重复标题之后的正文必须保留');
  assert.ok(after.includes('新的正文第二段。'));
  assert.ok(after.includes('原有用。'));
  assert.deepEqual(validateAssembly(before, after), { ok: true });
});

test('编号不同但归一化相同的标题不会产生第二个章节', () => {
  const before = '## 随堂笔记\n\n### 2.1 与运算\n\n原有用。\n';
  const after = mergeIntoNote(before, { text: '### 与运算\n\n补充。\n' });
  assert.equal((after.match(/### .*与运算/g) || []).length, 1);
  assert.ok(after.includes('补充。'));
  assert.deepEqual(validateAssembly(before, after), { ok: true });
});

test('CONTINUE 草稿自带重复标题时并入已有章节且不丢正文', () => {
  const before = '## 随堂笔记\n\n### 共基电路：三项指标\n\n指标表。\n';
  const block = assembleBlock({
    section: { action: SECTION_ACTION.CONTINUE, sectionId: 'sec-common-base' },
    markdown: '### 共基电路: 三项指标\n\n补充结论。\n',
    evidenceRefs: ['sub-001'],
  });
  const after = mergeIntoNote(before, block);
  assert.equal((after.match(/三项指标/g) || []).length, 1);
  assert.ok(after.includes('补充结论。'));
  assert.ok(after.includes('指标表。'));
  assert.deepEqual(validateAssembly(before, after), { ok: true });
});

test('真正不同的知识章节不会被错误合并', () => {
  const before = '## 随堂笔记\n\n### 与运算\n\n原有用。\n';
  const after = mergeIntoNote(before, { text: '### 或运算\n\n新章节。\n' });
  assert.equal((after.match(/^### /gm) || []).length, 2, '两个不同章节都必须保留');
  assert.ok(after.includes('### 或运算'));
  assert.ok(after.includes('新章节。'));
  assert.deepEqual(validateAssembly(before, after), { ok: true });
});

test('代码围栏里的标题不参与去重', () => {
  const before = '## 随堂笔记\n\n### 示例\n\n原有用。\n';
  const after = mergeIntoNote(before, { text: '```md\n### 示例\n```\n\n正文。\n' });
  assert.ok(after.includes('```md\n### 示例\n```'), '围栏内标题必须原样保留');
  assert.ok(after.includes('正文。'));
});

test('历史笔记已有重复标题时不阻断新章节，仍拦截本批新引入的重复', () => {
  const legacy = '## 随堂笔记\n\n### 缓冲级概念\n\n旧文一。\n\n### 缓冲级概念\n\n旧文二。\n';
  const appended = mergeIntoNote(legacy, { text: '### 反馈\n\n新内容。\n' });
  assert.ok(appended.includes('旧文一。') && appended.includes('旧文二。'));
  assert.ok(appended.includes('### 反馈') && appended.includes('新内容。'));
  assert.deepEqual(validateAssembly(legacy, appended), { ok: true });

  const duplicateNew = `${legacy}\n### 反馈\n\n新一。\n\n### 反馈\n\n新二。\n`;
  assert.equal(validateAssembly(legacy, duplicateNew).ok, false);
  assert.match(validateAssembly(legacy, duplicateNew).reason, /章节标题重复/);
});

test('重复的三级标题折叠到首次出现处，正文全部保留且不跨全课总结合并', () => {
  const raw = [
    '---', 'video: x', '---', '',
    '## 全课总结', '', '### 深度负反馈计算', '总结里的闭环增益结论。', '',
    '## 随堂笔记', '',
    '### 深度负反馈计算', '', '', '### 深度负反馈计算', '第一段讲解 A 与 F。', '',
    '### 输入端口识别', '### 深度负反馈计算', '第二段例题推导。', '',
    '### 深度负反馈计算', '## 其他', '### 深度负反馈计算', '其他章节同名标题不受影响。',
  ].join('\n');
  const collapsed = collapseDuplicateHeadings(raw);
  assert.equal((collapsed.match(/^### 深度负反馈计算$/gm) || []).length, 3, '每个 ## 作用域最多保留一个同名标题');
  assert.match(collapsed, /第一段讲解 A 与 F/);
  assert.match(collapsed, /第二段例题推导/);
  assert.doesNotMatch(collapsed, /### 输入端口识别/, '空标题应被移除');
  assert.ok(collapsed.indexOf('总结里的闭环增益结论') < collapsed.indexOf('第一段讲解'));
  const check = validateAssembly(raw, collapsed);
  assert.equal(check.ok, true, check.reason || '折叠重复标题不能被视为覆盖历史正文');
});
