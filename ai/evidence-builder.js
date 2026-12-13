'use strict';

const { createHash } = require('node:crypto');

/**
 * Build evidence by interleaving subtitles and screenshots on a shared media timeline.
 *
 * The module selects representative frames and renders timestamped evidence for the model.
 *
 * Data flow: sampled frames and subtitle intervals -> selectFrames -> buildSequence
 * -> interleaved text and ordered images -> model request.
 *
 * Invariants:
 * - Subtitle cues are continuous intervals; frames are discrete moments. They need not pair one-to-one,
 *   but both must use the same media timeline.
 * - A key frame is returned only after it has been persisted successfully.
 * - Keep intermediate frames even when subtitles exist; board work often happens between subtitle cues.
 * - Use cumulative visual change to detect gradual writing, not only adjacent-frame differences.
 */

/** Select the first frame, significant changes, and the last frame; score middle frames independently of subtitle presence. */
const MAX_FRAMES = 5;

/**
 * Score visual change between adjacent frames.
 * Only sufficiently distinct frames should be selected to avoid near-duplicate imagery.
 */
function scoreFrame(prev, frame) {
  const changed = Array.isArray(frame?.feature) && Array.isArray(prev?.feature)
    ? frame.feature.reduce((sum, v, i) => sum + Math.abs(v - prev.feature[i]), 0) / (frame.feature.length || 1)
    : 0;
  return changed;
}

/** Features with different or empty lengths are incomparable; Infinity keeps both frames instead of merging them. */
function featureDistance(prev, frame) {
  if (!Array.isArray(prev?.feature) || !Array.isArray(frame?.feature)) return Infinity;
  if (!prev.feature.length || prev.feature.length !== frame.feature.length) return Infinity;
  return scoreFrame(prev, frame);
}

/**
 * @role Merge sampled frames that are visually near-identical so duplicate imagery does not consume model capacity.
 * @invariant Merge only frames with equal-length features and mean absolute difference <= threshold.
 *   Preserve every source timestamp and anchor the representative to the earliest occurrence.
 * @boundary This is not a perceptual hash: features are low-resolution average luminance values.
 *   Calibrate the threshold against real classroom footage; never merge frames without features.
 */
function dedupeSamplesByFeature(samples, { threshold = 1.5 } = {}) {
  const limit = Number.isFinite(threshold) ? Math.max(0, threshold) : 1.5;
  const groups = [];
  for (const sample of Array.isArray(samples) ? samples : []) {
    if (!sample) continue;
    const times = [
      ...(Array.isArray(sample.sourceTimes) ? sample.sourceTimes : []),
      sample.t,
    ].filter((time) => Number.isSafeInteger(time) && time >= 0);
    const sourceTimes = [...new Set(times)].sort((a, b) => a - b);

    const near = groups.find((group) => featureDistance(group, sample) <= limit);
    if (near) {
      near.sourceTimes = [...new Set([...near.sourceTimes, ...sourceTimes])].sort((a, b) => a - b);
      near.t = near.sourceTimes[0] ?? near.t;
      // Keep the last image in the group as the representative: captures taken during
      // a transition or while writing may be blurry or incomplete, while later captures
      // are more likely to show the stable state. Keep the earliest timestamp as the anchor.
      if (sample.dataUrl) near.dataUrl = sample.dataUrl;
      if (Array.isArray(sample.feature)) near.feature = sample.feature;
      continue;
    }
    groups.push({
      ...sample,
      t: sourceTimes[0] ?? sample.t,
      sourceTimes: sourceTimes.length ? sourceTimes : [sample.t],
    });
  }
  return groups.sort((a, b) => a.t - b.t);
}

/**
 * Hash the actual bytes represented by a data URL. AssetStore uses SHA-256 on
 * the saved bytes too, so this identity matches the persisted frame identity.
 * Invalid/non-base64 input is hashed as text rather than collapsed to empty bytes.
 */
function frameContentHash(dataUrl) {
  const value = String(dataUrl || '');
  const match = /^data:[^,]*;base64,([\s\S]*)$/i.exec(value);
  let bytes;
  if (match) {
    const payload = match[1].replace(/\s/g, '');
    const valid = payload.length > 0
      && /^[a-z0-9+/]*={0,2}$/i.test(payload)
      && payload.length % 4 !== 1;
    bytes = valid ? Buffer.from(payload, 'base64') : Buffer.from(value, 'utf8');
    if (!bytes.length) bytes = Buffer.from(value, 'utf8');
  } else {
    bytes = Buffer.from(value, 'utf8');
  }
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Group byte-identical frames before they are persisted or sent for analysis.
 * A single representative carries every original timestamp; it is not a
 * license to erase distinct capture moments from the evidence timeline.
 */
function dedupeSamplesByContent(samples) {
  const groups = new Map();
  for (const sample of samples) {
    const sha256 = frameContentHash(sample.dataUrl);
    const times = [
      ...(Array.isArray(sample.sourceTimes) ? sample.sourceTimes : []),
      sample.t,
    ].filter((time) => Number.isSafeInteger(time) && time >= 0);

    const existing = groups.get(sha256);
    if (existing) {
      existing.sourceTimes = [...new Set([...existing.sourceTimes, ...times])].sort((a, b) => a - b);
      existing.t = existing.sourceTimes[0];
      continue;
    }

    const sourceTimes = [...new Set(times)].sort((a, b) => a - b);
    groups.set(sha256, {
      ...sample,
      t: sourceTimes[0] ?? sample.t,
      sha256,
      sourceTimes: sourceTimes.length ? sourceTimes : [sample.t],
    });
  }
  return [...groups.values()].sort((a, b) => a.t - b.t);
}

function selectedFrame(frame, role) {
  return {
    t: frame.t,
    dataUrl: frame.dataUrl,
    sha256: frame.sha256,
    sourceTimes: frame.sourceTimes.slice(),
    role,
  };
}

/**
 * Select representative frames to include in the model request.
 *
 * @param {Array<{t:number,dataUrl?:string,feature?:number[]}>} samples All samples in the time window.
 * @param {object} [options]
 * @param {number} [options.maxFrames]
 * @param {number} [options.minChange] Minimum visual-change score for a middle frame.
 * @returns {Array<{t:number,dataUrl?:string,role:'start'|'change'|'end'}>}
 */
function selectFrames(samples, options = {}) {
  const maxFrames = Math.min(MAX_FRAMES, Math.max(2, options.maxFrames ?? MAX_FRAMES));
  const minChange = Number.isFinite(options.minChange) ? options.minChange : 1.5;
  const usable = dedupeSamplesByFeature(
    dedupeSamplesByContent((samples || []).filter((s) => s && Number.isFinite(s.t) && s.dataUrl)),
    { threshold: options.nearDuplicateThreshold },
  );
  if (!usable.length) return [];
  if (usable.length === 1) return [selectedFrame(usable[0], 'start')];

  const first = usable[0];
  const last = usable[usable.length - 1];
  const selected = [selectedFrame(first, 'start')];

  if (usable.length > 2 && maxFrames > 2) {
    // Compare each frame with the window's first frame to detect gradual but significant board changes.
    const scored = usable.slice(1, -1).map((frame, index) => ({
      frame,
      index,
      step: scoreFrame(usable[index], frame),
      cumulative: scoreFrame(first, frame),
    }));
    const picked = scored
      .filter((item) => item.step >= minChange || item.cumulative >= minChange * 2)
      .sort((a, b) => b.cumulative - a.cumulative)
      .slice(0, maxFrames - 2)
      .sort((a, b) => a.frame.t - b.frame.t);
    for (const item of picked) {
      selected.push(selectedFrame(item.frame, 'change'));
    }
  }

  if (last.t !== first.t) selected.push(selectedFrame(last, 'end'));
  return selected;
}

/** Format milliseconds as mm:ss.d for timestamps shown to the model. */
function stamp(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const tenth = Math.floor((total % 1000) / 100);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenth}`;
}

/**
 * Render evidence in timestamp order. Frames appear as placeholders here; the caller appends
 * the corresponding images in the same order so the model can associate each image with nearby text.
 *
 * ASR transcripts and subtitles share the same timeline but require distinct labels:
 * subtitles have per-cue start/end times, while a transcript covers a whole interval.
 * Labeling both as timestamped subtitles would imply sentence-level timing that the transcript does not provide.
 */
function buildSequence({ subtitles = [], frames = [], transcripts = [], range }) {
  const items = [
    ...subtitles.map((cue) => ({ kind: 'SUBTITLE', atMs: cue.startMs, endMs: cue.endMs, text: cue.text, id: cue.id })),
    ...transcripts.map((t) => ({ kind: 'TRANSCRIPT', atMs: t.startMs, endMs: t.endMs, text: t.text, id: t.id })),
    ...frames.map((frame) => ({
      kind: 'FRAME',
      atMs: frame.atMs,
      sourceTimes: Array.isArray(frame.sourceTimes) && frame.sourceTimes.length
        ? [...new Set(frame.sourceTimes.filter((time) => Number.isSafeInteger(time) && time >= 0))].sort((a, b) => a - b)
        : [frame.atMs],
      // Evidence IDs are anchored to representative timestamps, not asset hashes; repeated occurrences stay in sourceTimes.
      id: frame.evidenceId ?? frame.id ?? `evidence-frame-${frame.atMs}`,
      label: `截图 ${frame.evidenceId ?? frame.id ?? frame.atMs}`,
    })),
  ].sort((a, b) => a.atMs - b.atMs || (a.kind === 'FRAME' ? 1 : -1));

  const lines = [];
  if (range) lines.push(`片段区间：${stamp(range.startMs)} – ${stamp(range.endMs)}`);
  for (const item of items) {
    if (item.kind === 'SUBTITLE') {
      lines.push(`[${stamp(item.atMs)}] 字幕（${item.id}）：${item.text}`);
    } else if (item.kind === 'TRANSCRIPT') {
      lines.push(`语音转写（${item.id}，覆盖 ${stamp(item.atMs)} – ${stamp(item.endMs)}）：${item.text}`);
    } else {
      const repeatedAt = item.sourceTimes.filter((time) => time !== item.atMs);
      const repeatedNote = repeatedAt.length
        ? `；同一画面还在 ${repeatedAt.map(stamp).join('、')} 出现（图片仅提供一次）`
        : '';
      lines.push(`[${stamp(item.atMs)}] 画面（${item.id}）：见紧随其后的图片${repeatedNote}`);
    }
  }
  return lines.join('\n');
}

/** Return evidence IDs in the same order as FRAME entries in buildSequence so images can be appended correctly. */
function frameOrderInSequence({ subtitles = [], frames = [], transcripts = [] }) {
  const items = [
    ...subtitles.map((cue) => ({ kind: 'SUBTITLE', atMs: cue.startMs })),
    ...transcripts.map((t) => ({ kind: 'TRANSCRIPT', atMs: t.startMs })),
    ...frames.map((frame) => ({ kind: 'FRAME', atMs: frame.atMs, id: frame.evidenceId ?? frame.id ?? `evidence-frame-${frame.atMs}` })),
  ].sort((a, b) => a.atMs - b.atMs || (a.kind === 'FRAME' ? 1 : -1));
  return items.filter((i) => i.kind === 'FRAME').map((i) => i.id);
}

/**
 * Split a segment at an evidence boundary for truncation recovery; do not divide it by elapsed time alone.
 *
 * Always return left, right, leftRange, and rightRange. Both left and right must contain
 * subtitles, transcripts, and frames, even when one or more evidence types are empty.
 * Returning only ranges caused callers to throw when reading split.left.subtitles,
 * which stalled generation for classes without subtitles.
 */
function splitAtEvidenceBoundary({ subtitles = [], frames = [], transcripts = [], range }) {
  if (!range) return null;

  // With no text evidence (board-only or screenshot-only segment), split at the midpoint but preserve the full result shape.
  // Returning null here would make callers throw when accessing split.left.subtitles.
  // This previously stalled generation for classes without subtitles; keep the complete structure.
  if (!subtitles.length && !transcripts.length) {
    const mid = Math.floor((range.startMs + range.endMs) / 2);
    return {
      leftRange: { startMs: range.startMs, endMs: mid },
      rightRange: { startMs: mid, endMs: range.endMs },
      left: { subtitles: [], transcripts: [], frames: frames.filter((f) => f.atMs < mid) },
      right: { subtitles: [], transcripts: [], frames: frames.filter((f) => f.atMs >= mid) },
    };
  }

  // Prefer the largest subtitle gap, then the largest transcript gap, and use the midpoint only when neither exists.
  let best = null;
  for (let i = 0; i < subtitles.length - 1; i += 1) {
    const gap = subtitles[i + 1].startMs - subtitles[i].endMs;
    if (!best || gap > best.gap) best = { gap, atMs: subtitles[i].endMs };
  }
  if (!best) {
    for (let i = 0; i < transcripts.length - 1; i += 1) {
      const gap = transcripts[i + 1].startMs - transcripts[i].endMs;
      if (!best || gap > best.gap) best = { gap, atMs: transcripts[i].endMs };
    }
  }
  const cut = best?.atMs ?? Math.floor((range.startMs + range.endMs) / 2);

  const leftSubtitles = subtitles.filter((c) => c.endMs <= cut);
  const rightSubtitles = subtitles.filter((c) => c.startMs >= cut);
  const leftTranscripts = transcripts.filter((t) => t.endMs <= cut);
  const rightTranscripts = transcripts.filter((t) => t.startMs >= cut);
  const leftFrames = frames.filter((f) => f.atMs < cut);
  const rightFrames = frames.filter((f) => f.atMs >= cut);

  // A split is evidence-based only when both sides retain text evidence.
  // Splitting when only one side has text would divide that explanation and leave the other side with frames only.
  // That would degrade a usable explanation, so return null and let the caller route the segment for manual handling.
  const leftHasText = leftSubtitles.length > 0 || leftTranscripts.length > 0;
  const rightHasText = rightSubtitles.length > 0 || rightTranscripts.length > 0;
  if (!leftHasText || !rightHasText) return null;

  return {
    leftRange: { startMs: range.startMs, endMs: cut },
    rightRange: { startMs: cut, endMs: range.endMs },
    left: { subtitles: leftSubtitles, transcripts: leftTranscripts, frames: leftFrames },
    right: { subtitles: rightSubtitles, transcripts: rightTranscripts, frames: rightFrames },
  };
}

module.exports = {
  MAX_FRAMES,
  selectFrames,
  buildSequence,
  frameOrderInSequence,
  splitAtEvidenceBoundary,
  stamp,
  scoreFrame,
  featureDistance,
  dedupeSamplesByFeature,
};
