'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  existingSections, titleKey, normalizeSection, assembleBlock, mergeIntoNote, validateAssembly, NOTE_HEADING,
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

/* ------------------------------------------------------------------------ */
/* uncertainClaims 的渲染出口（F-01）                                       */
/* ------------------------------------------------------------------------ */
/*
 * 缺陷背景：这个字段 2.0 起就存在，但既没有渲染出口也进不了正文——
 * 等于模型按提示词诚实标注的东西全部落进没人看的地方。
 * 现在它有确定出口：本段正文之后的折叠 callout。选 callout 而不是
 * "只在插件 UI 里显示"，是因为笔记要能在关掉插件后照常读。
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
  // 护栏（ai/formula-guard）已把"公式被改写"写在那段正文末尾原位。
  // 再汇总一遍会让同一件事出现两次，且末尾这份对不上具体哪条公式。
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
/* 正文占位语回归（F-01 的验收断言）                                        */
/* ------------------------------------------------------------------------ */
/*
 * 用户看到的缺陷原文是"（此处板书不清，待核对）"这类夹在知识句子中间的旁白。
 * 它来自提示词的显式指令（follow-note.js 旧版第 35/44/57/158/187 行），
 * 不是模型的偶发习惯。这组断言守两件事：
 *   1) 走完整条组装链路后，正文里不再出现这类占位语；
 *   2) 合法的"缺口交代"（\cdots、待核实 callout）不被误杀。
 * 只查第 1 条会让修复退化成"把待核实内容也一起删掉"。
 */

const PLACEHOLDER_PATTERN = /此处板书不清|待核对|图没看清/;

test('真实链路组装出的正文不含"此处板书不清/待核对/图没看清"', () => {
  const draft = {
    section: { action: SECTION_ACTION.START, sectionId: 'sec-3', title: '静电场的高斯定律' },
    // 新口径下的正文：缺口用 \cdots 原地留白，不夹旁白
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
  // 负向保护：缺口本身与待核实内容必须都还在，不能被"清理占位语"顺手删掉
  assert.ok(block.text.includes('\\cdots'), '缺口保留写法不能被误杀');
  assert.ok(block.text.includes('> [!question]- 待核实'), '待核实区块必须存在');
  assert.ok(block.text.includes('未见 $dz$'), '待核实内容要完整');
  assert.equal(validateAssembly(NOTE, merged).ok, true, '组装校验仍须通过');
});

test('待核实区块里的"待核对"式措辞不会被误判为正文占位语', () => {
  // 反向保护：callout 内是结构化信息的自然语言表述，它和正文旁白不是一回事。
  // 断言只针对正文主体，否则下一步就会有人为了"断言通过"把待核实内容删掉。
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
