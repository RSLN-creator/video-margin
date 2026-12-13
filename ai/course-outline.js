'use strict';

/**
 * 课程大纲：先让模型看整门课的字幕，产出一份知识点清单，后续每段按它组织。
 *
 * 这个模块是什么：**纯函数**——把课程字幕压成一次请求、把返回 JSON 压成
 * 可注入提示词的短大纲。不调模型、不读盘。
 *
 * 为什么需要（真实问题）：分段生成时每段只看得到自己那几分钟，
 * 于是同一门课的框架被反复介绍、章节名各写各的。给一份全局大纲，
 * 模型知道"这门课一共讲什么、这段是第几块"，比在提示词里加十条禁令有效。
 *
 * 不可违反的约束：
 *   - 只写字幕里真实出现的内容；解析失败或没有足够字幕时返回空，不阻塞生成。
 *   - 大纲是**建议结构**，允许模型按实际内容调整，不强制对齐。
 */

const OUTLINE_SYSTEM = '你是课程笔记的结构编辑。把课程字幕整理成一份知识点大纲，供后续分段写作参考。';
const MAX_OUTLINE_TRANSCRIPT_CHARS = 60000;

/** 字幕少于这个条数时不值得单独跑一次大纲（信息量太少）。 */
const MIN_CUES = 20;

function shouldBuildOutline(rows) {
  return Array.isArray(rows) && rows.length >= MIN_CUES;
}

/**
 * @param {Array<{startMs?:number,start?:number,text?:string}>} rows 按时间排序的字幕
 * @param {string} [title]
 * @param {object} [videoMeta] Media metadata such as category, uploader, description, part title, and comments
 * @returns {string} 发模型的 user 消息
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
    { "title": "知识点标题", "points": ["这句要讲的要点，最多3条"], "startSec": 0, "endSec": 0 }
  ]
}
要求：
- 只写字幕里真正讲到的东西；噪声听不懂就跳过，不要按学科常识补。
- 每条一个知识点，最多 20 条；同一主题合并，不要按时间机械切。
- title 用能直接当笔记小标题的短语。
- 先看标题、分区、UP 主、简介、分集标题和评论判断课程目的，再决定 knowledge / record / mixed；不要只凭几个孤立词判定。
- plan 是整门课的建议，不是固定模板；后续分段可以根据实际证据调整。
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
 * 把模型返回的大纲整理成可注入的短文本；结构不对就返回空串。
 * @param {string} raw
 * @returns {string}
 */
/**
 * 容错解析模型输出：max_tokens 截断时 JSON.parse 会失败，整份大纲被丢掉（实测常见）。
 * 这里先补齐最后一个完整对象的括号，再退回正则抽取标题。
 */
function parseOutlineLoose(raw) {
  const failures = [];
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) { failures.push(String(error && error.message || error)); }
  const begin = text.indexOf('{');
  if (begin < 0) return null;
  const body = text.slice(begin);
  const lastObj = body.lastIndexOf('}');
  if (lastObj > 0) {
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

function formatOutline(raw, context = {}) {
  const parsed = parseOutlineLoose(raw);
  if (!parsed) return '';
  const items = Array.isArray(parsed?.outline) ? parsed.outline.slice(0, 20) : [];
  const lines = [];
  for (const item of items) {
    const title = String(item?.title || '').trim();
    if (!title) continue;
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
    lines.push(points ? `- ${title}${time}：${points}` : `- ${title}${time}`);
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
  return ['课程笔记计划（模型建议，可按实际证据调整）：', ...lines].join('\n');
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
  parseOutlineLoose,
  reconcileCoursePlan,
};


