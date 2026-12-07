'use strict';

/**
 * 图片需求规划：决定"这个知识点到底该不该去互联网找图"。
 *
 * 这个模块是什么：**纯判定逻辑**。不联网、不调模型、不读盘。
 * 输入是本段的主题清单、已落盘的视觉资产与视频覆盖情况，
 * 输出一张"要不要搜、搜什么、为什么"的清单。
 *
 * 关键数据流：
 *   模型返回的 topics（概念/例题/图表）+ 已有 visualAssets + coverage
 *     → planImageNeeds() → [{topicKey, need, query, reason, priority}]
 *     → 只对 need=true 的条目调用 external-image-coordinator.resolve()
 *
 * 不可违反的约束：
 *   - **克制**：视频原图已经覆盖的区域不再搜。重复搜图会把同一块板书
 *     换成一张网图，既丢了"老师当时画了什么"，又多花一次下载与配额。
 *   - 纯公式、纯文字推导不需要图。数学推导的信息在公式本身，
 *     配图只会挤占正文。只有"对比 / 结构 / 空间关系"这类
 *     语言难以讲清的语义才值得搜图。
 *   - 每条结论必须能解释（reason 里写清为什么需要或不需要），
 *     不允许只给一个 need 布尔值让调用方猜。
 *   - 不依赖 Obsidian、DOM、网络。
 */

const { VISUAL_SOURCE, VISUAL_KIND } = require('../contracts');

/**
 * 缺图判定阈值：视频截图覆盖率达到这个比例，就不再补外部图。
 *
 * 取 0.6 而不是 1.0 的依据：课堂截图常常只框住板书的局部，
 * 一张裁剪图覆盖了 60% 以上的时长，通常说明这一段的板书/图表
 * 已经被完整记录，再补网图反而会与现场内容冲突。
 * 低于 0.6 说明现场只截到了零散片段，补一张示意图仍有价值。
 */
const COVERED_RATIO = 0.6;

/**
 * 语义信号词表。
 *
 * 分三类而**不是**一张"需要图"的关键词表，因为这三类的处置不同：
 *   visual   → 需要图（对比 / 结构 / 空间关系）
 *   textual  → 明确不需要（纯公式 / 纯推导 / 纯文字定义）
 *   neutral  → 不表态，交给其他信号决定
 *
 * 每类都同时覆盖中英文：学科术语常中英混写（`PN 结`、`Bode 图`），
 * 只匹配中文会漏掉一半真实主题。
 */
const SIGNALS = Object.freeze({
  visual: [
    '对比', '比较', '区别', '差异', '异同', '对照', '相比',
    '结构', '构造', '剖面', '截面', '装配', '爆炸图', '拆解',
    '空间', '几何', '位置', '方向', '分布', '布局', '拓扑',
    '示意图', '原理图', '框图', '流程图', '电路图', '波形图', '相图',
    '特性曲线', '伏安特性', '频谱', '响应曲线', '接线图', '时序图',
    'comparison', 'compare', 'difference', 'structure', 'topology',
    'diagram', 'schematic', 'layout', 'waveform', 'curve', 'chart',
    'geometry', 'spatial', 'assembly',
  ],
  textual: [
    '公式', '推导', '证明', '求解', '计算', '定理', '表达式', '方程式',
    '恒等式', '运算法则', '定义', '概念', '性质', '结论', '条件',
    'formula', 'derive', 'derivation', 'proof', 'theorem', 'equation',
    'definition', 'identity',
  ],
});

/** 视觉类别显式声明为"必须靠图表达"的集合。模型可以主动标注 kind。 */
const VISUAL_KINDS_NEEDING_IMAGE = new Set([
  VISUAL_KIND.DIAGRAM,
  VISUAL_KIND.CIRCUIT,
  VISUAL_KIND.CHART,
]);

const MAX_QUERY_CHARS = 120;

/** 主题身份：显式 topicKey 优先，其次 id/key，最后按标题归一化推导。 */
function topicKeyOf(topic) {
  const explicit = topic?.topicKey ?? topic?.key ?? topic?.id;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const title = String(topic?.title ?? topic?.name ?? topic?.text ?? '').trim();
  if (!title) throw new Error('主题缺少 topicKey，也没有可用于推导的标题');
  // 推导键必须稳定：同一标题在任何一次规划里都要得到同一个键，
  // 否则协调层的幂等（同一 topicKey + imageUrl → 同一 visualId）会失效
  return `topic:${title.replace(/\s+/g, '').toLowerCase().slice(0, 40)}`;
}

/** 主题的可读名称。查询词与 reason 都用它，不用键。 */
function topicTitleOf(topic) {
  const title = String(topic?.title ?? topic?.name ?? topic?.text ?? '').trim();
  if (title) return title;
  return topicKeyOf(topic);
}

/** 主题的全部可搜索文本：标题 + 摘要 + 已声明的关键词。 */
function topicTextOf(topic) {
  const parts = [
    topic?.title, topic?.name, topic?.text,
    topic?.summary, topic?.description, topic?.definitionSummary,
  ];
  if (Array.isArray(topic?.keywords)) parts.push(topic.keywords.join(' '));
  if (Array.isArray(topic?.signals)) parts.push(topic.signals.join(' '));
  return parts.filter((p) => typeof p === 'string' && p.trim()).join(' ').toLowerCase();
}

/** 命中哪些信号词。返回去重后的列表，供 reason 引用具体依据。 */
function matchSignals(text, words) {
  const hits = [];
  for (const word of words) {
    if (text.includes(word.toLowerCase())) hits.push(word);
  }
  return hits;
}

/**
 * 已覆盖情况归一化。
 *
 * 支持两种输入形状（调用方两种都有）：
 *   数组：`[{topicKey, ratio, visualCount}]`
 *   映射：`{topicKey: {ratio, visualCount}}`
 * 没有记录的 topicKey 视为"未覆盖"，而不是"覆盖率为 0 的已覆盖"。
 */
function normalizeCoverage(coverage) {
  const map = new Map();
  if (!coverage) return map;
  const entries = Array.isArray(coverage)
    ? coverage.map((item) => [item?.topicKey, item])
    : Object.entries(coverage);
  for (const [key, value] of entries) {
    if (!key || !value || typeof value !== 'object') continue;
    const ratio = Number(value.ratio ?? value.coverage ?? 0);
    const count = Number(value.visualCount ?? value.count ?? 0);
    map.set(String(key), {
      ratio: Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0,
      visualCount: Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0,
    });
  }
  return map;
}

/**
 * 已有视觉资产按主题归类。
 *
 * 只认两类"satisfying"资产：
 *   - video_crop：现场板书/图表，语义上一定属于这个主题；
 *   - external  ：已经搜过并落盘的网图。
 * 其他来源（未来可能出现的类型）不参与覆盖判定，避免把不相关资产当证据。
 */
function indexVisuals(existingVisuals = []) {
  const byTopic = new Map();
  for (const visual of Array.isArray(existingVisuals) ? existingVisuals : []) {
    if (!visual || typeof visual !== 'object') continue;
    const sources = new Set([visual.source].filter(Boolean));
    if (!sources.has(VISUAL_SOURCE.VIDEO_CROP) && !sources.has(VISUAL_SOURCE.EXTERNAL)) continue;
    const keys = Array.isArray(visual.topicKeys)
      ? visual.topicKeys
      : [visual.topicKey ?? visual.topic ?? null];
    for (const key of keys) {
      if (!key) continue;
      const bucket = byTopic.get(String(key)) || { videoCrop: 0, external: 0 };
      if (sources.has(VISUAL_SOURCE.VIDEO_CROP)) bucket.videoCrop += 1;
      if (sources.has(VISUAL_SOURCE.EXTERNAL)) bucket.external += 1;
      byTopic.set(String(key), bucket);
    }
  }
  return byTopic;
}

/**
 * 拼查询词。
 *
 * 规则：
 *   - 学科术语原样保留（`PN 结`、`Bode 图`、`MOSFET`），不拆分、不翻译——
 *     拆开之后搜索引擎会给出完全不相干的图；
 *   - 追加"示意图 / diagram"这类检索意图词，把结果从新闻图拉向示意图；
 *   - 长度截断只截尾部补充词，不截主题本身。
 */
function buildSearchQuery(topic, { intent = 'diagram' } = {}) {
  const title = topicTitleOf(topic);
  const parts = [title];
  const explicitKeywords = Array.isArray(topic?.keywords)
    ? topic.keywords.filter((k) => typeof k === 'string' && k.trim()).slice(0, 3)
    : [];
  for (const keyword of explicitKeywords) {
    if (!title.includes(keyword)) parts.push(keyword.trim());
  }
  const subject = String(topic?.subject ?? topic?.course ?? '').trim();
  if (subject && !title.includes(subject)) parts.push(subject);

  const intentLabel = intent === 'diagram' ? '示意图' : intent === 'photo' ? '实物图' : String(intent);
  const query = `${parts.join(' ')} ${intentLabel}`.replace(/\s+/g, ' ').trim();
  if (query.length <= MAX_QUERY_CHARS) return query;
  // 超长时优先保住主题，砍掉尾部意图词仍然可检索，砍主题就全错
  return query.slice(0, MAX_QUERY_CHARS).trim();
}

/**
 * 规划图片需求。
 *
 * @param {object} input
 * @param {Array<object>} input.topics 主题清单，每项至少要有 title 或 topicKey
 * @param {Array<object>} [input.existingVisuals] 已落盘视觉资产
 * @param {Array|object} [input.coverage] 主题覆盖率（0..1）
 * @param {number} [input.coveredRatio] 视为已覆盖的阈值，默认 COVERED_RATIO
 * @returns {Array<{topicKey:string, need:boolean, query:string, reason:string, priority:number}>}
 */
function planImageNeeds({ topics, existingVisuals = [], coverage = null, coveredRatio = COVERED_RATIO } = {}) {
  if (!Array.isArray(topics)) throw new Error('planImageNeeds 需要 topics 数组');
  const threshold = Number.isFinite(coveredRatio) ? coveredRatio : COVERED_RATIO;
  const coverageMap = normalizeCoverage(coverage);
  const visualIndex = indexVisuals(existingVisuals);
  const seen = new Set();
  const plans = [];

  for (const topic of topics) {
    if (!topic || typeof topic !== 'object') continue;
    const topicKey = topicKeyOf(topic);
    // 同一主题重复出现只规划一次：模型常把同一概念写进多个 delta 字段
    if (seen.has(topicKey)) continue;
    seen.add(topicKey);

    const title = topicTitleOf(topic);
    const text = topicTextOf(topic);
    const declaredKind = VISUAL_KINDS_NEEDING_IMAGE.has(topic.kind) ? topic.kind : null;

    // ---- 判据 1：视频原图已覆盖 → 不搜（最高优先级，压过一切语义信号）----
    const visuals = visualIndex.get(topicKey);
    const coverageEntry = coverageMap.get(topicKey);
    const ratio = Math.max(coverageEntry?.ratio ?? 0, 0);
    const videoCrops = visuals?.videoCrop ?? 0;
    if (videoCrops > 0 && ratio >= threshold) {
      plans.push({
        topicKey,
        need: false,
        query: '',
        reason: `视频原图已覆盖「${title}」${Math.round(ratio * 100)}% 的内容（${videoCrops} 张截图），不再搜外部图以避免与现场画面冲突`,
        priority: 0,
      });
      continue;
    }
    if ((visuals?.external ?? 0) > 0) {
      plans.push({
        topicKey,
        need: false,
        query: '',
        reason: `「${title}」已有落盘的外部图片，不重复搜索`,
        priority: 0,
      });
      continue;
    }

    // ---- 判据 2：显式声明为图表类 → 需要图（模型已判断语义）----
    if (declaredKind) {
      plans.push({
        topicKey,
        need: true,
        query: buildSearchQuery(topic, { intent: declaredKind === VISUAL_KIND.CHART ? 'chart' : 'diagram' }),
        reason: `主题被标注为 ${declaredKind}：这类内容靠文字描述会丢失结构信息`,
        priority: 2,
      });
      continue;
    }

    const visualHits = matchSignals(text, SIGNALS.visual);
    const textualHits = matchSignals(text, SIGNALS.textual);

    // ---- 判据 3：只有公式/推导信号，没有任何视觉信号 → 不需要图 ----
    if (textualHits.length > 0 && visualHits.length === 0) {
      plans.push({
        topicKey,
        need: false,
        query: '',
        reason: `「${title}」是纯公式/推导类内容（命中：${textualHits.slice(0, 3).join('、')}），信息在表达式本身，配图只会挤占正文`,
        priority: 0,
      });
      continue;
    }

    // ---- 判据 4：命中对比/结构/空间信号 → 需要图 ----
    if (visualHits.length > 0) {
      // 视频截图为 0 而覆盖率不低，说明截的是别的区域，仍可补图；
      // 但只要有一张现场截图，就把优先级降到"可选"，让现场证据优先
      const hasAnyVideoCrop = videoCrops > 0 || (coverageEntry?.visualCount ?? 0) > 0;
      plans.push({
        topicKey,
        need: true,
        query: buildSearchQuery(topic, { intent: 'diagram' }),
        reason: `「${title}」涉及${visualHits.slice(0, 3).join('、')}，属于文字难以讲清的结构/空间关系${hasAnyVideoCrop ? '；已有部分现场截图，外部图仅作补充' : ''}`,
        priority: hasAnyVideoCrop ? 1 : 3,
      });
      continue;
    }

    // ---- 兜底：没有任何信号 → 不需要（克制原则，不主动找图）----
    plans.push({
      topicKey,
      need: false,
      query: '',
      reason: `「${title}」没有出现对比/结构/空间关系的表述，也没有被标注为图表类，按纯文字内容处理，不搜图`,
      priority: 0,
    });
  }

  return plans;
}

module.exports = {
  COVERED_RATIO,
  SIGNALS,
  topicKeyOf,
  buildSearchQuery,
  planImageNeeds,
  normalizeCoverage,
  indexVisuals,
};
