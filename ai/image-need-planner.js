'use strict';

/**
 * Decide whether a topic needs an external image search.
 *
 * This module contains pure planning logic: it performs no network requests, model calls, or disk access.
 * It combines the current topic list, persisted visual assets, and video coverage to produce an explicit plan
 * describing whether to search, what query to use, and why.
 *
 * Data flow: model topics (concepts, examples, and diagrams) + visualAssets + coverage
 * -> planImageNeeds() -> [{ topicKey, need, query, reason, priority }]
 * -> external-image-coordinator.resolve() for entries where need is true.
 *
 * Invariants:
 * - Be conservative: do not search for topics already covered by original video frames. Replacing classroom
 *   material with a similar web image loses source context and adds unnecessary downloads and storage usage.
 * - Pure formulas, text, and derivations do not need illustrations. Images are useful for concepts that are hard
 *   to explain verbally, such as comparisons, structures, and spatial relationships.
 * - Every decision must include a human-readable reason; callers must not infer intent from a boolean alone.
 * - This module has no dependency on Obsidian, the DOM, or network services.
 */

const { VISUAL_SOURCE, VISUAL_KIND } = require('../contracts');

/**
 * Coverage threshold above which an external image is not requested.
 *
 * The threshold is 0.6 rather than 1.0 because classroom captures often cover only part of the board.
 * A frame that covers at least 60% of the topic duration usually indicates that the relevant board or diagram
 * has been recorded; adding a web image could conflict with the actual lesson content. Lower coverage can leave
 * only scattered evidence, where a supplementary illustration may still help.
 */
const COVERED_RATIO = 0.6;

/**
 * Semantic signal vocabulary.
 *
 * Keep three categories instead of one generic image-needed list because they have different effects:
 * - visual: an image is useful for comparisons, structures, or spatial relationships.
 * - textual: an image is unnecessary for pure formulas, derivations, or text definitions.
 * - neutral: this signal does not decide; other evidence determines the outcome.
 *
 * Each category covers Chinese and English terms because subject terminology is often mixed-language.
 * Matching only one language would miss real topics.
 */
const SIGNALS = Object.freeze({
  visual: [
    '对比', '比较', '区别', '差异', '异同', '对照', '相比',
    '结构', '构造', '剖面', '截面', '装配', '爆炸图', '拆解',
    '空间', '几何', '位置', '方向', '分布', '布局', '拓扑',
    '示意图', '原理图', '框图', '流程图', '电路图', '波形图', '相图',
    '特性曲线', '伏安特性', '频谱', '响应曲线', '接线图', '时序图',
    '符号', '器件', '晶体管', '运放', '电路',
    'comparison', 'compare', 'difference', 'structure', 'topology',
    'diagram', 'schematic', 'layout', 'waveform', 'curve', 'chart',
    'geometry', 'spatial', 'assembly', 'symbol', 'transistor', 'circuit',
  ],
  textual: [
    '公式', '推导', '证明', '求解', '计算', '定理', '表达式', '方程式',
    '恒等式', '运算法则', '定义', '概念', '性质', '结论', '条件',
    'formula', 'derive', 'derivation', 'proof', 'theorem', 'equation',
    'definition', 'identity',
  ],
});

/** Visual kinds that explicitly require an image; the model may set `kind` directly. */
const VISUAL_KINDS_NEEDING_IMAGE = new Set([
  VISUAL_KIND.DIAGRAM,
  VISUAL_KIND.CIRCUIT,
  VISUAL_KIND.CHART,
]);

const MAX_QUERY_CHARS = 120;

/** Resolve a stable topic identity: explicit topicKey, then id/key, then a normalized title. */
function topicKeyOf(topic) {
  const explicit = topic?.topicKey ?? topic?.key ?? topic?.id;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const title = String(topic?.title ?? topic?.name ?? topic?.text ?? '').trim();
  if (!title) throw new Error('主题缺少 topicKey，也没有可用于推导的标题');
  // The key must be deterministic: the same title must resolve to the same key across planning runs.
  // Otherwise the coordinator's idempotency key (topicKey + imageUrl -> visualId) will not remain stable.
  return `topic:${title.replace(/\s+/g, '').toLowerCase().slice(0, 40)}`;
}

/** Return a readable topic name for search queries and explanations; do not expose the internal key. */
function topicTitleOf(topic) {
  const title = String(topic?.title ?? topic?.name ?? topic?.text ?? '').trim();
  if (title) return title;
  return topicKeyOf(topic);
}

/** Combine all searchable topic text: title, summary, and declared keywords. */
function topicTextOf(topic) {
  const parts = [
    topic?.title, topic?.name, topic?.text,
    topic?.summary, topic?.description, topic?.definitionSummary,
  ];
  if (Array.isArray(topic?.keywords)) parts.push(topic.keywords.join(' '));
  if (Array.isArray(topic?.signals)) parts.push(topic.signals.join(' '));
  return parts.filter((p) => typeof p === 'string' && p.trim()).join(' ').toLowerCase();
}

/** Return deduplicated matching signals so the decision reason can cite its specific evidence. */
function matchSignals(text, words) {
  const hits = [];
  for (const word of words) {
    if (text.includes(word.toLowerCase())) hits.push(word);
  }
  return hits;
}

/**
 * Normalize topic coverage supplied by callers.
 *
 * Accept both supported input shapes:
 * - An array such as `[{ topicKey, ratio, visualCount }]`.
 * - A map such as `{ topicKey: { ratio, visualCount } }`.
 * A topicKey with no record is uncovered; it is not equivalent to a recorded zero-coverage topic.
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
 * Group existing visual assets by topic.
 *
 * Only two asset sources count as satisfying coverage:
 * - `video_crop`: original board or diagram captures that belong to the topic.
 * - `external`: previously searched and persisted web images.
 * Ignore other current or future sources so unrelated assets cannot be mistaken for topic evidence.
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
 * Build a bounded search query.
 *
 * Rules:
 * - Preserve subject terminology verbatim (for example, `PN junction`, `Bode plot`, and `MOSFET`); do not
 *   split or translate it, because search engines may return unrelated images after its wording changes.
 * - Add intent terms such as `diagram` to favor explanatory images over news photography.
 * - Truncate only trailing intent terms; never truncate the topic itself.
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
  // Preserve the topic when the query is too long; dropping optional intent terms is safer than losing the subject.
  return query.slice(0, MAX_QUERY_CHARS).trim();
}

/**
 * Plan external-image requirements for the supplied topics.
 *
 * @param {object} input
 * @param {Array<object>} input.topics Topics with at least a title or topicKey.
 * @param {Array<object>} [input.existingVisuals] Persisted visual assets.
 * @param {Array|object} [input.coverage] Topic coverage ratios in the range 0..1.
 * @param {number} [input.coveredRatio] Threshold treated as covered; defaults to COVERED_RATIO.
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
    // Plan each topic once; the model may repeat a concept across multiple delta fields.
    if (seen.has(topicKey)) continue;
    seen.add(topicKey);

    const title = topicTitleOf(topic);
    const text = topicTextOf(topic);
    const declaredKind = VISUAL_KINDS_NEEDING_IMAGE.has(topic.kind) ? topic.kind : null;

    // Rule 1: Original video frames already cover the topic; this highest-priority rule overrides semantic signals.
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

    // Rule 2: An explicit diagram kind means an image is required; the model has already classified the topic.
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

    // Rule 3: Formula or derivation signals without visual signals do not require an external image.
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

    // Rule 4: Comparison, structure, or spatial signals indicate that an image may help.
    if (visualHits.length > 0) {
      // A zero screenshot count with nontrivial coverage suggests the captured frames belong to another topic.
      // When at least one original frame exists, lower the priority so classroom evidence remains preferred.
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

    // Fallback: no signal means no external search; keep the planner conservative.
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
