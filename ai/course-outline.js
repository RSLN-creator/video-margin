'use strict';

/**
 * Course outline: inspect the full course transcript once and produce a topic list to guide later segments.
 *
 * This module contains **pure functions** that compress course subtitles into one request and convert the returned JSON into
 * a compact outline that can be injected into later prompts. It does not call the model or access disk.
 *
 * Why this is needed: during segmented generation, each request sees only its own few minutes of the course,
 * so the course structure is repeatedly reintroduced and section names drift between segments. A global outline lets
 * the model understand the course as a whole and where the current segment belongs, which is more effective than adding many prompt prohibitions.
 *
 * Invariants:
 * - Include only content present in the transcript. Return an empty result when parsing fails or there is insufficient subtitle evidence; do not block note generation.
 * - Treat the outline as a **suggested structure**. The model may adapt it to the actual evidence; exact alignment is not required.
 */

const OUTLINE_SYSTEM = '你是课程笔记的结构编辑。先把整门课字幕整理成一份知识框架：按主题/题型/模块分类，标题简洁、可用于记忆，覆盖全部知识点且不遗漏；这份框架的标题就是后续笔记的章节名，后续写作必须逐字沿用，不得改名或另起同义标题。';
const MAX_OUTLINE_TRANSCRIPT_CHARS = 60000;

/** Do not make a separate outline request when the transcript contains fewer than this many cues. */
const MIN_CUES = 20;

function shouldBuildOutline(rows) {
  return Array.isArray(rows) && rows.length >= MIN_CUES;
}

/**
 * @param {Array<{startMs?:number,start?:number,text?:string}>} rows Subtitle cues sorted by time
 * @param {string} [title]
 * @param {object} [videoMeta] Media metadata such as category, uploader, description, part title, and comments
 * @returns {string} User message sent to the model
 */
function buildOutlineMessage(rows, title = '', videoMeta = null) {
  const list = (Array.isArray(rows) ? rows : [])
    .map((row) => {
      const ms = Number(row?.startMs);
      const seconds = Number.isFinite(ms) ? ms / 1000 : Number(row?.start ?? 0);
      const text = String(row?.text || '').trim();
      return text ? `${Math.round(seconds)}s ${text}` : '';
    })
    .filter(Boolean);
  const transcript = sampleTranscript(list, MAX_OUTLINE_TRANSCRIPT_CHARS);
  const meta = videoMeta && typeof videoMeta === 'object' ? videoMeta : {};
  const identity = [];
  if (meta.partition) identity.push(`分区：${String(meta.partition).slice(0, 80)}`);
  if (meta.uploader) identity.push(`UP 主：${String(meta.uploader).slice(0, 80)}`);
  if (meta.partTitle) identity.push(`分集标题：${String(meta.partTitle).slice(0, 160)}`);
  if (meta.description) identity.push(`简介：${String(meta.description).slice(0, 800)}`);
  // hotComments is the current adapter field; comments is retained for old
  // callers and persisted jobs that predate the metadata rename.
  const sourceComments = Array.isArray(meta.hotComments)
    ? meta.hotComments
    : (Array.isArray(meta.comments) ? meta.comments : []);
  const comments = sourceComments
    .map((comment) => String(comment?.text || comment || '').trim())
    .filter(Boolean)
    .slice(0, 5)
    .map((comment) => `- ${comment.slice(0, 300)}`);
  if (comments.length) identity.push(`热门评论：\n${comments.join('\n')}`);
  return `课程：${title || '未命名课程'}
${identity.join('\n')}

下面是这门课字幕的跨时间采样（按时间排序，可能含 ASR 噪声；首尾与中段都保留）：

${transcript}

请输出 JSON：
{
  "plan": {
    "noteType": "knowledge" | "record" | "mixed",
    "organization": "这门课最适合怎样组织，一句话",
    "length": "short" | "medium" | "long",
    "visualPolicy": "none" | "internal-first" | "external-if-needed",
    "visualFocus": ["真正需要图解释的知识单元"]
  },
  "outline": [
    { "category": "所属模块/题型/主题", "title": "知识点标题", "points": ["这句要讲的要点，最多3条"], "startSec": 0, "endSec": 0 }
  ]
}
要求：
- 只写字幕里真正讲到的东西；噪声听不懂就跳过，不要按学科常识补。
- 先分类再列点：category 是模块/题型/主题（如“基本组态”“功率放大”“例题”），同一类放一起；不要按时间机械切。分类要便于记忆，控制在 3–8 个。
- 覆盖全部知识点，不遗漏；同一主题合并，但不要为了凑条数丢掉小节。最多 24 条。
- title 用能直接当笔记小标题的短语，全篇唯一、不含时间、不加序号；这些标题是后续笔记的硬结构，后续必须逐字沿用。
- 先看标题、分区、UP 主、简介、分集标题和评论判断课程目的，再决定 knowledge / record / mixed；不要只凭几个孤立词判定。
- plan 描述整门课的组织方式；outline 的标题不是建议，而是后续分段写作必须沿用的章节名。
- 图片用于课堂结构、空间关系、对比、题图、界面、实物参考，以及能明显帮助记忆的内容；纯公式、语言技巧或装饰内容不必强行配图。`;
}

/**
 * Sample across the whole transcript instead of spending the budget on the
 * opening minutes. Each bucket contributes its opening lines, so a six-hour
 * course still exposes topics from beginning, middle and end.
 */
function sampleTranscript(lines, maxChars = MAX_OUTLINE_TRANSCRIPT_CHARS) {
  const values = Array.isArray(lines) ? lines.filter(Boolean) : [];
  const budget = Math.max(2000, Number(maxChars) || MAX_OUTLINE_TRANSCRIPT_CHARS);
  const total = values.reduce((sum, line) => sum + line.length + 1, 0);
  if (total <= budget) return values.join('\n');
  const lastLine = values.at(-1);
  const omission = '\n…（跨时间段省略）…\n';
  const reserve = lastLine.length + omission.length + 2;
  const sampledBudget = Math.max(1000, budget - reserve);
  const buckets = Math.min(12, values.length);
  const perBucket = Math.max(120, Math.floor(sampledBudget / buckets));
  const sampled = [];
  for (let bucket = 0; bucket < buckets; bucket += 1) {
    const start = Math.floor((bucket * values.length) / buckets);
    const end = Math.floor(((bucket + 1) * values.length) / buckets);
    let used = 0;
    for (let index = start; index < end; index += 1) {
      const line = values[index];
      if (used > 0 && used + line.length + 1 > perBucket) break;
      sampled.push(line);
      used += line.length + 1;
    }
  }
  const head = sampled.join('\n').slice(0, sampledBudget).replace(/\s+$/, '');
  return `${head}${omission}${lastLine}`.slice(0, budget);
}

/**
 * Parse model output defensively: max_tokens truncation makes JSON.parse fail and can discard the entire outline, which occurs in practice.
 * First try to close the last complete object, then fall back to extracting titles with a regular expression.
 */
function parseOutlineLoose(raw) {
  const failures = [];
  const text = String(raw ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) { failures.push(String(error && error.message || error)); }
  const begin = text.indexOf('{');
  if (begin < 0) return null;
  const body = text.slice(begin);
  const lastObj = body.lastIndexOf('}');
  if (lastObj > 0) {
    try {
      const complete = JSON.parse(body.slice(0, lastObj + 1));
      if (complete && typeof complete === 'object') return complete;
    } catch (error) { failures.push(String(error && error.message || error)); }
    for (const tail of [']}', ']}', '}']) {
      const candidate = body.slice(0, lastObj + 1).replace(/,\s*$/, '') + tail;
      try {
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed && parsed.outline) && parsed.outline.length) return parsed;
      } catch (error) { failures.push(String(error && error.message || error)); }
    }
  }
  const items = [];
  const titleRe = /"title"\s*:\s*"([^"]{1,80})"/g;
  let match;
  while ((match = titleRe.exec(text))) items.push({ title: match[1], points: [] });
  return items.length ? { outline: items } : null;
}

/** Last-resort baseline when the model cannot return parseable JSON for a transcript that is otherwise usable. */
function fallbackOutline({ title = '', rows = [] } = {}) {
  if (!shouldBuildOutline(rows)) return '';
  const label = String(title || '').trim().slice(0, 80) || '本集内容';
  return [
    '课程笔记结构基线（模型大纲暂不可用；先按本集主题组织，后续段落沿用已有标题）：',
    `- **${label}**：本集核心概念、推导与例题。`,
  ].join('\n');
}

/**
 * Format the model outline as compact text that can be injected into later prompts.
 * Return an empty string when the parsed structure contains no usable outline or plan.
 *
 * @param {string} raw Raw model response
 * @param {object} [context] Course identity metadata used when reconciling the suggested plan
 * @returns {string} Compact outline text, or an empty string when no usable content exists
 */
function formatOutline(raw, context = {}) {
  const parsed = parseOutlineLoose(raw);
  if (!parsed) return '';
  const items = Array.isArray(parsed?.outline) ? parsed.outline.slice(0, 24) : [];
  const groups = new Map();
  for (const item of items) {
    const title = String(item?.title || '').trim();
    if (!title) continue;
    const category = String(item?.category || '知识框架').trim().slice(0, 40) || '知识框架';
    const points = (Array.isArray(item.points) ? item.points : [])
      .map((point) => String(point || '').trim())
      .filter(Boolean)
      .slice(0, 3)
      .join('；');
    const start = Number(item?.startSec);
    const end = Number(item?.endSec);
    const time = Number.isFinite(start) && start > 0
      ? `（${Math.round(start)}–${Number.isFinite(end) && end > start ? Math.round(end) : Math.round(start)}s）`
      : '';
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(points ? `- **${title}**${time}：${points}` : `- **${title}**${time}`);
  }
  const lines = [];
  for (const [category, entries] of groups) {
    lines.push(`### ${category}`, ...entries);
  }
  const plan = formatCoursePlan(reconcileCoursePlan(parsed?.plan, context), context);
  if (!lines.length) return plan;
  return [plan, lines.join('\n')].filter(Boolean).join('\n\n').slice(0, 2400);
}

function formatCoursePlan(plan, context = {}) {
  if (!plan || typeof plan !== 'object') return '';
  const noteType = ['knowledge', 'record', 'mixed'].includes(plan.noteType) ? plan.noteType : '';
  const length = ['short', 'medium', 'long'].includes(plan.length) ? plan.length : '';
  const visualPolicy = ['none', 'internal-first', 'external-if-needed'].includes(plan.visualPolicy)
    ? plan.visualPolicy
    : '';
  const organization = String(plan.organization || '').trim().slice(0, 200);
  const visualFocus = (Array.isArray(plan.visualFocus) ? plan.visualFocus : [])
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .slice(0, 6);
  const lines = [];
  if (noteType) lines.push(`- 笔记类型：${noteType}`);
  if (organization) lines.push(`- 组织建议：${organization}`);
  if (length) lines.push(`- 篇幅建议：${length}`);
  if (visualPolicy) lines.push(`- 图片策略：${visualPolicy}`);
  if (visualFocus.length) lines.push(`- 可能需要图的知识单元：${visualFocus.join('；')}`);
  if (!lines.length) return '';
  void context;
  return ['课程笔记结构基线（标题必须逐字沿用，不得改名或另起同义标题）：', ...lines].join('\n');
}

/**
 * Correct only obvious identity conflicts. The model still decides mixed or
 * ambiguous courses; these guards prevent an exam joke being treated as a
 * language course and an electronics course being treated as a vlog.
 */
function reconcileCoursePlan(plan, { title = '', videoMeta = null } = {}) {
  if (!plan || typeof plan !== 'object') return plan;
  const meta = videoMeta && typeof videoMeta === 'object' ? videoMeta : {};
  const identity = [
    title,
    meta.partition,
    meta.partTitle,
    meta.description,
  ].map((value) => String(value || '')).join(' ').toLowerCase();
  const recordPartition = /音乐|游戏|生活|影视|动画|鬼畜|搞笑|娱乐|舞蹈|美食|运动|动物圈/.test(
    String(meta.partition || ''),
  );
  const recordIdentity = /搞笑|恶搞|be\s*like|ai生成|短片|短剧|翻唱|实况|vlog|鬼畜/.test(identity);
  const knowledgeIdentity = /模电|数电|模拟电子|数字电子|电路|高等数学|线性代数|概率论|物理|化学|课程|教程|期末|考研|考点|定理|公式|推导/.test(identity);
  const next = { ...plan };
  if (plan.noteType === 'knowledge' && (recordPartition || recordIdentity)) {
    next.noteType = 'record';
  } else if (plan.noteType === 'record' && !recordPartition && knowledgeIdentity && !recordIdentity) {
    next.noteType = 'knowledge';
  }
  return next;
}

module.exports = {
  OUTLINE_SYSTEM,
  MIN_CUES,
  shouldBuildOutline,
  buildOutlineMessage,
  MAX_OUTLINE_TRANSCRIPT_CHARS,
  sampleTranscript,
  formatCoursePlan,
  formatOutline,
  fallbackOutline,
  parseOutlineLoose,
  reconcileCoursePlan,
};
