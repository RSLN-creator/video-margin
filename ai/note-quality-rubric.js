'use strict';

/**
 * 学习笔记质量评分：Golden Set 的判据实现。
 *
 * 这个模块是什么：把《多模态学习笔记质量规范》2.3–2.8 节的定性要求，
 * 落成**可重复、可解释**的机器判据。它不替代人评，只做人评之前的筛子——
 * 把"明显不合格"的先挑出来，把"看着还行"的交给人工抽检。
 *
 * 关键数据流：
 *   笔记正文 + 证据上下文 → evaluateNote() → { scores, violations, verdict }
 *   → 汇总进 golden set 报告（compareGoldenSet）。
 *
 * 不可违反的约束：
 *   - 只做**词面可判定**的检查。凡是需要理解语义才能判断的（"解释是否真的对"）
 *     一律不在这里下结论，交给人评或模型盲评，避免用规则冒充质量结论。
 *   - 每个判据必须给出命中的原文片段，不能只给分数。
 *   - 不因为"这条规则没命中"就宣称笔记没问题。
 */

/**
 * 规范 2.8 规定的七个评分维度。
 *
 * 前四项与公式正确性**必须人评或盲评**：代码判不了"这句话对不对"。
 * 后两项里只有"旁观者叙述""字段模板"是机器可判的，其余仍需人看。
 * 这里集中定义，避免报告与代码各写一份维度名。
 */
const NOTE_QUALITY_DIMENSIONS = Object.freeze([
  { key: 'factual', label: '事实准确性', machineCheckable: false },
  { key: 'logic', label: '逻辑完整性', machineCheckable: false },
  { key: 'teaching', label: '教学价值', machineCheckable: false },
  { key: 'example', label: '例题完整性', machineCheckable: false },
  { key: 'continuity', label: '连续性', machineCheckable: 'partial' },
  { key: 'expression', label: '表达质量', machineCheckable: 'partial' },
  { key: 'formula', label: '公式正确性', machineCheckable: false },
]);

/**
 * 旁观者叙述的典型句式。命中处必须能定位到原文。
 *
 * 为什么要允许"老师 + 副词 + 动词"这种松散结构：
 * 真实输出里最常见的是「老师首先介绍了」「老师接着指出」「老师又强调」，
 * 只写 `老师(说|指出)` 会漏掉中间那个副词，导致最典型的缺陷判不出来。
 * 但"恒等于"的代价是误伤：「老师给出的条件是……」这类正常引用也会命中。
 * 因此这里只统计密度，阈值由一个可配的 observerBudget 兜住，不做逐条封杀。
 */
const OBSERVER_PATTERNS = [
  {
    id: 'teacher-says',
    // 末尾的 (?!的) 是必须的：「老师给出的条件」「老师写的内容」是正常的出处引用，
    // 规范明确允许在必要处交代来源，不能算课堂转述。带"的"的是定语用法，
    // 带"了/到/着"或直接跟标点的才是叙述用法。
    re: /老师(首先|接着|然后|随后|又|还|再|再次|最后|这里|此处)?(说|指出|强调|提到|讲到|介绍|讲|写出|给出|计算|认为|表示|问|回答)(?!的)/g,
    label: '以老师为叙述对象',
  },
  { id: 'video-says', re: /视频(中|里)(提到|讲|介绍|显示|出现)/g, label: '以视频为叙述对象' },
  { id: 'lesson-says', re: /(这节课|这一节|本节|本讲|本段)(主要)?(讲了|介绍了|包括|讲的是)/g, label: '以课程为叙述对象' },
  { id: 'next-example', re: /(下面|接下来|接着)(我们)?(进入|来看|看|讲)(例题|习题|第)/g, label: '课堂流程串联词' },
  { id: 'again', re: /(再次|反复)(强调|说明|指出)/g, label: '重复强调的旁观叙述' },
  { id: 'narrate-next', re: /(随后|然后)(他|老师)?(开始|进行|转向|进入)/g, label: '过程播报' },
];

/** 固定字段模板的特征：同一段里出现多个"小标题：内容"的标签式结构。 */
const TEMPLATE_LABELS = ['定义', '概念', '原理', '公式', '适用条件', '成立条件', '易错点', '注意', '结论', '推导过程', '解题思路'];

/**
 * 片段级元叙述：正文在讲"这段视频里有什么"，而不是在讲知识本身。
 *
 * 为什么必须单独列一组，而不是靠上面的旁观者句式：
 * 实测两篇真实笔记（`D:\10_Study\0-Obsidian\Video Notes`）全文后确认，
 * 里面**一个"老师说"都没有**，但存在大量这类句子：
 *   「由于当前视频片段仅为课程封面和导入」
 *   「**片段结论**」
 *   「本片段中第三章"恒定电流"的难度标注为一颗星」
 *   「当前片段（00:02 – 00:09）仅包含课程标题与主讲人信息」
 *   「视频内嵌字幕内容……系误识别或干扰信息，请忽略」
 * 它们同为规范 §2.7 禁止的"过程播报"，但用旁观者句式去查会命中 0 次、
 * 得出"笔记没问题"的错误结论。这条判据就是被那次实测逼出来的。
 *
 * 同样按密度判，不逐条封杀：一段里偶尔说明一次证据缺口是必要的
 * （如"本段只有板书，缺的部分待核对"），连续出现才是缺陷。
 */
const META_NARRATION_PATTERNS = [
  { id: 'segment-scope', re: /(当前|本)(视频)?片段/g, label: '以片段为叙述对象' },
  { id: 'segment-conclusion', re: /片段(结论|总结|内容概述|摘要)/g, label: '片段级小结标题' },
  { id: 'material-scope', re: /(视频|画面|课件)(内嵌)?(中|里)?(仅|只)(包含|有|提供|显示)/g, label: '描述素材范围而非知识' },
  { id: 'this-lesson', re: /(本段|这一段)(中|里)?的?(内容|证据|字幕|截图|结论)/g, label: '元指涉本段证据' },
  { id: 'ignore-note', re: /(请忽略|系误识别|与本课程无关)/g, label: '对素材质量的元评论' },
];

/**
 * 通用命中扫描：给定一组 {id, re, label} 与文本，返回带上下文的命中。
 *
 * 抽出来是因为旁观者句式与片段元叙述要同一套定位逻辑。
 * 报告里必须能看到命中处的原文，否则用户无法判断"这条判据是不是误伤"。
 */
function scanPatterns(patterns, text, { contextChars = 20 } = {}) {
  const hits = [];
  for (const pattern of patterns) {
    // 每次检查重置 lastIndex：这些正则带 g 标志，复用会漏匹配
    pattern.re.lastIndex = 0;
    let match;
    while ((match = pattern.re.exec(text)) !== null) {
      const start = Math.max(0, match.index - contextChars);
      hits.push({
        id: pattern.id,
        label: pattern.label,
        text: text.slice(start, Math.min(text.length, match.index + match[0].length + contextChars)).replace(/\n/g, ' '),
      });
      if (match[0].length === 0) pattern.re.lastIndex += 1;
    }
  }
  return hits;
}

/**
 * 统计旁观者叙述命中。
 *
 * 为什么允许少量命中：规范 2.2 明确保留了"课堂纠错、争议、明确引用"的例外。
 * 因此判据是"密度"而不是"是否出现"——超过阈值的才是真缺陷。
 */
function findObserverNarration(markdown) {
  return scanPatterns(OBSERVER_PATTERNS, String(markdown || ''));
}

/** 片段级元叙述命中。与旁观者叙述分开统计，原因见 META_NARRATION_PATTERNS 的注释。 */
function findMetaNarration(markdown) {
  return scanPatterns(META_NARRATION_PATTERNS, String(markdown || ''));
}

/**
 * 字段化模板检测。
 *
 * 判据刻意保守：必须**同时**满足"标签出现在行首且带冒号"和"同段出现 ≥3 种标签"。
 * 只出现一两个标签是正常的教材写法（"成立条件如下"），不能算模板化。
 */
function findTemplateFragments(markdown) {
  const lines = String(markdown || '').split('\n');
  const found = [];
  const seen = new Set();
  for (const line of lines) {
    const trimmed = line.replace(/^[\s>*\-+\d.、()（）]+/, '').trim();
    for (const label of TEMPLATE_LABELS) {
      const patterns = [
        new RegExp(`^\\*{0,2}${label}\\*{0,2}\\s*[:：]`),
        new RegExp(`^#{1,6}\\s*\\d*[.、]?\\s*${label}\\s*$`),
      ];
      if (patterns.some((re) => re.test(trimmed))) {
        seen.add(label);
        found.push({ label, text: line.trim().slice(0, 60) });
        break;
      }
    }
  }
  // 少于 3 种标签不判模板化：那是正常行文，不是"定义—原理—公式—结论"四件套
  if (seen.size < 3) return { templated: false, labels: [...seen], hits: [] };
  return { templated: true, labels: [...seen], hits: found };
}

/**
 * 缺口留白标记：`\cdots` 与省略号是**正确**的留缺口写法，它的存在不是缺陷。
 *
 * F-01 之后 "待核对" / "板书不清" 从正文撤走了（那是提示词指令造成的占位旁白），
 * 待核实内容改走结构化 uncertainClaims + 折叠 callout。因此这里只统计
 * **缺口符号**；若把新加的 callout 标题也算进来，等于用旧缺陷的尺子量新出口。
 */
function countPendingChecks(markdown) {
  const text = String(markdown || '');
  const patterns = [/\\cdots/g, /省略号/g];
  let total = 0;
  for (const re of patterns) {
    re.lastIndex = 0;
    total += (text.match(re) || []).length;
  }
  return total;
}

/**
 * 正文占位语：模型自己的工作状态写进了知识段落。
 *
 * 为什么必须有独立判据（F-01 的验收缺口）：
 *   F-01 把占位语指令从提示词里删掉，同时把 `待核对`/`板书不清` 从
 *   countPendingChecks 的 pattern 里一并删除——那两处删除各自正确，
 *   合起来却产生一个盲区：**正文里再出现占位语，没有任何机器判据会报**。
 *   v2 方案 §10 的验收门槛是"占位语命中 0"，没有这条判据就无法自动守住。
 *
 * 为什么不复用 countPendingChecks：
 *   那个函数的语义是"留了几个缺口"（越多越可能好，是中性指标）；
 *   这里的语义是"犯了几处错"（出现即违规）。混成一个数会让
 *   `\cdots` 的正确使用和占位语错误相抵，越写缺口越"干净"。
 *
 * 只在正文判定，不看待核实 callout：callout 里出现"核对"是正常的，
 * 那是给用户看的核对清单。调用方传进来的 markdown 通常已含 callout，
 * 所以先剥掉它再判——否则正确实现会被自己的出口判成缺陷。
 */
const PLACEHOLDER_PATTERNS = [
  { id: 'placeholder-uncertain', re: /（?\s*此处?板书不清[^）\n]{0,12}）?/g, label: '正文标注板书不清' },
  { id: 'placeholder-pending', re: /（?\s*待核对\s*）?/g, label: '正文写待核对' },
  { id: 'placeholder-unclear', re: /（?\s*图没看清[^）\n]{0,12}）?/g, label: '正文标注图看不清' },
  { id: 'placeholder-todo', re: /（?\s*(待确认|待补充|待核实)\s*）?/g, label: '正文留下待办旁白' },
];

/**
 * 剥掉折叠 callout 区块，只留知识正文。
 *
 * 只剥 `> [!question]- 待核实` 这一类由 markdown-assembler 生成的区块：
 * 它的内容天然含"核对""待核实"等词，不剥会把正确实现判成缺陷。
 * 刻意不用"剥掉所有引用块"——正文里的 `> **公式已降级**：` 是程序写的
 * 行内说明，它不含占位语，但也不该被误伤成"没有正文"。
 */
function stripUncertainCallout(markdown) {
  return String(markdown || '')
    .split('\n')
    .reduce((acc, line) => {
      const isCalloutTitle = /^>\s*\[!question\]-\s*待核实\s*$/.test(line);
      const isCalloutBody = /^>/.test(line);
      // 一旦进入 callout，连续以 `>` 开头的行都属其内容；遇到非 `>` 行就退出
      if (isCalloutTitle) { acc.inCallout = true; return acc; }
      if (acc.inCallout && isCalloutBody) return acc;
      acc.inCallout = false;
      acc.lines.push(line);
      return acc;
    }, { lines: [], inCallout: false })
    .lines.join('\n');
}

/** 扫描正文占位语，返回命中列表（含 id 与原文片段）。 */
function findPlaceholders(markdown) {
  const body = stripUncertainCallout(markdown);
  const hits = [];
  for (const pattern of PLACEHOLDER_PATTERNS) {
    pattern.re.lastIndex = 0;
    let match;
    while ((match = pattern.re.exec(body)) !== null) {
      hits.push({ id: pattern.id, label: pattern.label, text: match[0].trim() });
      if (match[0].length === 0) pattern.re.lastIndex += 1;
    }
  }
  return hits;
}

/** 公式块统计：行内 $...$ 与独立 $$...$$ 分开数，用于检查"只有结论没有过程"。 */
function countFormulas(markdown) {
  const text = String(markdown || '');
  const blockRe = /\$\$[\s\S]*?\$\$/g;
  const blocks = text.match(blockRe) || [];
  const rest = text.replace(blockRe, '');
  const inlineRe = /(?<!\$)\$(?!\$)[^$\n]+?\$/g;
  const inline = rest.match(inlineRe) || [];
  return { blocks: blocks.length, inline: inline.length };
}

/** 段落密度：过长的无空行大块文字在 Obsidian 里不易读。 */
function longestParagraph(markdown) {
  const chunks = String(markdown || '')
    .split(/\n{2,}/)
    .map((c) => c.trim())
    .filter(Boolean);
  return chunks.reduce((max, c) => Math.max(max, c.length), 0);
}

function normalizeRepetitionText(value) {
  return String(value || '')
    .replace(/!\[\[[^\]]+\]\]/g, '')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\*\*记忆点\*\*[:：]?|记忆点[:：]?/g, '')
    .replace(/[*_`>#|~-]/g, '')
    .replace(/[\s，。！？；：、,.!?;:'"“”‘’（）()\-—]/g, '')
    .toLowerCase();
}

function trigramSet(text) {
  const chars = [...text];
  const out = new Set();
  if (chars.length < 3) return out;
  for (let i = 0; i <= chars.length - 3; i += 1) out.add(chars.slice(i, i + 3).join(''));
  return out;
}

function similarity(a, b) {
  const left = trigramSet(a);
  const right = trigramSet(b);
  if (!left.size || !right.size) return 0;
  let overlap = 0;
  for (const gram of left) if (right.has(gram)) overlap += 1;
  return (2 * overlap) / (left.size + right.size);
}

/**
 * Conservative whole-note repetition audit.
 *
 * This is diagnostic, not an auto-editor. Similar paragraphs are reported only
 * when they are long enough and have high character-trigram overlap; formulas,
 * tables, callouts, code fences and images are excluded from paragraph pairs.
 */
function findRepetition(markdown) {
  const body = stripUncertainCallout(markdown);
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const headings = [];
  const paragraphs = [];
  const images = [];
  let fence = null;
  let current = [];
  const flush = () => {
    const text = current.join('\n').trim();
    current = [];
    if (!text) return;
    if (/^\s*(?:\$\$|>|\||```|~~~)/.test(text)) return;
    const normalized = normalizeRepetitionText(text);
    if (normalized.length >= 24) paragraphs.push({ text, normalized });
  };
  for (const line of lines) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1][0];
      else if (fence === marker[1][0]) fence = null;
      continue;
    }
    if (fence) continue;
    const heading = /^\s*(#{3,4})\s+(.+)$/.exec(line);
    if (heading) {
      flush();
      const normalized = normalizeRepetitionText(heading[2]);
      if (normalized) headings.push({ title: heading[2].trim(), normalized });
      continue;
    }
    for (const match of line.matchAll(/!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) {
      images.push(String(match[1] || '').trim());
    }
    if (!line.trim()) flush();
    else current.push(line);
  }
  flush();

  const duplicateHeadings = [];
  const headingCounts = new Map();
  for (const heading of headings) {
    const list = headingCounts.get(heading.normalized) || [];
    list.push(heading.title);
    headingCounts.set(heading.normalized, list);
  }
  for (const titles of headingCounts.values()) {
    if (titles.length > 1) duplicateHeadings.push(titles);
  }

  const exactDuplicateParagraphs = [];
  const paragraphCounts = new Map();
  for (const paragraph of paragraphs) {
    const list = paragraphCounts.get(paragraph.normalized) || [];
    list.push(paragraph.text);
    paragraphCounts.set(paragraph.normalized, list);
  }
  for (const texts of paragraphCounts.values()) {
    if (texts.length > 1) exactDuplicateParagraphs.push(texts[0]);
  }

  const similarParagraphs = [];
  for (let i = 0; i < paragraphs.length; i += 1) {
    for (let j = i + 1; j < paragraphs.length; j += 1) {
      if (paragraphs[i].normalized === paragraphs[j].normalized) continue;
      const score = similarity(paragraphs[i].normalized, paragraphs[j].normalized);
      if (score >= 0.82) {
        similarParagraphs.push({
          score: Math.round(score * 100) / 100,
          left: paragraphs[i].text.slice(0, 100),
          right: paragraphs[j].text.slice(0, 100),
        });
        if (similarParagraphs.length >= 10) break;
      }
    }
    if (similarParagraphs.length >= 10) break;
  }

  const imageCounts = new Map();
  for (const path of images.filter(Boolean)) imageCounts.set(path, (imageCounts.get(path) || 0) + 1);
  const duplicateImages = [...imageCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([path, count]) => ({ path, count }));
  const memoryPoints = (body.match(/记忆点[:：]?/g) || []).length;
  const chars = body.length;
  return {
    duplicateHeadings,
    exactDuplicateParagraphs,
    similarParagraphs,
    imageTotal: images.filter(Boolean).length,
    imageUnique: imageCounts.size,
    duplicateImages,
    memoryPoints,
    memoryPointsPerKilo: chars > 0 ? Math.round((memoryPoints / chars) * 1000 * 10) / 10 : 0,
  };
}

/**
 * 逻辑解释的**存在性**检查。
 *
 * 这是最容易被误用的判据：代码只能看出"有没有因果连接词"，
 * 看不出"这个因果对不对"。因此它的结论只用于"明显缺失"的情形，
 * 且必须在报告里标明这是**弱证据**，不能当成质量结论。
 */
const REASONING_CUES = [
  /因此|所以|从而|由此|因而/g,
  /因为|由于|基于|依据|根据/g,
  /代入|整理|化简|解得|可得/g,
  /成立条件|适用条件|前提是|仅在|必须满足/g,
];

function findReasoningCues(markdown) {
  const text = String(markdown || '');
  const counts = REASONING_CUES.map((re) => {
    re.lastIndex = 0;
    return (text.match(re) || []).length;
  });
  return {
    // 按"每千字出现次数"归一，否则长文本天然占优
    perKilo: text.length > 0 ? Math.round((counts.reduce((a, b) => a + b, 0) / text.length) * 1000 * 10) / 10 : 0,
    hasCondition: counts[3] > 0,
    hasCausal: counts[0] > 0,
    hasDerivation: counts[2] > 0,
  };
}

/**
 * 单条正文评分。
 *
 * @param {object} input
 * @param {string} input.markdown 模型产出的正文
 * @param {object} [options]
 * @param {number} [options.observerBudget] 允许的旁观者叙述条数（默认 1，规范允许例外）
 * @returns {object} 逐维度的机器判据结果 + 违规清单
 */
function evaluateNote(markdown, { observerBudget = 1, metaBudget = 2 } = {}) {
  const text = String(markdown || '');
  const violations = [];

  if (!text.trim()) {
    return {
      ok: false,
      violations: [{ id: 'empty', severity: 'critical', detail: '正文为空' }],
      machine: {},
    };
  }

  const observer = findObserverNarration(text);
  const meta = findMetaNarration(text);
  const template = findTemplateFragments(text);
  const formulas = countFormulas(text);
  const pending = countPendingChecks(text);
  const placeholders = findPlaceholders(text);
  const reasoning = findReasoningCues(text);
  const longest = longestParagraph(text);
  const repetition = findRepetition(text);

  if (observer.length > observerBudget) {
    violations.push({
      id: 'observer-narration',
      severity: 'major',
      detail: `以课堂旁观者口吻叙述 ${observer.length} 处，超过允许的 ${observerBudget} 处`,
      samples: observer.slice(0, 5),
    });
  }

  // 片段元叙述的额度比旁观者叙述宽：一段里说一两次"本段只有板书"是必要的证据说明。
  // 但连续出现（实测真实笔记里一段就有 3–4 处）说明模型在描述素材，不在讲知识。
  if (meta.length > metaBudget) {
    violations.push({
      id: 'meta-narration',
      severity: 'major',
      detail: `以片段/素材为叙述对象 ${meta.length} 处，超过允许的 ${metaBudget} 处`,
      samples: meta.slice(0, 5),
    });
  }

  if (template.templated) {
    violations.push({
      id: 'field-template',
      severity: 'major',
      detail: `出现字段化模板标签 ${template.labels.length} 种：${template.labels.join('／')}`,
      samples: template.hits.slice(0, 5),
    });
  }

  // 有公式却完全没有推导线索：说明可能只丢了结论
  if (formulas.blocks + formulas.inline > 0 && !reasoning.hasDerivation) {
    violations.push({
      id: 'formula-without-derivation',
      severity: 'warning',
      detail: '正文含公式但没有任何代入/整理/解得一类的推导表述',
    });
  }

  if (longest > 1200) {
    violations.push({
      id: 'paragraph-too-long',
      severity: 'warning',
      detail: `存在 ${longest} 字的无分段大块文字，阅读体验差`,
    });
  }

  // 占位语零容忍：它是"模型把自己的工作状态写进知识段落"，
  // 读者会误以为老师板书真的残缺。v2 方案 §10 的门槛是命中 0，
  // 所以这里不给额度、不做密度判断——出现一处就是违规。
  if (placeholders.length > 0) {
    violations.push({
      id: 'placeholder-text',
      severity: 'major',
      detail: `正文出现 ${placeholders.length} 处占位旁白（应改走 uncertainClaims）`,
      samples: placeholders.slice(0, 5),
    });
  }

  if (repetition.duplicateHeadings.length > 0) {
    violations.push({
      id: 'duplicate-headings',
      severity: 'major',
      detail: `出现 ${repetition.duplicateHeadings.length} 组重复标题`,
      samples: repetition.duplicateHeadings.slice(0, 5).map((titles) => titles.join(' / ')),
    });
  }
  if (repetition.exactDuplicateParagraphs.length > 0) {
    violations.push({
      id: 'duplicate-paragraphs',
      severity: 'major',
      detail: `出现 ${repetition.exactDuplicateParagraphs.length} 个完全重复段落`,
      samples: repetition.exactDuplicateParagraphs.slice(0, 5).map((s) => s.slice(0, 100)),
    });
  }
  if (repetition.similarParagraphs.length > 0) {
    violations.push({
      id: 'similar-paragraphs',
      severity: 'warning',
      detail: `出现 ${repetition.similarParagraphs.length} 组高相似段落，需人工判断是否重复`,
      samples: repetition.similarParagraphs.slice(0, 3).map((p) => `${p.score}: ${p.left}`),
    });
  }
  if (repetition.duplicateImages.length > 0) {
    violations.push({
      id: 'duplicate-images',
      severity: 'warning',
      detail: `同一图片被引用 ${repetition.duplicateImages.reduce((sum, item) => sum + item.count - 1, 0)} 次`,
      samples: repetition.duplicateImages.slice(0, 5).map((item) => `${item.path} ×${item.count}`),
    });
  }
  if (repetition.memoryPoints >= 4 && repetition.memoryPointsPerKilo >= 3) {
    violations.push({
      id: 'memory-points-dense',
      severity: 'warning',
      detail: `记忆点 ${repetition.memoryPoints} 个（${repetition.memoryPointsPerKilo}/千字），密度偏高`,
    });
  }

  const critical = violations.filter((v) => v.severity === 'critical');
  const major = violations.filter((v) => v.severity === 'major');

  return {
    ok: critical.length === 0,
    violations,
    machine: {
      chars: text.length,
      observerHits: observer.length,
      observerSamples: observer.slice(0, 5),
      metaHits: meta.length,
      metaSamples: meta.slice(0, 5),
      templateLabels: template.labels,
      formulas,
      pendingChecks: pending,
      placeholderHits: placeholders.length,
      placeholderSamples: placeholders.slice(0, 5),
      reasoning,
      longestParagraph: longest,
      repetition,
      dimensions: NOTE_QUALITY_DIMENSIONS,
    },
  };
}

/**
 * 对照评估：同一份证据，旧提示词 vs 新提示词。
 *
 * 只比较**机器可判**的项，并明确列出"需要人评"的维度。
 * 不允许用机器分数替代 4.2/5 的样本平均质量结论。
 *
 * @param {Array<{sampleKey:string, baseline:string, candidate:string}>} pairs
 */
function compareGoldenSet(pairs) {
  const rows = pairs.map(({ sampleKey, baseline, candidate }) => {
    const b = evaluateNote(baseline);
    const c = evaluateNote(candidate);
    return {
      sampleKey,
      baseline: {
        observerHits: b.machine.observerHits,
        templated: b.violations.some((v) => v.id === 'field-template'),
        violations: b.violations.map((v) => v.id),
        chars: b.machine.chars,
      },
      candidate: {
        observerHits: c.machine.observerHits,
        templated: c.violations.some((v) => v.id === 'field-template'),
        violations: c.violations.map((v) => v.id),
        chars: c.machine.chars,
      },
    };
  });

  const sum = (list, pick) => list.reduce((acc, r) => acc + pick(r), 0);
  const baselineObserver = sum(rows, (r) => r.baseline.observerHits);
  const candidateObserver = sum(rows, (r) => r.candidate.observerHits);
  const baselineTemplated = rows.filter((r) => r.baseline.templated).length;
  const candidateTemplated = rows.filter((r) => r.candidate.templated).length;

  return {
    sampleCount: rows.length,
    rows,
    summary: {
      baselineObserverTotal: baselineObserver,
      candidateObserverTotal: candidateObserver,
      baselineTemplatedSamples: baselineTemplated,
      candidateTemplatedSamples: candidateTemplated,
      // 明文写出来，防止把这张表当成质量结论
      humanReviewRequired: [
        '事实准确性（是否忠于证据）',
        '逻辑完整性（推导依据是否说明白）',
        '教学价值（能否脱离视频读懂）',
        '例题完整性（题干与求解过程是否保留）',
        '公式正确性（符号与条件是否可靠）',
      ],
    },
  };
}

module.exports = {
  NOTE_QUALITY_DIMENSIONS,
  OBSERVER_PATTERNS,
  META_NARRATION_PATTERNS,
  TEMPLATE_LABELS,
  PLACEHOLDER_PATTERNS,
  scanPatterns,
  findObserverNarration,
  findMetaNarration,
  findTemplateFragments,
  findPlaceholders,
  stripUncertainCallout,
  countPendingChecks,
  countFormulas,
  findReasoningCues,
  longestParagraph,
  normalizeRepetitionText,
  findRepetition,
  evaluateNote,
  compareGoldenSet,
};
