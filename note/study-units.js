'use strict';

/**
 * Course context -> review units.
 *
 * This module converts validated structured deltas from `domain/course-context`
 * (concepts, formulas, and examples) into a study-unit list that `note/cards` can render.
 *
 * Why it is needed (Issue #16): `note/cards.js` has always accepted ready-made units and produced card files, but
 * **no production path supplied those units**. Its `units` input had only ever been constructed by tests.
 * As a result, review cards existed in the code and passed tests, but users could never reach the feature.
 *
 * Data flow:
 *   contextDelta from each committed segment (with evidence references validated by applyDelta)
 *   -> accumulated concepts / formulas / examples indexes in course-context
 *   -> **this module** toStudyUnits() -> [{kind, name, definition, conditions, ...}]
 *   -> note/cards.renderCards() -> standalone review-card file -> the user's chosen review plugin
 *
 * Invariants:
 *   - Read units only from **validated** context indexes. Entries without evidence references are already discarded by applyDelta,
 *     so this module must not guess or reconstruct their content.
 *   - Do not invent content. Leave missing fields empty; `cards.js` uses them to decide whether an output card is warranted.
 *     Never fabricate conditions or derivations just to produce two cards for every unit.
 *   - Unit names must be stable so the same concept produces only one unit across segments; otherwise deduplication fails, and
 *     the user's review deck grows every time it is regenerated.
 *   - Do not depend on Obsidian, the DOM, or the network; keep the logic exhaustively testable offline.
 */

const { UNIT_KIND } = require('../note/cards');
const { createHash } = require('node:crypto');

const FORMULA_KIND = 'formula';
const CONCEPT_KIND = 'concept';
const EXAMPLE_KIND = 'example';

/** Normalize concept names using the same deduplication rules as course-context (trim whitespace and lowercase). */
const keyOf = (value) => String(value || '').replace(/\s+/g, '').toLowerCase();

/** Build a chapter-path deduplication key, ignoring numbering prefixes and subtitles so equivalent section names match. */
function chapterDedupeKey(sectionPath) {
  return (Array.isArray(sectionPath) ? sectionPath : [])
    .map((title) => String(title || '')
      .replace(/^\s*(?:第\s*[\d一二三四五六七八九十]+\s*(?:讲|节|章|部分)\s*[：:、.]?\s*)/, '')
      .replace(/^\s*[\d一二三四五六七八九十]+(?:\.\d+)*\s*[.、)]?\s+/, '')
      .replace(/[：:].*$/, '')
      .replace(/\s+/g, ''))
    .join('/');
}

/** Normalize the main answer text by removing punctuation before sameAnswer comparison. */
function normalizeAnswerText(unit) {
  const raw = [unit.definition, unit.conditions, unit.answerNote].filter(Boolean).join(' ');
  return String(raw)
    .replace(/\\[a-zA-Z]+/g, '')   // Remove LaTeX command names before comparing answer text.
    .replace(/[\s，,。；;：:、（）()【】\[\]{}"'“”‘’]/g, '')
    .toLowerCase();
}

/**
 * Determine whether two answers express the same underlying fact.
 *
 * Do not require exact equality: transcription may render the same sentence with minor wording differences
 * (for example, "points from negative to positive" versus "points toward positive from negative").
 * Strict equality misses these duplicates, leaving learners to review nearly identical concepts as separate cards.
 *
 * Both conditions must hold:
 * 1. The shorter string must appear almost entirely in the longer string (longest common substring >= 90%).
 * 2. The shorter string must not be only a small fragment of the longer one (length ratio >= 0.6); otherwise
 *    "X is A" could absorb "X is A and B", even though those statements encode different knowledge.
 *
 * Do not use bigram hit rate. Common Chinese bigrams such as particles and conjunctions can make unrelated
 * definitions score as high as 0.8. A real evaluation incorrectly merged the definition of electric force
 * with the definition of electric displacement and silently removed a review card.
 */
function sameAnswer(a, b) {
  if (!a || !b) return false;
  const [shortStr, longStr] = a.length <= b.length ? [a, b] : [b, a];
  if (shortStr.length < 8) return false;      // Too short to compare reliably; conservatively keep both answers.
  if (longStr.includes(shortStr)) {
    return shortStr.length / longStr.length >= 0.6;
  }
  // Allow minor wording differences when the longest common substring covers at least 90% of the shorter answer.
  let best = 0;
  for (let i = 0; i < shortStr.length; i += 1) {
    for (let j = i + best + 1; j <= shortStr.length; j += 1) {
      if (longStr.includes(shortStr.slice(i, j))) best = j - i;
      else break;
    }
  }
  if (best / shortStr.length < 0.9) return false;
  return shortStr.length / longStr.length >= 0.6;
}
function stableId(prefix, parts) {
  const digest = createHash('sha256').update(parts.map((part) => String(part || '')).join('\u0000')).digest('hex').slice(0, 16);
  return prefix + '-' + digest;
}

function sectionIdFor(entity, courseId, sectionPath) {
  const existing = String(entity.sectionId || '').trim();
  if (existing) return existing;
  if (!sectionPath.length) return '';
  return stableId('sec', [courseId, sectionPath.map(keyOf).join('/')]);
}

function uniqueParentConceptId(parentConceptName, concepts, ownConceptId = '') {
  const key = keyOf(parentConceptName);
  if (!key) return '';
  const matches = (Array.isArray(concepts) ? concepts : []).filter((concept) => keyOf(concept.name) === key
    && String(concept.conceptId || '') !== String(ownConceptId || ''));
  return matches.length === 1 ? String(matches[0].conceptId || '') : '';
}

function unitIdFor(prefix, sourceId, courseId, sectionPath, name) {
  const existing = String(sourceId || '').trim();
  if (existing) return existing;
  return stableId(prefix, [courseId, sectionPath.map(keyOf).join('/'), keyOf(name)]);
}

/**
 * Convert a concept into a study and recall unit.
 *
 * Real-device data from the isolated P6 vault exposed a defect in extracting definitions as "term + next sentence":
 * the sentence after a term was not always a definition. It could be:
 * - A restatement of a problem (for example, an example label followed by "find the image charge").
 * - A fragment of a solution step (for example, "cosine law" followed by "express R and R'").
 * - A continuation beginning with an em dash or connector (for example, "therefore the image charge belongs inside the sphere").
 *
 * These cases produce questions and answers that repeat each other or do not answer the question. Apply deterministic filters:
 * 1. A container label such as example, problem, or exercise does not create a concept card; the example unit owns it.
 * 2. Definitions beginning with action or continuation words ("find", "given", "let", "—", or "therefore") are not definitions.
 * 3. A definition shorter than eight characters is not a sufficient answer.
 *
 * Build `relations` only from facts already present in the context; do not infer relationships semantically.
 */
function conceptUnit(concept, options = {}) {
  const name = String(concept.name || '').trim();
  if (!name) return null;
  // Container labels such as example, problem, exercise, and reflection are not knowledge units; their content belongs to example units.
  if (/^(?:例题|题目|练习|思考|习题|例)\s*\d*$/.test(name)) return null;
  const definition = String(concept.definitionSummary || '').trim();
  const conditions = String(concept.conditions || '').trim();
  // If both definition and conditions are empty, only the name remains. The only possible card would ask "What is X?",
  // but the answer would be empty, so cards.js would discard it as EMPTY_RECALL_CARD. Keeping the unit serves no purpose.
  if (!definition && !conditions) return null;
  // Problem statements and continuations are not definitions; they produce repeated or irrelevant question-answer pairs.
  if (definition && /^(?:求|已知|设|解|试|请|——|--|—|所以|因此|于是|则)/.test(definition)) return null;
  // Sentence fragments begin with punctuation or a connector (for example, `; if...`, `of. This means...`, or `and...`).
  // These fragments are common in note bodies because bold terms often appear in the middle of a sentence,
  // so the "first sentence after the term" may begin halfway through the sentence. course-context filters some cases,
  // but other callers may supply context directly to study-units, so this layer must enforce the rule too.
  if (definition && /^[；;，,。、）)】」』的和与及或]/.test(definition)) return null;
  if (definition && definition.replace(/\s+/g, '').length < 8) return null;
  // Action statements are not definitions: phrases such as `express R and R'`, `let ...`, and `substitute ...` are solution steps,
  // so asking "What is X?" would return an instruction. A real note placed the law of cosines in this case.
  if (definition && /^(?:把|将|令|代入|利用|根据|通过|借助)/.test(definition)) return null;
  const courseId = String(options.courseId || '').trim();
  const sectionPath = Array.isArray(concept.sectionPath) ? concept.sectionPath.slice() : (concept.sectionTitle ? [concept.sectionTitle] : []);
  const conceptId = unitIdFor('concept', concept.conceptId, courseId, sectionPath, name);
  return {
    kind: UNIT_KIND.CONCEPT,
    name,
    definition,
    conditions,
    relations: String(concept.relations || '').trim(),
    derivation: String(concept.derivation || '').trim(),
    pitfalls: String(concept.pitfalls || '').trim(),
    courseTitle: String(options.courseTitle || '').trim(),
    sectionPath,
    sectionId: sectionIdFor(concept, courseId, sectionPath),
    conceptId,
    parentConceptName: String(concept.parentConceptName || concept.parentName || '').trim(),
    parentConceptId: String(concept.parentConceptId || '').trim(),
    imagePath: String(concept.imagePath || '').trim(),
    imagePaths: Array.isArray(concept.imagePaths) ? concept.imagePaths.filter(Boolean).slice() : (concept.imagePath ? [concept.imagePath] : []),
    courseId,
    sourceUrl: String(options.sourceUrl || '').trim(),
    firstSeenMs: Number.isInteger(concept.firstSeenMs) ? concept.firstSeenMs : null,
    lastSeenMs: Number.isInteger(concept.lastSeenMs) ? concept.lastSeenMs : null,
    unitId: conceptId,
    atMs: Number.isInteger(concept.firstSeenMs) ? concept.firstSeenMs : null,
  };
}

/**
 * Convert formulas into study units.
 *
 * A real-app evaluation of 10 cards in isolated vault P6 exposed three issues that appear only with real notes:
 *
 * 1. **"What does each term in this formula mean?" may have no answer.** The recall card generated by cards.js asks
 *    for the meaning of each term, but the answer depends on `symbols`; rebuilding from the body may not recover symbol definitions,
 *    leaving only the formula on the back and effectively repeating the question.
 * 2. **"Write it and explain when it applies" can also be unanswerable.** If `conditions` is empty,
 *    the answer is still only the formula, so the card tests nothing.
 * 3. **A formula truncated with `\cdots` was included.** An ellipsis indicates an incomplete expression.
 *
 * Therefore, a formula becomes an examinable unit only when it has **symbol definitions or conditions of use**.
 * Do not generate a card rather than create one whose question demands more than its answer provides.
 */
function formulaUnit(formula, options = {}) {
  const expression = String(formula.expression || '').trim();
  if (!expression) return null;
  // An ellipsis means the expression is incomplete and must not become a formula recall unit.
  if (/\\cdots|\\dots|\.\.\./.test(expression)) return null;
  const symbols = String(formula.symbols || '').trim();
  const conditions = String(formula.conditions || '').trim();
  const derivation = String(formula.derivation || '').trim();
  // Without explanatory content, the question and answer would repeat the same expression.
  if (!symbols && !conditions && !derivation) return null;
  // The expression itself is the formula's stable identity. A natural-language title could make the same formula
  // appear as two separate cards when it is encountered in different segments.
  const courseId = String(options.courseId || '').trim();
  const sectionPath = Array.isArray(formula.sectionPath) ? formula.sectionPath.slice() : (formula.sectionTitle ? [formula.sectionTitle] : []);
  const formulaId = unitIdFor('formula', formula.formulaId, courseId, sectionPath, expression);
  return {
    kind: UNIT_KIND.FORMULA,
    name: expression,
    expression,
    conditions,
    derivation,
    symbols,
    answerNote: symbols ? `物理量：${symbols}` : '',
    courseTitle: String(options.courseTitle || '').trim(),
    sectionPath,
    sectionId: sectionIdFor(formula, courseId, sectionPath),
    conceptId: '',
    parentConceptName: String(formula.parentConceptName || formula.parentName || '').trim(),
    parentConceptId: String(formula.parentConceptId || '').trim(),
    imagePath: String(formula.imagePath || '').trim(),
    imagePaths: Array.isArray(formula.imagePaths) ? formula.imagePaths.filter(Boolean).slice() : (formula.imagePath ? [formula.imagePath] : []),
    courseId,
    sourceUrl: String(options.sourceUrl || '').trim(),
    firstSeenMs: Number.isInteger(formula.firstSeenMs) ? formula.firstSeenMs : null,
    lastSeenMs: Number.isInteger(formula.lastSeenMs) ? formula.lastSeenMs : null,
    unitId: formulaId,
    atMs: Number.isInteger(formula.firstSeenMs) ? formula.firstSeenMs : null,
  };
}

/** Convert an example into a study unit. Keep both completed and unfinished examples: unfinished work is still useful for reviewing how to start. */
function exampleUnit(example, options = {}) {
  const question = String(example.questionSummary || '').trim();
  const steps = String(example.currentStep || example.steps || '').trim();
  if (!question || !steps || /^(?:待补充|尚未开始|未讲解|无|暂无)$/i.test(steps)) return null;
  const courseId = String(options.courseId || '').trim();
  const sectionPath = Array.isArray(example.sectionPath) ? example.sectionPath.slice() : (example.sectionTitle ? [example.sectionTitle] : []);
  const exampleId = unitIdFor('example', example.exampleId, courseId, sectionPath, question);
  return {
    kind: UNIT_KIND.EXAMPLE,
    name: question.slice(0, 60),
    question,
    steps,
    status: example.status === 'completed' ? 'completed' : 'open',
    answerNote: example.status === 'completed' ? '' : '课堂记录尚未覆盖完整推导；以上只表示已记录的步骤，不代表完整解答。',
    courseTitle: String(options.courseTitle || '').trim(),
    sectionPath,
    sectionId: sectionIdFor(example, courseId, sectionPath),
    conceptId: '',
    parentConceptName: String(example.parentConceptName || example.parentName || '').trim(),
    parentConceptId: String(example.parentConceptId || '').trim(),
    imagePath: String(example.imagePath || '').trim(),
    imagePaths: Array.isArray(example.imagePaths) ? example.imagePaths.filter(Boolean).slice() : (example.imagePath ? [example.imagePath] : []),
    courseId,
    sourceUrl: String(options.sourceUrl || '').trim(),
    firstSeenMs: Number.isInteger(example.firstSeenMs) ? example.firstSeenMs : null,
    lastSeenMs: Number.isInteger(example.lastSeenMs) ? example.lastSeenMs : null,
    unitId: exampleId,
    atMs: Number.isInteger(example.firstSeenMs) ? example.firstSeenMs : null,
  };
}

/**
 * Convert a course-context index into a list of study units.
 *
 * Order units as concepts -> formulas -> examples. This follows the progression of a course and ensures that
 * examples (the highest-priority review material) are not discarded solely because they appear at the end when
 * the list is truncated by weight.
 *
 * @param {object} context Shape returned by `course-context.emptyContext()`.
 * @param {object} [options]
 * @param {number} [options.maxUnits] Maximum number of units; examples and formulas are retained first when truncating.
 * @returns {Array<object>}
 */
function toStudyUnits(context, options = {}) {
  if (!context || typeof context !== 'object') return [];
  const seen = new Set();
  const seenAnswers = new Map();
  const units = [];

  const push = (unit, kindKey) => {
    if (!unit) return;
    /*
     * Do not generate cards for units that have no answer.
     *
     * A real-device test using the P6 sample course note (7,257 characters) found that 17 of 25 bolded terms
     * had neither a definition nor conditions after context reconstruction. They were simply emphasized phrases
     * in the prose (for example, polarity-related wording or references to total charge).
     *
     * The reconstruction layer intentionally preserves these terms to record which terminology appeared in the note
     * (see `test/context-rebuild.test.cjs`). Filtering therefore belongs at the card layer: skip a concept with no
     * answer content instead of creating an empty card that asks "What is the definition and physical meaning of X?".
     *
     * This implements the requirement to avoid cards with no answer and no actual assessment value.
     * Examples and formulas are different: an example's problem statement is examinable content, and a formula's
     * expression is itself an answer.
     */
    if (kindKey === CONCEPT_KIND) {
      const hasAnswer = Boolean(
        String(unit.definition || '').trim()
        || String(unit.conditions || '').trim()
        || String(unit.answerNote || '').trim(),
      );
      if (!hasAnswer) return;
    }
    // Keep the same knowledge unit only once across segments. The example display name is truncated to 60 characters
    // for the UI, so it cannot be used for deduplication: two problems with a shared prefix could be merged silently.
    // Use the full problem statement for examples; normalize concepts and formulas by their complete names.
    const chapter = Array.isArray(unit.sectionPath) ? unit.sectionPath.join('/') : '';
    const identityText = kindKey === EXAMPLE_KIND ? unit.question : unit.name;
    const key = `${kindKey}:${chapter}:${keyOf(identityText)}`;
    if (seen.has(key)) return;
    seen.add(key);

    /*
     * Same name + same answer + same chapter means the same concept was explained twice in one chapter; keep one card.
     *
     * A real-device test using the P6 sample course found "electric dipole" in both `2.3 Scalar potential and
     * electric dipole` and `Electric dipole and far-field approximation`. The definition was the same sentence
     * rendered by two transcription variants.
     *
     * Require the same chapter because the same concept name across chapters often represents two independent
     * teaching contexts. Electric potential appears separately in electrostatics and dielectrics; the existing
     * contract requires both cards (see `test/study-units.test.cjs`, "duplicate concepts are scoped by chapter context").
     * Merging them would discard the later lesson's content.
     *
     * Compare normalized chapter keys because transcription may render one section as
     * `2.3 Scalar potential and electric dipole` or `2.3 Scalar potential and electric dipole: ...`.
     */
    if (kindKey !== EXAMPLE_KIND) {
      const answerText = normalizeAnswerText(unit);
      if (answerText) {
        const scopeKey = `${keyOf(unit.name)}\u0000${chapterDedupeKey(unit.sectionPath)}`;
        const prior = seenAnswers.get(scopeKey) || [];
        if (prior.some((existing) => sameAnswer(existing, answerText))) return;
        prior.push(answerText);
        seenAnswers.set(scopeKey, prior);
      }
    }

    units.push(unit);
  };

  const metadata = {
    courseTitle: String(options.courseTitle || '').trim(),
    courseId: String(options.courseId || '').trim(),
    sourceUrl: String(options.sourceUrl || '').trim(),
  };
  for (const concept of Array.isArray(context.concepts) ? context.concepts : []) push(conceptUnit(concept, metadata), CONCEPT_KIND);
  for (const formula of Array.isArray(context.formulas) ? context.formulas : []) push(formulaUnit(formula, metadata), FORMULA_KIND);
  for (const example of Array.isArray(context.examples) ? context.examples : []) push(exampleUnit(example, metadata), EXAMPLE_KIND);

  // Older saved contexts may not yet carry parentConceptId. Resolve only an unambiguous
  // explicit parentConceptName; same-name concepts in multiple chapters remain unlinked.
  for (const unit of units) {
    if (!unit.parentConceptId) {
      unit.parentConceptId = keyOf(unit.name) === keyOf(unit.parentConceptName)
        ? ''
        : uniqueParentConceptId(unit.parentConceptName, context.concepts, unit.conceptId);
    }
  }

  const max = Number.isInteger(options.maxUnits) && options.maxUnits > 0 ? options.maxUnits : 0;
  if (max && units.length > max) {
    // When truncating, rank by review value: examples > formulas > concepts, preserving order within each kind.
    // A plain slice would remove the trailing examples as a whole, even though they are the highest-priority units.
    const rank = (unit) => (unit.kind === UNIT_KIND.EXAMPLE ? 0 : unit.kind === UNIT_KIND.FORMULA ? 1 : 2);
    const kept = units
      .map((unit, index) => ({ unit, index, rank: rank(unit) }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .slice(0, max)
      .sort((a, b) => a.index - b.index)
      .map((row) => row.unit);
    return kept;
  }
  return units;
}

/**
 * Build the spaced-repetition deck name.
 *
 * Use the note filename rather than the full path. A slash in a tag such as `#flashcards/Video Notes/Course 3`
 * creates nested decks in Spaced Repetition. Spaces and non-ASCII characters in path-derived tags are also
 * harder to read and can collide with files that share a basename.
 */
function deckNameFor(courseTitle, { fallback = 'video-margin' } = {}) {
  const base = String(courseTitle || '').trim() || fallback;
  return base
    .replace(/[\\/:*?"<>|#^[\]]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60) || fallback;
}

module.exports = {
  toStudyUnits,
  deckNameFor,
  conceptUnit,
  formulaUnit,
  exampleUnit,
};
