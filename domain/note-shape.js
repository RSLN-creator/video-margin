'use strict';

/**
 * 笔记形态判定：给当前课程选一种最省字、最好复习的组织方式。
 *
 * 这个模块是什么：**纯规则判定**，不调模型、不读盘、不依赖 Obsidian。
 * 输入课程标题、本段字幕样本与可选的分集标题，输出形态建议与判定理由。
 *
 * 关键数据流：
 *   标题 + 字幕样本 + 分集标题
 *     → 领域打分（语言 / 数理 / 人文 / 操作）
 *     → 形态（phrase-table / definition-formula / argument / steps / general）
 *     → 篇幅建议（short / long）
 *     → 注入生成请求，作为"建议"而不是硬模板
 *
 * 不可违反的约束：
 *   - **不预先定死模板**：同一套规则对不同课程给出不同形态；证据不足时给 general。
 *   - 判定必须可解释：每条结论都要能说出命中了哪些词，便于人工复核与回归。
 *   - 只做建议：模型可以用相反证据覆盖，但必须给出理由（见提示词）。
 */

const SHAPES = Object.freeze({
  RECORD: 'record',
  PHRASE_TABLE: 'phrase-table',
  DEFINITION_FORMULA: 'definition-formula',
  ARGUMENT: 'argument',
  STEPS: 'steps',
  GENERAL: 'general',
});

/** 各领域的强信号词。命中即显著加分，避免被通用词稀释。 */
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

/** 数理类里"这是推导/公式"而不是泛泛而谈的信号。 */
const FORMULA_CUES = ['公式', '推导', '定理', '条件', '证明', '求解', '计算', '方程'];

function normalize(text) {
  return String(text || '').toLowerCase();
}

function scoreDomain(text, words) {
  const hits = [];
  for (const word of words) {
    const needle = word.toLowerCase();
    // 英文词按词边界匹配：'gre' 不该命中 'great importance' 里的前缀。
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
 * @param {string} [input.title] 视频/课程标题
 * @param {string} [input.sequence] 本段字幕样本（原文即可，不要求时间戳）
 * @param {string} [input.contextView] 已有的章节树或最近正文
 * @param {string[]} [input.partTitles] 分集标题（可选，整季页面能拿到）
 * @param {string} [input.partition] B 站分区名（如「知识」「音乐」「游戏」）
 * @returns {{shape:string, noteType:'knowledge'|'record', length:'short'|'long', domain:string, confidence:number, reasons:string[]}}
 */
function decideNoteShape({ title = '', sequence = '', contextView = '', partTitles = [], partition = '' } = {}) {
  const parts = Array.isArray(partTitles) ? partTitles.filter((item) => typeof item === 'string') : [];
  // 标题权重最高：字幕样本可能只覆盖一小段；分集标题能反映整门课的组织方式。
  const titleText = normalize(title);
  const partsText = normalize(parts.join(' '));
  const sequenceText = normalize(sequence);
  const contextText = normalize(contextView);

  // 分区是平台自己给的内容归属：音乐/游戏/生活等分区先按"记录"处理，
  // 不要因为字幕里没有公式就写成"暂无学科知识"。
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

  // 数理课但如果这一段完全没有公式线索，提示"可能只是概念铺垫"，形态仍保留。
  if (shape === SHAPES.DEFINITION_FORMULA) {
    const cues = FORMULA_CUES.filter((word) => sequenceText.includes(word) || titleText.includes(word));
    if (cues.length) reasons.push(`本段出现推导线索「${cues.slice(0, 3).join('、')}」`);
  }

  // 篇幅：速成/复习类且单段短 → short；有完整例题、长推导 → long。
  const shortCues = ['速成', '串讲', '复习', '考前', '突击', '10天', '30分钟', '小时速成', '不挂科'];
  const longCues = ['例题', '推导', '证明', '完整讲解', '系统课'];
  const shortHit = shortCues.filter((word) => titleText.includes(word));
  const longHit = longCues.filter((word) => titleText.includes(word) || sequenceText.includes(word));
  const length = longHit.length > shortHit.length ? 'long' : 'short';
  if (shortHit.length) reasons.push(`标题是速成/复习向「${shortHit.slice(0, 2).join('、')}」`);
  if (longHit.length) reasons.push(`出现完整讲解线索「${longHit.slice(0, 2).join('、')}」`);

  const confidence = topScore === 0 ? 0 : Math.min(1, Number(((topScore - secondScore + 1) / (topScore + 2)).toFixed(2)));
  // 分区是知识类、但本段没有命中领域词时，形态只能是 general，
  // 不能因此把整篇判成"记录笔记"：那会让计算机/科技类教程按"发生了什么"来写。
  const KNOWLEDGE_PARTITIONS = ['知识', '科技', '教育', '校园', '财经', '人文', '社会', '科学', '技术', '编程', '职场', '历史'];
  const isKnowledgePartition = Boolean(partitionText)
    && KNOWLEDGE_PARTITIONS.some((name) => partitionText.includes(name));
  if (shape === SHAPES.GENERAL && isKnowledgePartition) {
    reasons.push(`分区为「${partitionText}」，属知识类；本段领域信号不足，按通用形态但保留知识型`);
  }
  const noteType = shape === SHAPES.GENERAL ? (isKnowledgePartition ? 'knowledge' : 'record') : 'knowledge';
  return { shape, noteType, length, domain, confidence, reasons };
}

/** 给模型看的一句话建议。没有信号时明确说"按通用形态"，不假装有结论。 */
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
