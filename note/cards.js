'use strict';

/**
 * Review cards: two card types (recall / output). The count is determined by examinable units, not by a fixed multiplier.
 *
 * This module turns a study-unit list into rendered cards, validates the Spaced Repetition format, and produces a standalone file.
 *
 * Data flow: note body + course context -> study units -> renderCards -> validateCards
 * -> standalone `<course>-review-cards.md` file.
 *
 * Invariants:
 *   - Never hard-code a card count. Each examinable unit produces at most two cards: one recall card and one output card.
 *   - Generate an output card only when the unit has a derivation, conditions, or an example; not every concept requires a derivation.
 *   - Write cards to a separate file, never into the main note; SR scans the whole file and treats standalone `?` lines as delimiters.
 *   - Replace `?` characters in card text with their full-width form and collapse blank lines.
 */

const { requireNonEmptyString } = require('../contracts');
const { createHash } = require('node:crypto');

/** Hard limit to prevent a single lesson from producing hundreds of cards. Truncate by priority and record omitted units for later review. */
const MAX_CARDS_PER_COURSE = 60;

const UNIT_KIND = Object.freeze({
  CONCEPT: 'concept',
  FORMULA: 'formula',
  EXAMPLE: 'example',
  CONTRAST: 'contrast',
});

/** Whether a unit warrants an output card (requires independent derivation, explanation, or application). */
function deservesOutputCard(unit) {
  if (!unit) return false;
  if (unit.kind === UNIT_KIND.FORMULA) return Boolean(unit.conditions || unit.derivation);
  if (unit.kind === UNIT_KIND.EXAMPLE) return Boolean(String(unit.steps || unit.derivation || '').trim()) && unit.status !== 'open';
  if (unit.kind === UNIT_KIND.CONCEPT) return Boolean(unit.conditions || unit.relations || unit.derivation);
  return false;
}

/** Unit priority used during truncation. Units with derivations and examples take precedence. */
function unitWeight(unit) {
  let weight = 1;
  if (unit.kind === UNIT_KIND.EXAMPLE) weight += 3;
  if (unit.kind === UNIT_KIND.FORMULA) weight += 2;
  if (unit.conditions) weight += 1;
  if (unit.derivation) weight += 2;
  return weight;
}

/** Clean card text by collapsing blank lines, replacing standalone question marks, and removing code fences. */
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
 * Render cards.
 *
 * Multiline `?` syntax: the question may span multiple lines, followed by a standalone `?` line and a multiline answer.
 * Both question and answer must be non-empty; discard a card if either is empty.
 *
 * @param {Array<object>} units Study-unit list
 * @param {object} [options]
 * @param {string} [options.deck] Deck name written to #flashcards/<deck>
 * @returns {{ cards:Array, skipped:Array, truncated:boolean }}
 */
function renderCards(units, options = {}) {
  const deck = String(options.deck || '').trim();
  const maxCards = Number.isInteger(options.maxCards) ? options.maxCards : MAX_CARDS_PER_COURSE;
  const list = Array.isArray(units) ? units : [];

  // Truncation: select the first N units by priority, then preserve their original order in the output.
  let kept = list;
  let truncated = false;
  const projected = list.reduce((sum, unit) => sum + 1 + (deservesOutputCard(unit) ? 1 : 0), 0);
  if (projected > maxCards) {
    truncated = true;
    const ranked = list
      .map((unit, index) => ({ unit, index, weight: unitWeight(unit) }))
      .sort((a, b) => b.weight - a.weight || a.index - b.index);
    const budget = Math.max(1, Math.floor(maxCards / 2));
    const chosen = new Set(ranked.slice(0, budget).map((r) => r.index));
    kept = list.filter((_, index) => chosen.has(index));
  }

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
      sourceUrl: String(unit.sourceUrl || options.sourceUrl || '').trim(),
      unitId: String(unit.unitId || '').trim(),
      sourceUnitId: String(unit.unitId || '').trim(),
    };

    // Recall card: one per unit.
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

    // Output card: generate only when the unit warrants it.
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

  return { cards: cards.slice(0, maxCards), skipped, truncated, deck };
}

/**
 * Build the question side of a recall card.
 *
 * These three rules come from real-app evidence (10 cards in isolated vault P6):
 *
 * 1. **Do not ask for the meaning of each symbol when symbol definitions are missing.** That would make the answer repeat the question
 *    (for example, asking "what does each term in this formula mean?" and answering "the same formula"). Without symbol definitions, ask
 *    the learner to write the formula and explain its conditions of use; the expression and conditions provide an answer distinct from the question.
 * 2. **Do not ask what an example problem is.** `What is Example 1?` is not an examinable question;
 *    ask for its conditions and solution approach instead.
 * 3. Concept cards may ask "What is X?" because the answer comes from a definition and does not repeat the question.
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
    // StudyUnit.name is often only the first 60 characters of questionSummary.
    // Use the full statement once instead of repeating its prefix.
    const material = statement || title;
    // The question asks only how to solve it; present the problem statement separately as source material.
    //
    // The previous format was `Problem material: <statement>\n\nSolve independently: ...`:
    //   - "Problem material:" copied an informal textbook-style label that the user explicitly rejected;
    //   - its placement made the question begin with the problem statement, which read like a request to repeat the question;
    //     the actual learning objective is the solution path;
    //   - two of the three lines repeated the same problem statement because name is often the first 60 characters of questionSummary.
    // Now the statement appears only once, and the question directly asks for the solving action.
    return `${material}\n\n请独立求解：明确求解目标，说明选择的原理或公式，并写出课堂记录中的关键推导步骤。`;
  }
  if (unit.kind === UNIT_KIND.CONTRAST) return `${unit.name} 与相近概念的区别是什么？请从定义、适用条件和实际用途比较。`;
  const scope = [unit.courseTitle, ...(Array.isArray(unit.sectionPath) ? unit.sectionPath : []), unit.parentConceptName]
    .map((part) => String(part || '').trim()).filter(Boolean).join(' / ');
  const context = scope ? `在「${scope}」这一课程层级中，` : '在本课程中，';
  /*
   * Choose a concept-card question based on the information actually available, rather than always asking "What is X?".
   *
   * The user explicitly requires questions to go beyond "What is this concept?" and identify sub-concepts and their conditions.
   * Specificity must not be invented: ask about conditions or relationships only when the classroom record actually provides them,
   * or the answer will be empty, producing a card with no learning value.
   *
   * Three cases:
   * - If conditions exist, ask for the conditions; the answer is the actual condition statement, not a restatement of the question.
   * - If relationships exist, ask which concepts are related and how.
   * - If only a definition exists, use a definition question but still identify the chapter so the card retains context.
   */
  const hasConditions = Boolean(String(unit.conditions || '').trim());
  const hasRelations = Boolean(String(unit.relations || '').trim());
  if (hasConditions) {
    return `${context}知识点「${unit.name}」的成立条件是什么？不满足时会怎样？请用课堂记录里的表述回答。`;
  }
  if (hasRelations) {
    return `${context}知识点「${unit.name}」与哪些概念相关？它们之间是什么关系？`;
  }
  return `${context}知识点「${unit.name}」的定义与物理意义是什么？请给出课堂记录支持的具体表述。`;
}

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
    unit.expression,
    unit.answerNote,
    unit.conditions ? `适用条件：${unit.conditions}` : '',
    unit.relations ? `关系：${unit.relations}` : '',
    unit.derivation ? `推导与步骤：${unit.derivation}` : '',
    unit.pitfalls ? `易错点：${unit.pitfalls}` : '',
  ].filter(Boolean);
  return parts.join('\n\n') || unit.summary || '';
}

function outputQuestionFor(unit) {
  if (unit.kind === UNIT_KIND.FORMULA) return `请推导或解释 ${unit.expression} 的成立过程，并说明适用条件。`;
  if (unit.kind === UNIT_KIND.EXAMPLE) {
    const title = String(unit.name || '').trim();
    const statement = String(unit.question || '').trim();
    // StudyUnit.name is often just the first 60 chars of questionSummary.
    // Use the full statement once instead of printing its prefix a second time.
    // Follow the same rule as recall cards: show the problem once and ask the learner to solve it again without viewing the answer.
    const material = statement || title;
    return `${material}\n\n不看答案独立重做：写出求解目标、方法选择依据、关键推导步骤和最终结论。`;
  }
  return `用自己的话解释 ${unit.name}，并给出一个能说明它的例子。`;
}

function outputAnswerFor(unit) {
  const parts = [unit.derivation, unit.conditions ? `适用条件：${unit.conditions}` : '', unit.steps, unit.pitfalls ? `易错点：${unit.pitfalls}` : '']
    .filter(Boolean);
  return parts.join('\n\n') || unit.answer || '';
}

/**
 * Generate the content of a standalone review-card file.
 * The first-line deck tag must use the #flashcards namespace for Spaced Repetition to recognize it.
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
 * Emit only the course-level deck tag, without a chapter.
 *
 * This tag is written on the first line because Spaced Repetition requires it at the start of the file;
 * otherwise the plugin will not parse the file as cards (verified on a real device; see the buildCardsFile comment).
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
    const kindMatch = ownerLine.match(/·\s*(concept|formula|example|contrast)\s*\*\*$/);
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

function buildCardsFile({ cards, deck, courseTitle = '', notePath = null, courseId = '', sourceUrl = '' }) {
  const lines = [];
  /*
   * The deck tag must be the first line of the file.
   *
   * This is a real-device constraint verified in #38. Previously, the tag appeared after the title, source, and description
   * (around line 7), and Spaced Repetition failed to parse any cards.
   * The course deck was absent from fullDeckTree, so none of the cards entered the review queue.
   * Existing card files recognized in the same vault all place the tag on line 1.
   *
   * Why this went unnoticed: unit tests checked only whether the file contained a #flashcards tag,
   * without checking its position. Whether Spaced Repetition recognizes the file can be established only in the real plugin.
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
       * Re-declare the deck tag whenever the chapter changes.
       *
       * Spaced Repetition tag scope applies from the tag line downward until the next tag.
       * If only the course-level tag appears at the top of the file, cards in later chapters all remain in the course deck
       * and chapter subdecks stay empty. Conversely, declaring tags only at chapter boundaries misassigns earlier cards.
       * Add one tag line at each chapter boundary so tag scope matches the intended deck hierarchy.
       */
      lines.push(deckTagForSection(deck, sectionPath), '');
      lines.push('## ' + sectionLabel, '');
      previousSection = sectionKey;
    }
    const label = card.kind === 'output' ? '输出' : '记忆';
    const owner = [card.courseTitle || courseTitle, sectionLabel, card.parentConceptName].filter(Boolean).join(' · ');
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
    lines.push('**' + (owner || '未标记课程') + ' · ' + label + ' · ' + card.unitKind + '**');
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
  return lines.join('\n').trimEnd() + '\n';
}

/**
 * Validate that the card count matches, answers are non-empty, and stray separators do not create extra cards.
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

  // Require non-empty content on both sides of every question separator.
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
    // Fallback hint; avoid reporting the same error twice.
  }

  return { ok: reasons.length === 0, reasons, detectedCount: detected };
}

/** List study units omitted by truncation; users can expand this list manually. */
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
