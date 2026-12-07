'use strict';

/**
 * 学习笔记质量判据与 Golden Set 的测试。
 *
 * 这些测试守的是"判据本身可信"，不是"笔记好看"。
 * 判据一旦误判，后面所有质量结论都是假的——所以每条规则都要有正例与反例。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  evaluateNote,
  findObserverNarration,
  findMetaNarration,
  findTemplateFragments,
  countFormulas,
  compareGoldenSet,
  NOTE_QUALITY_DIMENSIONS,
} = require('../ai/note-quality-rubric');
const { GOLDEN_SAMPLES, provenanceSummary, samplesByCategory, CATEGORIES } = require('../ai/golden-set');
const { buildEvidenceMessages, requestStats } = require('../ai/golden-set-runner');

/* ---------------- 旁观者叙述 ---------------- */

test('课堂转述句式必须被识别，并给出可定位的原文片段', () => {
  const text = '老师首先介绍了高斯定理，然后进入例题 9。老师指出，由于球体具有对称性，因此可以选择球形高斯面。';
  const hits = findObserverNarration(text);
  assert.ok(hits.length >= 3, `应识别出多处转述，实得 ${hits.length}`);
  // 片段必须包含命中词本身，否则报告里无法定位
  assert.ok(hits.some((h) => h.text.includes('老师')), '片段必须包含命中的原文');
});

test('直接讲知识的写法不得被误判为转述', () => {
  const text = [
    '对于球对称的电荷分布，电场方向沿径向，且在同一球面上大小处处相等。',
    '因此可以选择以球心为中心的同心球面作为高斯面，使电场强度从面积分中提出。',
    '根据高斯定理，电通量等于包围电荷除以真空介电常数。',
  ].join('\n\n');
  assert.equal(findObserverNarration(text).length, 0);
});

test('"老师给出的条件"这类正常引用不算课堂转述', () => {
  // 规范允许在必要处交代出处，不能因为出现"老师"就判违规
  const text = '由题意，老师给出的边界条件是导体表面电位为零，因此可以把导体视为等势体。';
  assert.equal(findObserverNarration(text).length, 0);
});

test('单处转述在允许额度内不判违规，超过才判', () => {
  const one = '老师在这里纠正了前面对方向的判断，实际是沿径向向外。其余推导按场强叠加完成。';
  assert.equal(evaluateNote(one).violations.some((v) => v.id === 'observer-narration'), false);
  const many = '老师说第一步。老师指出第二步。老师强调第三步。';
  assert.equal(evaluateNote(many).violations.some((v) => v.id === 'observer-narration'), true);
});

/* ---------------- 片段级元叙述 ---------------- */

test('真实笔记里的片段元叙述必须被识别（这条判据是实测逼出来的）', () => {
  // 两篇真实笔记全文里一个"老师说"都没有，缺陷是这类句子。
  // 只用旁观者句式去查会得出"没问题"的错误结论——本用例守的就是这个漏洞。
  const text = [
    '由于当前视频片段仅为课程封面和导入，具体物理公式与推导尚未展开。',
    '**片段结论**',
    '本片段中第三章"恒定电流"的难度标注为 **一颗星**。',
    '当前片段（00:02 – 00:09）仅包含课程标题与主讲人信息。',
    '视频内嵌字幕内容与本课程无关，系误识别，请忽略。',
  ].join('\n\n');
  assert.equal(findObserverNarration(text).length, 0, '这类文本不含旁观者句式，别指望它命中');
  const meta = findMetaNarration(text);
  assert.ok(meta.length >= 4, `应识别出多处元叙述，实得 ${meta.length}`);
  assert.equal(evaluateNote(text).violations.some((v) => v.id === 'meta-narration'), true);
});

test('直接讲知识的正文不得被判元叙述', () => {
  const text = [
    '恒定电流场中，电荷分布不随时间变化，因此电流连续性方程退化为 $\\nabla\\cdot\\vec{J}=0$。',
    '这说明电流线必须是闭合曲线，不能有起点和终点。',
  ].join('\n\n');
  assert.equal(findMetaNarration(text).length, 0);
});

test('偶尔说明一次证据缺口不判违规（那是必要的诚实）', () => {
  const text = '这里只有板书可依，缺的部分待核对。其余推导按高斯定理完成。';
  const result = evaluateNote(text);
  assert.equal(result.violations.some((v) => v.id === 'meta-narration'), false);
});

/* ---------------- 字段化模板 ---------------- */

test('四件套字段模板必须被识别', () => {
  const text = [
    '**定义**：某概念的定义',
    '**原理**：某原理',
    '**公式**：$x=y$',
    '**易错点**：注意符号',
  ].join('\n');
  const result = findTemplateFragments(text);
  assert.equal(result.templated, true);
  assert.ok(result.labels.length >= 3);
});

test('少量小标题不算模板化（正常教材也用小标题）', () => {
  const text = ['**成立条件**：仅在负反馈下成立。', '', '这里说明了为什么需要判断反馈类型。'].join('\n');
  const result = findTemplateFragments(text);
  assert.equal(result.templated, false);
});

/* ---------------- 公式与推导 ---------------- */

test('公式块与行内公式分开统计', () => {
  const text = '行内 $a=b$ 与 $c=d$，以及\n\n$$\\int_0^1 f(x)dx = F(1)-F(0)$$\n';
  const counts = countFormulas(text);
  assert.equal(counts.blocks, 1);
  assert.equal(counts.inline, 2);
});

test('只有公式没有推导表述时给出警告（不是致命错误）', () => {
  const text = '由此得到结果。\n\n$$E=\\frac{\\rho_l}{2\\pi\\varepsilon_0 r}$$\n\n这就是最终表达式。';
  const result = evaluateNote(text);
  const violation = result.violations.find((v) => v.id === 'formula-without-derivation');
  assert.ok(violation, '应给出"有公式无推导"警告');
  assert.equal(violation.severity, 'warning');
  assert.equal(result.ok, true, '警告不应把笔记判成不可用');
});

test('有推导过程的公式段不触发警告', () => {
  const text = '将已知参数代入高斯定理，整理后解得\n\n$$E=\\frac{\\rho_l}{2\\pi\\varepsilon_0 r}$$\n\n这个结果表明场强与距离成反比。';
  const result = evaluateNote(text);
  assert.equal(result.violations.some((v) => v.id === 'formula-without-derivation'), false);
});

/* ---------------- 空值与边界 ---------------- */

test('空正文判为 critical，不返回半成品分数', () => {
  const result = evaluateNote('');
  assert.equal(result.ok, false);
  assert.equal(result.violations[0].id, 'empty');
  assert.equal(result.violations[0].severity, 'critical');
});

test('null 与 undefined 不抛错', () => {
  assert.equal(evaluateNote(null).ok, false);
  assert.equal(evaluateNote(undefined).ok, false);
});

test('超长无分段段落给出可读性警告', () => {
  const text = `${'这是一句说明。'.repeat(300)}`;
  const result = evaluateNote(text);
  assert.ok(result.violations.some((v) => v.id === 'paragraph-too-long'));
});

/* ---------------- 对照汇总的诚实性 ---------------- */

test('对照汇总必须声明哪些维度不能机器判定', () => {
  const report = compareGoldenSet([
    { sampleKey: 'a', baseline: '老师说这一步。老师指出那一步。', candidate: '由此可知，第一步应先确定边界条件。' },
  ]);
  assert.equal(report.sampleCount, 1);
  assert.ok(report.summary.humanReviewRequired.length >= 5, '必须列出需人评的维度');
  assert.ok(
    report.summary.humanReviewRequired.some((s) => s.includes('事实准确性')),
    '事实准确性必须在人评清单里',
  );
  // 机器分数只能作为筛子：候选的转述更少，但绝不能因此宣称质量更好
  assert.ok(report.summary.candidateObserverTotal < report.summary.baselineObserverTotal);
  assert.ok(!('verdict' in report), '不得用机器汇总直接给出质量结论');
});

test('七个评分维度齐全，且标明哪些不能由代码判定', () => {
  assert.equal(NOTE_QUALITY_DIMENSIONS.length, 7);
  const labels = NOTE_QUALITY_DIMENSIONS.map((d) => d.label);
  for (const expected of ['事实准确性', '逻辑完整性', '教学价值', '例题完整性', '连续性', '表达质量', '公式正确性']) {
    assert.ok(labels.includes(expected), `缺少维度：${expected}`);
  }
  const factual = NOTE_QUALITY_DIMENSIONS.find((d) => d.key === 'factual');
  assert.equal(factual.machineCheckable, false, '事实准确性必须标为不可机器判定');
});

/* ---------------- Golden Set 本体 ---------------- */

test('Golden Set 至少 24 条，覆盖规范点名的七类内容', () => {
  assert.ok(GOLDEN_SAMPLES.length >= 24, `样本数不足：${GOLDEN_SAMPLES.length}`);
  for (const category of Object.values(CATEGORIES)) {
    assert.ok(samplesByCategory(category).length > 0, `类别无样本：${category}`);
  }
});

test('每条样本必须自报来源，不许把构造样本冒充真实课堂', () => {
  for (const sample of GOLDEN_SAMPLES) {
    assert.ok(
      ['real-course', 'real-note', 'constructed'].includes(sample.provenance),
      `${sample.key} 的 provenance 非法：${sample.provenance}`,
    );
    if (sample.provenance === 'constructed') {
      assert.ok(sample.subtitleProvenance, `${sample.key} 是构造样本，必须写清依据`);
    }
  }
  // 2026-12-08 修正：初版有 6 条标 real-note 却实为构造（字幕是我重写的，
  // 与课堂原话逐句比对命中 0）。盲评发现后全部改标 constructed。
  // 现在不允许出现任何 real-note —— 本机没有第二份真实笔记可作证据源。
  assert.equal(provenanceSummary()['real-note'], undefined, 'real-note 必须为 0：当前没有真实字幕原文');
  assert.equal(provenanceSummary().constructed, GOLDEN_SAMPLES.length, '当前全部是构造样本，必须如实计数');
});

test('文档与代码必须一致地承认样本集达不到规范要求', () => {
  // 规范 §2.8 要求"至少 24 个真实课程片段"。24/24 构造 ⇒ 字面不达标。
  // 这条断言只守"代码侧的来源标记是诚实的"，文档是否写明由 q1 文档守。
  const summary = provenanceSummary();
  assert.equal(summary['real-course'], undefined, '没有 real-course 样本时不能凭空出现');
  const constructedRatio = summary.constructed / GOLDEN_SAMPLES.length;
  assert.equal(constructedRatio, 1, '构造样本占比必须是 100%，报告据此如实声明');
});

test('样本 key 唯一，否则对照会互相覆盖', () => {
  const keys = GOLDEN_SAMPLES.map((s) => s.key);
  assert.equal(new Set(keys).size, keys.length);
});

test('样本不得自带标准答案（会让评估退化成比对）', () => {
  for (const sample of GOLDEN_SAMPLES) {
    assert.equal(sample.expectedMarkdown, undefined, `${sample.key} 不应包含期望正文`);
    assert.equal(sample.goldMarkdown, undefined, `${sample.key} 不应包含标准答案`);
  }
});

/* ---------------- 运行器 ---------------- */

test('样本能构建出真实提示词消息，且证据 ID 可追溯', () => {
  const built = buildEvidenceMessages(GOLDEN_SAMPLES[0]);
  assert.equal(built.sampleKey, GOLDEN_SAMPLES[0].key);
  assert.ok(built.system.includes('教材'), '系统提示词应是新身份');
  assert.ok(built.message.includes('sub-001-'), '证据序列必须带真实 ID');
  assert.ok(/依据以上证据/.test(built.message));
});

test('带截图的样本必须明确告知"没有真实像素"', () => {
  const withFrames = GOLDEN_SAMPLES.find((s) => (s.frames || []).length > 0);
  assert.ok(withFrames, '样本集里应有带截图的样本');
  const built = buildEvidenceMessages(withFrames);
  assert.ok(
    built.warnings.some((w) => w.includes('没有真实像素')),
    '必须声明图片只是占位，否则会让人以为模型看过图',
  );
});

test('没有证据的样本必须报错，不静默产出空消息', () => {
  assert.throws(() => buildEvidenceMessages({ key: 'x', subtitles: [], frames: [] }), /没有任何证据/);
  assert.throws(() => buildEvidenceMessages(null), /样本缺失/);
});

test('请求体积可统计，用于判断是否挤压输出预算', () => {
  const built = buildEvidenceMessages(GOLDEN_SAMPLES[0]);
  const stats = requestStats(built);
  assert.ok(stats.totalChars > 0);
  assert.equal(stats.totalChars, stats.systemChars + stats.messageChars);
  // 系统提示词恒定，是缓存命中的前提
  assert.equal(stats.systemChars, buildEvidenceMessages(GOLDEN_SAMPLES[1]).system.length);
});
