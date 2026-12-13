'use strict';

/**
 * @role Writing-density measurement: measure only; do not judge quality or block commits.
 * @flow job + draft → {durationMs, evidenceChars, draftChars, charsPerMinute, evidenceRatio}
 * @invariant `evidenceChars` counts only captions/ASR text for this segment. Exclude context, headings, and image captions from evidence.
 *   When `evidenceChars=0`, `ratio` is `null`; never return `Infinity` or `NaN`.
 * @boundary Pure module; no dependency on Obsidian, the DOM, or the network. Thresholds must be determined from a future real-world distribution.
 */

function charCount(value) {
  return typeof value === 'string' ? value.length : 0;
}

function evidenceTextStats(job) {
  const bundle = job?.evidence?.bundle ?? {};
  const subtitles = Array.isArray(bundle.subtitles) ? bundle.subtitles : [];
  const transcripts = Array.isArray(bundle.transcripts) ? bundle.transcripts : [];
  const subtitleChars = subtitles.reduce((sum, cue) => sum + charCount(cue?.text), 0);
  const transcriptChars = transcripts.reduce((sum, item) => sum + charCount(item?.text), 0);
  return { subtitleChars, transcriptChars, evidenceChars: subtitleChars + transcriptChars };
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * @role Compute the density snapshot for one commit.
 * @input Pass the model's raw draft (`job.draft`), not the body after image insertion; images and image captions are not writing density.
 * @output All ratios are `null` when their denominator is zero; `durationMs` is at least zero.
 */
function metricsForCommit({ job, draft } = {}) {
  const range = job?.range ?? {};
  const startMs = Number(range.startMs);
  const endMs = Number(range.endMs);
  const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
    ? endMs - startMs
    : 0;
  const body = String(draft?.markdown ?? job?.draft?.markdown ?? '');
  const draftChars = charCount(body);
  const textStats = evidenceTextStats(job);
  return {
    schemaVersion: 1,
    measuredAtMs: Date.now(),
    durationMs,
    draftChars,
    subtitleChars: textStats.subtitleChars,
    transcriptChars: textStats.transcriptChars,
    evidenceChars: textStats.evidenceChars,
    charsPerMinute: durationMs > 0 ? round(draftChars / (durationMs / 60000), 1) : null,
    evidenceRatio: textStats.evidenceChars > 0 ? round(draftChars / textStats.evidenceChars, 2) : null,
    sectionAction: draft?.section?.action ?? null,
    contextStrategy: job?.contextStrategy ?? null,
    promptVersion: job?.promptVersion ?? null,
  };
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

/**
 * @role Descriptive statistics for reporting tools; include only records with a draft.
 * @output Calculate median/p90 separately for `draftChars`, `charsPerMinute`, and `evidenceRatio`; return `null` for an empty set.
 */
function summarizeMetrics(metrics = []) {
  const rows = (Array.isArray(metrics) ? metrics : []).filter((item) => item && item.draftChars > 0);
  const pick = (key) => rows
    .map((item) => item[key])
    .filter((value) => typeof value === 'number' && Number.isFinite(value))
    .sort((a, b) => a - b);
  const stat = (key) => {
    const values = pick(key);
    return { median: quantile(values, 0.5), p90: quantile(values, 0.9), max: values.length ? values[values.length - 1] : null };
  };
  return {
    count: rows.length,
    draftChars: stat('draftChars'),
    charsPerMinute: stat('charsPerMinute'),
    evidenceRatio: stat('evidenceRatio'),
    withEvidence: rows.filter((item) => item.evidenceChars > 0).length,
  };
}

module.exports = {
  charCount,
  evidenceTextStats,
  metricsForCommit,
  summarizeMetrics,
};
