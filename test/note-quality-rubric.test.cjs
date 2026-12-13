'use strict';

/**
 * Tests for learning-note quality rules and the Golden Set.
 *
 * These tests protect the reliability of the evaluation rules, not whether a note looks attractive.
 * A false classification invalidates every downstream quality conclusion, so each rule needs both positive and negative examples.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  evaluateNote,
  findObserverNarration,
  findMetaNarration,
  findTemplateFragments,
  countFormulas,
  findRepetition,
  compareGoldenSet,
  NOTE_QUALITY_DIMENSIONS,
} = require('../ai/note-quality-rubric');
const { GOLDEN_SAMPLES, provenanceSummary, samplesByCategory, CATEGORIES } = require('../ai/golden-set');
const { buildEvidenceMessages, requestStats } = require('../ai/golden-set-runner');

/* ---------------- Observer-style narration ---------------- */

test('课堂转述句式必须被识别，并给出可定位的原文片段', () => {
  const text = '老师首先介绍了高斯定理，然后进入例题 9。老师指出，由于球体具有对称性，因此可以选择球形高斯面。';
  const hits = findObserverNarration(text);
  assert.ok(hits.length >= 3, `应识别出多处转述，实得 ${hits.length}`);
  // Include the matched phrase itself so reviewers can locate the finding in the report.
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
  // The specification allows source attribution when needed; the mere presence of a teacher reference is not a violation.
  const text = '由题意，老师给出的边界条件是导体表面电位为零，因此可以把导体视为等势体。';
  assert.equal(findObserverNarration(text).length, 0);
});

test('单处转述在允许额度内不判违规，超过才判', () => {
  const one = '老师在这里纠正了前面对方向的判断，实际是沿径向向外。其余推导按场强叠加完成。';
  assert.equal(evaluateNote(one).violations.some((v) => v.id === 'observer-narration'), false);
  const many = '老师说第一步。老师指出第二步。老师强调第三步。';
  assert.equal(evaluateNote(many).violations.some((v) => v.id === 'observer-narration'), true);
});

/* ---------------- Segment-level meta narration ---------------- */

test('真实笔记里的片段元叙述必须被识别（这条判据是实测逼出来的）', () => {
  // Neither of the two real notes contained the literal phrase "the teacher says"; the defect was this broader class of narration.
  // A detector limited to observer-style phrasing would incorrectly report no issue; this test protects against that blind spot.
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

/* ---------------- Structured field templates ---------------- */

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

/* ---------------- Formulas and derivations ---------------- */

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

/* ---------------- Empty values and boundaries ---------------- */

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

test('整篇重复审计识别重复标题、相似段落、重复图片和记忆点过密', () => {
  const text = [
    '## 随堂笔记',
    '',
    '### 教程设计思路',
    '',
    '真实世界里的编程不是闭卷考试，不需要把语言细节全部记住，因为随时可以查文档和搜索资料。',
    '',
    '![[Video Notes/_assets/sha256-aa.png]]',
    '',
    '### 教程设计思路',
    '',
    '真实世界里的编程不是闭卷考试，不需要把语言细节全部背下来，因为随时可以查文档和搜索资料。',
    '',
    '![[Video Notes/_assets/sha256-aa.png]]',
    '',
    '记忆点：先抓核心。',
    '',
    '记忆点：细节靠查。',
    '',
    '记忆点：语言只是入口。',
    '',
    '记忆点：先跨门槛。',
  ].join('\n');
  const audit = findRepetition(text);
  assert.equal(audit.duplicateHeadings.length, 1);
  assert.equal(audit.similarParagraphs.length, 1);
  assert.deepEqual(audit.duplicateImages, [{
    path: 'Video Notes/_assets/sha256-aa.png',
    count: 2,
  }]);
  assert.equal(audit.memoryPoints, 4);
  const result = evaluateNote(text);
  assert.ok(result.violations.some((v) => v.id === 'duplicate-headings'));
  assert.ok(result.violations.some((v) => v.id === 'similar-paragraphs'));
  assert.ok(result.violations.some((v) => v.id === 'duplicate-images'));
  assert.ok(result.violations.some((v) => v.id === 'memory-points-dense'));
});

test('不同知识点只共享常用词时不会被判成高相似段落', () => {
  const audit = findRepetition([
    '串联电阻分压时，先求总电阻，再按电阻比例分配总电压。',
    '并联电阻分流时，先求并联端电压，再分别除以各支路电阻得到电流。',
  ].join('\n\n'));
  assert.equal(audit.similarParagraphs.length, 0);
});

/* ---------------- Honesty of comparison summaries ---------------- */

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
  // Machine scores are only a screening tool: fewer observer-style phrases do not prove that a candidate is better.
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

/* ---------------- Golden Set dataset ---------------- */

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
  // Correction on 2026-12-08: six samples in the initial version were labeled real-note but were actually constructed; their subtitle text had been rewritten
  // and had zero sentence-level matches with classroom speech. After blind review, all six were relabeled as constructed.
  // No real-note samples are allowed here because this environment has no second independent real note as a source of evidence.
  assert.equal(provenanceSummary()['real-note'], undefined, 'real-note 必须为 0：当前没有真实字幕原文');
  assert.equal(provenanceSummary().constructed, GOLDEN_SAMPLES.length, '当前全部是构造样本，必须如实计数');
});

test('文档与代码必须一致地承认样本集达不到规范要求', () => {
  // Specification section 2.8 requires at least 24 real course segments. Since all 24 samples are constructed, the literal requirement is not met.
  // This assertion protects honest provenance labels in code; the Q1 documentation gate verifies that the limitation is disclosed in the docs.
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

/* ---------------- Runner ---------------- */

test('样本能构建出真实提示词消息，且证据 ID 可追溯', () => {
  const built = buildEvidenceMessages(GOLDEN_SAMPLES[0]);
  assert.equal(built.sampleKey, GOLDEN_SAMPLES[0].key);
  assert.ok(built.system.includes('笔记整理'), '系统提示词应是新身份');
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
  // The system prompt must remain stable for context-cache reuse.
  assert.equal(stats.systemChars, buildEvidenceMessages(GOLDEN_SAMPLES[1]).system.length);
});

/* ---------------- Body placeholders (F-01 acceptance gap) ---------------- */

/*
 * Defect background: F-01 removed placeholder instructions from the prompt and removed review-placeholder phrases from
 * the countPendingChecks patterns. Each removal was correct on its own, but together they created a blind spot:
 * no machine rule would flag placeholder language reintroduced into the note body. Version 2 section 10 requires zero matches,
 * which cannot be enforced without a detector. These tests protect three requirements:
 * 1. Legacy placeholder language must be reported as a violation, not merely counted.
 * 2. Valid `\cdots` gap markers and review callouts must not be flagged.
 * 3. Callout stripping must use precise boundaries; otherwise a correct implementation could be rejected by its own review output.
 */

test('正文出现旧占位语必须报违规，而不是只计入指标', () => {
  const text = '## 随堂笔记\n\n球对称电荷分布的电场沿径向。（此处板书不清，待核对）';
  const result = evaluateNote(text);
  const violation = result.violations.find((v) => v.id === 'placeholder-text');
  assert.ok(violation, '必须报 placeholder-text');
  assert.equal(violation.severity, 'major');
  assert.ok(result.machine.placeholderHits >= 2, `应命中至少 2 处，实得 ${result.machine.placeholderHits}`);
  // Include the exact source text so reviewers can identify false positives.
  assert.ok(violation.samples.length > 0, '必须带原文样本');
});

test('占位语零容忍：一处也报，不给密度额度', () => {
  const one = evaluateNote('## 随堂笔记\n\n电场沿径向，待核对。\n\n$E_r$ 的方向');
  assert.ok(one.violations.some((v) => v.id === 'placeholder-text'), '单处占位语也必须报');
});

test('正确的 \cdots 留缺口不算占位语', () => {
  const ok = '## 随堂笔记\n\n$\\oint \\vec{E}\\cdot d\\vec{S}=\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,\\cdots$';
  const result = evaluateNote(ok);
  assert.equal(result.machine.placeholderHits, 0, '\\cdots 是正确的留缺口写法，不得报');
  assert.equal(result.violations.some((v) => v.id === 'placeholder-text'), false);
  assert.ok(result.machine.pendingChecks >= 1, '缺口符号仍要计入 pendingChecks（中性指标）');
});

test('待核实 callout 里的"待核实/核对"不得被判成占位语', () => {
  // This is the most likely source of false positives: the callout is a valid output path introduced by F-01,
  // and naturally contains review-related words. If it is not stripped, the checker will reject correct output because of its own callout.
  const withCallout = [
    '## 随堂笔记',
    '',
    '球对称电荷分布的电场沿径向。',
    '',
    '> [!question]- 待核实',
    '> - 积分上限看不清（影响：结论适用范围；核对：回看 13:48）',
  ].join('\n');
  const result = evaluateNote(withCallout);
  assert.equal(result.machine.placeholderHits, 0,
    `callout 内容不得计入占位语，实得 ${result.machine.placeholderHits} 处`);
  assert.equal(result.violations.some((v) => v.id === 'placeholder-text'), false);
});

test('callout 之外的占位语仍要被抓到（剥 callout 不能变成全免）', () => {
  const mixed = [
    '## 随堂笔记',
    '',
    '电场沿径向（此处板书不清，待核对）。',
    '',
    '> [!question]- 待核实',
    '> - 积分上限看不清',
  ].join('\n');
  const result = evaluateNote(mixed);
  assert.ok(result.machine.placeholderHits >= 1, '正文里的占位语必须仍被报');
  assert.ok(result.violations.some((v) => v.id === 'placeholder-text'));
});

test('公式降级的行内说明不得被误判为占位语', () => {
  // The program-generated formula-downgrade quote means that code rewrote the formula, not that the model was uncertain.
  // It contains no placeholder phrase but passes through the same body scan, so verify that it is not flagged.
  const guarded = [
    '## 随堂笔记',
    '',
    '$\\oint \\vec{E}\\cdot d\\vec{S}=\\int E_r r\\,d\\varphi\\,\\cdots$',
    '',
    '<!-- vm-guard:dz-->',
    '> **公式已降级**：草稿里的 dz 在本段证据中找不到，已改为 \\cdots 保留缺口，请对照画面核对。',
  ].join('\n');
  const result = evaluateNote(guarded);
  assert.equal(result.machine.placeholderHits, 0, '行内降级说明不得被判成占位语');
});
