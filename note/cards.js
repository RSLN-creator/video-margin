'use strict';

/**
 * 复习卡：两类卡（记忆卡 / 输出卡），数量由可考单元决定，不乘固定系数。
 *
 * 这个模块是什么：单元清单 → 卡片渲染 → Spaced Repetition 格式校验 → 独立文件内容。
 *
 * 关键数据流：笔记正文 + 课程上下文 → 单元清单 → renderCards → validateCards
 * → 独立 <课程>-复习卡.md。
 *
 * 不可违反的约束：
 *   - 不写死张数。一个可考单元最多两张：记忆卡 + 输出卡。
 *   - 输出卡只在有推导/条件/例题时才出——不是每个概念都值得要求推导。
 *   - 卡片写独立文件，绝不进入主笔记 —— SR 全文扫描会把孤立 `?` 行当分隔符。
 *   - 卡片正文中的 `?` 必须替换为全角，空行必须折叠。
 */

const { requireNonEmptyString } = require('../contracts');
const { createHash } = require('node:crypto');

/** 硬上限，防止一节课产出上百张卡。超出按权重截断并记入待补卡。 */
const MAX_CARDS_PER_COURSE = 60;

const UNIT_KIND = Object.freeze({
  CONCEPT: 'concept',
  FORMULA: 'formula',
  EXAMPLE: 'example',
  CONTRAST: 'contrast',
});

/** 该单元是否值得出输出卡（要求独立推导/解释/应用）。 */
const hasText = (value) => Boolean(String(value == null ? '' : value).trim());

/**
 * 输出卡的成本必须与最终“问答都非空”一致。
 * 概念：只有定义+（关系/条件/推导）才问“解释并说明”；
 * 公式：只有条件、没有推导/步骤时，问“解释成立过程”会超出证据；
 * 例题：仍需课堂步骤且不能是未完成状态。
 */
function deservesOutputCard(unit) {
  if (!unit) return false;
  if (unit.kind === UNIT_KIND.FORMULA) {
    return hasText(unit.derivation) || hasText(unit.steps);
  }
  if (unit.kind === UNIT_KIND.EXAMPLE) {
    return hasText(unit.steps || unit.derivation) && unit.status !== 'open';
  }
  if (unit.kind === UNIT_KIND.CONCEPT) {
    return hasText(unit.definition) && (hasText(unit.relations) || hasText(unit.conditions) || hasText(unit.derivation));
  }
  return false;
}

/** 单元权重：决定截断时先保谁。有推导与例题的优先。 */
function unitWeight(unit) {
  let weight = 1;
  if (unit.kind === UNIT_KIND.EXAMPLE) weight += 3;
  if (unit.kind === UNIT_KIND.FORMULA) weight += 2;
  if (unit.conditions) weight += 1;
  if (unit.derivation) weight += 2;
  return weight;
}

/** 清洗卡片文本：折叠空行、替换孤立问号、去代码围栏。 */
function sanitizeCardText(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n/g, '\n')
    .replace(/^```[a-zA-Z]*\s*\n?/, '')
    .replace(/\n?```\s*$/, '')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((line) => (line.trim() === '?' || line.trim() === '??' ? line.replace(/\?/g, '？') : line))
    .join('\n')
    .replace(/([^\n])\?([^\n])/g, '$1？$2')
    .trim();
}

/**
 * 渲染卡片。
 *
 * 多行 `?` 语法：问题多行，单独一行 `?`，答案多行。
 * 问题与答案都必须非空；任一为空则丢弃该卡。
 *
 * @param {Array<object>} units 单元清单
 * @param {object} [options]
 * @param {string} [options.deck] 牌组名（写入 #flashcards/<deck>）
 * @returns {{ cards:Array, skipped:Array, truncated:boolean }}
 */
function renderCards(units, options = {}) {
  const deck = String(options.deck || '').trim();
  const maxCards = Number.isInteger(options.maxCards) ? options.maxCards : MAX_CARDS_PER_COURSE;
  const list = Array.isArray(units) ? units : [];

  // 截断：按权重排序后按**实际卡片成本**取单元，保持原顺序输出。
  //
  // 旧实现把“每个单元都出两张卡”当成事实，固定只取 floor(maxCards/2) 个单元：
  // 61 个本来只出一张记忆卡的概念，预算 60 却只保留 30 个，用户无理由少拿 31 张。
  // 现在逐个单元扣预算：单卡单元扣 1，带输出卡扣 2；装不下的跳过，继续找
  // 后面更便宜、同样有价值的单元，避免一个双卡单元把剩余预算全堵死。
  const costOf = (unit) => 1 + (deservesOutputCard(unit) ? 1 : 0);
  let kept = list;
  let omitted = [];
  const projected = list.reduce((sum, unit) => sum + costOf(unit), 0);
  if (projected > maxCards) {
    const ranked = list
      .map((unit, index) => ({ unit, index, weight: unitWeight(unit) }))
      .sort((a, b) => b.weight - a.weight || a.index - b.index);
    let remaining = maxCards;
    const chosen = new Set();
    for (const row of ranked) {
      const cost = costOf(row.unit);
      if (cost > remaining) continue;
      chosen.add(row.index);
      remaining -= cost;
      if (remaining <= 0) break;
    }
    kept = list.filter((_, index) => chosen.has(index));
    omitted = list
      .map((unit, index) => ({ unit, index }))
      .filter(({ index }) => !chosen.has(index))
      .map(({ unit, index }) => ({
        index,
        name: String(unit?.name || unit?.expression || unit?.question || '').trim(),
        reason: 'BUDGET',
      }));
  }
  const truncated = omitted.length > 0;

  const cards = [];
  const skipped = [];

  for (const unit of kept) {
    const name = String(unit?.name || unit?.expression || unit?.question || '').trim();
    if (!name) { skipped.push({ unit, reason: 'NO_NAME' }); continue; }
    if (unit.kind === UNIT_KIND.EXAMPLE && !String(unit.steps || unit.derivation || '').trim()) {
      skipped.push({ unit, reason: 'EXAMPLE_WITHOUT_CLASSROOM_STEPS' });
      continue;
    }
    const metadata = {
      courseTitle: String(unit.courseTitle || options.courseTitle || '').trim(),
      sectionPath: Array.isArray(unit.sectionPath) ? unit.sectionPath.filter(Boolean) : [],
      sectionId: String(unit.sectionId || '').trim(),
      conceptId: String(unit.conceptId || '').trim(),
      parentConceptId: String(unit.parentConceptId || '').trim(),
      parentConceptName: String(unit.parentConceptName || '').trim(),
      sourceMs: Number.isInteger(unit.firstSeenMs) ? unit.firstSeenMs : (Number.isInteger(unit.atMs) ? unit.atMs : null),
      firstSeenMs: Number.isInteger(unit.firstSeenMs) ? unit.firstSeenMs : (Number.isInteger(unit.atMs) ? unit.atMs : null),
      lastSeenMs: Number.isInteger(unit.lastSeenMs) ? unit.lastSeenMs : null,
      imagePath: String(unit.imagePath || '').trim(),
      imagePaths: Array.isArray(unit.imagePaths) ? unit.imagePaths.filter(Boolean).slice() : (unit.imagePath ? [unit.imagePath] : []),
      courseId: String(unit.courseId || options.courseId || '').trim(),
      conflict: unit.conflict === true,
      conflictWith: Array.isArray(unit.conflictWith) ? unit.conflictWith.filter(Boolean).slice() : [],
      sourceUrl: String(unit.sourceUrl || options.sourceUrl || '').trim(),
      unitId: String(unit.unitId || '').trim(),
      sourceUnitId: String(unit.unitId || '').trim(),
    };

    // 记忆卡：每个单元一张
    const recallFront = sanitizeCardText(unit.recallQuestion || questionFor(unit));
    const recallBack = sanitizeCardText(unit.answer || answerFor(unit));
    if (recallFront && recallBack) {
      cards.push({
        kind: 'recall',
        unitKind: unit.kind,
        front: recallFront,
        back: recallBack,
        ...metadata,
      });
    } else {
      skipped.push({ unit, reason: 'EMPTY_RECALL_CARD' });
    }

    // 输出卡：只在值得时出
    if (deservesOutputCard(unit)) {
      const outputFront = sanitizeCardText(unit.outputQuestion || outputQuestionFor(unit));
      const outputBack = sanitizeCardText(unit.outputAnswer || outputAnswerFor(unit));
      if (outputFront && outputBack) {
        cards.push({
          kind: 'output',
          unitKind: unit.kind,
          front: outputFront,
          back: outputBack,
          ...metadata,
        });
      }
    }
  }

  return { cards: cards.slice(0, maxCards), skipped, omitted, truncated, deck };
}

/**
 * 记忆卡的问题面。
 *
 * 三条规则都来自真机数据（隔离库 P6 的 10 张卡）：
 *
 * 1. **公式缺符号说明时不问"各项含义"。** 那会把问题原样还回去
 *    （问"中各项的含义是什么？"，答"同一个公式"）。没有符号数据就问
 *    "写出并说明适用条件"，答案由表达式与条件组成，问题与答案不同向。
 * 2. **例题不问"是什么"。** `例题1 是什么？` 不是可考问题；
 *    应该问它的条件与求解要点。
 * 3. 概念仍是"XX 是什么"，因为答案来自定义句，问答是不同向的。
 */
function questionFor(unit) {
  if (unit.kind === UNIT_KIND.FORMULA) {
    const hasSymbols = Boolean(String(unit.symbols || unit.answerNote || '').trim());
    const hasConditions = Boolean(String(unit.conditions || '').trim());
    const hasDerivation = Boolean(String(unit.derivation || '').trim());
    if (hasSymbols && hasConditions) {
      return `${unit.expression} 中各项的含义是什么？它在什么条件下成立？`;
    }
    if (hasSymbols) return `${unit.expression} 中各项的物理含义是什么？`;
    if (hasConditions && hasDerivation) {
      return `${unit.expression} 的适用条件与推导要点是什么？`;
    }
    if (hasConditions) return `${unit.expression} 在什么条件下成立？`;
    if (hasDerivation) return `请说明 ${unit.expression} 的推导思路与关键步骤。`;
    return `写出 ${unit.expression} 并说明它用在什么场合。`;
  }
  if (unit.kind === UNIT_KIND.EXAMPLE) {
    const title = String(unit.name || '').trim();
    const statement = String(unit.question || '').trim();
    // StudyUnit.name is often just the first 60 chars of questionSummary.
    // Use the full statement once instead of printing its prefix a second time.
    const material = statement || title;
    // 问句只问"怎么解"，题干作为材料单独一行。
    //
    // 曾经是 `题目材料：<题干>\n\n请独立求解：…`：
    //   - "题目材料："是照抄课本的口语标签，用户明确不要；
    //   - 它的位置让问句以题干开头，读起来像"让你复述题目"，
    //     而真正要考的是解题路径；
    //   - 三行里有两行是同一个题干（name 常是 questionSummary 的前 60 字）。
    // 现在题干只出现一次，问句本身直接指向求解动作。
    return `${material}\n\n请独立求解：明确求解目标，说明选择的原理或公式，并写出课堂记录中的关键推导步骤。`;
  }
  if (unit.kind === UNIT_KIND.CONTRAST) return `${unit.name} 与相近概念的区别是什么？请从定义、适用条件和实际用途比较。`;
  const scope = [unit.courseTitle, ...(Array.isArray(unit.sectionPath) ? unit.sectionPath : []), unit.parentConceptName]
    .map((part) => String(part || '').trim()).filter(Boolean).join(' / ');
  const context = scope ? `在「${scope}」这一课程层级中，` : '在本课程中，';
  /*
   * 概念卡按"手上有哪份数据"决定问什么，而不是一律问"X 是什么"。
   *
   * 用户明确要求：不能只问"这个概念是什么"，要具体到子概念与其成立条件。
   * 但"具体"不能靠编——只有在课堂记录真的给了条件/关系时才能问条件/关系，
   * 否则答案会是空的，那正是"没有学习价值的卡"。
   *
   * 三种情况：
   *   - 有条件：问"成立条件是什么"（答案=条件句，问答不同向）；
   *   - 有关系：问"与哪些概念相关、怎么相关"；
   *   - 都只有定义：退化为定义题，但仍点明所属章节，让卡片带着上下文。
   */
  const hasConditions = Boolean(String(unit.conditions || '').trim());
  const hasRelations = Boolean(String(unit.relations || '').trim());
  if (hasConditions) {
    // 只问课堂记录真的给出的条件。旧问句还追了一句“不满足时会怎样”，
    // 但 study-units 没有“失效后果”字段，答案必然答不上来；除非证据明确
    // 记录后果，否则不把问题扩到答案之外。
    return `${context}知识点「${unit.name}」的成立条件是什么？请用课堂记录支持的条件说明。`;
  }
  if (hasRelations) {
    return `${context}知识点「${unit.name}」与哪些概念相关？它们之间是什么关系？`;
  }
  return `${context}知识点「${unit.name}」的定义与物理意义是什么？请给出课堂记录支持的具体表述。`;
}

/**
 * 概念/公式答案必须覆盖问句实际问到的字段。
 *
 * 旧实现的概念分支只拼 definition/expression/answerNote：问句问“成立条件”
 * 或“与哪些概念相关”，答案却完全不含 conditions/relations。结果不是空答案
 * 就是答非所问。这里按与 questionFor 相同的字段判据拼答案，缺少的字段不编。
 */
function answerFor(unit) {
  if (unit.kind === UNIT_KIND.EXAMPLE) {
    return [unit.steps ? `课堂记录的解题过程：${unit.steps}` : '', unit.derivation || '', unit.answerNote || '']
      .filter(Boolean).join('\n\n');
  }
  if (unit.kind === UNIT_KIND.FORMULA) {
    return [
      unit.expression,
      unit.symbols ? `物理量说明：${unit.symbols}` : '',
      unit.conditions ? `适用条件：${unit.conditions}` : '',
      unit.derivation ? `推导过程：${unit.derivation}` : '',
    ].filter(Boolean).join('\n\n');
  }
  const parts = [
    unit.definition,
    unit.conditions ? `成立条件：${unit.conditions}` : '',
    unit.relations ? `与其他概念的关系：${unit.relations}` : '',
    unit.expression,
    unit.answerNote,
  ].filter(Boolean);
  return parts.join('\n\n') || unit.summary || '';
}

function outputQuestionFor(unit) {
  if (unit.kind === UNIT_KIND.FORMULA) {
    const asks = [];
    if (hasText(unit.derivation || unit.steps)) asks.push('推导或解释它的成立过程');
    if (hasText(unit.conditions)) asks.push('说明适用条件');
    return `请${asks.join('，并')}：${unit.expression}。`;
  }
  if (unit.kind === UNIT_KIND.EXAMPLE) {
    const title = String(unit.name || '').trim();
    const statement = String(unit.question || '').trim();
    // StudyUnit.name is often just the first 60 chars of questionSummary.
    // Use the full statement once instead of printing its prefix a second time.
    // 与 recall 卡同一原则：题干只出现一次，问句直接指向"不看答案重做"。
    const material = statement || title;
    return `${material}\n\n不看答案独立重做：写出求解目标、方法选择依据、关键推导步骤和最终结论。`;
  }
  const asks = [`用自己的话解释 ${unit.name}`];
  if (hasText(unit.relations)) asks.push('说明它与其他概念的关系');
  if (hasText(unit.conditions)) asks.push('说明它的适用条件');
  return `请${asks.join('，并')}。`;
}

function outputAnswerFor(unit) {
  if (unit.kind === UNIT_KIND.FORMULA) {
    return [
      unit.derivation ? `推导过程：${unit.derivation}` : '',
      unit.steps || '',
      unit.conditions ? `适用条件：${unit.conditions}` : '',
      unit.answerNote || '',
    ].filter(Boolean).join('\n\n');
  }
  if (unit.kind === UNIT_KIND.CONCEPT) {
    return [
      unit.definition,
      unit.relations ? `与其他概念的关系：${unit.relations}` : '',
      unit.conditions ? `成立条件：${unit.conditions}` : '',
      unit.derivation ? `推导：${unit.derivation}` : '',
      unit.steps || '',
      unit.pitfalls ? `易错点：${unit.pitfalls}` : '',
    ].filter(Boolean).join('\n\n');
  }
  const parts = [unit.derivation, unit.conditions ? `适用条件：${unit.conditions}` : '', unit.steps, unit.pitfalls ? `易错点：${unit.pitfalls}` : '']
    .filter(Boolean);
  return parts.join('\n\n') || unit.answer || '';
}

/**
 * 生成独立复习卡文件内容。
 * 首行牌组标签必须在 `#flashcards` 命名空间下，SR 才认。
 */
function formatTimestamp(ms) {
  if (!Number.isInteger(ms) || ms < 0) return '';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value) => String(value).padStart(2, '0');
  return hours > 0 ? pad(hours) + ':' + pad(minutes) + ':' + pad(seconds) : pad(minutes) + ':' + pad(seconds);
}

/** Only build replay links for canonical Bilibili video URLs; local paths are not URLs. */
function timestampUrlForCard(sourceUrl, sourceMs) {
  if (!Number.isInteger(sourceMs) || sourceMs < 0 || !String(sourceUrl || '').trim()) return '';
  const raw = String(sourceUrl).trim();
  let url;
  try {
    if (/^BV[0-9A-Za-z]+(?:\?.*)?$/.test(raw)) {
      url = new URL('/video/' + raw, 'https://www.bilibili.com');
    } else {
      url = new URL(raw.startsWith('http://') || raw.startsWith('https://') ? raw : ('https://www.bilibili.com/' + raw.replace(/^\/+/, '')));
    }
  } catch (_) {
    return '';
  }
  if (!/(^|\.)bilibili\.com$/i.test(url.hostname) || !/^\/video\/BV[0-9A-Za-z]+/.test(url.pathname)) return '';
  url.protocol = 'https:';
  url.hostname = 'www.bilibili.com';
  url.searchParams.set('t', String(Math.floor(sourceMs / 1000)));
  return url.toString();
}

function safeCardImagePaths(card) {
  const values = [
    ...(Array.isArray(card.imagePaths) ? card.imagePaths : []),
    card.imagePath,
  ];
  return [...new Set(values.map((value) => String(value || '').trim().replace(/\\/g, '/')).filter((path) => (
    path && !path.startsWith('/') && !path.split('/').includes('..') && /\.(?:png|jpe?g|webp)$/i.test(path)
  )))];
}

/**
 * 只输出课程根标签（不带章节）。
 *
 * 用在文件第一行：Spaced Repetition 要求标签出现在文件开头，
 * 否则整份文件不会被解析成卡片（真机实测，见 buildCardsFile 注释）。
 */
function deckTagForCourse(deck) {
  const root = String(deck || '').trim()
    .replace(/[\\/:*?"<>|#^[\]]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48);
  return root ? '#flashcards/' + root : '#flashcards';
}

function deckTagForSection(deck, sectionPath) {
  const cleanPart = (value) => String(value || '').trim()
    .replace(/[\\/:*?"<>|#^[\]]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48);
  const root = cleanPart(deck);
  if (!root) return '#flashcards';
  const parts = (Array.isArray(sectionPath) ? sectionPath : [])
    .map(cleanPart)
    .filter(Boolean);
  const courseTag = '#flashcards/' + root;
  if (!parts.length) return courseTag;
  // One tag line assigns each following card to both its course deck and its chapter subdeck.
  return courseTag + ' #flashcards/' + [root, ...parts].join('/');
}

/** Values embedded in HTML comments must not be able to terminate the comment. */
function safeCardIdentifier(value) {
  const raw = String(value || '').trim();
  const normalized = raw
    .replace(/\s+/g, '_')
    .replace(/--+/g, '_')
    .replace(/[^A-Za-z0-9_.:#-]/g, '_');
  // Preserve existing short ASCII IDs exactly. If sanitization or truncation is
  // needed, append a digest of the original value so distinct IDs cannot collapse
  // to the same 100-character prefix.
  if (normalized === raw && normalized.length <= 100) return normalized;
  const suffix = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return normalized.slice(0, 83) + '_' + suffix;
}

function readCardCommentField(comment, field) {
  const match = new RegExp('(?:^|\\s)' + field + ':([^\\s]+)').exec(String(comment || ''));
  return match ? match[1] : '';
}

function legacyUnitIdFromCardId(cardId, unitKind, conceptId) {
  if (unitKind === UNIT_KIND.CONCEPT && conceptId) return conceptId;
  // Previous generated card IDs ended with courseId:unitId:recall|output.
  // Only reuse the known legacy shapes; do not guess arbitrary colon-delimited IDs.
  const match = String(cardId || '').match(/:((?:concept-\d+|formula-\d+|example-rebuilt-\d+)):(?:recall|output)$/);
  return match ? match[1] : '';
}

function cardSectionIdentity(sectionId, sectionLabel) {
  return sectionId ? 'id:' + sectionId : 'label:' + String(sectionLabel || '待归类').trim();
}

function cardStateFingerprint(record, useLabelFallback = false) {
  return [
    useLabelFallback ? ('label:' + String(record.sectionLabel || '').trim()) : record.sectionKey,
    record.unitKind,
    record.kind,
    String(record.front || '').trim(),
  ].join('\u0000');
}

function parseExistingGeneratedCards(markdown) {
  const text = String(markdown || '');
  const markers = [...text.matchAll(/<!-- vm-card:[^\r\n]*-->/g)];
  const records = [];

  for (let index = 0; index < markers.length; index += 1) {
    const marker = markers[index];
    const comment = marker[0];
    const blockStart = marker.index + comment.length;
    const blockEnd = index + 1 < markers.length ? markers[index + 1].index : text.length;
    const body = text.slice(blockStart, blockEnd);
    const lines = body.split(/\r?\n/);
    const ownerIndex = lines.findIndex((line) => /^\s*\*\*/.test(line));
    if (ownerIndex < 0) continue;

    const ownerLine = lines[ownerIndex].trim();
    // 卡片头可能带「· 待复核」；解析器必须容忍它，否则冲突卡会被当成坏卡，
    // 重建时丢掉整条 SR 排期（真实缺陷：parseExistingGeneratedCards 返回 0）。
    const kindMatch = ownerLine.match(/·\s*(concept|formula|example|contrast)(?:\s*·\s*待复核)?\s*\*\*$/);
    const unitKind = kindMatch ? kindMatch[1] : '';
    const cardKind = readCardCommentField(comment, 'kind');
    if (!unitKind || !['recall', 'output'].includes(cardKind)) continue;

    const sectionId = readCardCommentField(comment, 'sectionId');
    const precedingText = text.slice(0, marker.index);
    const headings = [...precedingText.matchAll(/^##\s+(.+)$/gm)];
    const sectionLabel = headings.length ? headings[headings.length - 1][1].trim() : '';
    const sectionKey = cardSectionIdentity(sectionId, sectionLabel);

    const separatorIndex = lines.findIndex((line, lineIndex) => lineIndex > ownerIndex && line.trim() === '?');
    if (separatorIndex < 0) continue;
    let frontStart = ownerIndex + 1;
    while (frontStart < separatorIndex) {
      const line = lines[frontStart].trim();
      if (!line || line.startsWith('![[') || line.startsWith('> [回看课堂 ')) {
        frontStart += 1;
      } else {
        break;
      }
    }
    const front = lines.slice(frontStart, separatorIndex).join('\n').trim();
    if (!front) continue;

    const scheduleComments = [...body.matchAll(/<!--SR:![^\r\n]*?-->/g)].map((match) => match[0]);
    const stableCardId = readCardCommentField(comment, 'id');
    const unitId = readCardCommentField(comment, 'unitId')
      || legacyUnitIdFromCardId(stableCardId, unitKind, readCardCommentField(comment, 'conceptId'));
    const sourceUnitId = readCardCommentField(comment, 'sourceUnitId');

    records.push({
      kind: cardKind,
      unitKind,
      sectionKey,
      sectionLabel,
      front,
      unitId,
      sourceUnitId,
      scheduleComments,
    });
  }
  return records;
}

/**
 * Preserve Spaced Repetition's own scheduling annotation when a generated deck is
 * rebuilt. The external plugin stores SM-2/FSRS due state in <!--SR:!...--> comments
 * attached to individual cards; overwriting the file without carrying them forward
 * silently turns reviewed cards into new cards.
 *
 * First migration matches old cards by section + unit kind + exact front. After this
 * version writes sourceUnitId into the vm-card metadata, later rebuilds match by that
 * stable identity even if display text changes. Ambiguous legacy matches are ignored.
 */
function preserveExistingCardState(cards, existingMarkdown) {
  const incoming = Array.isArray(cards) ? cards : [];
  const previous = parseExistingGeneratedCards(existingMarkdown);
  if (!previous.length || !incoming.length) {
    return {
      cards: incoming.map((card) => ({ ...card, scheduleComments: [] })),
      preservedUnitIds: 0,
      preservedScheduleCards: 0,
      ambiguousMatches: 0,
    };
  }

  const oldBySource = new Map();
  const oldByFingerprint = new Map();
  const oldByLabelFingerprint = new Map();
  const addUnique = (map, key, value) => {
    if (!key) return;
    const current = map.get(key);
    if (!current) map.set(key, { value, ambiguous: false });
    else if (JSON.stringify(current.value) !== JSON.stringify(value)) current.ambiguous = true;
  };

  for (const record of previous) {
    const sourceKey = record.sourceUnitId
      ? record.sourceUnitId + '\u0000' + record.kind
      : '';
    const fingerprint = cardStateFingerprint(record);
    const labelFingerprint = cardStateFingerprint(record, true);
    const state = {
      unitId: record.unitId,
      scheduleComments: record.scheduleComments,
    };
    addUnique(oldBySource, sourceKey, state);
    addUnique(oldByFingerprint, fingerprint, state);
    addUnique(oldByLabelFingerprint, labelFingerprint, state);
  }

  const aliases = new Map();
  const ambiguousAliases = new Set();
  const selected = incoming.map((card) => {
    const sourceUnitId = String(card.sourceUnitId || card.unitId || '').trim();
    const lookupSource = sourceUnitId ? sourceUnitId + '\u0000' + card.kind : '';
    const sectionLabel = (card.sectionPath || []).join(' / ') || '待归类';
    const fingerprintRecord = {
      sectionKey: cardSectionIdentity(card.sectionId, sectionLabel),
      sectionLabel,
      unitKind: card.unitKind,
      kind: card.kind,
      front: card.front,
    };
    const fingerprint = cardStateFingerprint(fingerprintRecord);
    const labelFingerprint = cardStateFingerprint(fingerprintRecord, true);
    const sourceState = lookupSource ? oldBySource.get(lookupSource) : null;
    const matched = sourceState && !sourceState.ambiguous
      ? sourceState
      : (oldByFingerprint.get(fingerprint) || oldByLabelFingerprint.get(labelFingerprint) || null);

    if (matched?.ambiguous) {
      ambiguousAliases.add(sourceUnitId);
      return { ...card, sourceUnitId, scheduleComments: [] };
    }
    if (matched?.value?.unitId && sourceUnitId) {
      const previousAlias = aliases.get(sourceUnitId);
      if (previousAlias && previousAlias !== matched.value.unitId) ambiguousAliases.add(sourceUnitId);
      else aliases.set(sourceUnitId, matched.value.unitId);
    }
    return {
      ...card,
      sourceUnitId,
      scheduleComments: matched?.value?.scheduleComments || [],
    };
  });

  let preservedUnitIds = 0;
  let preservedScheduleCards = 0;
  const result = selected.map((card) => {
    const sourceUnitId = String(card.sourceUnitId || '').trim();
    const ambiguous = ambiguousAliases.has(sourceUnitId);
    const legacyUnitId = ambiguous ? '' : (aliases.get(sourceUnitId) || '');
    if (legacyUnitId && legacyUnitId !== card.unitId) preservedUnitIds += 1;
    if (card.scheduleComments.length) preservedScheduleCards += 1;
    return {
      ...card,
      unitId: legacyUnitId || card.unitId,
      scheduleComments: ambiguous ? [] : card.scheduleComments,
    };
  });

  return { cards: result, preservedUnitIds, preservedScheduleCards, ambiguousMatches: ambiguousAliases.size };
}

function buildCardsFile({ cards, deck, courseTitle = '', notePath = null, courseId = '', sourceUrl = '', omitted = [] }) {
  const lines = [];
  /*
   * 牌组标签必须是**文件第一行**。
   *
   * 这是真机实测出来的硬约束（#38）：先前把标签放在标题、来源、说明之后
   * （第 7 行左右），Spaced Repetition 完全没解析出任何卡片——
   * 它的 `fullDeckTree` 里根本没有本课程的牌组，卡片一张都不进复习队列。
   * 同一个 Vault 里能被识别的旧卡片文件，标签都在第 1 行。
   *
   * 为什么先前没人发现：单测只检查"文件里有没有 #flashcards 标签"，
   * 那对位置毫无要求；而"SR 会不会认"必须在真实插件里才测得出。
   */
  lines.push(deckTagForCourse(deck), '');
  if (courseTitle) lines.push('# ' + courseTitle + ' · 复习卡', '');
  if (notePath) lines.push('> 来源笔记：[[' + notePath + ']]', '');
  lines.push('共 ' + cards.length + ' 张。课程牌组包含所有章节子牌组；可按章节单独复习，也可在课程总牌组复习。', '');

  let previousSection = null;
  for (const [index, card] of cards.entries()) {
    const sectionPath = Array.isArray(card.sectionPath) ? card.sectionPath.filter(Boolean) : [];
    const sectionLabel = sectionPath.length ? sectionPath.join(' / ') : '待归类';
    const sectionKey = sectionPath.join('/');
    if (sectionKey !== previousSection) {
      /*
       * 换章节时必须重新声明标签。
       *
       * SR 的标签作用域是"从这里开始往下，直到下一个标签"。
       * 只在文件开头写一次课程根标签，后面章节的卡片就会全部落进课程牌组、
       * 章节子牌组永远是空的；反过来只在章节处写，前面已写好的卡片会归错。
       * 每换一次章节就补一行标签，作用域才对得上。
       */
      lines.push(deckTagForSection(deck, sectionPath), '');
      lines.push('## ' + sectionLabel, '');
      previousSection = sectionKey;
    }
    const label = card.kind === 'output' ? '输出' : '记忆';
    const owner = [card.courseTitle || courseTitle, sectionLabel, card.parentConceptName].filter(Boolean).join(' · ');
    const conflictTag = card.conflict ? ' · 待复核' : '';
    const timestamp = Number.isInteger(card.sourceMs) && card.sourceMs >= 0 ? ' atMs:' + card.sourceMs : '';
    const firstSeenTag = Number.isInteger(card.firstSeenMs) && card.firstSeenMs >= 0 ? ' firstSeenMs:' + card.firstSeenMs : '';
    const lastSeenTag = Number.isInteger(card.lastSeenMs) && card.lastSeenMs >= 0 ? ' lastSeenMs:' + card.lastSeenMs : '';
    const stableId = safeCardIdentifier([card.courseId || courseId, card.unitId || ('unit-' + index), card.kind].filter(Boolean).join(':'));
    const hierarchy = [
      card.sectionId ? 'sectionId:' + safeCardIdentifier(card.sectionId) : '',
      card.conceptId ? 'conceptId:' + safeCardIdentifier(card.conceptId) : '',
      card.parentConceptId ? 'parentConceptId:' + safeCardIdentifier(card.parentConceptId) : '',
      card.unitId ? 'unitId:' + safeCardIdentifier(card.unitId) : '',
      card.sourceUnitId ? 'sourceUnitId:' + safeCardIdentifier(card.sourceUnitId) : '',
    ].filter(Boolean).join(' ');
    lines.push('<!-- vm-card:' + (index + 1) + ' id:' + stableId + ' kind:' + card.kind + timestamp + firstSeenTag + lastSeenTag + (hierarchy ? ' ' + hierarchy : '') + ' -->');
    lines.push('**' + (owner || '未标记课程') + ' · ' + label + ' · ' + card.unitKind + conflictTag + '**');
    for (const path of safeCardImagePaths(card)) lines.push('![[' + path + ']]');
    const replay = timestampUrlForCard(card.sourceUrl || sourceUrl, card.sourceMs);
    if (replay) lines.push('> [回看课堂 ' + formatTimestamp(card.sourceMs) + '](' + replay + ')');
    lines.push('');
    lines.push(card.front);
    lines.push('?');
    lines.push(card.back);
    for (const annotation of (Array.isArray(card.scheduleComments) ? card.scheduleComments : [])) {
      // Keep Spaced Repetition's native SM-2/FSRS data byte-for-byte.
      if (/^<!--SR:![^\r\n]*-->$/.test(String(annotation))) lines.push(annotation);
    }
    lines.push('');
  }

  // 预算截断必须可追溯：用户能看到哪些单元被落下，删掉部分卡片后重新生成即可补上。
  // 这一段不含 `?` 分隔符，Spaced Repetition 不会把它当成卡片。
  if (Array.isArray(omitted) && omitted.length) {
    lines.push('## 待补卡', '');
    lines.push(`以下 ${omitted.length} 个知识单元因单课卡片预算未生成；删掉部分卡片后重新生成即可补上：`, '');
    for (const item of omitted.slice(0, 20)) {
      const name = String(item?.name || '未命名单元').replace(/\r?\n/g, ' ').trim();
      lines.push('- ' + name);
    }
    if (omitted.length > 20) lines.push(`- …其余 ${omitted.length - 20} 个`);
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

/**
 * 校验：张数一致、无空答案、无孤立分隔符导致的额外卡。
 * @returns {{ok:boolean, reasons:string[], detectedCount:number}}
 */
function validateCards(content, expectedCount) {
  const reasons = [];
  const text = String(content || '');
  if (!/#flashcards/.test(text)) reasons.push('缺少 #flashcards 牌组标签');

  const lines = text.split('\n');
  const separatorTops = lines.filter((line) => line.trim() === '?').length;
  const separatorBoth = lines.filter((line) => line.trim() === '??').length;
  const detected = separatorTops + separatorBoth;
  if (expectedCount !== undefined && detected !== expectedCount) {
    reasons.push(`分隔符数量 ${detected} 与预期卡数 ${expectedCount} 不一致`);
  }

  // 每个 `?` 前后必须都有非空内容
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() !== '?') continue;
    let before = i - 1;
    while (before >= 0 && !lines[before].trim()) before -= 1;
    let after = i + 1;
    while (after < lines.length && !lines[after].trim()) after += 1;
    if (before < 0 || !lines[before].trim()) reasons.push(`第 ${i + 1} 行分隔符缺少问题`);
    if (after >= lines.length || !lines[after].trim()) reasons.push(`第 ${i + 1} 行分隔符缺少答案`);
  }

  if (/^\s*\?\s*$/m.test(text.replace(/^.*\?.*$/gm, (m) => (m.trim() === '?' ? m : ''))) === false && expectedCount > 0) {
    // 兜底提示，不重复报错
  }

  return { ok: reasons.length === 0, reasons, detectedCount: detected };
}

/** 待补卡清单：被截断掉的单元，用户可手动展开。 */
function pendingUnits(units, cards) {
  const covered = new Set(cards.map((c) => c.unitKind + ':' + c.front));
  return units.filter((unit) => {
    const name = String(unit?.name || unit?.expression || '').trim();
    if (!name) return false;
    return !cards.some((c) => c.front.includes(name) || c.back.includes(name));
  });
}

module.exports = {
  MAX_CARDS_PER_COURSE,
  UNIT_KIND,
  deservesOutputCard,
  unitWeight,
  sanitizeCardText,
  renderCards,
  buildCardsFile,
  preserveExistingCardState,
  parseExistingGeneratedCards,
  deckTagForSection,
  timestampUrlForCard,
  formatTimestamp,
  validateCards,
  pendingUnits,
  requireNonEmptyString,
};
