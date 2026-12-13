'use strict';

/**
 * Index committed course coverage to determine whether a media interval has already been recorded.
 *
 * This module contains pure decision logic. It performs no disk access, network requests, or Obsidian operations.
 * Given a new segment and previously committed coverage records, it classifies the segment as covered, partially
 * overlapping, or new.
 *
 * Data flow:
 * - After a job commits successfully, record its courseId, targetPath, and media range.
 * - When a new segment is ingested, findCovering() checks overlap and selects skip, merge, or create behavior.
 *
 * Invariants:
 * - Job idempotency and course coverage deduplication are different concerns:
 *   idempotency prevents replaying the same jobId from writing twice; coverage prevents distinct sessions from
 *   appending the same course interval more than once.
 * - Only committed records count as coverage. Failed, BLOCKED, or uncommitted jobs must not suppress new work,
 *   or the user could permanently lose that segment.
 * - Both media identity and target note must match. Different video parts or notes are never deduplicated.
 * - Adjacent but non-overlapping segments remain distinct.
 * - Preserve original integer-millisecond ranges. Matching tolerance is used only for decisions and is never stored.
 */

/**
 * Coverage thresholds.
 *
 * Measured evidence from `docs/p2-replay-measurement.md`:
 * - Overlap across replays of the same logical location: 95.75%–100%, mean 98.14%.
 * - Replay start-time deviation: P95 2299 ms, maximum 2382 ms.
 *
 * Use 0.90 rather than setting the threshold to the observed maximum. Most measured jitter came from playback
 * start phase and may increase under different devices or load. A 0.90 threshold remains below the observed
 * minimum (0.9575), leaves margin for variation, and stays well above the zero overlap of distinct adjacent segments.
 */
const DEFAULT_THRESHOLD = 0.9;

/** Treat two segments as continuous rather than duplicates when their gap is below this threshold. */
const ADJACENT_GAP_MS = 1000;

/**
 * Maximum number of uncovered milliseconds that may be ignored for a single segment.
 *
 * This is separate from the 0.90 overlap ratio because a normalized ratio hides absolute missing duration.
 * For a 30-second window, 0.90 overlap could classify three seconds of new content as already covered.
 * The measured maximum replay jitter was 2382 ms (P95 2299 ms), so a ratio alone cannot distinguish start jitter
 * from a genuinely new three-second explanation.
 *
 * The 2500 ms limit slightly exceeds the measured maximum to cover observed replay variation, but remains below
 * 3000 ms. A three-second backward seek that captures three new seconds therefore remains partial and is handled
 * through incremental writing rather than being discarded as covered.
 *
 * This threshold does not replace the overlap ratio: one measures similarity as a proportion, the other measures
 * the absolute amount of new content. Both must pass; otherwise prefer an extra generation over lost lesson content.
 */
const MAX_UNCOVERED_MS = 2500;

/**
 * Calculate overlap ratio between two intervals.
 *
 * Use `intersection / min(durationA, durationB)` instead of union. When a short segment is fully contained by
 * a longer one, it is covered by definition; a union-based ratio would underestimate that relationship.
 */
function overlapRatio(a, b) {
  if (!a || !b) return 0;
  const startA = Number(a.startMs);
  const endA = Number(a.endMs);
  const startB = Number(b.startMs);
  const endB = Number(b.endMs);
  if (![startA, endA, startB, endB].every(Number.isFinite)) return 0;
  const durA = endA - startA;
  const durB = endB - startB;
  if (durA <= 0 || durB <= 0) return 0;
  const inter = Math.max(0, Math.min(endA, endB) - Math.max(startA, startB));
  return inter / Math.min(durA, durB);
}

/** Check whether two intervals are adjacent segments from the same playback session. */
function isAdjacent(a, b) {
  if (!a || !b) return false;
  const gap1 = Math.abs(Number(b.startMs) - Number(a.endMs));
  const gap2 = Math.abs(Number(a.startMs) - Number(b.endMs));
  return gap1 <= ADJACENT_GAP_MS || gap2 <= ADJACENT_GAP_MS;
}

/** Build a stable coverage key from media identity and target note; both must match before deduplication. */
function coverageKey({ media, targetPath }) {
  const sourceKey = String(media?.sourceKey || '');
  const path = String(targetPath || '');
  if (!sourceKey) throw new Error('覆盖记录缺少 media.sourceKey');
  if (!path) throw new Error('覆盖记录缺少 targetPath');
  return `${sourceKey}::${path}`;
}

/**
 * Count milliseconds in a new segment that are not covered by any committed record.
 *
 * Calculate the union of committed intervals so contiguous or overlapping records do not create false gaps.
 * This complements overlapRatio: the ratio measures whether intervals look like the same segment, while this
 * function measures how much new content would otherwise be lost.
 */
function uncoveredRanges(range, records = []) {
  const start = Number(range?.startMs);
  const end = Number(range?.endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];

  const spans = records
    .map((r) => [Number(r?.startMs), Number(r?.endMs)])
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .map(([s, e]) => [Math.max(s, start), Math.min(e, end)])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  // Merge the union so duplicate, nested, or contiguous historical records do not create artificial gaps.
  const merged = [];
  for (const [from, to] of spans) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }

  const gaps = [];
  let cursor = start;
  for (const [from, to] of merged) {
    if (from > cursor) gaps.push({ startMs: cursor, endMs: from });
    cursor = Math.max(cursor, to);
  }
  if (cursor < end) gaps.push({ startMs: cursor, endMs: end });
  return gaps.filter((gap) => gap.endMs > gap.startMs);
}

/** Return the number of milliseconds in the new segment not covered by committed records. */
function uncoveredMs(range, records = []) {
  return uncoveredRanges(range, records)
    .reduce((sum, gap) => sum + gap.endMs - gap.startMs, 0);
}

/**
 * Determine whether a new segment is already covered.
 *
 * @param {object} args
 * @param {object} args.segment Segment descriptor containing { media, targetPath, range }.
 * @param {Array} args.records Committed coverage records: { key, startMs, endMs, jobId, committedAtMs }.
 * @param {number} [args.threshold] Minimum overlap ratio required for a covered decision.
 * @param {number} [args.maxUncoveredMs] Maximum uncovered duration accepted as covered.
 * @returns {{status:'new'|'covered'|'partial', best:object|null, ratio:number, reason:string, uncoveredMs:number}}
 */
function findCovering({ segment, records = [], threshold = DEFAULT_THRESHOLD, maxUncoveredMs = MAX_UNCOVERED_MS }) {
  const range = segment?.range;
  if (!range || !Number.isFinite(range.startMs) || !Number.isFinite(range.endMs)) {
    return { status: 'new', best: null, ratio: 0, reason: '片段缺少有效时间范围', uncoveredMs: 0, uncoveredRanges: [] };
  }
  let key;
  try {
    key = coverageKey(segment);
  } catch (e) {
    // Without stable identity, do not deduplicate. A repeated capture is safer than merging different courses.
    return { status: 'new', best: null, ratio: 0, reason: e.message, uncoveredMs: 0, uncoveredRanges: [] };
  }

  // Use every record for this key when computing the union of uncovered time.
  const sameKey = records.filter((rec) => rec && rec.key === key);
  const uncovered = uncoveredRanges(range, sameKey);
  const gap = uncovered.reduce((sum, span) => sum + span.endMs - span.startMs, 0);

  let best = null;
  let bestRatio = 0;
  for (const rec of sameKey) {
    const recRange = { startMs: Number(rec.startMs), endMs: Number(rec.endMs) };
    if (!Number.isFinite(recRange.startMs) || !Number.isFinite(recRange.endMs)) continue;
    const ratio = overlapRatio(range, recRange);
     // Treat adjacent intervals as continuous playback only when they do not actually overlap.
     // Overlapping records must still contribute to union coverage (for example, when two records jointly cover the query).
    if (ratio === 0 && isAdjacent(range, recRange)) continue;
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = rec;
    }
  }

  if (!best) {
    return { status: 'new', best: null, ratio: 0, reason: '没有同课程同笔记的已提交记录', uncoveredMs: gap, uncoveredRanges: uncovered };
  }
  // Both conditions must hold before this pass can be skipped:
  // 1. The intervals are proportionally similar (ratio >= threshold).
  // 2. There is no meaningful new content to write (gap <= maxUncoveredMs).
  // If only the ratio passes, content could still be lost; return partial and write incrementally.
  // Several committed records may jointly cover the query even when no individual record meets the ratio.
  // gap === 0 is stronger evidence: there is no new time interval, so do not report partial.
  if (gap === 0 || (bestRatio >= threshold && gap <= maxUncoveredMs)) {
    return {
      status: 'covered',
      best,
      ratio: bestRatio,
      reason: gap === 0
        ? `已提交记录的区间并集完整覆盖本段（${sameKey.length} 条记录）`
        : `与已提交片段重叠 ${(bestRatio * 100).toFixed(1)}%，未覆盖 ${gap}ms`,
      uncoveredMs: gap,
      uncoveredRanges: uncovered,
    };
  }
  if (bestRatio > 0 || gap > 0) {
    const why = bestRatio >= threshold
      ? `重叠 ${(bestRatio * 100).toFixed(1)}% 但仍有 ${gap}ms 未覆盖内容`
      : `部分重叠 ${(bestRatio * 100).toFixed(1)}%`;
    return { status: 'partial', best, ratio: bestRatio, reason: `${why}，保留新增内容`, uncoveredMs: gap, uncoveredRanges: uncovered };
  }
  return { status: 'new', best: null, ratio: 0, reason: '无重叠', uncoveredMs: 0, uncoveredRanges: uncovered };
}

/**
 * Still-active tasks are not committed coverage, but they must prevent a second
 * capture/generation for the same interval while the first task is in flight.
 * BLOCKED / FAILED / CANCELLED are deliberately excluded so they remain visible
 * and recoverable instead of being mistaken for successfully handled content.
 */
const IN_FLIGHT_JOB_STATUSES = Object.freeze([
  'captured',
  'persisted',
  'queued',
  'generating',
  'generated',
  'committing',
]);

function isInFlightJobStatus(status) {
  return IN_FLIGHT_JOB_STATUSES.includes(status);
}

/**
 * Find an overlapping task that is still being processed.
 *
 * The returned decision uses the same conservative overlap + uncovered-time
 * thresholds as committed coverage. A partial overlap remains partial and must
 * not discard new lesson content.
 */
function findInFlightCovering({
  segment,
  jobs = [],
  threshold = DEFAULT_THRESHOLD,
  maxUncoveredMs = MAX_UNCOVERED_MS,
}) {
  let key;
  try {
    key = coverageKey(segment);
  } catch (error) {
    return {
      status: 'new',
      best: null,
      ratio: 0,
      reason: error.message,
      uncoveredMs: 0,
    };
  }

  const sourceKey = String(segment?.media?.sourceKey || '');
  const targetPath = String(segment?.targetPath || '');
  if (!sourceKey || !targetPath) {
    return {
      status: 'new',
      best: null,
      ratio: 0,
      reason: '缺少媒体身份或目标笔记，不能匹配处理中任务',
      uncoveredMs: 0,
    };
  }

  const records = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => isInFlightJobStatus(job?.status)
      && job?.media?.sourceKey === sourceKey
      && job?.targetPath === targetPath)
    .map((job) => ({
      key,
      startMs: job?.range?.startMs,
      endMs: job?.range?.endMs,
      jobId: job?.jobId,
      status: job?.status,
      job,
    }));

  const decision = findCovering({ segment, records, threshold, maxUncoveredMs });
  return {
    ...decision,
    best: decision.best
      ? { ...decision.best, job: decision.best.job }
      : null,
  };
}

/**
 * Add a committed segment to the coverage index and return a new array.
 *
 * Call this only after the note commit succeeds. Failed, BLOCKED, or uncommitted jobs must never be recorded;
 * otherwise a segment could be classified as covered and permanently omitted from the user's notes.
 */
function appendCoverage(records = [], { media, targetPath, range, jobId, parentJobId = null, committedAtMs = 0 }) {
  const key = coverageKey({ media, targetPath });
  const startMs = Number(range?.startMs);
  const endMs = Number(range?.endMs);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error('覆盖记录的时间范围非法');
  }
  // Record a jobId only once for the same media and target-note key.
  // A jobId identifies a media interval but does not include the target path, so writing the same interval
  // to another note must create a separate entry under its own coverage key.
  if (records.some((record) => record.key === key && record.jobId === jobId)) {
    return records.slice();
  }
  return records.concat([{ key, startMs, endMs, jobId, ...(parentJobId ? { parentJobId } : {}), committedAtMs }]).sort((a, b) => a.startMs - b.startMs);
}

/** Return all intervals for a coverage key for display in the UI and diagnostics. */
function coveredRanges(records = [], { media, targetPath }) {
  let key;
  try { key = coverageKey({ media, targetPath }); } catch (e) { return []; }
  return records.filter((r) => r.key === key).map((r) => ({ startMs: r.startMs, endMs: r.endMs, jobId: r.jobId }));
}

module.exports = {
  DEFAULT_THRESHOLD,
  ADJACENT_GAP_MS,
  MAX_UNCOVERED_MS,
  overlapRatio,
  uncoveredMs,
  uncoveredRanges,
  isAdjacent,
  coverageKey,
  findCovering,
  IN_FLIGHT_JOB_STATUSES,
  isInFlightJobStatus,
  findInFlightCovering,
  appendCoverage,
  coveredRanges,
};
