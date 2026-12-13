'use strict';

/**
 * Media timeline: represent playback samples, subtitle intervals, and screenshot timestamps on one integer-millisecond axis.
 *
 * This module detects seeks, merges valid watched intervals, and calculates coverage.
 *
 * Data flow: playback sample (mediaMs, playing, seeking) -> markWatched() -> interval union
 * -> coverage. Seeking does not create watched time; playback speed is measured in media time, not wall-clock time.
 *
 * Invariants:
 * - Use integer milliseconds only; do not accept floating-point seconds or read Date.now().
 * - Coverage is the union of watched intervals, not the distance between the first and last timestamps; seeking must not inflate coverage.
 * - This module has no dependency on Obsidian, the DOM, or networking.
 */

const { requireMediaMs } = require('../contracts');

/** Merge [a, b] into a sorted list of non-overlapping intervals and return a new list. */
function mergeRange(ranges, startMs, endMs) {
  requireMediaMs(startMs, 'startMs');
  requireMediaMs(endMs, 'endMs');
  if (endMs <= startMs) return ranges.slice();
  const all = [...ranges, { startMs, endMs }].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out = [];
  for (const range of all) {
    const tail = out[out.length - 1];
    if (tail && range.startMs <= tail.endMs) {
      tail.endMs = Math.max(tail.endMs, range.endMs);
    } else {
      out.push({ startMs: range.startMs, endMs: range.endMs });
    }
  }
  return out;
}

/** Return the total length of the interval union. */
function totalMs(ranges) {
  return ranges.reduce((sum, r) => sum + Math.max(0, r.endMs - r.startMs), 0);
}

/**
 * Calculate coverage percentage.
 * Return 0 when durationMs is zero (metadata is not available yet); never return Infinity or NaN.
 */
function coveragePercent(ranges, durationMs) {
  if (!Number.isInteger(durationMs) || durationMs <= 0) return 0;
  const covered = totalMs(ranges);
  return Math.min(100, Math.round((covered / durationMs) * 10000) / 100);
}

/**
 * Playback-sampling state machine with three distinct sample types:
 * - Normal progression: mark the interval from the previous sample to the current sample as watched.
 * - Seek (the seeking flag or an unexpected time jump): break the interval and do not count the skipped content.
 * - Pause: do not advance the timeline or add watched time.
 *
 * Preserve the existing tolerance rule: treat media-time advancement beyond elapsed × rate + tolerance as a seek.
 */
class MediaTimeline {
  constructor({ durationMs = 0, toleranceMs = 1250, settleMs = 2000 } = {}) {
    this.durationMs = Number.isInteger(durationMs) && durationMs > 0 ? durationMs : 0;
    this.toleranceMs = toleranceMs;
    this.settleMs = settleMs;
    this.watched = [];
    this.lastSample = null;
    this.fingerprint = null;
    this.naturallyEnded = false;
    this.startedWallClockMs = null;
    this.seekPending = false;
    this.continuousAfterSeekMs = 0;
    this.onFingerprintChange = null;
  }

  /**
   * When the media source changes (new part or video), clear watched intervals;
   * otherwise coverage from two different courses would be combined.
   */
  setFingerprint(sourceKey) {
    if (this.fingerprint === sourceKey) return false;
    this.fingerprint = sourceKey;
    this.watched = [];
    this.lastSample = null;
    this.naturallyEnded = false;
    this.startedWallClockMs = null;
    this.seekPending = false;
    this.continuousAfterSeekMs = 0;
    if (typeof this.onFingerprintChange === 'function') this.onFingerprintChange(sourceKey);
    return true;
  }

  /**
   * Push one playback sample.
   * @param {{tMs:number, playing:boolean, seeking?:boolean, ended?:boolean, rate?:number, wallClockMs?:number}} sample
   * @returns {{seeked:boolean, watched:boolean, ended:boolean}}
   */
  push(sample) {
    requireMediaMs(sample?.tMs, 'tMs');
    const tMs = Math.min(this.durationMs || sample.tMs, sample.tMs);
    const prev = this.lastSample;
    const rate = Number.isFinite(sample.rate) && sample.rate > 0 ? sample.rate : 1;
    const elapsedMs = prev && Number.isFinite(sample.wallClockMs) && Number.isFinite(prev.wallClockMs)
      ? sample.wallClockMs - prev.wallClockMs
      : null;

    let seeked = false;
    if (sample.seeking) {
      seeked = true;
    } else if (prev) {
      const forward = tMs - prev.tMs;
      const budget = elapsedMs === null ? null : elapsedMs * rate + this.toleranceMs;
      if (forward < -1 || (budget !== null && forward > budget)) seeked = true;
    }

    if (seeked) {
      this.seekPending = true;
      this.continuousAfterSeekMs = 0;
      this.lastSample = { tMs, wallClockMs: sample.wallClockMs };
      return { seeked: true, watched: false, ended: false };
    }

    let watched = false;
    const deltaMs = prev ? Math.max(0, tMs - prev.tMs) : 0;
    if (sample.playing && this.startedWallClockMs == null && Number.isFinite(sample.wallClockMs)) {
      this.startedWallClockMs = sample.wallClockMs;
    }
    // HTMLMediaElement reports ended=true and playing=false at natural playback completion.
    // The interval between the last normal playback sample and the ended frame is still watched time and must be included.
    // However, an ended frame while seekPending must not turn a seeked-over interval into watched time.
    const endedAfterContinuousPlayback = sample.ended && !this.seekPending;
    if (prev && (sample.playing || endedAfterContinuousPlayback) && !prev.seeking && deltaMs > 0) {
      this.watched = mergeRange(this.watched, prev.tMs, tMs);
      watched = true;
    }
    // After a seek, require enough continuous playback before treating the media position as stable;
    // otherwise seeking to the end could be misclassified as natural completion.
    if (this.seekPending) {
      this.continuousAfterSeekMs = (this.continuousAfterSeekMs || 0) + (watched ? deltaMs : 0);
      if (this.continuousAfterSeekMs >= this.settleMs) this.seekPending = false;
    }
    this.lastSample = { tMs, wallClockMs: sample.wallClockMs, seeking: Boolean(sample.seeking) };

    // Only continuous playback to the end counts as natural completion; an ended event immediately after seeking does not.
    if (sample.ended && !seeked && !this.seekPending) this.naturallyEnded = true;
    return { seeked: false, watched, ended: Boolean(sample.ended) };
  }

  /** Current watched-coverage percentage. */
  coverage() {
    return coveragePercent(this.watched, this.durationMs || this.lastSample?.tMs || 0);
  }

  snapshot() {
    return {
      durationMs: this.durationMs,
      watched: this.watched.map((r) => ({ startMs: r.startMs, endMs: r.endMs })),
      naturallyEnded: this.naturallyEnded,
      fingerprint: this.fingerprint,
      startedWallClockMs: this.startedWallClockMs,
    };
  }

  restore(state) {
    if (!state || typeof state !== 'object') return;
    if (Number.isInteger(state.durationMs) && state.durationMs >= 0) this.durationMs = state.durationMs;
    this.watched = Array.isArray(state.watched)
      ? state.watched
        .filter((r) => Number.isInteger(r?.startMs) && Number.isInteger(r?.endMs) && r.endMs >= r.startMs)
        .map((r) => ({ startMs: r.startMs, endMs: r.endMs }))
        .sort((a, b) => a.startMs - b.startMs)
      : [];
    this.naturallyEnded = Boolean(state.naturallyEnded);
    this.fingerprint = typeof state.fingerprint === 'string' ? state.fingerprint : null;
    this.startedWallClockMs = Number.isFinite(state.startedWallClockMs) ? state.startedWallClockMs : null;
    this.lastSample = null;
  }
}

module.exports = { MediaTimeline, mergeRange, totalMs, coveragePercent };
