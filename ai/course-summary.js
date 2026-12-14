'use strict';

/**
 * Whole-course synthesis prompt and managed-section helpers.
 *
 * The live note is append-only for fast capture; at natural playback end one bounded
 * model call turns the complete subtitle set and the saved outline into a clean,
 * review-ready summary. The generated block is managed separately from live notes.
 */

const SUMMARY_PROMPT_VERSION = 'course-summary/1';
const SUMMARY_START_MARKER = '<!-- video-margin-summary:start -->';
const SUMMARY_END_MARKER = '<!-- video-margin-summary:end -->';
const SUMMARY_HEADING = '## 全课总结';

const SUMMARY_SYSTEM = `你是严谨的课程笔记编辑。你的任务是把一堂完整课程整理成一份可直接复习的全课总结。

只依据提供的完整字幕、课程大纲和已有笔记结构；不得编造字幕里没有的公式、数值、例题或结论。字幕是可能含同音错字的 ASR：把握不准的术语、符号或推导可省略，不要猜写。

输出要求：
- 只输出 Markdown 正文：不要代码围栏、不要 frontmatter、不要“全课总结”总标题。用 3–7 个三级标题（###）自拟准确的知识点名，按大纲的知识顺序组织。
- 面向复习，直接陈述知识：核心定义、成立条件、判断步骤、公式与符号含义、典型例题的结论、易错点。不要逐句转写口语，不要只列空泛目录。
- 保留关键公式和判据；条件必须与证据一致。例题用“例：…”直接写题干要点与解法结论，不写序号方位。
- 严禁看图说话和素材旁白：不写“左图、右图、上图、下图、图中、画面中、画面里、本段、本视频、字幕提到、视频讲到、大纲要求、如图所示、截图”等；不写“本段字幕与课程无关”“不新增正文”“待核实事项”等元说明或空章节。
- 直接讲学科知识本身；不要写“老师说”“这一课讲了”等旁观者口吻。标题和正文不要重复堆叠同一个知识点。
- 使用简体中文；行内公式用 $...$，独立公式用 $$...$$；不需要配图，也不要输出图片链接。
- 信息密度优先，长度约 1200–2600 字；若课程本身很短，可更短。`;

function normalizeSummaryBody(raw) {
  let text = String(raw || '').trim();
  text = text.replace(/^\s*```(?:markdown|md)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  text = text.replace(/^---\s*\n[\s\S]*?\n---\s*\n/, '').trim();
  // The managed wrapper owns the level-2 course heading; summary headings live below it.
  text = text.replace(/^#{1,2}\s+(?:全课总结|课程总结)\s*$/gm, '').trim();
  text = text.replace(/^#{1,2}\s+/gm, '### ');
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function findSummaryQualityIssues(markdown) {
  const text = String(markdown || '');
  const issues = [];
  if (text.length < 120) issues.push('总结过短或为空');
  const screen = [...new Set(text.match(/(左图|右图|上图|下图|图中|画面中|画面里|画面显示|画面切|本段画面|本段|本视频|字幕提到|视频讲到|视频提到|截图中|本图中|如图所示|见左图|见右图)/g) || [])];
  if (screen.length) issues.push(`出现看图说话或素材旁白：${screen.slice(0, 8).join('、')}`);
  const meta = [...new Set(text.match(/(不新增正文|待核实事项|无关字幕说明|大纲要求|知识框架中)/g) || [])];
  if (meta.length) issues.push(`出现元说明：${meta.slice(0, 6).join('、')}`);
  if (/^#{1,2}\s+/m.test(text)) issues.push('总结包含高于三级的总标题');
  if (!/^###\s+\S/m.test(text)) issues.push('总结缺少三级知识点标题');
  const headings = [...text.matchAll(/^###\s+(.+)$/gm)].map((match) => match[1].trim());
  if (headings.length > 1 && new Set(headings).size !== headings.length) issues.push('总结有重复标题');
  if (/^\s*\|.*\|\s*\n\s*\|[\s:|-]+\|\s*$/m.test(text)) {
    // Tables are allowed when they carry compact comparisons; they are not a defect by themselves.
  }
  return issues;
}

function formatClock(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function sampleRowsByBudget(rows, maxChars = 26000) {
  const clean = (Array.isArray(rows) ? rows : [])
    .map((row) => ({
      startMs: Number.isFinite(Number(row?.startMs)) ? Number(row.startMs) : Math.round((Number(row?.start ?? row?.from) || 0) * 1000),
      text: String(row?.text ?? row?.content ?? '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((row) => row.text)
    .sort((a, b) => a.startMs - b.startMs);
  if (!clean.length) return [];
  const total = clean.reduce((sum, row) => sum + row.text.length + 14, 0);
  if (total <= maxChars) return clean;
  // Keep chronological coverage of the whole lesson when the transcript is too long.
  const keep = Math.max(20, Math.floor(clean.length * maxChars / total));
  const sampled = [];
  for (let i = 0; i < keep; i += 1) {
    sampled.push(clean[Math.min(clean.length - 1, Math.round(i * (clean.length - 1) / Math.max(1, keep - 1)))]);
  }
  return sampled.filter((row, index) => index === 0 || row !== sampled[index - 1]);
}

function existingHeadingDigest(markdown, maxLines = 40) {
  const seen = new Set();
  const out = [];
  for (const match of String(markdown || '').matchAll(/^#{2,4}\s+(.+)$/gm)) {
    const title = match[1].trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    out.push(title);
    if (out.length >= maxLines) break;
  }
  return out.join('\n');
}

function buildCourseSummaryMessage({ title = '', outline = '', rows = [], existingMarkdown = '' } = {}) {
  const sampled = sampleRowsByBudget(rows);
  if (!sampled.length) return '';
  const transcript = sampled.map((row) => `[${formatClock(row.startMs)}] ${row.text}`).join('\n');
  const parts = [
    `# 课程：${String(title || '未命名课程').trim()}`,
    outline ? `## 已保存的课程大纲\n${String(outline).trim().slice(0, 7000)}` : '## 课程大纲\n（无，可依据字幕自行组织结构）',
    `## 现有随堂笔记的知识点标题（只作覆盖参考，可能有重复）\n${existingHeadingDigest(existingMarkdown) || '（无）'}`,
    `## 完整课程字幕（${sampled.length} 条，按时间顺序）\n${transcript}`,
    '## 任务\n请生成一份干净、连贯、可直接复习的全课总结正文（Markdown，仅三级及以下标题）。覆盖全片重点，不照抄随堂笔记的重复段落，不写素材旁白或元说明。',
  ];
  return parts.join('\n\n');
}

function upsertCourseSummary(rawMarkdown, summaryBody) {
  const raw = String(rawMarkdown || '').replace(/\r\n/g, '\n');
  const body = normalizeSummaryBody(summaryBody);
  if (!body) throw new Error('全课总结为空，拒绝写入');
  const block = `${SUMMARY_HEADING}\n\n${SUMMARY_START_MARKER}\n${body}\n${SUMMARY_END_MARKER}`;
  const existing = /##\s*(?:全课总结|课程总结)\s*\n+<!--\s*video-margin-summary:start\s*-->[\s\S]*?<!--\s*video-margin-summary:end\s*-->/;
  if (existing.test(raw)) return raw.replace(existing, block).replace(/\n{3,}/g, '\n\n');
  const markerBlock = /<!--\s*video-margin-summary:start\s*-->[\s\S]*?<!--\s*video-margin-summary:end\s*-->/;
  if (markerBlock.test(raw)) return raw.replace(markerBlock, block).replace(/\n{3,}/g, '\n\n');
  const liveHeading = /^##\s+随堂笔记\s*$/m.exec(raw);
  if (liveHeading) {
    const index = liveHeading.index;
    const before = raw.slice(0, index).replace(/\s+$/, '');
    const after = raw.slice(index);
    return `${before ? `${before}\n\n` : ''}${block}\n\n${after}`.replace(/\n{3,}/g, '\n\n');
  }
  return `${raw.replace(/\s+$/, '')}\n\n${block}\n`;
}

module.exports = {
  SUMMARY_PROMPT_VERSION,
  SUMMARY_SYSTEM,
  SUMMARY_START_MARKER,
  SUMMARY_END_MARKER,
  SUMMARY_HEADING,
  normalizeSummaryBody,
  findSummaryQualityIssues,
  sampleRowsByBudget,
  buildCourseSummaryMessage,
  upsertCourseSummary,
};
