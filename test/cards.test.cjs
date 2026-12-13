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

test('记忆卡每单元一张，输出卡只在有推导/条件/例题时出', () => {
  const { cards } = renderCards(units, { deck: '数字逻辑' });
  const recall = cards.filter((c) => c.kind === 'recall');
  const output = cards.filter((c) => c.kind === 'output');
  assert.equal(recall.length, 4, '四个单元四张记忆卡');
  // AND operations with derivations, formulas with conditions, and examples must produce output cards; a complement with only a definition must not.
  assert.equal(output.length, 3);
});

test('只讲某个定义、无条件的单元不出输出卡', () => {
  assert.equal(deservesOutputCard({ kind: 'concept', name: '补集', definition: '不属于' }), false);
  assert.equal(deservesOutputCard({ kind: 'concept', name: '与运算', conditions: '二值' }), true);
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

test('输出卡的问题要求推导或重做，不是复述定义', () => {
  const { cards } = renderCards([{ kind: 'formula', name: 'f', expression: '$E=mc^2$', conditions: '真空' }]);
  const output = cards.find((c) => c.kind === 'output');
  assert.match(output.front, /推导|解释/);
  assert.ok(output.back.includes('真空'));
});


test('例题问题呈现题目材料并考查求解过程，不在问句和答案中重复题干', () => {
  const { cards } = renderCards([{
    kind: 'example', name: '点电荷场强分布', question: '求点电荷的电场强度分布',
    steps: '利用球对称性，选择以点电荷为球心的球面作为高斯面。',
  }]);
  const recall = cards.find((card) => card.kind === 'recall');
  assert.ok(recall);
  // The problem statement must appear verbatim and exactly once; it is source material, not the question.
  assert.match(recall.front, /求点电荷的电场强度分布/);
  assert.equal((recall.front.match(/求点电荷的电场强度分布/g) || []).length, 1);
  // The question must ask how to solve the problem; it must not merely repeat the source material or ask the learner to restate the prompt.
  assert.match(recall.front, /独立求解/);
  // The legacy "problem material" prefix copied a textbook-style spoken label that the user asked to remove; the question should move directly from the given material to a solving action.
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

  // The course-level deck tag must be on the first line of the file.
  // Real-device test: when the tag appeared after the title, source, and description (around line 7), Spaced Repetition did not parse
  // the file. The course deck was absent from fullDeckTree and none of its cards entered the review queue.
  // Existing card files recognized in the same vault also place the tag on line 1.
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
  // This unit must produce both recall and output cards; otherwise the later scenario involving two old copies and four records
  // is invalid. A concept unit produces an output card only when conditions, relations, or derivation content exists
  // (see deservesOutputCard in note/cards.js). Without such content, each copy has only one card, so
  // expecting four records would falsely report a parser omission.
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
/* Same concept name in different chapters: do not merge or lose chapter ownership (#38) */
/* ------------------------------------------------------------------ */

/*
 * Real scenario: the same course teaches electric potential independently in the Electrostatics and Dielectrics chapters.
 * These were previously merged into one unit, which erased the later chapter's definition and its chapter ownership.
 * Chapter paths determine which subdeck receives a card. Before the fix, reconstruction produced only one unit
 * with an empty sectionPath. The fixed behavior must produce two units, each with its own chapter path.
 *
 * Do not assert only the count; also require distinct stable IDs for the two chapters,
 * or regeneration could overwrite one card with the other and still lose its review schedule.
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
/* Scheduling reuse boundary: restart only when identity changes (#38)          */
/* ------------------------------------------------------------------ */

/*
 * This test protects the identity boundary itself rather than a particular implementation detail:
 * - If identity (course + chapter + name) is unchanged, the card front is unchanged and its schedule must be preserved.
 *   Even if the model rewrites the definition, the learner is still reviewing the same knowledge point and should not have to start over.
 * - If identity changes (renamed term or different chapter), it is a different card and must not inherit the old schedule.
 *
 * Keep this as a separate test because card.front is derived entirely from identity data, so a matching sourceUnitId
 * already means the front is unchanged. An additional front comparison would be a dead condition that can never provide new information.
 * This prevents regressions: any change to identity rules must be coordinated with changes to the card-front rules.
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

  // The definition text changes, but the term and chapter stay the same; this remains the same knowledge point.
  const rewritten = preserveExistingCardState(render({ ...unit, definition: '改写后的定义正文。' }), file);
  assert.equal(rewritten.preservedScheduleCards, 2, '身份没变就不能让用户重新学同一个知识点');

  // Renaming the term changes identity, so the old review schedule must not be reused.
  const renamed = preserveExistingCardState(
    render({ ...unit, name: '电位', unitId: 'concept-rebuilt-bbbb2222' }),
    file,
  );
  assert.equal(renamed.preservedScheduleCards, 0, '改名是另一张卡，不能继承旧到期日');
});

/*
 * Changing question wording must not discard review schedules.
 *
 * Example cards previously used a legacy problem-material prefix that the user asked to remove. The immediate risk of changing the wording is:
 * question text changes -> fingerprint changes -> the old due annotation is treated as belonging to a different card and is discarded.
 * Schedules are linked by sourceUnitId rather than question text; this test protects that contract.
 * If a future change includes front text in card identity, this test should fail and call attention to the contract change.
 */
test('去掉「题目材料：」前缀后，旧卡的两张排期都完整保留', () => {
  const unit = {
    kind: 'example', name: '求 E', question: '已知 q=2C 求 2m 处 E。',
    steps: 'E=kq/r²。', sectionPath: ['静电场'], sectionId: 'sec-1',
    unitId: 'example-rebuilt-x1', courseId: 'course-em',
  };
  const current = renderCards([unit], { deck: 'd', courseTitle: 'd', courseId: 'course-em' }).cards;
  assert.equal(current.length, 2, '前置：例题应出 recall + output 两张');

  // Legacy format: both cards used the old problem-material prefix before the question.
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
/* Concept cards ask which evidence is available, not always "what is it?" (#38) */
/* ------------------------------------------------------------------ */

/*
 * User feedback was that the cards asked only what a concept was and provided no context.
 * Greater specificity must not be invented: ask about conditions or relationships only when the classroom record actually provides them,
 * or the answer will be empty, producing a card with no answer or assessment value.
 *
 * This test protects the branch condition: the question type is determined by field presence, not by wording.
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
  assert.match(plain, /定义与物理意义/, '两样都没有时才退回定义题');

  // All three branches must include chapter context; context-free "What is X?" cards are exactly the disconnected cards the user criticized.
  for (const front of [withConditions, withRelations, plain]) {
    assert.match(front, /静电场/, '每张概念卡都要带所属章节');
  }
});

/* ------------------------------------------------------------------ */
/* Resolve short image links using Obsidian's rules (#38)                        */
/* ------------------------------------------------------------------ */

/*
 * `![[image.png]]` is a short wiki link, not a vault-relative path. Images are often stored in subdirectories such as assets/,
 * so getAbstractFileByPath('image.png') returns null in that situation.
 *
 * This matches a real-device case: the note contained `![[vm-test-board.png]]` while the actual file was located at
 * `assets/vm-test-board.png`, but the generated card file contained no embeds.
 * The previous implementation filtered with getAbstractFileByPath and treated every short link as invalid.
 *
 * This test protects the link-resolution strategy rather than any particular filename:
 * - A full path can be used directly.
 * - Resolve a short link to its actual path with getFirstLinkpathDest.
 * - Drop unresolved links; never leave a link that cannot be opened.
 */
test('卡片图片：完整路径直接用，短链接按链接解析，解析不到就丢弃', () => {
  // Reproduce the makeReviewCards resolution strategy from main.js so the same rule is not duplicated inconsistently.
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
  // Simulate Obsidian short-link resolution by finding a unique filename match in the vault.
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
    // The resolver has already converted this value to a real vault-relative path.
    imagePaths: ['assets/board.png'],
  };
  const file = buildCardsFile({ cards: [card], deck: 'd', courseTitle: 'd' });
  assert.match(file, /!\[\[assets\/board\.png\]\]/, '嵌入必须带目录，否则 Obsidian 找不到附件');
});
