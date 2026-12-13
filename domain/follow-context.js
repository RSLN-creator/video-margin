'use strict';

/**
 * @role Context policy for follow mode: determine how much of the already-written body to send back instead of injecting the entire note on every request.
 * @flow Markdown → dedicated in-class-notes section body → paragraphs → most recent N paragraphs (subject to a character budget) → `buildContextView`'s `recentBody` option → `contextView` in the prompt.
 * @invariant Read only the dedicated in-class-notes section body. Exclude frontmatter, other sections, and `> [!...]` callouts from context.
 * @boundary Pure module; no dependency on Obsidian, the DOM, or the network.
 */

/**
 * The three strategy profiles are documented in `docs/p1-context-strategy-2026-12-11.md`:
 * `nearParagraphs` and `nearChars` constrain the recent body; `treeChars` constrains the heading tree. All are character budgets, not token counts.
 * The `full` strategy still caps `nearChars`; the entire note may be an order of magnitude larger than the current segment's evidence.
 */
const STRATEGIES = Object.freeze({
  compact: Object.freeze({
    id: 'compact',
    label: '精简',
    nearParagraphs: 2,
    nearChars: 600,
    treeChars: 1000,
  }),
  balanced: Object.freeze({
    id: 'balanced',
    label: '平衡',
    nearParagraphs: 5,
    nearChars: 1600,
    treeChars: 1600,
  }),
  full: Object.freeze({
    id: 'full',
    label: '完整',
    nearParagraphs: Number.POSITIVE_INFINITY,
    // "Full" is not a second hidden length policy. The generation layer only
    // reduces this text when the selected model's actual input budget requires
    // it, and that reduction is recorded in the Job.
    nearChars: Number.MAX_SAFE_INTEGER,
    treeChars: Number.MAX_SAFE_INTEGER,
  }),
});

const STRATEGY_LIST = Object.freeze(Object.keys(STRATEGIES));
const DEFAULT_CONTEXT_STRATEGY = 'full';

/** Fall back to full for missing or unknown values; narrow context only when the user explicitly selects compact or balanced. */
function normalizeContextStrategy(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(STRATEGIES, key) ? key : DEFAULT_CONTEXT_STRATEGY;
}

function strategyProfile(value) {
  return STRATEGIES[normalizeContextStrategy(value)];
}

function treeBudgetFor(value) {
  return strategyProfile(value).treeChars;
}

/**
 * @role Extract the body of the dedicated in-class-notes section.
 * @scope Exclude frontmatter and other user sections. Return an empty string if this section is absent; never fall back to the entire file.
 */
function noteBody(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^#{1,6}\s+随堂笔记\s*$/.test(line.trim()));
  if (start < 0) return '';
  const depth = (/^#+/.exec(lines[start].trim())?.[0].length) || 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s/.exec(lines[i]);
    if (match && match[1].length <= depth) { end = i; break; }
  }
  return lines.slice(start + 1, end).join('\n').trim();
}

/**
 * @role Split paragraphs on blank lines without breaking fenced code blocks.
 * @invariant Skip any entire callout beginning with `> [!...]` (the current generator emits only verification callouts, but filtering is not limited to those):
 *   These are reviewer-facing metadata and must not be fed back to the model as nearby source text.
 */
function splitParagraphs(text) {
  const source = String(text || '').replace(/\r\n/g, '\n');
  const paragraphs = [];
  let current = [];
  let fence = null;

  const flush = () => {
    const value = current.join('\n').trim();
    if (value) paragraphs.push(value);
    current = [];
  };

  for (const line of source.split('\n')) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = marker;
      else if (fence === marker) fence = null;
      current.push(line);
      continue;
    }
    if (!fence && !line.trim()) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return paragraphs.filter((paragraph) => !/^>\s*\[!/.test(paragraph));
}

/**
 * @role Select the recent body to send back and trim from the oldest content to satisfy the character budget.
 * @input `markdown` is the complete note; `strategy` is `compact`, `balanced`, or `full`.
 * @output `text` is trimmed to the budget. `truncated` indicates budget-based trimming only; it does not mean the strategy would otherwise include older paragraphs.
 */
function selectNearContext(markdown, strategy, options = {}) {
  const profile = strategyProfile(strategy);
  const paragraphs = splitParagraphs(noteBody(markdown));
  const limit = Number.isFinite(profile.nearParagraphs)
    ? Math.max(0, profile.nearParagraphs)
    : paragraphs.length;
  const selected = paragraphs.slice(Math.max(0, paragraphs.length - limit));
  const budgetChars = Number.isInteger(options.maxChars) && options.maxChars > 0
    ? options.maxChars
    : profile.nearChars;

  const kept = [];
  let used = 0;
  for (let i = selected.length - 1; i >= 0; i -= 1) {
    const paragraph = selected[i];
    const cost = paragraph.length + (kept.length ? 2 : 0);
    if (used + cost <= budgetChars) {
      kept.unshift(paragraph);
      used += cost;
      continue;
    }
    if (!kept.length) {
      const tail = paragraph.slice(Math.max(0, paragraph.length - budgetChars));
      if (tail) kept.unshift(`…${tail}`);
      used = budgetChars;
    }
    break;
  }

  return {
    strategy: profile.id,
    text: kept.join('\n\n'),
    budgetChars,
    paragraphCount: kept.length,
    selectedParagraphs: selected.length,
    totalParagraphs: paragraphs.length,
    omittedParagraphs: Math.max(0, paragraphs.length - kept.length),
    truncated: kept.length < selected.length,
  };
}

/**
 * Keep the user's requested strategy unless the composed request exceeds the
 * selected model's input budget. The callback estimates the complete request,
 * not just the note body, so system prompt, evidence and images are included.
 */
function fitNearContextToInputBudget({
  markdown,
  strategy,
  inputBudgetTokens = null,
  estimate,
  minChars = 600,
  reserveTokens = 512,
  maxIterations = 6,
} = {}) {
  const requested = normalizeContextStrategy(strategy);
  const initial = selectNearContext(markdown, requested, { maxChars: Number.MAX_SAFE_INTEGER });
  if (typeof estimate !== 'function') {
    return { ...initial, requestedStrategy: requested, budgetLimited: false, fitsInputBudget: null };
  }
  let estimated = Number(estimate(initial));
  if (!Number.isFinite(inputBudgetTokens) || inputBudgetTokens <= 0) {
    return {
      ...initial,
      requestedStrategy: requested,
      budgetLimited: false,
      fitsInputBudget: null,
      estimatedInputTokens: Number.isFinite(estimated) ? estimated : null,
    };
  }

  const target = Math.max(1, inputBudgetTokens - Math.max(0, Number(reserveTokens) || 0));
  if (estimated <= target) {
    return {
      ...initial,
      requestedStrategy: requested,
      budgetLimited: false,
      fitsInputBudget: true,
      inputBudgetTokens,
      estimatedInputTokens: estimated,
    };
  }

  const floor = Math.max(1, Math.min(Number(minChars) || 600, initial.text.length || 1));
  let maxChars = Math.max(floor, Math.min(
    initial.text.length,
    Math.floor(initial.text.length * (target / Math.max(1, estimated)) * 0.92),
  ));
  let candidate = initial;
  const iterations = Math.max(1, Math.min(12, Number(maxIterations) || 6));
  for (let index = 0; index < iterations && maxChars >= floor; index += 1) {
    candidate = selectNearContext(markdown, requested, { maxChars });
    estimated = Number(estimate(candidate));
    if (Number.isFinite(estimated) && estimated <= target) break;
    if (!Number.isFinite(estimated) || estimated <= 0) break;
    if (maxChars <= floor) break;
    const next = Math.floor(maxChars * (target / estimated) * 0.88);
    maxChars = Math.max(floor, Math.min(maxChars - 1, next));
  }

  return {
    ...candidate,
    requestedStrategy: requested,
    budgetLimited: true,
    fitsInputBudget: Number.isFinite(estimated) ? estimated <= target : null,
    inputBudgetTokens,
    reservedInputTokens: Math.max(0, Number(reserveTokens) || 0),
    estimatedInputTokens: Number.isFinite(estimated) ? estimated : null,
  };
}

module.exports = {
  STRATEGIES,
  STRATEGY_LIST,
  DEFAULT_CONTEXT_STRATEGY,
  normalizeContextStrategy,
  strategyProfile,
  treeBudgetFor,
  noteBody,
  splitParagraphs,
  selectNearContext,
  fitNearContextToInputBudget,
};
