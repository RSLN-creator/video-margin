'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  renderCards, validateCards, buildCardsFile, preserveExistingCardState, parseExistingGeneratedCards, sanitizeCardText, deservesOutputCard, MAX_CARDS_PER_COURSE,
} = require('../note/cards');

const units = [
  {
    kind: 'concept',
    name: '与运算',
    definition: '两者都为 1 时结果为 1',
    conditions: '二值逻辑',
    derivation: '由真值表可得',
    atMs: 120000,
  },
  {
    kind: 'formula',
    name: 'Y = A·B',
    expression: '$Y = A\\cdot B$',
    conditions: '两个输入',
    atMs: 130000,
  },
  {
    kind: 'example',
    name: '交集例题',
    question: '求 A∩B',
    steps: '先画文氏图',
    atMs: 140000,
  },
  {
    kind: 'concept',
    name: '补集',
    definition: '不属于该集合的元素',
    atMs: 150000,
  },
];

test('记忆卡每单元一张，输出卡只在有可回答的证据时出', () => {
  const { cards } = renderCards(units, { deck: '数字逻辑' });
  const recall = cards.filter((c) => c.kind === 'recall');
  const output = cards.filter((c) => c.kind === 'output');
  assert.equal(recall.length, 4, '四个单元四张记忆卡');
  // 与运算有定义+推导、例题有课堂步骤、补集只有定义 → 2 张输出卡；
  // 公式只有条件，没有推导/步骤，不让问面超出答案证据。
  assert.equal(output.length, 2);
});

test('只讲某个定义、无条件的单元不出输出卡', () => {
  assert.equal(deservesOutputCard({ kind: 'concept', name: '补集', definition: '不属于' }), false);
  assert.equal(deservesOutputCard({ kind: 'concept', name: '与运算', conditions: '二值' }), false,
    '只有条件、没有定义时，问“解释概念”没有答案');
  assert.equal(deservesOutputCard({ kind: 'concept', name: '与运算', definition: '两者都为 1', conditions: '二值' }), true);
  assert.equal(deservesOutputCard({ kind: 'formula', name: 'f', expression: '$E=mc^2$', conditions: '真空' }), false,
    '公式只有条件时，问“推导成立过程”没有答案');
  assert.equal(deservesOutputCard({ kind: 'formula', name: 'f', expression: '$E=mc^2$', derivation: '由能量守恒', conditions: '真空' }), false,
    '公式记忆卡已经问推导/条件，再出输出卡会重复');
  assert.equal(deservesOutputCard({ kind: 'example', name: '例 1' }), false, '只有例题标题没有课堂解题步骤，不应生成输出卡');
  assert.equal(deservesOutputCard({ kind: 'example', name: '例 1', steps: '先依据题设建立高斯面并应用高斯定理', status: 'completed' }), true);
});

test('卡片数量由单元决定，不乘固定系数', () => {
  const one = renderCards([{ kind: 'concept', name: '单个概念', definition: 'x' }]);
  assert.equal(one.cards.length, 1, '一个纯定义单元只出一张');

  const two = renderCards([
    { kind: 'concept', name: 'a', definition: 'x' },
    { kind: 'concept', name: 'b', definition: 'y' },
  ]);
  assert.equal(two.cards.length, 2);
});

test('空名称单元被跳过并记录原因', () => {
  const { cards, skipped } = renderCards([{ kind: 'concept', name: '  ' }], {});
  assert.equal(cards.length, 0);
  assert.equal(skipped[0].reason, 'NO_NAME');
});

test('缺答案的单元不生成卡，不生成空背面', () => {
  const { cards, skipped } = renderCards([{ kind: 'concept', name: '无答案概念' }]);
  assert.equal(cards.length, 0);
  assert.equal(skipped[0].reason, 'EMPTY_RECALL_CARD');
});

test('卡片文本中的孤立问号被替换，避免 SR 误判分隔符', () => {
  const cleaned = sanitizeCardText('第一行\n?\n第二行');
  assert.ok(!cleaned.split('\n').some((line) => line.trim() === '?'));
  assert.ok(cleaned.includes('？'));
});

test('卡片文本折叠连续空行——SR 多行卡不允许空行', () => {
  assert.equal(sanitizeCardText('a\n\n\n\nb'), 'a\n\nb');
});

test('生成的文件带 #flashcards 牌组标签，否则 SR 不认', () => {
  const { cards } = renderCards(units, { deck: '数字逻辑' });
  const file = buildCardsFile({ cards, deck: '数字逻辑', courseTitle: '数字逻辑', notePath: 'Video Notes/数字逻辑.md' });
  assert.ok(file.includes('#flashcards/数字逻辑'), '课程牌组标签必须位于第一张卡之前');
  assert.ok(file.includes('[[Video Notes/数字逻辑.md]]'));
});

test('生成后校验：分隔符数 = 卡数，无空答案', () => {
  const { cards } = renderCards(units, { deck: 'x' });
  const file = buildCardsFile({ cards, deck: 'x' });
  const result = validateCards(file, cards.length);
  assert.equal(result.ok, true, result.reasons.join('; '));
  assert.equal(result.detectedCount, cards.length);
});

test('校验能发现卡数不一致', () => {
  const { cards } = renderCards(units, { deck: 'x' });
  const file = buildCardsFile({ cards, deck: 'x' });
  const result = validateCards(file, cards.length + 3);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.includes('不一致')));
});

test('校验能发现缺少牌组标签', () => {
  const result = validateCards('# 没有标签\n\n问题\n?\n答案', 1);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.includes('#flashcards')));
});

test('超过硬上限时截断并标记', () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ kind: 'concept', name: `概念${i}`, definition: 'x' }));
  const result = renderCards(many, {});
  assert.equal(result.truncated, true);
  assert.ok(result.cards.length <= MAX_CARDS_PER_COURSE);
});

test('截断优先保留例题与公式', () => {
  const many = [
    ...Array.from({ length: 60 }, (_, i) => ({ kind: 'concept', name: `概念${i}`, definition: 'x' })),
    { kind: 'example', name: '关键例题', question: '关键例题的完整题干与求解目标', steps: '先根据已知条件选择合适的高斯面，再应用高斯定理求解', status: 'completed' },
  ];
  const result = renderCards(many, {});
  assert.ok(result.cards.some((c) => c.front.includes('关键例题')));
});

test('61 个单卡单元在 60 张预算内产出 60 张，而不是固定砍半到 30 张', () => {
  const many = Array.from({ length: 61 }, (_, i) => ({
    kind: 'concept', name: `单卡概念${i}`, definition: `第 ${i} 个概念的定义句。`,
  }));
  const result = renderCards(many, { maxCards: 60 });
  assert.equal(result.cards.length, 60, '预算允许 60 张就不能只产出 30 张');
  assert.equal(result.truncated, true);
  assert.equal(result.omitted.length, 1, '超出的 1 个单元必须可追溯');
  assert.equal(result.omitted[0].reason, 'BUDGET');
});

test('单卡与双卡混合时按实际成本分配预算，不超限也不无故少产出', () => {
  const double = Array.from({ length: 29 }, (_, i) => ({
    kind: 'concept', name: `双卡概念${i}`, definition: `定义 ${i}。`, conditions: `条件 ${i}。`,
  }));
  const single = Array.from({ length: 2 }, (_, i) => ({
    kind: 'concept', name: `单卡概念${i}`, definition: `定义 ${i}。`,
  }));
  const result = renderCards([...double, ...single], { maxCards: 60 });
  assert.equal(result.cards.length, 60);
  assert.equal(result.truncated, false);
  assert.equal(result.omitted.length, 0);
});

test('预算截断在文件末尾列出待补卡，且不产生额外问答分隔符', () => {
  const many = Array.from({ length: 5 }, (_, i) => ({
    kind: 'concept', name: `待补概念${i}`, definition: `定义 ${i}。`,
  }));
  const result = renderCards(many, { maxCards: 2 });
  assert.equal(result.cards.length, 2);
  assert.equal(result.omitted.length, 3);
  const file = buildCardsFile({ cards: result.cards, deck: 'x', omitted: result.omitted });
  assert.match(file, /## 待补卡/);
  assert.match(file, /待补概念2/);
  assert.equal(validateCards(file, result.cards.length).ok, true);
});

test('概念条件题的答案必须包含条件，且不追问没有证据的后果', () => {
  const { cards } = renderCards([{
    kind: 'concept', name: '线性介质', conditions: '介质线性、各向同性且均匀',
  }]);
  const recall = cards.find((c) => c.kind === 'recall');
  assert.ok(recall, '只有条件的单元也应出记忆卡');
  assert.match(recall.front, /成立条件/);
  assert.doesNotMatch(recall.front, /不满足时会怎样/, '没有失效后果证据时不得追问');
  assert.match(recall.back, /介质线性、各向同性且均匀/);
  assert.match(recall.back, /成立条件/);
});

test('概念关系题的答案必须包含关系，不能只给定义', () => {
  const { cards } = renderCards([{
    kind: 'concept', name: '电位移矢量', definition: '描述介质中电场的辅助矢量。',
    relations: '与电场强度、极化强度通过本构关系相连',
  }]);
  const recall = cards.find((c) => c.kind === 'recall');
  assert.ok(recall);
  assert.match(recall.front, /相关|关系/);
  assert.match(recall.back, /极化强度/);
  assert.match(recall.back, /关系/);
});

test('同名冲突单元在卡片头标记待复核', () => {
  const { cards } = renderCards([{
    kind: 'concept', name: '适用条件', definition: '适用于均匀介质中的静电场计算。',
    conflict: true, conflictWith: ['other-unit'],
  }]);
  const file = buildCardsFile({ cards, deck: 'x' });
  assert.match(file, /待复核/);
  assert.equal(cards[0].conflict, true);
});

test('冲突卡的「待复核」头不破坏解析与 SR 排期保留', () => {
  const schedule = '<!--SR:!2026-12-10,1,250-->';
  const cards = [{
    kind: 'recall', unitKind: 'concept', front: '适用条件是什么？', back: '均匀介质。',
    conflict: true, scheduleComments: [schedule],
  }];
  const file = buildCardsFile({ cards, deck: 'x' });
  const parsed = parseExistingGeneratedCards(file);
  assert.equal(parsed.length, 1, '待复核不能把整条卡从解析器里弄丢');
  assert.deepEqual(parsed[0].scheduleComments, [schedule]);

  const preserved = preserveExistingCardState(
    [{ ...cards[0], scheduleComments: [] }],
    file,
  );
  assert.equal(preserved.preservedScheduleCards, 1, '重建时必须带回原 SR 排期');
});

test('公式只出记忆卡，不再出同义的推导输出卡', () => {
  const { cards } = renderCards([{
    kind: 'formula', name: 'f', expression: '$E=mc^2$', conditions: '真空', derivation: '由能量守恒得到',
  }]);
  assert.equal(cards.filter((c) => c.kind === 'output').length, 0);
  const recall = cards.find((c) => c.kind === 'recall');
  assert.match(recall.front, /适用条件与推导要点/);
  assert.ok(recall.back.includes('真空'));
  assert.ok(recall.back.includes('能量守恒'));
});


test('概念输出卡只问答案里真有的字段', () => {
  const { cards } = renderCards([{
    kind: 'concept', name: '电势', definition: '单位正电荷的电势能。',
    relations: '电场是电势的负梯度。', conditions: '仅适用于静电场。',
    derivation: '由保守力做功与路径无关引入。',
  }]);
  const output = cards.find((c) => c.kind === 'output');
  assert.match(output.front, /关系/);
  assert.match(output.front, /适用条件/);
  assert.match(output.front, /推导/);
  assert.ok(output.back.includes('单位正电荷的电势能'));
  assert.ok(output.back.includes('负梯度'));
  assert.ok(output.back.includes('仅适用于静电场'));
  assert.ok(output.back.includes('保守力做功'));
});

test('概念只有条件时只出记忆卡，不出无法回答的输出卡', () => {
  const { cards } = renderCards([{ kind: 'concept', name: '电势', conditions: '仅适用于静电场。' }]);
  assert.equal(cards.filter((c) => c.kind === 'output').length, 0);
  assert.equal(cards.filter((c) => c.kind === 'recall').length, 1);
});

test('概念只有定义时记忆卡不问没有证据的「物理意义」', () => {
  const { cards } = renderCards([{ kind: 'concept', name: '电势', definition: '单位正电荷的电势能。' }]);
  const recall = cards.find((c) => c.kind === 'recall');
  assert.equal(/物理意义/.test(recall.front), false);
  assert.match(recall.front, /定义是什么/);
  assert.ok(recall.back.includes('单位正电荷的电势能'));
});

test('例题问题呈现题目材料并考查求解过程，不在问句和答案中重复题干', () => {
  const { cards } = renderCards([{
    kind: 'example', name: '点电荷场强分布', question: '求点电荷的电场强度分布',
    steps: '利用球对称性，选择以点电荷为球心的球面作为高斯面。',
  }]);
  const recall = cards.find((card) => card.kind === 'recall');
  assert.ok(recall);
  // 题干必须以原文出现且只出现一次：它是材料，不是问题。
  assert.match(recall.front, /求点电荷的电场强度分布/);
  assert.equal((recall.front.match(/求点电荷的电场强度分布/g) || []).length, 1);
  // 问句本身要指向"怎么解"，不能只剩材料或让用户复述题目。
  assert.match(recall.front, /独立求解/);
  // "题目材料："是照抄课本的口语标签，必须去掉；问句直接从材料进入求解动作。
  assert.equal(/题目材料：/.test(recall.front), false, '不得再出现"题目材料："前缀');
  assert.equal(recall.back.includes('题目：'), false);
  assert.match(recall.back, /球对称性/);
});

test('没有课堂步骤的例题不产生空洞卡片', () => {
  const result = renderCards([{ kind: 'example', name: '例题1', question: '求场强' }]);
  assert.equal(result.cards.length, 0);
  assert.equal(result.skipped[0].reason, 'EXAMPLE_WITHOUT_CLASSROOM_STEPS');
});

test('概念卡显示课程与章节上下文', () => {
  const { cards } = renderCards([{
    kind: 'concept', name: '极化强度', definition: '单位体积内电偶极矩的矢量和',
    conditions: '在线性均匀介质中', courseTitle: '电磁场与电磁波',
    sectionPath: ['静电场', '电介质'],
  }]);
  const recall = cards.find((card) => card.kind === 'recall');
  assert.match(recall.front, /电磁场与电磁波/);
  assert.match(recall.front, /静电场.*电介质/);
  assert.match(recall.front, /极化强度/);
  assert.doesNotMatch(recall.front, /^极化强度 是什么/);
});

test('卡片文件按章节分组并保留课程归属', () => {
  const { cards } = renderCards([
    { kind: 'concept', name: '电通量', definition: '电场强度在某个面上的面积分', courseTitle: '电磁场', sectionPath: ['静电场'] },
    { kind: 'concept', name: '极化强度', definition: '单位体积内电偶极矩的矢量和', courseTitle: '电磁场', sectionPath: ['静电场', '电介质'] },
  ]);
  const file = buildCardsFile({ cards, deck: '电磁场', courseTitle: '电磁场' });
  assert.match(file, /## 静电场/);
  assert.match(file, /## 静电场 \/ 电介质/);
  assert.match(file, /电磁场 · 静电场/);
});


test('卡片保留实际截图与可信的 Bilibili 时间回看链接', () => {
  const { cards } = renderCards([{
    kind: 'concept',
    name: '极化强度',
    definition: '单位体积内电偶极矩的矢量和',
    courseTitle: '电磁场与电磁波',
    courseId: 'course-bv1',
    sectionPath: ['静电场', '电介质'],
    unitId: 'concept-7',
    atMs: 671000,
    lastSeenMs: 720000,
    sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=3',
    imagePaths: ['Video Notes/_assets/BV1xx/diagram.png'],
  }]);
  const file = buildCardsFile({
    cards,
    deck: '电磁场与电磁波',
    courseTitle: '电磁场与电磁波',
    courseId: 'course-bv1',
    sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=3',
  });
  assert.ok(file.includes('![[Video Notes/_assets/BV1xx/diagram.png]]'));
  assert.equal(cards[0].firstSeenMs, 671000);
  assert.equal(cards[0].lastSeenMs, 720000);
  assert.match(file, /firstSeenMs:671000/);
  assert.match(file, /lastSeenMs:720000/);
  assert.match(file, /回看课堂 11:11/);
  assert.match(file, /[?&]t=671/);
  assert.match(file, /id:course-bv1:concept-7:recall/);
});

test('卡片保留章节、概念与父概念 ID 元数据且不改变现有稳定卡片 ID', () => {
  const { cards } = renderCards([{
    kind: 'concept',
    name: '极化强度',
    definition: '单位体积内电偶极矩的矢量和',
    courseTitle: '电磁场与电磁波',
    courseId: 'course-bv1',
    sectionPath: ['静电场', '电介质'],
    sectionId: 'sec-dielectric-1',
    conceptId: 'concept-7',
    parentConceptId: 'concept-2',
    unitId: 'concept-7',
  }]);
  assert.equal(cards[0].sectionId, 'sec-dielectric-1');
  assert.equal(cards[0].conceptId, 'concept-7');
  assert.equal(cards[0].parentConceptId, 'concept-2');
  const file = buildCardsFile({ cards, deck: '电磁场与电磁波', courseTitle: '电磁场与电磁波' });
  assert.match(file, /id:course-bv1:concept-7:recall/);
  assert.match(file, /sectionId:sec-dielectric-1/);
  assert.match(file, /conceptId:concept-7/);
  assert.match(file, /parentConceptId:concept-2/);
});

test('HTML 注释中的层级 ID 会被清理，不能提前终止卡片元数据注释', () => {
  const { cards } = renderCards([{
    kind: 'concept',
    name: '介质定义',
    definition: '描述介质在电场中极化行为的物理量',
    courseId: 'course--unsafe',
    unitId: 'concept-->7',
    sectionId: 'sec-->dielectric',
    conceptId: 'concept-->7',
    parentConceptId: 'parent-->1',
  }]);
  const file = buildCardsFile({ cards, deck: 'test' });
  const comment = file.split('\n').find((line) => line.includes('<!-- vm-card:'));
  assert.ok(comment);
  assert.equal((comment.match(/-->/g) || []).length, 1, '只能在完整注释结尾出现一次闭合符');
  assert.match(comment, /sectionId:sec__dielectric_[a-f0-9]{16}/);
  assert.match(comment, /conceptId:concept__7_[a-f0-9]{16}/);
  assert.match(comment, /parentConceptId:parent__1_[a-f0-9]{16}/);
});

test('长课程 ID 和被清理成相同文本的课程 ID 不会生成碰撞 marker', () => {
  const { cards } = renderCards([
    {
      kind: 'concept',
      name: '电通量',
      definition: '电场强度在某个面上的面积分',
      courseId: '课程/甲',
      unitId: 'concept-1',
    },
    {
      kind: 'concept',
      name: '磁通量',
      definition: '磁感应强度在某个面上的面积分',
      courseId: '课程/乙',
      unitId: 'concept-1',
    },
    {
      kind: 'concept',
      name: '极化强度',
      definition: '单位体积内电偶极矩的矢量和',
      courseId: 'c'.repeat(96),
      unitId: 'concept-1',
    },
    {
      kind: 'concept',
      name: '电容率',
      definition: '描述介质极化与电场关系的物理量',
      courseId: 'c'.repeat(96),
      unitId: 'concept-2',
    },
  ]);
  const file = buildCardsFile({ cards, deck: 'test' });
  const markerIds = (content) => content.split('\n')
    .filter((line) => line.includes('<!-- vm-card:'))
    .map((line) => / id:([^ ]+)/.exec(line)?.[1] || '');
  const ids = markerIds(file);
  assert.equal(ids.length, 4);
  assert.equal(new Set(ids).size, 4);
  assert.ok(ids.every((id) => id.length <= 100));
  assert.deepEqual(ids, markerIds(buildCardsFile({ cards, deck: 'test' })));
});

test('缺真实时间不伪造回看链接，非 Bilibili URL 不生成本站链接', () => {
  const { cards } = renderCards([
    { kind: 'concept', name: '没有时间', definition: '这是一个足够具体的定义内容', sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD' },
    { kind: 'concept', name: '外部地址', definition: '这是另一个足够具体的定义内容', atMs: 10000, sourceUrl: 'https://example.com/video' },
  ]);
  const file = buildCardsFile({ cards, deck: 'test' });
  assert.equal((file.match(/回看课堂/g) || []).length, 0);
});

test('卡片图片路径拒绝 vault 外部路径与路径穿越', () => {
  const { cards } = renderCards([{
    kind: 'concept', name: '电路定理', definition: '该定理描述满足条件的电路关系',
    imagePaths: ['/outside.png', '../outside.png', 'Video Notes/good.webp'],
  }]);
  const file = buildCardsFile({ cards, deck: 'test' });
  assert.ok(file.includes('![[Video Notes/good.webp]]'));
  assert.doesNotMatch(file, /outside\.png/);
});


test('牌组按课程/章节使用层级标签，标签切换只影响后续卡片', () => {
  const { cards } = renderCards([
    { kind: 'concept', name: '电通量', definition: '电场强度在某个面上的面积分', sectionPath: ['静电场'] },
    { kind: 'concept', name: '高斯定理', definition: '闭合面电通量等于面内净电荷除以真空介电常数', sectionPath: ['静电场'] },
    { kind: 'concept', name: '极化强度', definition: '单位体积内电偶极矩的矢量和', sectionPath: ['静电场', '电介质'] },
    { kind: 'concept', name: '电容率', definition: '描述介质极化与电场关系的物理量', sectionPath: ['静电场', '电介质'] },
    { kind: 'concept', name: '磁感应强度', definition: '描述磁场强弱和方向的矢量物理量', sectionPath: ['恒定磁场'] },
  ]);
  const file = buildCardsFile({ cards, deck: '电磁场与电磁波', courseTitle: '电磁场与电磁波' });
  const lines = file.split('\n');
  const tags = lines.filter((line) => line.startsWith('#flashcards/'));

  // 课程根标签必须在**文件第一行**。
  // 真机实测：先前标签放在标题/来源/说明之后（第 7 行），Spaced Repetition 完全不解析
  // 这份文件——fullDeckTree 里没有本课程牌组，卡片一张都不进复习队列。
  // 同一个 Vault 里能被识别的旧卡片文件，标签也在第 1 行。
  assert.equal(lines[0], '#flashcards/电磁场与电磁波',
    '课程根标签必须是第一行，否则 SR 不会把文件解析成卡片');

  assert.deepEqual(tags, [
    '#flashcards/电磁场与电磁波',
    '#flashcards/电磁场与电磁波 #flashcards/电磁场与电磁波/静电场',
    '#flashcards/电磁场与电磁波 #flashcards/电磁场与电磁波/静电场/电介质',
    '#flashcards/电磁场与电磁波 #flashcards/电磁场与电磁波/恒定磁场',
  ]);
  assert.ok(file.indexOf('#flashcards/电磁场与电磁波/静电场') < file.indexOf('电通量'));
  assert.ok(file.indexOf('#flashcards/电磁场与电磁波/静电场/电介质') < file.indexOf('极化强度'));
  assert.ok(file.indexOf('#flashcards/电磁场与电磁波/恒定磁场') < file.indexOf('磁感应强度'));
});

test('章节牌组标签清理路径分隔与空白，避免意外创建额外层级', () => {
  const { deckTagForSection } = require('../note/cards');
  assert.equal(deckTagForSection('课程-1', ['静电场 / 电介质', '电容率']), '#flashcards/课程-1 #flashcards/课程-1/静电场-电介质/电容率');
  assert.equal(deckTagForSection('', ['静电场']), '#flashcards');
});


test('regenerating a reviewed card keeps its exact SM-2/FSRS schedule comments and legacy unit ID', () => {
  const unit = {
    kind: 'concept',
    name: '电场强度',
    definition: '电场中某点单位正试探电荷受到的力。',
    conditions: '静电场中。',
    sectionPath: ['静电场'],
    sectionId: 'sec-static-field',
    conceptId: 'concept-rebuilt-a1b2c3d4e5f60718',
    unitId: 'concept-rebuilt-a1b2c3d4e5f60718',
    courseId: 'course-em',
    courseTitle: '电磁场',
  };
  const current = renderCards([unit], { deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em' }).cards;

  // Simulate a pre-stable-ID generated file that a learner has already reviewed.
  const oldCards = current.map((card) => ({
    ...card,
    unitId: 'concept-1',
    sourceUnitId: '',
    scheduleComments: [card.kind === 'recall'
      ? '<!--SR:!2026-12-12,4,250-->'
      : '<!--SR:!2026-12-20,12,260-->'],
  }));
  const oldFile = buildCardsFile({
    cards: oldCards, deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em',
  }).replace(/ sourceUnitId:[^\s]+/g, '');

  const migrated = preserveExistingCardState(current, oldFile);
  assert.equal(migrated.preservedUnitIds, 2, 'both new card types should keep the old unit identity');
  assert.equal(migrated.preservedScheduleCards, 2, 'both reviewed cards should keep their SR state');
  assert.ok(migrated.cards.every((card) => card.unitId === 'concept-1'));
  assert.deepEqual(migrated.cards.map((card) => card.scheduleComments), [
    ['<!--SR:!2026-12-12,4,250-->'],
    ['<!--SR:!2026-12-20,12,260-->'],
  ]);

  const rebuilt = buildCardsFile({
    cards: migrated.cards, deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em',
  });
  assert.match(rebuilt, /<!--SR:!2026-12-12,4,250-->/);
  assert.match(rebuilt, /<!--SR:!2026-12-20,12,260-->/);
  assert.match(rebuilt, /sourceUnitId:concept-rebuilt-a1b2c3d4e5f60718/);
  assert.match(rebuilt, /id:course-em:concept-1:recall/);

  // On the following regeneration, the explicit sourceUnitId alias survives.
  const nextGeneration = renderCards([unit], { deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em' }).cards;
  const secondMigration = preserveExistingCardState(nextGeneration, rebuilt);
  assert.equal(secondMigration.preservedUnitIds, 2);
  assert.equal(secondMigration.preservedScheduleCards, 2);
  assert.ok(secondMigration.cards.every((card) => card.unitId === 'concept-1'));
});

test('legacy schedule migration refuses ambiguous duplicate matches and changed questions', () => {
  // 这个单元必须同时出 recall 与 output 两张卡，否则后面"两份旧副本 = 4 条记录"的
  // 歧义构造根本不成立：概念单元只有带 conditions/relations/derivation 时才出 output 卡
  // （见 note/cards.js 的 deservesOutputCard）。缺条件时一份只有 1 张，
  // 断言 4 条会误报成解析器漏读。
  const unit = {
    kind: 'concept', name: '电势', definition: '单位正电荷的电势能。',
    conditions: '仅适用于静电场，且取无穷远为零势点。',
    sectionPath: ['静电场'], sectionId: 'sec-static-field',
    unitId: 'concept-rebuilt-1111111111111111',
    courseId: 'course-em', courseTitle: '电磁场',
  };
  const current = renderCards([unit], { deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em' }).cards;
  assert.equal(current.length, 2, '前置：该单元应产出 recall + output 两张卡');
  const oldBase = renderCards([{ ...unit, unitId: 'concept-1', sourceUnitId: '' }], {
    deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em',
  }).cards;
  const first = buildCardsFile({
    cards: oldBase.map((card) => ({ ...card, scheduleComments: ['<!--SR:!2026-12-12,4,250-->'] })),
    deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em',
  })
    .replace(/ sourceUnitId:[^\s]+/g, '')
    .replace(/ unitId:[^\s]+/g, '')
    .replace(/ conceptId:[^\s]+/g, '');
  const duplicated = first.replace(/id:course-em:concept-1:(recall|output)/g, 'id:course-em:concept-2:$1');

  const parsedLegacy = parseExistingGeneratedCards(first + '\n' + duplicated);
  assert.equal(parsedLegacy.length, 4, 'the legacy parser must find recall/output records from both copies');
  assert.deepEqual([...new Set(parsedLegacy.map((record) => record.unitId))].sort(), ['concept-1', 'concept-2']);
  const ambiguous = preserveExistingCardState(current, first + '\n' + duplicated);
  assert.equal(ambiguous.ambiguousMatches, 1, 'ambiguity is reported per source unit, not per recall/output card');
  assert.ok(ambiguous.cards.every((card) => card.unitId.startsWith('concept-rebuilt-')));
  assert.ok(ambiguous.cards.every((card) => card.scheduleComments.length === 0));

  const changed = preserveExistingCardState(
    current.map((card) => ({ ...card, front: card.front + '（新问题）' })),
    first,
  );
  assert.equal(changed.preservedScheduleCards, 0);
  assert.ok(changed.cards.every((card) => card.scheduleComments.length === 0));
});


test('legacy cards without sectionId or sourceUnitId retain uniquely matched due comments', () => {
  const unit = {
    kind: 'formula',
    name: 'F = ma',
    expression: 'F = ma',
    conditions: '惯性参考系中，质量保持不变。',
    sectionPath: ['牛顿运动定律', '动力学'],
    sectionId: 'section-dynamics',
    unitId: 'formula-rebuilt-1111222233334444',
    courseId: 'course-mechanics',
  };
  const current = renderCards([unit], { deck: '力学', courseTitle: '力学', courseId: 'course-mechanics' }).cards;
  const legacy = current.map((card) => ({
    ...card,
    unitId: 'formula-1',
    sourceUnitId: '',
    scheduleComments: ['<!--SR:!2026-12-21,8,260-->'],
  }));
  let oldFile = buildCardsFile({
    cards: legacy, deck: '力学', courseTitle: '力学', courseId: 'course-mechanics',
  });
  oldFile = oldFile
    .replace(/ sectionId:[^\s]+/g, '')
    .replace(/ unitId:[^\s]+/g, '')
    .replace(/ sourceUnitId:[^\s]+/g, '');

  const migrated = preserveExistingCardState(current, oldFile);
  assert.equal(migrated.preservedScheduleCards, legacy.length);
  assert.ok(migrated.cards.every((card) => card.unitId === 'formula-1'));
  assert.ok(migrated.cards.every((card) => card.scheduleComments[0] === '<!--SR:!2026-12-21,8,260-->'));
});

test('legacy example IDs are recovered from the original card marker when metadata fields are absent', () => {
  const unit = {
    kind: 'example',
    name: '点电荷场强计算',
    question: '已知点电荷 q = 2 C，求 r = 3 m 处的场强。',
    steps: '利用库仑定律，代入电荷量与距离，求出场强。',
    sectionPath: ['静电场'],
    unitId: 'example-rebuilt-aabbccddeeff0011',
    courseId: 'course-em',
  };
  const current = renderCards([unit], { deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em' }).cards;
  const legacy = current.map((card) => ({
    ...card,
    unitId: 'example-rebuilt-1',
    sourceUnitId: '',
    scheduleComments: ['<!--SR:!2026-12-22,9,265-->'],
  }));
  let oldFile = buildCardsFile({
    cards: legacy, deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em',
  });
  oldFile = oldFile
    .replace(/ sectionId:[^\s]+/g, '')
    .replace(/ unitId:[^\s]+/g, '')
    .replace(/ sourceUnitId:[^\s]+/g, '')
    .replace(/ conceptId:[^\s]+/g, '');
  oldFile = oldFile.replace(/id:course-em:example-rebuilt-[^\s]+:(recall|output)/g,
    'id:course-em:example-rebuilt-1:$1');

  const migrated = preserveExistingCardState(current, oldFile);
  assert.equal(migrated.preservedScheduleCards, legacy.length);
  assert.ok(migrated.cards.every((card) => card.unitId === 'example-rebuilt-1'));
});

/* ------------------------------------------------------------------ */
/* 同名跨章节：不能合成一条，也不能丢章节归属（#38）                    */
/* ------------------------------------------------------------------ */

/*
 * 真实场景：同一门课在"静电场"和"电介质"两章各讲一次"电势"。
 * 这曾经被合并成一条，后果是后一章的定义整个消失、卡片也失去章节归属——
 * 而卡片正是靠章节路径决定放进哪个子牌组。修复前重建只产出 1 条，
 * 且 sectionPath 为空；修复后必须是 2 条、各自带自己的章节。
 *
 * 这里不只断言数量：还要求两章生成**不同**的稳定 ID，
 * 否则重新生成时两张卡会互相覆盖，复习排期照样会丢。
 */
test('同名概念在不同章节各自成卡，且章节归属与稳定身份都不相同', () => {
  const { rebuildFromMarkdown } = require('../domain/course-context');
  const { toStudyUnits } = require('../note/study-units');

  const markdown = [
    '## 随堂笔记',
    '### 静电场',
    '**电势**：描述单位正电荷在电场中某点具有的电势能。',
    '',
    '### 电介质',
    '**电势**：在介质中仍表示单位正电荷对应的电势能。',
  ].join('\n');

  const context = rebuildFromMarkdown(markdown, { courseId: 'course-em' });
  const potentials = context.concepts.filter((item) => item.name === '电势');
  assert.equal(potentials.length, 2, '同名概念跨章节必须各自保留一条，不能合并');
  assert.deepEqual(potentials.map((item) => item.sectionTitle), ['静电场', '电介质']);
  assert.notEqual(potentials[0].conceptId, potentials[1].conceptId,
    '同名跨章节的身份必须不同，否则重新生成会互相覆盖排期');

  const rendered = renderCards(toStudyUnits(context), {
    deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em',
  }).cards;
  assert.equal(rendered.length, 2, '两章各出一张卡');
  assert.deepEqual(rendered.map((card) => card.sectionPath), [['静电场'], ['电介质']],
    '每张卡必须带自己那一章的路径，子牌组归属依赖它');
});

test('用 ## 直接分章的笔记也保留章节归属（两种真实写法都要认）', () => {
  const { rebuildFromMarkdown } = require('../domain/course-context');
  const markdown = [
    '# 电磁场',
    '## 静电场',
    '**电势**：描述单位正电荷在电场中某点具有的电势能。',
    '',
    '## 电介质',
    '**电势**：在介质中仍表示单位正电荷对应的电势能。',
  ].join('\n');

  const context = rebuildFromMarkdown(markdown, { courseId: 'course-em' });
  const potentials = context.concepts.filter((item) => item.name === '电势');
  assert.equal(potentials.length, 2);
  assert.deepEqual(potentials.map((item) => item.sectionPath), [['静电场'], ['电介质']],
    'h2 本身是章节时不能被当成容器标题丢掉');
});

/* ------------------------------------------------------------------ */
/* 排期复用的边界：身份变了才重新开始（#38）                            */
/* ------------------------------------------------------------------ */

/*
 * 这里锁住的是**边界本身**，不是某个实现细节：
 *   - 身份（课程+章节+名字）不变 → 问题面也不变 → 排期必须保留。
 *     即便模型把定义正文改写了，考的还是同一个知识点，不该让用户重学。
 *   - 身份变了（术语改名、换章节）→ 是另一张卡 → 排期不能继承。
 *
 * 之所以值得单列：`card.front` 由身份数据唯一决定，所以 sourceUnitId 命中
 * 就等价于"问题面没变"。曾经设想过再比对一次 front，但那是永远不会触发的死条件。
 * 这条测试防止后人退化——要么改身份规则、要么改 front 规则，二者必须同步。
 */
test('身份不变则保留排期，身份变（改名/换章节）则重新开始', () => {
  const unit = {
    kind: 'concept', name: '电势', definition: '单位正电荷的电势能。',
    conditions: '仅适用于静电场。',
    sectionPath: ['静电场'], sectionId: 'sec-static-field',
    unitId: 'concept-rebuilt-aaaa1111', courseId: 'course-em', courseTitle: '电磁场',
  };
  const render = (u) => renderCards([u], {
    deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em',
  }).cards;
  const schedule = ['<!--SR:!2026-12-20,3,250-->'];
  const file = buildCardsFile({
    cards: render(unit).map((card) => ({ ...card, scheduleComments: schedule })),
    deck: '电磁场', courseTitle: '电磁场', courseId: 'course-em',
  });

  // 定义正文被模型改写，但术语与章节没变 → 仍是同一个知识点。
  const rewritten = preserveExistingCardState(render({ ...unit, definition: '改写后的定义正文。' }), file);
  assert.equal(rewritten.preservedScheduleCards, 2, '身份没变就不能让用户重新学同一个知识点');

  // 术语改名 → 不同身份 → 不复用旧排期。
  const renamed = preserveExistingCardState(
    render({ ...unit, name: '电位', unitId: 'concept-rebuilt-bbbb2222' }),
    file,
  );
  assert.equal(renamed.preservedScheduleCards, 0, '改名是另一张卡，不能继承旧到期日');
});

/*
 * 问句文案改版必须不丢排期。
 *
 * 例题卡曾以「题目材料：」开头，该前缀已去掉。改文案的直接风险是：
 * 问句变了 → 指纹变了 → 旧卡的 due 注释被当成"这是另一张卡"而丢弃。
 * 好在排期靠 sourceUnitId 关联，不靠问句文本；这条测试把该前提钉住。
 * 若将来有人把 front 也算进身份，这里会立刻红——那正是需要提醒的时刻。
 */
test('去掉「题目材料：」前缀后，旧卡的两张排期都完整保留', () => {
  const unit = {
    kind: 'example', name: '求 E', question: '已知 q=2C 求 2m 处 E。',
    steps: 'E=kq/r²。', sectionPath: ['静电场'], sectionId: 'sec-1',
    unitId: 'example-rebuilt-x1', courseId: 'course-em',
  };
  const current = renderCards([unit], { deck: 'd', courseTitle: 'd', courseId: 'course-em' }).cards;
  assert.equal(current.length, 2, '前置：例题应出 recall + output 两张');

  // 旧格式：两张卡的问句前面都带「题目材料：」。
  const legacyFile = [
    '#flashcards/d', '',
    '<!-- vm-card:1 id:c:example-rebuilt-x1:recall kind:recall sectionId:sec-1 unitId:example-rebuilt-x1 sourceUnitId:example-rebuilt-x1 -->',
    '**d · 静电场 · 记忆 · example**', '',
    `题目材料：${current[0].front}`, '?', current[0].back, '<!--SR:!2026-12-20,3,250-->', '',
    '<!-- vm-card:2 id:c:example-rebuilt-x1:output kind:output sectionId:sec-1 unitId:example-rebuilt-x1 sourceUnitId:example-rebuilt-x1 -->',
    '**d · 静电场 · 输出 · example**', '',
    `题目材料：${current[1].front}`, '?', current[1].back, '<!--SR:!2026-12-25,5,250-->', '',
  ].join('\n');

  const migrated = preserveExistingCardState(current, legacyFile);
  assert.equal(migrated.preservedScheduleCards, 2, '改文案不能让已评分的复习记录消失');
  assert.deepEqual(
    migrated.cards.map((card) => card.scheduleComments[0]),
    ['<!--SR:!2026-12-20,3,250-->', '<!--SR:!2026-12-25,5,250-->'],
    '两张卡各自的到期日要原样对应，不能串',
  );
  assert.ok(migrated.cards.every((card) => !/题目材料：/.test(card.front)), '新问句不再带旧前缀');
});

/* ------------------------------------------------------------------ */
/* 概念卡按"手上有哪份数据"提问，而不是一律问"是什么"（#38）           */
/* ------------------------------------------------------------------ */

/*
 * 概念卡曾一律问"这个概念是什么"，没有上下文，答案与问面都缺章节信息。
 * 但"更具体"不能靠编：只有在课堂记录真的给了条件或关系时才能问它们，
 * 否则答案会是空的——那正是"没有答案、没有考查价值的卡"。
 *
 * 这条测试锁的是**分支依据**：问什么由字段存在性决定，不由措辞决定。
 */
test('概念卡按 conditions / relations 分支提问，都缺时才退回定义题', () => {
  const base = {
    kind: 'concept', definition: '描述线圈储存磁场能量的能力。',
    sectionPath: ['静电场'], sectionId: 'sec-1', courseId: 'course-em',
  };
  const ask = (overrides) => renderCards(
    [{ ...base, name: '电感', unitId: 'u-1', ...overrides }],
    { deck: 'd', courseTitle: 'd', courseId: 'course-em' },
  ).cards[0].front;

  const withConditions = ask({ conditions: '线性介质中' });
  assert.match(withConditions, /成立条件/, '有条件就该问条件，而不是问"是什么"');
  assert.equal(/的定义与物理意义是什么/.test(withConditions), false);

  const withRelations = ask({ relations: '与电容互为对偶' });
  assert.match(withRelations, /相关|关系/, '有关系就该问关系');

  const plain = ask({});
  assert.match(plain, /定义是什么/, '两样都没有时才退回定义题');
  assert.equal(/物理意义/.test(plain), false, '没有物理意义证据就不问物理意义');

  // 三种分支都必须带章节上下文：脱离课程的"X 是什么"就是散卡。
  for (const front of [withConditions, withRelations, plain]) {
    assert.match(front, /静电场/, '每张概念卡都要带所属章节');
  }
});

/* ------------------------------------------------------------------ */
/* 短链接图片必须按 Obsidian 规则解析（#38）                            */
/* ------------------------------------------------------------------ */

/*
 * `![[某图.png]]` 是短链接，不是路径。图片常常放在 assets/ 之类子目录里，
 * 此时 `getAbstractFileByPath('某图.png')` 返回 null。
 *
 * 真机实测正是这样：笔记里有 `![[vm-test-board.png]]`（真实文件在
 * `assets/vm-test-board.png`），生成的卡片文件里一条嵌入都没有。
 * 之前的实现用 getAbstractFileByPath 过滤，把所有短链接都当成了坏链接。
 *
 * 这条测试锁的是"解析策略"本身，与具体文件名无关：
 *   - 完整路径直接可用；
 *   - 短链接要靠 getFirstLinkpathDest 解析成真实路径；
 *   - 解析不到就丢弃，绝不留一个打不开的链接。
 */
test('卡片图片：完整路径直接用，短链接按链接解析，解析不到就丢弃', () => {
  // 复刻 main.js 里 makeReviewCards 的解析策略（同一判据，避免两处漂移）
  const makeResolver = (vaultFiles, linkDest) => (candidate) => {
    const rawPath = String(candidate || '').trim().replace(/\\/g, '/');
    if (!rawPath) return null;
    const isImage = (p) => /\.(?:png|jpe?g|webp)$/i.test(String(p || ''));
    if (vaultFiles.has(rawPath) && isImage(rawPath)) return rawPath;
    const resolved = linkDest(rawPath);
    if (resolved && isImage(resolved)) return resolved;
    return null;
  };

  const files = new Set(['assets/board.png', 'courses/diagram.JPG']);
  // 模拟 Obsidian 的短链接解析：按文件名在库内找唯一匹配
  const linkDest = (linkpath) => {
    const base = linkpath.split('/').pop();
    const hit = [...files].find((p) => p.split('/').pop() === base);
    return hit || null;
  };
  const resolve = makeResolver(files, linkDest);

  assert.equal(resolve('assets/board.png'), 'assets/board.png', '完整路径直接命中');
  assert.equal(resolve('board.png'), 'assets/board.png', '短链接要解析到真实路径');
  assert.equal(resolve('diagram.JPG'), 'courses/diagram.JPG', '大小写不同的扩展名也要认');
  assert.equal(resolve('nowhere.png'), null, '找不到就丢弃，不留坏链接');
  assert.equal(resolve('notes.md'), null, '非图片一律拒绝');
  assert.equal(resolve(''), null);
  assert.equal(resolve('../outside.png'), null, '父目录越界不得解析出来');
});

test('卡片里的图片嵌入写的是可打开的路径，不是裸文件名', () => {
  const card = {
    kind: 'concept', name: '电场强度', definition: '单位正电荷所受的力。',
    sectionPath: ['静电场'], sectionId: 's1', unitId: 'u1',
    // 已由解析层换成真实相对路径
    imagePaths: ['assets/board.png'],
  };
  const file = buildCardsFile({ cards: [card], deck: 'd', courseTitle: 'd' });
  assert.match(file, /!\[\[assets\/board\.png\]\]/, '嵌入必须带目录，否则 Obsidian 找不到附件');
});
