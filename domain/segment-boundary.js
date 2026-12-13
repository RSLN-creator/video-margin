'use strict';

/**
 * @role Read-only inspection of actual segment boundaries: determine whether a split point falls inside a caption, in a gap between captions, or exactly at a caption edge.
 * @flow Job ranges + evidence captions → `boundaryEvidence` → report. Do not modify any segment.
 * @invariant Judge only boundaries with captions on both sides. Mark missing data on either side as `no-data`; do not guess.
 * @boundary Pure module; no dependency on Obsidian, the DOM, or the network. This is not a semantic segmentation implementation.
 */

function cueKey(cue) {
  if (cue?.id) return String(cue.id);
  return `${cue?.startMs}-${cue?.endMs}-${String(cue?.text || '')}`;
}

/** Deduplicate, discard invalid intervals, and sort by start time without changing caption text. */
function normalizeCues(cues) {
  const map = new Map();
  for (const cue of Array.isArray(cues) ? cues : []) {
    const startMs = Number(cue?.startMs);
    const endMs = Number(cue?.endMs);
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs < startMs) continue;
    const key = cueKey(cue);
    if (!map.has(key)) map.set(key, { ...cue, startMs, endMs });
  }
  return [...map.values()].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

function nearestBoundary(boundaryMs, values, toleranceMs) {
  const best = (Array.isArray(values) ? values : [])
    .filter((value) => Number.isSafeInteger(value))
    .map((value) => ({ atMs: value, deltaMs: Math.abs(value - boundaryMs) }))
    .sort((a, b) => a.deltaMs - b.deltaMs || a.atMs - b.atMs)[0];
  if (!best || best.deltaMs > toleranceMs) return { suggestedMs: null, deltaMs: best?.deltaMs ?? null };
  return { suggestedMs: best.atMs, deltaMs: best.deltaMs };
}

/**
 * @role Classify the evidence around a split point.
 * @input `cues` contains all known captions for the course/note; `boundaryMs` is the actual segment boundary.
 * @output `verdict`: `cut-cue` (inside a caption), `gap` (between captions), `cue-edge` (exactly at a caption edge), or
 *   `no-data` (one side of the boundary has no captions, so it cannot be classified).
 */
function boundaryEvidence({ cues = [], boundaryMs, toleranceMs = 3000 } = {}) {
  const list = normalizeCues(cues);
  const boundary = Number(boundaryMs);
  if (!Number.isSafeInteger(boundary) || boundary < 0) {
    throw new Error('boundaryMs 必须是非负安全整数');
  }
  const before = list.filter((cue) => cue.endMs <= boundary).sort((a, b) => b.endMs - a.endMs)[0] || null;
  const after = list.filter((cue) => cue.startMs >= boundary).sort((a, b) => a.startMs - b.startMs)[0] || null;
  const straddling = list.filter((cue) => cue.startMs < boundary && cue.endMs > boundary);
  const gapMs = before && after ? after.startMs - before.endMs : null;

  // When a split falls inside a caption, both `before` and `after` may be empty; the candidate boundary must include both endpoints of that caption.
  if (straddling.length) {
    const candidates = [
      before?.endMs,
      after?.startMs,
      ...straddling.flatMap((cue) => [cue.startMs, cue.endMs]),
    ];
    return {
      boundaryMs: boundary,
      verdict: 'cut-cue',
      gapMs,
      cutCueIds: straddling.slice(0, 3).map((cue) => cueKey(cue)),
      ...nearestBoundary(boundary, candidates, toleranceMs),
    };
  }
  if (!before || !after) {
    return { boundaryMs: boundary, verdict: 'no-data', gapMs, cutCueIds: [], suggestedMs: null, deltaMs: null };
  }
  if (before.endMs === boundary && after.startMs === boundary) {
    return { boundaryMs: boundary, verdict: 'cue-edge', gapMs, cutCueIds: [], suggestedMs: boundary, deltaMs: 0 };
  }
  return { boundaryMs: boundary, verdict: 'gap', gapMs, cutCueIds: [], suggestedMs: boundary, deltaMs: 0 };
}

function summarize(rows, extra = {}) {
  const count = (verdict) => rows.filter((row) => row.verdict === verdict).length;
  return {
    ...extra,
    boundaries: rows.length,
    cutCue: count('cut-cue'),
    cueEdge: count('cue-edge'),
    gap: count('gap'),
    noData: count('no-data'),
  };
}

/**
 * @role Align the actual range boundaries of committed jobs with the merged captions.
 * @invariant Process only committed jobs with the same `targetPath`. Overlapping jobs (where the next segment starts before the previous one ends)
 *   are not treated as real split points; count them as overlaps.
 */
function analyzeJobBoundaries({ jobs = [], targetPath = '', toleranceMs = 3000 } = {}) {
  const ordered = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job?.status === 'committed' && (!targetPath || job.targetPath === targetPath))
    .filter((job) => Number.isSafeInteger(job.range?.startMs) && Number.isSafeInteger(job.range?.endMs))
    .sort((a, b) => a.range.startMs - b.range.startMs || a.range.endMs - b.range.endMs);
  const cues = normalizeCues(ordered.flatMap((job) => job.evidence?.bundle?.subtitles || []));
  const rows = [];
  let overlaps = 0;
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const next = ordered[i];
    const boundaryMs = prev.range.endMs;
    // Any overlap is not a real capture boundary; accept only contiguous boundaries where `next.start >= prev.end`.
    if (next.range.startMs < boundaryMs) {
      overlaps += 1;
      continue;
    }
    rows.push({
      ...boundaryEvidence({ cues, boundaryMs, toleranceMs }),
      coverageGapMs: next.range.startMs - boundaryMs,
      fromRange: prev.range,
      toRange: next.range,
    });
  }
  return { rows, summary: summarize(rows, { jobs: ordered.length, cues: cues.length, overlaps }) };
}

/** Fixed-interval mode: analyze boundaries at `start + k * segmentMs` for comparison with actual job boundaries. */
function analyzeFixedBoundaries({ cues = [], startMs = 0, endMs, segmentMs = 45000, toleranceMs = 3000 } = {}) {
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || !Number.isSafeInteger(segmentMs) || segmentMs <= 0) {
    throw new Error('fixed boundary 需要合法的 startMs/endMs/segmentMs');
  }
  const list = normalizeCues(cues);
  const rows = [];
  for (let boundary = startMs + segmentMs; boundary < endMs; boundary += segmentMs) {
    rows.push(boundaryEvidence({ cues: list, boundaryMs: boundary, toleranceMs }));
  }
  return { rows, summary: summarize(rows, { jobs: null, cues: list.length, overlaps: 0 }) };
}

module.exports = {
  normalizeCues,
  boundaryEvidence,
  analyzeJobBoundaries,
  analyzeFixedBoundaries,
};
