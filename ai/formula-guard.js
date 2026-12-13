'use strict';

/**
 * Deterministically check whether a draft adds mathematical differentials unsupported by the available evidence.
 *
 * Run this text-only guard after generation and before committing the note. Prompt rules are soft constraints:
 * repeated runs over the same evidence have previously added an unsupported `dz` to a board formula.
 * The model may normalize an incomplete expression into a mathematically familiar form, which can mislead learners
 * into believing the instructor wrote a symbol that was never visible or spoken.
 *
 * Detection rules:
 * - Check only differential symbols that are easy to add without evidence and materially affect an expression.
 * - Flag a symbol only when it appears in the draft but never appears in the transcript evidence.
 * - Do not flag a differential adjacent to an explicit ellipsis; that marks an intentionally unreadable symbol.
 * - Report findings without rewriting the draft; the caller decides whether to soften or reject the output.
 *
 * Invariants:
 * - Prefer false negatives over false positives. Any symbol seen once in the evidence is accepted because
 *   this guard cannot distinguish a copied occurrence from a model guess; rejecting it could erase real content.
 * - This module has no dependency on Obsidian, networking, or model services.
 */

const { INLINE_CLAIM_ID_PREFIX } = require('../contracts');

/**
 * Differential symbols checked by this guard.
 *
 * Include only variable differentials commonly added inside integral expressions: dz, dr, dφ, dt, dx, and dy.
 *
 * Deliberately exclude dS, d\vec{S}, and dA: they are conventional parts of theorem notation (for example,
 * ∮D·dS = Q) that are rarely spoken verbatim. Requiring transcript matches would reject valid theorem statements.
 * Missing an extra area or volume differential is also less likely to change the derivation than inventing `dz`.
 * Prefer a missed detection over rejecting a valid expression copied from the board.
 */
const DIFFERENTIALS = ['dz', 'dr', 'dφ', 'd\\varphi', 'dt', 'dx', 'dy', 'dθ', 'd\\theta'];

/** Count token occurrences using identifier boundaries to avoid matches such as dz2 or adze. */
function countOccurrences(text, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Do not match inside a letter or escaped identifier; do not allow a trailing letter or digit.
  const re = new RegExp(`(?<![A-Za-z\\\\])${escaped}(?![A-Za-z0-9])`, 'gi');
  return (String(text).match(re) || []).length;
}

/**
 * Remove fragments adjacent to ellipses before checking a draft.
 *
 * An expression such as `\int_0^{2\pi} E_r r\,d\cdots` explicitly marks an unreadable differential.
 * The `d` in that position is not an assertion and must not be reported as an unsupported symbol.
 */
function stripEllipsisContexts(text) {
  return String(text)
    .replace(/d\s*\\cdots/g, 'ELLIPSIS')
    .replace(/d\s*\\dots/g, 'ELLIPSIS')
    .replace(/d\s*⋯⋯/g, 'ELLIPSIS')
    .replace(/\\cdots/g, 'ELLIPSIS')
    .replace(/\\dots/g, 'ELLIPSIS')
    .replace(/⋯⋯/g, 'ELLIPSIS');
}

/**
 * Equivalent spellings of differentials in transcript evidence.
 *
 * Speech recognition may render a spoken phrase such as "integrate with respect to phi" while the draft uses
 * `d\varphi`. Without aliases for Greek-letter names, valid expressions would be rejected.
 *
 * Add aliases only when the spoken letter name differs from its written symbol (φ/phi and θ/theta).
 * Do not alias Latin differentials such as `dz`: hearing "integrate with respect to z" proves only that `z`
 * was mentioned, not that the board contained `dz`. Treating a bare `z` as evidence would hide real additions.
 */
const EVIDENCE_ALIASES = {
  'dφ': ['phi', 'φ', 'fai'],
  'd\\varphi': ['phi', 'φ', 'fai'],
  'dθ': ['theta', 'θ', '西塔'],
  'd\\theta': ['theta', 'θ', '西塔'],
};

/** Check whether the evidence supports a differential, including its spoken-name aliases. */
function supportedByEvidence(token, evidenceText) {
  if (countOccurrences(evidenceText, token) > 0) return true;
  const aliases = EVIDENCE_ALIASES[token] || [];
  return aliases.some((alias) => {
    if (/^[a-zA-Z]$/.test(alias)) {
      // Match a single-letter variable only as a standalone symbol, not as part of an English word.
      return new RegExp(`(?<![A-Za-z])${alias}(?![A-Za-z])`, 'i').test(evidenceText);
    }
    return evidenceText.includes(alias);
  });
}

/**
 * Check whether a draft asserts differentials that are absent from the available evidence.
 *
 * @param {object} draft Draft payload containing `markdown` and `contextDelta`.
 * @param {object} bundle Evidence bundle containing `subtitles` and `frames`.
 * @returns {{ok:boolean, missing:string[], skipped:boolean, detail:string}}
 */
function checkDifferentialEvidence(draft, bundle) {
  const markdown = String(draft?.markdown || '');
  const formulas = (draft?.contextDelta?.formulas || []).map((f) => String(f?.expression || ''));
  const claim = stripEllipsisContexts([markdown, ...formulas].join('\n'));

  // Evidence text comes from original subtitle cues; screenshots are not text-readable by this guard.
  // ASR may misrecognize symbols (for example, "ER times R"), but it still records what was spoken.
  const evidenceText = (bundle?.subtitles || []).map((c) => String(c?.text || '')).join('\n');

  // Without subtitles, absence from the evidence means there is no text to compare, not that the symbol is unsupported.
  //
  // On real devices, screenshot-only segments (no subtitle track or subtitles rejected as unrelated) caused
  // every differential in a correctly copied board formula to be flagged as missing. The guard replaced dφ and dz
  // with ellipses, making the note unreadable. When screenshots exist, formulas may come from the image rather
  // than speech; without transcript text, skip this check and rely on prompt-level constraints.
  // This is an inability to verify, not evidence of a mismatch.
/**
   * Skip this check when readable screenshots are available and defer to prompt-level constraints.
   *
   * This avoids a false positive observed in the S6-D real-device run: the subtitles discussed orthogonality
   * and the Laplace equation but did not read out the displayed formula. The slide visibly contained
   * ∂²f/∂x² + ∂²g/∂y² + ∂²h/∂z² and three eigen-equations, including dx, dy, and dz.
   * The model copied the slide correctly, but a transcript-only comparison replaced all three differentials
   * with ellipses and claimed they were unsupported, even though they were visible in the screenshot.
   *
   * This is a scope limitation, not a threshold problem: subtitles are spoken evidence and formulas are visual evidence.
   * Comparing whether a symbol was spoken cannot establish whether it was written on the slide. With screenshots,
   * prompt constraints and human review are the appropriate safeguards against visual transcription errors.
   *
   * As with subtitle-free segments, inability to compare is not evidence of a mismatch.
   */
  const hasFrames = Array.isArray(bundle?.frames) && bundle.frames.length > 0;
  if (hasFrames) {
    return {
      ok: true,
      missing: [],
      skipped: true,
      detail: '本段有截图证据，公式可能来自画面而非语音，不做文字对照核对',
    };
  }

  if (!evidenceText.trim()) {
    return {
      ok: true,
      missing: [],
      skipped: true,
      detail: '本段没有字幕文本，无法对照核对微分元，交由提示词约束',
    };
  }

  const missing = [];
  for (const token of DIFFERENTIALS) {
    const inDraft = countOccurrences(claim, token);
    if (!inDraft) continue;
    if (!supportedByEvidence(token, evidenceText)) missing.push(token);
  }

  return {
    ok: missing.length === 0,
    missing,
    skipped: false,
    detail: missing.length
      ? `草稿断言了证据中从未出现的微分元：${missing.join('、')}。这类符号不能靠学科常识补全，应写作 \\cdots 并列入 uncertainClaims。`
      : '',
  };
}

/**
 * Add a traceable Markdown marker when this guard rewrites an unsupported differential.
 *
 * Without a marker, a user would see only `\cdots` and might assume the instructor's writing was unclear.
 * The actual reason is that the draft added a symbol absent from the available text evidence.
 *
 * The inline quote and the trailing `uncertainClaims` callout serve different purposes:
 * - The callout records uncertainty expressed by the model and asks the reader to review the source.
 * - The inline quote identifies a programmatic rewrite and stays beside the affected passage.
 * Keep the structured claim for programmatic inspection, but suppress its duplicate trailing callout.
 */
const GUARD_MARKER_OPEN = '<!-- vm-guard:';
const GUARD_MARKER_CLOSE = '-->';

/** Create a traceability marker that can be embedded in Markdown. */
function guardMarker(missing) {
  return `${GUARD_MARKER_OPEN}${missing.join(',')}${GUARD_MARKER_CLOSE}`;
}

/**
 * Convert one guard downgrade into the required `uncertainClaims` entry.
 *
 * `evidenceRefs` is intentionally empty. The guard makes a negative claim: the differential never appeared
 * in any comparable text evidence. No evidence ID can substantiate that absence; fabricating one would
 * incorrectly imply that the claim has a source that the reader can inspect.
 */
function claimFromMissing(missing) {
  const list = missing.join('、');
  return {
    id: `${INLINE_CLAIM_ID_PREFIX}guard-${missing.join('-')}`,
    claim: `板书中的 ${list} 在证据里找不到，正文已按保守写法（\\cdots）保留缺口`,
    evidenceRefs: [],
    reason: `草稿断言了证据中从未出现的微分元：${list}`,
    impact: '该处公式的完整形式未获证据支持，可能与老师实际板书不一致',
    verificationHint: `回看本段画面，核对是否真的存在 ${list}`,
  };
}

/**
 * Soften unsupported differentials by replacing only the flagged symbols and appending a traceable explanation.
 *
 * Preserve all unrelated prose and formulas; do not rewrite the entire passage.
 *
 * Record the rewrite in two places:
 * 1. An inline HTML comment identifies the replaced symbols in the Markdown source.
 * 2. A reader-facing note at the end of the affected passage explains what changed and what to verify.
 *
 * Replace symbols only inside math spans (`$...$` and `$$...$$`). A phrase such as `dz` in explanatory prose
 * must remain readable; a formula is an assertion, while prose may merely discuss the notation.
 */
function softenUnsupportedDifferentials(draft, { missing = [] } = {}) {
  if (!missing.length) return { draft, softened: false };
  const patterns = missing.map((token) => {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![A-Za-z\\\\])${escaped}(?![A-Za-z0-9])`, 'gi');
  });

  const softenRaw = (text) => {
    let out = String(text || '');
    for (const re of patterns) out = out.replace(re, '\\cdots');
    return out;
  };

  /** Replace symbols only inside mathematical spans; leave prose unchanged. */
  const soften = (text) => {
    const source = String(text || '');
    // Handle $$...$$ first so display math is not split by the inline-math rule; then process $...$.
    let out = source.replace(/\$\$[\s\S]*?\$\$/g, (m) => softenRaw(m));
    out = out.replace(/(?<!\$)\$(?!\$)[^\n$]*?\$(?!\$)/g, (m) => softenRaw(m));
    return out;
  };

  // Avoid the model's own uncertainty phrasing here (such as "unclear writing" or "needs review").
  // Keeping program-generated wording distinct lets readers tell model uncertainty from an automatic rewrite.
  const note = `草稿里的 ${missing.join('、')} 在本段证据中找不到，已改为 \\cdots 保留缺口，请对照画面核对。`;
  const marker = guardMarker(missing);

  const original = String(draft.markdown || '');
  let body = soften(original);
  if (body !== original) {
    // When at least one symbol was replaced, append a quote explaining the rewrite and keep
    // the marker immediately before it so scripts and reviewers can locate the changed passage.
    body = `${body.trimEnd()}\n\n${marker}\n> **公式已降级**：${note}`;
  }

  const next = {
    ...draft,
    markdown: body,
  };
  if (Array.isArray(draft.contextDelta?.formulas)) {
    next.contextDelta = {
      ...draft.contextDelta,
      formulas: draft.contextDelta.formulas.map((f) => ({ ...f, expression: softenRaw(f.expression) })),
    };
  }
  // Keep the structured record alongside the inline explanation, but do not render the same event twice.
  // The INLINE_CLAIM_ID_PREFIX tells note/markdown-assembler to omit this entry from the trailing
  // uncertainty callout because its explanation is already present beside the affected passage.
  next.uncertainClaims = Array.isArray(draft.uncertainClaims)
    ? draft.uncertainClaims.concat([claimFromMissing(missing)])
    : [claimFromMissing(missing)];
  return { draft: next, softened: true };
}

module.exports = {
  DIFFERENTIALS,
  GUARD_MARKER_OPEN,
  countOccurrences,
  stripEllipsisContexts,
  checkDifferentialEvidence,
  softenUnsupportedDifferentials,
  guardMarker,
  claimFromMissing,
};
