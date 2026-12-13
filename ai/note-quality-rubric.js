'use strict';

/**
 * Evaluate learning-note quality against the machine-checkable parts of the Golden Set rubric.
 *
 * This module turns qualitative requirements from the multimodal learning-note specification (§§2.3–2.8)
 * into repeatable, explainable checks. It does not replace human review; it filters out obvious failures
 * before reviewers inspect borderline or promising samples.
 *
 * Data flow: note Markdown plus evidence context -> evaluateNote() -> { scores, violations, verdict }
 * -> aggregate into the Golden Set report through compareGoldenSet().
 *
 * Invariants:
 * - Check only properties that can be determined lexically. Semantic correctness must be reviewed by people
 *   or blinded model evaluation; deterministic rules must not masquerade as a quality verdict.
 * - Every finding must include the matching source text, not only a score.
 * - A rule that finds no issue does not prove that the note is correct.
 */

/**
 * The seven scoring dimensions defined in section 2.8 of the rubric.
 *
 * The first four dimensions and formula correctness require human or blinded review; code cannot determine
 * whether an explanation is mathematically or conceptually correct. Only observer narration and field-template
 * patterns are fully machine-checkable among the remaining dimensions. Keep the names centralized here.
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
 * Common observer-narration patterns. Every match must be traceable to the original note text.
 *
 * Allow a loose "teacher + adverb + verb" structure because real output often says "the teacher first introduces"
 * or "the teacher then points out". Matching only `teacher(says|points out)` would miss the intervening adverb.
 * The loose pattern also catches legitimate attribution, so this check measures density rather than banning every
 * match. The configurable observerBudget handles acceptable exceptions.
 */
const OBSERVER_PATTERNS = [
  {
    id: 'teacher-says',
    // The negative lookahead excludes attributive phrases such as "teacher-provided conditions"; these identify
    // a source rather than narrate an action. Only verb-like forms should count as classroom narration.
    re: /老师(首先|接着|然后|随后|又|还|再|再次|最后|这里|此处)?(说|指出|强调|提到|讲到|介绍|讲|写出|给出|计算|认为|表示|问|回答)(?!的)/g,
    label: '以老师为叙述对象',
  },
  { id: 'video-says', re: /视频(中|里)(提到|讲|介绍|显示|出现)/g, label: '以视频为叙述对象' },
  { id: 'lesson-says', re: /(这节课|这一节|本节|本讲|本段)(主要)?(讲了|介绍了|包括|讲的是)/g, label: '以课程为叙述对象' },
  { id: 'next-example', re: /(下面|接下来|接着)(我们)?(进入|来看|看|讲)(例题|习题|第)/g, label: '课堂流程串联词' },
  { id: 'again', re: /(再次|反复)(强调|说明|指出)/g, label: '重复强调的旁观叙述' },
  { id: 'narrate-next', re: /(随后|然后)(他|老师)?(开始|进行|转向|进入)/g, label: '过程播报' },
];

/** Detect fixed-field templates where one paragraph contains several labeled mini-headings. */
const TEMPLATE_LABELS = ['定义', '概念', '原理', '公式', '适用条件', '成立条件', '易错点', '注意', '结论', '推导过程', '解题思路'];

/**
 * Segment-level meta narration describes what a video segment contains instead of teaching the subject itself.
 *
 * Keep this detector separate from observer narration. A review of two real notes found no teacher-attribution
 * phrasing, yet many passages still narrated the source material, such as statements that a segment contains only
 * a course cover or introduction, a segment-summary heading, chapter difficulty labels, timestamped descriptions
 * of the title and presenter, or warnings to ignore embedded subtitles.
 * These are forms of process narration prohibited by rubric section 2.7, but the observer detector found none.
 * This detector was added to close that measurable blind spot.
 *
 * As with observer narration, measure density rather than banning isolated mentions. A brief evidence-gap note
 * may be necessary; repeated narration is the defect.
 */
const META_NARRATION_PATTERNS = [
  { id: 'segment-scope', re: /(当前|本)(视频)?片段/g, label: '以片段为叙述对象' },
  { id: 'segment-conclusion', re: /片段(结论|总结|内容概述|摘要)/g, label: '片段级小结标题' },
  { id: 'material-scope', re: /(视频|画面|课件)(内嵌)?(中|里)?(仅|只)(包含|有|提供|显示)/g, label: '描述素材范围而非知识' },
  { id: 'this-lesson', re: /(本段|这一段)(中|里)?的?(内容|证据|字幕|截图|结论)/g, label: '元指涉本段证据' },
  { id: 'ignore-note', re: /(请忽略|系误识别|与本课程无关)/g, label: '对素材质量的元评论' },
];

/**
 * Scan text with a set of {id, re, label} patterns and return matches with surrounding context.
 *
 * Observer narration and segment-level meta narration share this location logic. Reports must include the
 * original matching text so reviewers can determine whether a rule has produced a false positive.
 */
function scanPatterns(patterns, text, { contextChars = 20 } = {}) {
  const hits = [];
  for (const pattern of patterns) {
    // Reset lastIndex before each scan; reusing a global regular expression otherwise skips matches.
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
 * Find observer-narration matches.
 *
 * The rubric explicitly allows limited exceptions for corrections, disputes, and direct attribution.
 * Therefore this detector measures density rather than mere presence; only matches above the budget are violations.
 */
function findObserverNarration(markdown) {
  return scanPatterns(OBSERVER_PATTERNS, String(markdown || ''));
}

/** Find segment-level meta narration separately; see META_NARRATION_PATTERNS for the rationale. */
function findMetaNarration(markdown) {
  return scanPatterns(META_NARRATION_PATTERNS, String(markdown || ''));
}

/**
 * Detect field-based writing templates.
 *
 * Keep this check conservative: a label must appear at the start of a line with a colon, and at least three
 * distinct labels must occur in the same note. One or two labels are normal textbook writing, not a template.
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
  // Fewer than three distinct labels are normal prose, not a fixed definition-principle-formula-conclusion template.
  if (seen.size < 3) return { templated: false, labels: [...seen], hits: [] };
  return { templated: true, labels: [...seen], hits: found };
}

/**
 * Count explicit gap markers. `\\cdots` and ellipses are valid ways to preserve uncertain source material,
 * so their presence is not itself a defect.
 *
 * After F-01, placeholder phrases were removed from the prompt and note body. Uncertain content now uses
 * structured uncertainClaims and a collapsed review callout. Count only gap symbols here; counting the new
 * callout heading would measure the old failure mode against the replacement output path.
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
 * Detect placeholder language that exposes the model's internal work state inside the knowledge text.
 *
 * A separate check is required to close the F-01 acceptance gap. F-01 removed placeholder instructions from the
 * prompt and removed the same phrases from countPendingChecks. Both changes were correct independently, but
 * together they left no machine rule to catch a placeholder reintroduced into the body. The v2 specification
 * requires zero such hits, so this check makes that requirement enforceable.
 *
 * Do not reuse countPendingChecks: that function counts intentional gaps (a neutral signal), while this detector
 * counts writing mistakes (any occurrence is a violation). Combining them could let valid `\\cdots` markers
 * cancel out incorrect placeholder language.
 *
 * Inspect the knowledge body only, not the verification callout. The callout legitimately contains review wording;
 * strip it first so correct output is not flagged by its own review section.
 */
const PLACEHOLDER_PATTERNS = [
  { id: 'placeholder-uncertain', re: /（?\s*此处?板书不清[^）\n]{0,12}）?/g, label: '正文标注板书不清' },
  { id: 'placeholder-pending', re: /（?\s*待核对\s*）?/g, label: '正文写待核对' },
  { id: 'placeholder-unclear', re: /（?\s*图没看清[^）\n]{0,12}）?/g, label: '正文标注图看不清' },
  { id: 'placeholder-todo', re: /（?\s*(待确认|待补充|待核实)\s*）?/g, label: '正文留下待办旁白' },
];

/**
 * Remove collapsed verification callouts and retain only the knowledge body.
 *
 * Strip only generated review callout blocks. Their contents naturally contain review-related phrases, so
 * including them would classify correct output as a defect. Do not strip every quote block: a program-generated
 * formula-downgrade quote is contextual explanation and must not be mistaken for missing body text.
 */
function stripUncertainCallout(markdown) {
  return String(markdown || '')
    .split('\n')
    .reduce((acc, line) => {
      const isCalloutTitle = /^>\s*\[!question\]-\s*待核实\s*$/.test(line);
      const isCalloutBody = /^>/.test(line);
      // Once inside a callout, consume consecutive `>` lines until a non-quote line ends the block.
      if (isCalloutTitle) { acc.inCallout = true; return acc; }
      if (acc.inCallout && isCalloutBody) return acc;
      acc.inCallout = false;
      acc.lines.push(line);
      return acc;
    }, { lines: [], inCallout: false })
    .lines.join('\n');
}

/** Scan the knowledge body for placeholder phrases and return matches with their IDs and source text. */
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

/** Count inline and display math separately to help detect notes that contain conclusions without derivations. */
function countFormulas(markdown) {
  const text = String(markdown || '');
  const blockRe = /\$\$[\s\S]*?\$\$/g;
  const blocks = text.match(blockRe) || [];
  const rest = text.replace(blockRe, '');
  const inlineRe = /(?<!\$)\$(?!\$)[^$\n]+?\$/g;
  const inline = rest.match(inlineRe) || [];
  return { blocks: blocks.length, inline: inline.length };
}

/** Measure the longest paragraph; large unbroken text blocks are difficult to read in Obsidian. */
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
 * Check only for the presence of reasoning cues, not the correctness of the reasoning.
 *
 * This is easy to misuse: code can detect causal connectors but cannot determine whether the causal claim is true.
 * Use this result only to identify obvious omissions, label it as weak evidence in reports, and never treat it
 * as a quality verdict.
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
    // Normalize by occurrences per thousand characters so longer notes do not dominate by length alone.
    perKilo: text.length > 0 ? Math.round((counts.reduce((a, b) => a + b, 0) / text.length) * 1000 * 10) / 10 : 0,
    hasCondition: counts[3] > 0,
    hasCausal: counts[0] > 0,
    hasDerivation: counts[2] > 0,
  };
}

/**
 * Evaluate one note body.
 *
 * @param {object} input
 * @param {string} input.markdown Generated note body.
 * @param {object} [options]
 * @param {number} [options.observerBudget] Allowed observer-narration matches (default 1; exceptions are permitted).
 * @returns {object} Machine-check results by dimension and a list of violations.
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

   // Allow a larger budget for segment meta narration: a brief note that a section contains only board work
   // may be necessary, while repeated mentions indicate that the model is describing the source instead of teaching.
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

   // A formula with no reasoning cues may indicate that only the result was preserved.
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

   // Placeholder language has a zero-tolerance budget: it exposes the model's work state as if it were course content.
   // Readers may mistake it for incomplete instructor material. The v2 specification requires zero matches,
   // so this rule has no allowance and does not use a density threshold.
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
 * Compare the old and new prompts against the same evidence.
 *
 * Compare only machine-checkable dimensions and explicitly list dimensions that require human review.
 * Machine scores must never replace the sample-average quality judgment from section 4.2/5.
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
       // State this explicitly so the table cannot be mistaken for a quality verdict.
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
