'use strict';

/**
 * Note-shape selection: choose the most concise and reviewable organization for the current course.
 *
 * This module makes deterministic rule-based decisions; it does not call a model, read files, or depend on Obsidian.
 * It accepts the course title, subtitle samples from the current segment, and optional part titles, then returns a suggested note shape and rationale.
 *
 * Data flow:
 *   title + subtitle sample + part titles
 *     -> domain scoring (language / STEM / humanities / procedural)
 *     -> shape (phrase-table / definition-formula / argument / steps / general)
 *     -> length suggestion (short / long)
 *     -> inject into the generation request as a suggestion, not a rigid template
 *
 * Invariants:
 * - Do not hard-code a template. The same rules should produce different shapes for different courses; return general when evidence is insufficient.
 * - Every decision must be explainable by the terms that matched so reviewers can verify it and tests can protect it.
 * - This is guidance only. The model may override it when contrary evidence exists, but must explain why (see the prompt).
 */

const SHAPES = Object.freeze({
  RECORD: 'record',
  PHRASE_TABLE: 'phrase-table',
  DEFINITION_FORMULA: 'definition-formula',
  ARGUMENT: 'argument',
  STEPS: 'steps',
  GENERAL: 'general',
});

/** Strong domain-specific signals. A match adds substantial weight so generic terms do not dilute the signal. */
const SIGNALS = Object.freeze({
  language: [
    '四级', '六级', '考研英语', '雅思', '托福', '日语', '英语', '单词', '词汇', '短语',
    '翻译', '作文', '语法', '长难句', '阅读', '听力', '口语', '背单词', '词根',
    'gre', 'toefl', 'ielts', 'vocabulary', 'grammar',
  ],
  stem: [
    '高等数学', '线性代数', '概率论', '微积分', '数学', '物理', '化学', '电路', '模电', '数电',
    '信号与系统', '电磁场', '力学', '热力学', '统计', '算法', '数据结构', '编程', '矩阵',
    '行列式', '极限', '导数', '积分', '微分方程', '复数', '傅里叶', '拉普拉斯', '定理', '公式',
    '推导', '期末速成', '不挂科',
  ],
  humanities: [
    '历史', '法律', '法制史', '宪法', '民法', '刑法', '哲学', '文学', '管理', '经济学',
    '政治', '社会学', '心理学', '传播学', '教育学', '艺术史', '论',
  ],
  operations: [
    '安装', '配置', '部署', '操作', '教程', '实验', '步骤', '软件', '设置', '调参',
    '入门', '上手', '排查', '修复', 'how to', 'tutorial',
  ],
});

/** STEM-specific signals indicating derivations or formulas rather than generic discussion. */
const FORMULA_CUES = ['公式', '推导', '定理', '条件', '证明', '求解', '计算', '方程'];

function normalize(text) {
  return String(text || '').toLowerCase();
}

function scoreDomain(text, words) {
  const hits = [];
  for (const word of words) {
    const needle = word.toLowerCase();
    // Match English terms at word boundaries so 'gre' does not match the prefix of 'great importance'.
    if (/^[a-z0-9 ]+$/.test(needle)) {
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(text)) hits.push(word);
    } else if (text.includes(needle)) {
      hits.push(word);
    }
  }
  return hits;
}

/**
 * @param {object} input
 * @param {string} [input.title] Video or course title.
 * @param {string} [input.sequence] Subtitle sample from this segment; original text is sufficient and timestamps are not required.
 * @param {string} [input.contextView] Existing section tree or recent note body.
 * @param {string[]} [input.partTitles] Part titles (optional; available on some season pages).
 * @param {string} [input.partition] Bilibili category (for example, knowledge, music, or gaming).
 * @returns {{shape:string, noteType:'knowledge'|'record', length:'short'|'long', domain:string, confidence:number, reasons:string[]}}
 */
function decideNoteShape({ title = '', sequence = '', contextView = '', partTitles = [], partition = '' } = {}) {
  const parts = Array.isArray(partTitles) ? partTitles.filter((item) => typeof item === 'string') : [];
  // Give the title the highest weight: the subtitle sample may cover only a short segment, while part titles reveal the course's overall structure.
  const titleText = normalize(title);
  const partsText = normalize(parts.join(' '));
  const sequenceText = normalize(sequence);
  const contextText = normalize(contextView);

  // The platform's category provides content context. Treat music, gaming, and lifestyle categories as archival/record-style content first;
  // do not infer that the content lacks subject knowledge merely because the subtitle sample contains no formulas.
  const RECORD_PARTITIONS = [
    '音乐', '游戏', '生活', '影视', '动画', '鬼畜', '搞笑', '娱乐',
    '舞蹈', '美食', '运动', '动物圈',
  ];
  const partitionText = String(partition || '').trim();
  if (partitionText && RECORD_PARTITIONS.some((name) => partitionText.includes(name))) {
    return {
      shape: SHAPES.RECORD,
      noteType: 'record',
      length: 'short',
      domain: 'record',
      confidence: 0.9,
      reasons: [`分区为「${partitionText}」，按记录型组织`],
    };
  }

  const scores = {};
  const reasons = [];
  for (const [domain, words] of Object.entries(SIGNALS)) {
    const titleHits = scoreDomain(titleText, words);
    const partHits = parts.length ? scoreDomain(partsText, words) : [];
    const seqHits = scoreDomain(sequenceText, words);
    scores[domain] = titleHits.length * 3 + partHits.length * 2 + seqHits.length;
    if (titleHits.length) reasons.push(`标题命中「${titleHits.slice(0, 3).join('、')}」`);
    if (partHits.length) reasons.push(`分集标题命中「${partHits.slice(0, 3).join('、')}」`);
    if (seqHits.length) reasons.push(`字幕样本命中「${seqHits.slice(0, 3).join('、')}」`);
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [topDomain, topScore] = ranked[0];
  const secondScore = ranked[1]?.[1] ?? 0;

  let shape = SHAPES.GENERAL;
  let domain = 'general';
  if (topScore > 0 && topScore >= secondScore + 2) {
    domain = topDomain;
    shape = topDomain === 'language' ? SHAPES.PHRASE_TABLE
      : topDomain === 'stem' ? SHAPES.DEFINITION_FORMULA
        : topDomain === 'humanities' ? SHAPES.ARGUMENT
          : SHAPES.STEPS;
  } else if (topScore > 0) {
    reasons.push('多个领域信号接近，按通用形态处理');
  } else {
    reasons.push('没有足够的领域信号，按通用形态处理');
  }

  // For an STEM course segment with no formula signals, note that it may be conceptual groundwork while preserving the course's overall shape.
  if (shape === SHAPES.DEFINITION_FORMULA) {
    const cues = FORMULA_CUES.filter((word) => sequenceText.includes(word) || titleText.includes(word));
    if (cues.length) reasons.push(`本段出现推导线索「${cues.slice(0, 3).join('、')}」`);
  }

  // Length: use short for brief crash-course or review segments; use long when a complete example or extended derivation is present.
  const shortCues = ['速成', '串讲', '复习', '考前', '突击', '10天', '30分钟', '小时速成', '不挂科'];
  const longCues = ['例题', '推导', '证明', '完整讲解', '系统课'];
  const shortHit = shortCues.filter((word) => titleText.includes(word));
  const longHit = longCues.filter((word) => titleText.includes(word) || sequenceText.includes(word));
  const length = longHit.length > shortHit.length ? 'long' : 'short';
  if (shortHit.length) reasons.push(`标题是速成/复习向「${shortHit.slice(0, 2).join('、')}」`);
  if (longHit.length) reasons.push(`出现完整讲解线索「${longHit.slice(0, 2).join('、')}」`);

  const confidence = topScore === 0 ? 0 : Math.min(1, Number(((topScore - secondScore + 1) / (topScore + 2)).toFixed(2)));
  // When the platform category is educational but this segment has no domain-specific matches, use general;
  // do not classify the entire note as an archive, which would make computing and technology tutorials read like event logs.
  const KNOWLEDGE_PARTITIONS = ['知识', '科技', '教育', '校园', '财经', '人文', '社会', '科学', '技术', '编程', '职场', '历史'];
  const isKnowledgePartition = Boolean(partitionText)
    && KNOWLEDGE_PARTITIONS.some((name) => partitionText.includes(name));
  if (shape === SHAPES.GENERAL && isKnowledgePartition) {
    reasons.push(`分区为「${partitionText}」，属知识类；本段领域信号不足，按通用形态但保留知识型`);
  }
  const noteType = shape === SHAPES.GENERAL ? (isKnowledgePartition ? 'knowledge' : 'record') : 'knowledge';
  return { shape, noteType, length, domain, confidence, reasons };
}

/** Build a one-sentence suggestion for the model. When no signals exist, explicitly recommend the general shape rather than inventing a conclusion. */
function shapeSuggestion(result) {
  if (!result || result.shape === SHAPES.GENERAL) {
    return '本段没有足够的领域信号：按通用形态组织，宁短不长，不要套用任何固定模板。';
  }
  const shapeLabel = {
    [SHAPES.RECORD]: '记录（发生了什么、谁说的、版本/时间线/关键片段）',
    [SHAPES.PHRASE_TABLE]: '短语表（中文触发词 | 英文表达 | 真题篇数/频次 | 记忆点）',
    [SHAPES.DEFINITION_FORMULA]: '定义 / 公式与条件 / 推导步骤 / 例题',
    [SHAPES.ARGUMENT]: '论点 / 论据 / 成立条件',
    [SHAPES.STEPS]: '编号步骤 + 每步判据与易错点',
  }[result.shape] || result.shape;
  const lengthLabel = result.length === 'long' ? '允许展开' : '宁短不长，一段只讲一个新点';
  const why = result.reasons.length ? `依据：${result.reasons.slice(0, 3).join('；')}。` : '';
  return `本门课更像「${shapeLabel}」；篇幅建议：${lengthLabel}。${why}如有相反证据可以改用更合适的形态，但不要套模板凑格式。`;
}

module.exports = { SHAPES, SIGNALS, decideNoteShape, shapeSuggestion };
