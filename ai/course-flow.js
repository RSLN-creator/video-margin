'use strict';

/**
 * Prompt builders, response parsers and model adapter for the course-flow
 * engine. All model output is untrusted JSON; parsers normalize and reject
 * structural violations before the engine commits anything.
 */

const { modelCost } = require('../pricing');

const COURSE_FLOW_PROMPT_VERSION = 'cf-2026-12-14.1';

function parseJsonLoose(raw) {
  const text = String(raw ?? '').replace(/^\s*```(?:json|markdown|md)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  let parseError = null;
  try { return JSON.parse(text); } catch (error) { parseError = error; }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
  throw new Error(`model response is not valid JSON: ${parseError?.message || 'no object found'}`);
}

function stripFence(raw) {
  return String(raw ?? '').trim().replace(/^\s*```(?:markdown|md)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
}

function formatClock(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function cueLine(entry) {
  return `[${entry.id}] ${formatClock(entry.startMs)}-${formatClock(entry.endMs)} ${entry.text}`;
}

const OUTLINE_SYSTEM = `你是课程结构编辑。只依据给定字幕建立整集知识地图，不补造教师没讲的内容。
只输出 JSON：
{"points":[{"key":"p1","title":"简短知识点名（不是时间，不含序号）","category":"模块","objectives":["本点必须讲清什么"],"examples":[{"key":"e1","title":"例题名"}]}],
 "assignments":{"<cueId>":{"pointKey":"p1"} 或 {"type":"non_teaching","reason":"寒暄/广告/课程安排"} 或 {"type":"gap","reason":"听不清/空档"}},
 "mustHaves":[{"id":"m1","kind":"definition|formula|condition|derivation|example|pitfall|emphasis","text":"必须保留的要点","cueIds":["<cueId>"]}]}
要求：
- 按知识点组织，不按时间窗口机械切分；同一主题合并，标题全篇唯一且简短；最多 24 个知识点。
- 每个给定 cueId 必须在 assignments 中恰好出现一次（主归属）。一题多解或补充关联可另加 secondaryPointKeys。
- 例题作为所属知识点的 examples，不单独当知识点；课堂未讲到的不要生成例题。
- mustHaves 从原字幕提取定义、公式、成立条件、关键推导步骤、例题、易错点，供最终完整性与准确性核对。
- 不要输出解释或 Markdown 代码围栏。`;

function buildOutlineMessage({ title = '', cues = [], chunkLabel = '' }) {
  return [
    `# 课程：${title || '未命名课程'}${chunkLabel ? `（${chunkLabel}）` : ''}`,
    `## 完整字幕片段（共 ${cues.length} 条，cueId 必须原样引用）`,
    cues.map(cueLine).join('\n'),
    '## 任务\n按系统要求建立知识地图并覆盖每条字幕的归属，只输出 JSON。',
  ].join('\n\n');
}

function normalizePointCandidate(point, index) {
  const title = String(point?.title || '').replace(/\s+/g, ' ').trim();
  if (!title) throw new Error(`outline point ${index} is missing title`);
  const examples = (Array.isArray(point.examples) ? point.examples : [])
    .map((item) => ({ title: String(typeof item === 'string' ? item : item?.title || '').trim() }))
    .filter((item) => item.title);
  return {
    key: String(point.key || '').trim(),
    title,
    category: String(point.category || '').trim(),
    objectives: (Array.isArray(point.objectives) ? point.objectives : []).map(String).map((item) => item.trim()).filter(Boolean),
    examples,
  };
}

function parseOutlineChunk(raw, allowedCueIds) {
  const parsed = parseJsonLoose(raw);
  if (!parsed || !Array.isArray(parsed.points) || !parsed.points.length) throw new Error('outline chunk has no points');
  const allowed = new Set(allowedCueIds);
  const points = parsed.points.map(normalizePointCandidate);
  const keys = new Set();
  for (const point of points) {
    if (!point.key || keys.has(point.key)) throw new Error('outline chunk point keys must be present and unique');
    keys.add(point.key);
  }
  const assignments = {};
  const source = parsed.assignments && typeof parsed.assignments === 'object' ? parsed.assignments : {};
  for (const id of allowed) {
    const hit = source[id];
    if (!hit) throw new Error(`outline chunk missed cue ${id}`);
    if (hit.pointKey) {
      if (!keys.has(hit.pointKey)) throw new Error(`outline chunk used unknown point ${hit.pointKey}`);
      assignments[id] = {
        pointKey: hit.pointKey,
        ...(Array.isArray(hit.secondaryPointKeys) && hit.secondaryPointKeys.length ? { secondaryPointKeys: hit.secondaryPointKeys.filter((key) => keys.has(key)) } : {}),
      };
    } else if (hit.type === 'gap') assignments[id] = { type: 'gap', reason: String(hit.reason || '证据缺口') };
    else assignments[id] = { type: 'non_teaching', reason: String(hit.reason || '非教学内容') };
  }
  for (const id of Object.keys(source)) if (allowed.has(id) && !assignments[id]) throw new Error(`invalid assignment for ${id}`);
  return {
    points, assignments,
    mustHaves: Array.isArray(parsed.mustHaves) ? parsed.mustHaves.filter((item) => item && item.text).map((item) => ({ ...item })) : [],
  };
}

const MERGE_SYSTEM = `你负责合并同一集课程不同字幕分块得到的候选知识点。只输出 JSON：
{"groups":[{"title":"最终简短知识点名","category":"模块","objectives":["要点"],"members":[{"chunk":0,"key":"p1"}]}],"aliases":{}}
只有确属同一知识点的候选才并入同一组，保留所有要点与例题线索；不确定或讲法不同的并入同一组时要在 objectives 中保留双方要点，不得丢失。每组 title 全篇唯一。`;

function buildMergeMessage({ title, chunkResults }) {
  const lines = [];
  for (const [chunkIndex, chunk] of chunkResults.entries()) {
    for (const point of chunk.points) {
      lines.push(JSON.stringify({ chunk: chunkIndex, key: point.key, title: point.title, category: point.category, objectives: point.objectives, examples: point.examples }));
    }
  }
  return `# 课程：${title}\n## 各分块候选知识点（每行一个 JSON）\n${lines.join('\n')}\n\n请输出合并后的 groups，每个候选必须属于且只属于一个 group。只输出 JSON。`;
}

function parseMergeResult(raw, chunkResults) {
  const parsed = parseJsonLoose(raw);
  if (!parsed || !Array.isArray(parsed.groups)) throw new Error('merge result missing groups');
  const memberMap = new Map();
  for (const chunk of chunkResults) for (const point of chunk.points) memberMap.set(`${chunk.index}:${point.key}`, point);
  const keyForMember = new Map();
  const points = [];
  for (const [index, group] of parsed.groups.entries()) {
    const members = Array.isArray(group.members) ? group.members : [];
    if (!members.length) throw new Error('merge group has no members');
    const key = `g${index + 1}`;
    const resolved = members.map((member) => {
      const chunkIndex = Number(member.chunk);
      const original = memberMap.get(`${chunkIndex}:${member.key}`);
      if (!original) throw new Error(`merge group references unknown member ${member.chunk}:${member.key}`);
      return original;
    });
    const examples = [];
    const seenExamples = new Set();
    for (const original of resolved) for (const example of original.examples) {
      if (!seenExamples.has(example.title)) { seenExamples.add(example.title); examples.push(example); }
    }
    const objectives = [...new Set([...(Array.isArray(group.objectives) ? group.objectives : []).map(String), ...resolved.flatMap((item) => item.objectives)].map((item) => item.trim()).filter(Boolean))];
    points.push({
      key, title: String(group.title || resolved[0].title).trim(), category: String(group.category || resolved[0].category || '').trim(),
      objectives, examples,
    });
    for (const original of resolved) {
      const chunk = chunkResults.find((item) => item.index === Number(members.find((m) => memberMap.get(`${Number(m.chunk)}:${m.key}`) === original).chunk));
      keyForMember.set(`${chunk.index}:${original.key}`, key);
    }
  }
  if (keyForMember.size !== memberMap.size) throw new Error('merge result dropped candidate points');
  return { points, keyForMember };
}

function splitCueChunks(cues, maxChars = 24000, overlap = 3) {
  const chunks = [];
  let start = 0;
  while (start < cues.length) {
    let end = start;
    let used = 0;
    while (end < cues.length) {
      const size = cues[end].id.length + String(cues[end].text).length + 24;
      if (end > start && used + size > maxChars) break;
      used += size;
      end += 1;
    }
    const primaryIds = cues.slice(start, end).map((cue) => cue.id);
    chunks.push({ index: chunks.length, start, end, primaryIds });
    if (end >= cues.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  // Mark which ids are primary in which chunk; only those assignments are authoritative.
  return chunks;
}

const CHECKPOINT_SYSTEM = `你是随堂记录员。只把本批新证据提取为供之后写笔记用的结构化事实卡，不写完整文章、不写标题、不写画面旁白。
只输出 JSON：{"facts":[{"kind":"definition|condition|formula|derivation|example|number|pitfall|other","text":"简洁事实","evidenceIds":["<本批 evidenceId>"],"condition":"可选"}]}
规则：每条 fact 只写一个可核对要点；evidenceIds 只能引用本批给出的 id；公式/数字/条件必须有证据，听不清的不写；没有新知识输出 {"facts":[]}；不要编造。`;

function buildCheckpointMessage({ point, evidence = [], existingFacts = [] }) {
  return [
    `# 当前知识点\n${point.title}\n应讲清：${(point.objectives || []).join('；') || '（未指定）'}`,
    existingFacts.length ? `## 已有要点（只用于避免重复，不重新输出）\n${existingFacts.slice(-8).map((fact) => `- ${fact.text}`).join('\n')}` : '',
    `## 本批新证据（${evidence.length} 条，evidenceId 只能引用这些）`,
    evidence.map((entry) => `[${entry.id}] ${formatClock(entry.startMs)} ${entry.text}`).join('\n'),
    '## 任务\n提取本批新增事实卡，只输出 JSON。',
  ].filter(Boolean).join('\n\n');
}

function parseCheckpointResult(raw, allowedEvidenceIds) {
  const parsed = parseJsonLoose(raw);
  const allowed = new Set(allowedEvidenceIds);
  const facts = Array.isArray(parsed?.facts) ? parsed.facts : [];
  return {
    facts: facts.map((fact) => {
      const text = String(fact?.text || '').trim();
      if (!text) throw new Error('checkpoint fact text is empty');
      const refs = Array.isArray(fact.evidenceIds) ? fact.evidenceIds.map(String) : [];
      if (!refs.length || refs.some((id) => !allowed.has(id))) throw new Error('checkpoint fact cites evidence outside the batch');
      return {
        kind: String(fact.kind || 'other'), text,
        evidenceIds: [...new Set(refs)],
        ...(fact.condition ? { condition: String(fact.condition) } : {}),
      };
    }),
  };
}

const WRITE_SYSTEM = `你是严谨的学科课程主编。用给定知识点的全部证据、事实卡、必须项写成可直接复习的结构化精讲内容。
只输出 JSON：{"oneLine":"一句话结论","definition":"可选的定义/核心解释","conditions":["成立条件/判据"],"steps":["按先后顺序的推导或判断步骤，每步写操作与依据"],"formulas":[{"formula":"公式（LaTeX 或纯文本）","condition":"适用条件"}],"compare":[{"item":"对象","point":"要点"}],"examples":[{"title":"例题名","problem":"题干条件","steps":["解答步骤"],"result":"结果"}],"pitfalls":["易错点/易混点"],"keyTakeaways":["1-2 条带证据的结论"],"evidenceRefs":["<支持的 evidenceId>"],"evidence":[{"atMs":0,"quote":"可选回看定位的短句"}],"gaps":[{"reason":"证据不足而无法确认的内容","evidenceIds":[]}]}
写作规则：
- 按适用字段写：结论/定义、前提条件、推导步骤（操作+依据）、公式及适用范围、易错/反例、例题解法。不要空字段套话，不写寒暄、广告、课程安排、素材旁白；不写“本段/画面中/左图/右图/老师讲到”。
- 只填有证据且适用的字段，未用字段给空数组或省略；oneLine 必须一句话说清本点核心，不能只是标题复述。
- 每个数字、公式、符号、极性、单位和例题结论必须有证据；证据没讲完的标入 gaps，不补造、不猜全。课堂未展开的例题如实写课堂给出的部分。
- 例题写清题干条件、分析步骤、推导、结果；不自行新增图片链接或占位符。
- 同一结论、条件、范围只写一次；不同成立条件要并列讲清，不合并掉条件。精简是同一知识点只讲一次，不是删推导。
- 直接讲学科知识，学生视角，连贯可读；标题由外层控制，不要输出 H1/H2。`;

function buildPointMessage({ point, evidence = [], facts = [], mustHaves = [], examples = [] }) {
  const parts = [
    `# 知识点：${point.title}`,
    `应讲清：${(point.objectives || []).join('；') || '（由证据决定）'}`,
    `## 必须项\n${mustHaves.length ? mustHaves.map((item) => `- ${item.kind || 'point'}：${item.text}`).join('\n') : '（无独立清单，按证据）'}`,
    `## 关联例题\n${examples.length ? examples.map((item) => `- ${item.title}${item.prompt ? `：${item.prompt}` : ''}`).join('\n') : '（无）'}`,
    `## 证据（按时间）\n${evidence.map((entry) => `[${entry.id}] ${formatClock(entry.startMs)} ${entry.text}`).join('\n')}`,
    `## 已提事实卡\n${facts.map((fact) => `- ${fact.text}`).join('\n') || '（无）'}`,
    '## 任务\n写成该知识点的正式正文并输出 JSON。',
  ];
  return parts.join('\n\n');
}

function textList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

/** Deterministic layout for structured point content: soft callouts + short blocks. */
function renderStructuredPoint(data = {}) {
  const out = [];
  const oneLine = String(data.oneLine || '').trim();
  if (oneLine) out.push(`> [!abstract] 一句话结论\n> ${oneLine}`);
  const definition = String(data.definition || '').trim();
  if (definition) out.push(`**定义与核心**\n\n${definition}`);
  const conditions = textList(data.conditions);
  if (conditions.length) out.push(`**成立条件**\n\n${conditions.map((item) => `- ${item}`).join('\n')}`);
  const steps = textList(data.steps);
  if (steps.length) out.push(`**推导与步骤**\n\n${steps.map((item, index) => `${index + 1}. ${item}`).join('\n')}`);
  const formulas = Array.isArray(data.formulas) ? data.formulas.filter((item) => item && (item.formula || typeof item === 'string')) : [];
  if (formulas.length) {
    out.push(`**公式与条件**\n\n${formulas.map((item) => {
      if (typeof item === 'string') return `$$${item.trim()}$$`;
      const condition = String(item.condition || '').trim();
      return `$$${String(item.formula || '').trim()}$$\n\n适用条件：${condition || '见上文'}`;
    }).join('\n\n')}`);
  }
  const compare = Array.isArray(data.compare) ? data.compare.filter((item) => item && (item.item || item.point)) : [];
  if (compare.length) {
    out.push(`**对比**\n\n| 对象 | 要点 |\n| --- | --- |\n${compare.map((item) => `| ${String(item.item || '').replace(/\|/g, '\\|')} | ${String(item.point || '').replace(/\|/g, '\\|')} |`).join('\n')}`);
  }
  const examples = Array.isArray(data.examples) ? data.examples.filter((item) => item && (item.title || item.problem || item.result || (Array.isArray(item.steps) && item.steps.length))) : [];
  for (const [index, example] of examples.entries()) {
    const lines = [`> [!example] ${String(example.title || `例题 ${index + 1}`).trim()}`];
    const problem = String(example.problem || '').trim();
    if (problem) lines.push(`> **题目**：${problem.replace(/\n/g, '\n> ')}`);
    const exSteps = textList(example.steps);
    if (exSteps.length) lines.push(`> **解**：${exSteps.map((item, i) => `\n> ${i + 1}. ${item}`).join('')}`);
    const result = String(example.result || '').trim();
    if (result) lines.push(`> **结果**：${result}`);
    out.push(lines.join('\n'));
  }
  const pitfalls = textList(data.pitfalls);
  if (pitfalls.length) out.push(`> [!warning] 易错点\n${pitfalls.map((item) => `> - ${item}`).join('\n')}`);
  const evidence = Array.isArray(data.evidence) ? data.evidence.filter((item) => item && Number.isFinite(Number(item.atMs))) : [];
  if (evidence.length) {
    const times = [...new Set(evidence.map((item) => formatClock(Number(item.atMs))))];
    out.push(`回看：${times.join('、')}`);
  }
  return out.join('\n\n').trim();
}

function parsePointResult(raw) {
  const parsed = parseJsonLoose(raw);
  const structured = [
    parsed?.oneLine, parsed?.definition,
    ...(Array.isArray(parsed?.conditions) ? parsed.conditions : []),
    ...(Array.isArray(parsed?.steps) ? parsed.steps : []),
    ...(Array.isArray(parsed?.formulas) ? parsed.formulas : []),
    ...(Array.isArray(parsed?.examples) ? parsed.examples : []),
    ...(Array.isArray(parsed?.pitfalls) ? parsed.pitfalls : []),
  ].some((value) => (typeof value === 'string' ? value.trim() : Boolean(value)));
  const markdown = structured ? renderStructuredPoint(parsed) : stripFence(parsed?.markdown || '');
  if (!markdown) throw new Error('point result markdown is empty');
  return {
    markdown,
    keyTakeaways: Array.isArray(parsed.keyTakeaways) ? parsed.keyTakeaways.map(String).map((item) => item.trim()).filter(Boolean) : [],
    evidenceRefs: Array.isArray(parsed.evidenceRefs) ? parsed.evidenceRefs.map(String) : [],
    gaps: Array.isArray(parsed.gaps) ? parsed.gaps : [],
    structured: structured ? parsed : null,
  };
}

const SUMMARY_SYSTEM = `你负责从各知识点定稿后的结论选编顶部重点总结。只输出 JSON：{"markdown":"简洁的重点总结 Markdown（可用分组小标题/列表），不超过一屏","keyTakeaways":[]}
只能压缩、改写已有权威正文和 keyTakeaways 中的结论，不引入正文没有的新公式、数字、事实；不写寒暄、广告、素材旁白；被用户修改的 authoritativeMarkdown 是权威版本，优先准确概括它，不沿用旧结论。
若输入标明本轮只观看了一部分，只总结已观看内容，不把局部说成整门课，不补写未观看部分。`;

const ROUTE_SYSTEM = `你是新版课程跟随的证据归属器。给定已有知识点列表和一批新到的字幕证据，只输出 JSON：
{"assignments":{"<evidenceId>":{"pointId":"kp-1"} 或 {"type":"non_teaching","reason":"寒暄/广告"} 或 {"type":"gap","reason":"听不清"}}}
每个给定 evidenceId 必须恰好出现一次；优先归入已有知识点，不要新建知识点或标题；确实不属于任何知识点才标 non_teaching 或 gap。`;

function buildRouteMessage({ points = [], evidence = [] } = {}) {
  return [
    `# 已定稿知识点\n${points.map((point) => `- ${point.id}：${point.title}（${(point.objectives || []).join('；') || '按标题'}）`).join('\n')}`,
    `# 新证据\n${evidence.map((entry) => `[${entry.id}] ${entry.text}`).join('\n')}`,
    '## 任务\n逐条给出归属，只输出 JSON。',
  ].join('\n\n');
}

function parseRouteResult(raw, points, evidenceIds) {
  const parsed = parseJsonLoose(raw);
  const active = new Set((points || []).map((point) => point.id));
  const ids = new Set(evidenceIds || []);
  const source = parsed?.assignments && typeof parsed.assignments === 'object' ? parsed.assignments : {};
  const assignments = {};
  for (const id of ids) {
    const hit = source[id];
    if (!hit) throw new Error(`route missed evidence ${id}`);
    if (hit.pointId) {
      if (!active.has(hit.pointId)) throw new Error(`route used unknown point ${hit.pointId}`);
      assignments[id] = { pointId: hit.pointId };
    } else if (hit.type === 'gap') assignments[id] = { type: 'gap', reason: String(hit.reason || '证据缺口') };
    else assignments[id] = { type: 'non_teaching', reason: String(hit.reason || '非教学内容') };
  }
  return { assignments };
}

function buildSummaryMessage({ title = '', points = [], fullWatched = true, scopeLine = '' } = {}) {
  const lines = points.map((point) => {
    const source = point.authoritativeMarkdown ? `用户权威正文：\n${String(point.authoritativeMarkdown).slice(0, 4000)}` : `结论：${(point.keyTakeaways || []).join('；') || '（无，依据知识点标题概括）'}`;
    return `### ${point.title}\n${source}`;
  });
  return `# 课程：${title}\n${scopeLine ? `观看范围：${scopeLine}\n` : ''}${lines.join('\n\n')}\n\n请只从以上内容选编顶部${fullWatched === false ? '本轮' : '全课'}重点总结，输出 JSON。`;
}

function parseSummaryResult(raw) {
  const parsed = parseJsonLoose(raw);
  const markdown = String(parsed?.markdown || '').trim();
  if (!markdown) throw new Error('summary markdown is empty');
  return { markdown, keyTakeaways: Array.isArray(parsed.keyTakeaways) ? parsed.keyTakeaways.map(String) : [] };
}

function totalCostCny(modelName, usage) {
  const cost = modelCost(modelName, usage);
  if (!cost) return 0;
  const usd = (cost.hit?.[1] || 0) + (cost.miss?.[1] || 0) + (cost.output?.[1] || 0);
  return usd * 7.1;
}

class CourseFlowAI {
  constructor({ getModel, modelName = 'deepseek-flash', maxChunkChars = 24000 } = {}) {
    if (typeof getModel !== 'function') throw new TypeError('CourseFlowAI requires getModel');
    this.getModel = getModel;
    this.modelName = modelName;
    this.maxChunkChars = maxChunkChars;
    this.promptVersion = COURSE_FLOW_PROMPT_VERSION;
    // Conservative preflight estimates used by the engine before actual usage
    // is returned. Actual spend is settled from each response's usage.
    this.costs = { checkpoint: 0.02, writePoint: 0.15, summary: 0.05 };
  }

  _model() {
    const model = this.getModel();
    if (!model || (typeof model.generate !== 'function' && typeof model.post !== 'function')) throw new Error('model is not ready');
    return model;
  }

  async _generate({ system, message, signal, maxTokensCap, disableThinking = true }) {
    const model = this._model();
    let response;
    if (typeof model.generate === 'function') {
      response = await model.generate({ system, message, images: [], signal, disableThinking, maxTokensCap });
    } else if (typeof model.post === 'function') {
      // Production ModelAdapter exposes post(); build the chat-completions
      // payload here so the course-flow adapter is compatible with it.
      const body = {
        model: this.modelName,
        messages: [{ role: 'system', content: system }, { role: 'user', content: message }],
        max_tokens: Math.max(256, Number(maxTokensCap) || 2048),
        stream: false,
        ...(disableThinking ? { thinking: { type: 'disabled' } } : {}),
      };
      const data = await model.post('/chat/completions', body, 120000, signal);
      const choice = data?.choices?.[0] || {};
      response = { raw: choice?.message?.content ?? '', usage: data?.usage || null, finishReason: choice?.finish_reason || null };
    } else {
      throw new Error('model adapter supports neither generate() nor post()');
    }
    const usage = response?.usage || response?.actualUsage || null;
    return {
      raw: response?.raw ?? '',
      usage,
      finishReason: response?.finishReason || null,
      cost: usage ? totalCostCny(model.name || this.modelName, usage) : null,
    };
  }

  estimate({ cues = [], intervalSec = 45, smartPacing = true } = {}) {
    const totalChars = cues.reduce((sum, cue) => sum + String(cue.text || '').length, 0);
    const totalMs = cues.length ? Math.max(...cues.map((cue) => cue.endMs)) : 0;
    const chunks = Math.max(1, Math.ceil(totalChars / Math.max(4000, this.maxChunkChars)));
    const safeInterval = Math.max(5, Number(intervalSec) || 45);
    const baseCheckpointCalls = Math.min(999, Math.ceil((totalMs / 1000) / safeInterval));
    // Smart pacing may settle a completed point at a stable boundary. The
    // preflight upper bound includes that earlier cadence so the approved cap
    // cannot be surprised by up to twice the fixed-interval checkpoint calls.
    const earlyInterval = Math.min(safeInterval, Math.max(15, safeInterval / 2));
    const checkpointCalls = smartPacing === false
      ? baseCheckpointCalls
      : Math.min(999, baseCheckpointCalls * 2, Math.ceil((totalMs / 1000) / earlyInterval));
    const pointEstimate = Math.max(2, Math.min(24, Math.round(totalMs / 240000) + 4));
    const rates = { inputPerM: 1.2, outputPerM: 4.8 }; // CNY, intentionally conservative for deepseek-flash class.
    const outlineTokens = { input: totalChars + chunks * 900, output: chunks * 1800 + 1200 };
    const checkpointTokens = { input: checkpointCalls * (Math.ceil(totalChars / Math.max(1, checkpointCalls)) + 500), output: checkpointCalls * 500 };
    const finalizeInput = Math.ceil(totalChars * 1.2) + pointEstimate * 1800 + 1500;
    const finalizeOutput = pointEstimate * 1400 + 1400;
    const cny = (tokens) => (tokens.input / 1e6) * rates.inputPerM + (tokens.output / 1e6) * rates.outputPerM;
    const round = (value) => Math.max(0.01, Math.round(value * 100) / 100);
    const expected = { outline: cny(outlineTokens), checkpoint: cny(checkpointTokens), finalize: cny({ input: finalizeInput, output: finalizeOutput }) };
    const range = (value) => ({ low: round(value * 0.85), high: round(value * 1.25) });
    const outline = range(expected.outline);
    const checkpoint = range(expected.checkpoint);
    const finalize = range(expected.finalize);
    const low = round(outline.low + checkpoint.low + finalize.low);
    const high = round(outline.high + checkpoint.high + finalize.high);
    // Pre-call guards share the same conservative envelope the user approved.
    this.costs = {
      checkpoint: checkpointCalls ? checkpoint.high / checkpointCalls : 0,
      writePoint: finalize.high / (pointEstimate + 1),
      summary: finalize.high / (pointEstimate + 1),
    };
    return {
      currency: 'CNY', outline, checkpoint, finalize, low, high, reserveForFinalize: finalize.high,
      assumptions: { chunks, baseCheckpointCalls, checkpointCalls, pointEstimate, intervalSec: safeInterval, smartPacing: smartPacing !== false, model: this.modelName },
    };
  }

  async outline({ episodeId, title = '', cues = [], signal = null } = {}) {
    const model = this._model();
    const chunks = splitCueChunks(cues, this.maxChunkChars, 3);
    const results = [];
    let cost = 0;
    for (const chunk of chunks) {
      const chunkCues = cues.slice(chunk.start, chunk.end);
      const response = await this._generate({
        system: OUTLINE_SYSTEM,
        message: buildOutlineMessage({ title, cues: chunkCues, chunkLabel: chunks.length > 1 ? `分块 ${chunk.index + 1}/${chunks.length}` : '' }),
        signal, maxTokensCap: 6000,
      });
      cost += response.cost;
      const parsed = parseOutlineChunk(response.raw, chunkCues.map((cue) => cue.id));
      results.push({ ...parsed, index: chunk.index, chunk });
    }
    let points;
    let assignments = {};
    let mustHaves = [];
    if (results.length === 1) {
      const only = results[0];
      points = only.points.map((point) => ({ ...point }));
      for (const [id, hit] of Object.entries(only.assignments)) assignments[id] = hit;
      mustHaves = only.mustHaves.map((item) => ({ ...item }));
    } else {
      const mergeResponse = await this._generate({ system: MERGE_SYSTEM, message: buildMergeMessage({ title, chunkResults: results }), signal, maxTokensCap: 5000 });
      cost += mergeResponse.cost;
      const merged = parseMergeResult(mergeResponse.raw, results);
      points = merged.points;
      // A cue that is primary in a chunk takes that chunk's assignment. Overlap cues prefer the earlier primary chunk.
      const owner = new Map();
      for (const result of results) for (const id of result.chunk.primaryIds) if (!owner.has(id)) owner.set(id, result);
      for (const result of results) {
        for (const [id, hit] of Object.entries(result.assignments)) {
          if (owner.get(id) !== result) continue;
          if (hit.pointKey) {
            const finalKey = merged.keyForMember.get(`${result.index}:${hit.pointKey}`);
            assignments[id] = { pointKey: finalKey, ...(hit.secondaryPointKeys?.length ? { secondaryPointKeys: hit.secondaryPointKeys.map((key) => merged.keyForMember.get(`${result.index}:${key}`)).filter(Boolean) } : {}) };
          } else assignments[id] = hit;
        }
      }
      for (const result of results) {
        for (const item of result.mustHaves) mustHaves.push({ ...item });
      }
    }
    const missing = cues.filter((cue) => !assignments[cue.id]).map((cue) => cue.id);
    if (missing.length) throw new Error(`outline did not cover ${missing.length} cues`);
    return { noteType: 'knowledge', points, assignments, mustHaves, cost };
  }

  async checkpoint({ point, evidence = [], existingFacts = [], signal = null }) {
    const response = await this._generate({
      system: CHECKPOINT_SYSTEM,
      message: buildCheckpointMessage({ point, evidence, existingFacts }),
      signal, maxTokensCap: 1600,
    });
    return { ...parseCheckpointResult(response.raw, evidence.map((entry) => entry.id)), cost: response.cost };
  }

  async writePoint({ point, evidence = [], facts = [], mustHaves = [], examples = [], signal = null }) {
    if (!evidence.length) throw new Error('no watched evidence for this knowledge point');
    const response = await this._generate({
      system: WRITE_SYSTEM,
      message: buildPointMessage({ point, evidence, facts, mustHaves, examples }),
      signal, maxTokensCap: 6000,
    });
    return { ...parsePointResult(response.raw), cost: response.cost };
  }

  async summary({ noteTitle = '', points = [], fullWatched = true, scopeLine = '', signal = null }) {
    const response = await this._generate({
      system: SUMMARY_SYSTEM,
      message: buildSummaryMessage({ title: noteTitle, points, fullWatched, scopeLine }),
      signal, maxTokensCap: 2500,
    });
    return { ...parseSummaryResult(response.raw), cost: response.cost };
  }

  async route({ points = [], evidence = [], signal = null } = {}) {
    if (!evidence.length) return { assignments: {}, cost: 0 };
    const response = await this._generate({ system: ROUTE_SYSTEM, message: buildRouteMessage({ points, evidence }), signal, maxTokensCap: 2000 });
    return { ...parseRouteResult(response.raw, points, evidence.map((entry) => entry.id)), cost: response.cost };
  }
}

function hitPointKey(assignments, cueId) {
  return cueId ? assignments?.[cueId]?.pointKey : undefined;
}

module.exports = {
  CourseFlowAI, parseJsonLoose, parseOutlineChunk, parseMergeResult, parseCheckpointResult, parsePointResult, parseSummaryResult,
  buildOutlineMessage, buildMergeMessage, buildCheckpointMessage, buildPointMessage, buildSummaryMessage,
  buildRouteMessage, parseRouteResult, renderStructuredPoint, splitCueChunks, OUTLINE_SYSTEM, CHECKPOINT_SYSTEM, WRITE_SYSTEM, SUMMARY_SYSTEM, ROUTE_SYSTEM,
  totalCostCny, COURSE_FLOW_PROMPT_VERSION,
};
