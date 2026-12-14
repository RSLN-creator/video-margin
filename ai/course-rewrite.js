'use strict';

/**
 * Manual whole-course rewrite: one model call turns the complete transcript,
 * outline and existing draft into a concise textbook-style note. Figures are
 * placed through explicit markers so the host can attach freshly cropped slides.
 */

const { sampleRowsByBudget } = require('./course-summary');

const REWRITE_PROMPT_VERSION = 'course-rewrite/1';

const REWRITE_SYSTEM = `你是一位严谨的学科课程主编。请把一堂完整课程重写成一份可以直接用来复习的精简精讲笔记。
材料包括完整字幕（可能有同音错字）、已有笔记草稿（可能含重复、旧内容和元说明）和课程大纲。以字幕与草稿相互印证的事实为准；公式、符号、数字必须与材料一致，不确定的细节不要猜写，不得编造。

输出只包含 Markdown 正文：不要 frontmatter、不要代码围栏、不要总标题，直接输出 8–14 个三级标题（###）组成的主体。
写作要求：
- 教材式直接陈述，连贯、精炼、可复习。每个知识点写清定义、成立条件、判据、推导步骤或例题解法；公式用 $...$ 或 $$...$$。
- 覆盖全课的知识主线与全部重要例题：每个例题保留电路识别、反馈环路、极性/组态判断、反馈系数、深度负反馈闭环增益；材料有数值解答时写出结果与关键步骤。
- 严禁看图说话和素材旁白：不写“左图、右图、上图、下图、图中、画面、截图、本段、本视频、字幕提到、老师讲到、PPT、如图”等。直接以电路拓扑、元件、信号通路和例题标题表达。
- 禁止重复堆叠标题、公式或结论；禁止“待核实事项”“不新增正文”“无关字幕”等元说明；不要写“本课讲了”“这一节”等旁观叙述。
- 如果提供了图片占位符 {{figure:N}}：必须把每个占位符原样、各出现一次，独占一行，放在讲解对应知识点的标题之后或对应例题标题之后。不得修改占位符编号，不得自己添加图片链接。
- 使用简体中文；标题自拟准确知识点名；信息密度高，长度以讲清全部重点为准。`;

function normalizeRewriteBody(raw) {
  let text = String(raw || '').trim();
  text = text.replace(/^\s*```(?:markdown|md)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  text = text.replace(/^---\s*\n[\s\S]*?\n---\s*\n/, '').trim();
  text = text.replace(/^#{1,2}\s+/gm, '### ');
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function buildCourseRewriteMessage({ title = '', outline = '', rows = [], existingMarkdown = '', figures = [] } = {}) {
  const sampled = sampleRowsByBudget(rows, 30000);
  if (!sampled.length) return '';
  const transcript = sampled.map((row) => {
    const total = Math.max(0, Math.floor((Number(row.startMs) || 0) / 1000));
    return `[${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}] ${row.text}`;
  }).join('\n');
  const figureList = (Array.isArray(figures) ? figures : []).map((figure) => (
    `{{figure:${figure.index}}} —— ${String(figure.caption || '课程配图').replace(/\s+/g, ' ').slice(0, 160)}`
  )).join('\n');
  return [
    `# 课程：${String(title || '未命名课程').trim()}`,
    outline ? `## 课程大纲\n${String(outline).trim().slice(0, 7000)}` : '## 课程大纲\n（无，可依据字幕自行组织）',
    `## 现有笔记草稿（可能含重复或旧格式，只作公式与例题细节参考，不得照抄重复、旁白或元说明）\n${String(existingMarkdown || '').slice(0, 52000)}`,
    `## 完整字幕（${sampled.length} 条，按时间排序）\n${transcript}`,
    figureList
      ? `## 可插入的课程配图（每个占位符必须且只能出现一次，独占一行，放到最相关的知识点或例题下）\n${figureList}`
      : '## 可插入的课程配图\n（无；不要输出任何图片链接或占位符）',
    '## 任务\n请输出精简重写后的完整笔记正文（仅三级标题和正文）。',
  ].join('\n\n');
}

function findRewriteIssues(markdown, figures = []) {
  const text = String(markdown || '');
  const issues = [];
  if (text.length < 400) issues.push('重写正文过短或为空');
  const headings = [...text.matchAll(/^###\s+(.+)$/gm)].map((match) => match[1].trim());
  if (headings.length < 4) issues.push('知识点标题少于 4 个');
  if (headings.length > 1 && new Set(headings).size !== headings.length) issues.push('存在重复标题');
  if (/^#{1,2}\s+/m.test(text)) issues.push('正文包含高于三级的标题');
  const banned = [...new Set(text.match(/(左图|右图|上图|下图|图中|画面中|画面里|画面显示|本段画面|本段|本视频|字幕提到|视频讲到|视频提到|截图中|本图中|如图所示|待核实事项|不新增正文|无关字幕说明)/g) || [])];
  if (banned.length) issues.push(`出现看图说话或素材旁白：${banned.slice(0, 8).join('、')}`);
  const markers = [...text.matchAll(/\{\{figure:(\d+)\}\}/g)].map((match) => Number(match[1]));
  const expected = (Array.isArray(figures) ? figures : []).map((figure) => Number(figure.index));
  for (const id of expected) {
    const count = markers.filter((value) => value === id).length;
    if (count !== 1) issues.push(`配图占位符 {{figure:${id}}} 出现 ${count} 次，必须恰好一次`);
  }
  for (const id of new Set(markers)) {
    if (!expected.includes(id)) issues.push(`出现未提供的配图占位符 {{figure:${id}}}`);
  }
  return issues;
}

function renderRewriteWithFigures(markdown, figures = []) {
  let out = String(markdown || '');
  for (const figure of Array.isArray(figures) ? figures : []) {
    const caption = String(figure.caption || '课程配图').replace(/\s+/g, ' ').trim().slice(0, 160);
    const block = `![[${figure.path}]]${caption ? `\n*${caption}*` : ''}`;
    out = out.replace(new RegExp(`\\{\\{figure:${Number(figure.index)}\\}\\}`, 'g'), block);
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = {
  REWRITE_PROMPT_VERSION,
  REWRITE_SYSTEM,
  normalizeRewriteBody,
  buildCourseRewriteMessage,
  findRewriteIssues,
  renderRewriteWithFigures,
};
