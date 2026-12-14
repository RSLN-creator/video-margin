'use strict';

/**
 * Bridge the capture layer to the pipeline by converting FollowSession segments into
 * PipelineCoordinator.ingest inputs.
 *
 * This module performs pure data conversion. It does not access disk, make requests,
 * or depend on Obsidian. Adapters collect host data; this module aligns the two data
 * shapes so the conversion can be exhaustively tested offline.
 *
 * Data flow:
 *   FollowSession.enqueue -> { binding, from, to, page, audio }
 *     -> toSegment()
 *   { jobId, courseId, sessionId, segmentId, media, targetPath, range,
 *     samples, subtitles, audio }
 *     -> coordinator.ingest()
 *   queued job (evidence persisted and target bound)
 *
 * Invariants:
 * - Time values are integer milliseconds. Convert legacy floating-point seconds
 *   explicitly and round once through toMs(); range, samples, and subtitles share it.
 * - Preserve all evidence: first/middle/last frames, subtitle intervals, and audio
 *   must reach samples, subtitles, and audio. Audio is the least recoverable evidence.
 * - Never guess a destination. If binding.file.path is unavailable, return a null
 *   targetPath and let bindTarget resolve it; never fall back to a default directory.
 * - Derive segmentId deterministically from sourceKey and the time range so retries
 *   of the same segment receive the same ID.
 */

const { segmentIdFor, normalizeTranscripts } = require('../contracts');

/** Convert seconds to integer milliseconds; normalize negative and non-finite values to zero. */
function toMs(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 1000);
}

/** Convert the legacy video source identity into the 2.0 media fingerprint. */
function mediaFromBinding(binding, { durationMs = 0 } = {}) {
  const key = String(binding?.key || '');
  if (!key) throw new Error('binding.key 缺失，无法确定视频身份');
  // Legacy keys use forms such as `bilibili:BV1xx#p3` or `vault:course/video.mp4`.
  const provider = key.startsWith('vault:') ? 'vault' : (key.startsWith('bilibili:') ? 'bilibili' : 'web');
  let videoId = null;
  let pageId = null;
  if (provider === 'bilibili') {
    const m = /^bilibili:(BV[0-9A-Za-z]{10})(?:#(.+))?$/.exec(key);
    if (m) { videoId = m[1]; pageId = m[2] ?? null; }
  }
  const meta = binding?.meta && typeof binding.meta === 'object' ? binding.meta : {};
  const title = String(meta.title || '').trim();
  const courseTitle = String(meta.courseTitle || '').trim();
  return {
    provider,
    sourceKey: key,
    videoId,
    pageId,
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    ...(title ? { title } : {}),
    ...(courseTitle ? { courseTitle } : {}),
  };
}

/**
 * Convert candidate frames from the player page into timestamped samples.
 *
 * The legacy page exposes firstImage, middle, and lastImage in playback order.
 * Deduplicate them here; ingest later selects the final frame set.
 *
 * Convert units at this boundary: capture.js records video.currentTime in seconds,
 * while ingest consumes samples[].t and bundle.frames[].atMs as milliseconds and
 * writes those values into evidence timestamps. A missing factor of 1,000 can label
 * a frame from the 24-second mark as 00:00 while subtitles remain correctly timed.
 *
 * Drop frames outside [startMs, endMs]. An out-of-range frame means the capture
 * sample and job window disagree; omit it rather than persist evidence with a false time.
 */
function samplesFromPage(page, { startMs = null, endMs = null } = {}) {
  const frames = [page?.firstImage ?? page?.first, page?.middle, page?.lastImage ?? page?.last];
  const seen = new Set();
  const out = [];
  for (const frame of frames) {
    if (!frame?.dataUrl) continue;
    const raw = Number(frame.t);
    if (!Number.isFinite(raw) || raw < 0) continue;
    const t = toMs(raw);
    // Keep one sample per source and millisecond; duplicate screenshots are not new evidence.
    const key = `${t}:${frame.src || ''}`;
    if (seen.has(key)) continue;
    if (startMs !== null && endMs !== null) {
      // The sample falls outside the segment window; discard it rather than mislabel its timestamp.
      if (t < startMs || t > endMs) continue;
    }
    seen.add(key);
    out.push({ t, dataUrl: frame.dataUrl, feature: frame.feature });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Select subtitle cues from the course-level binding that overlap [from, to].
 * Cues fully outside the segment window are not evidence for this segment.
 */
function subtitlesInRange(cues, fromMs, toMsValue) {
  if (!Array.isArray(cues) || !cues.length) return [];
  const out = [];
  let i = 0;
  for (const cue of cues) {
    const start = Number(cue.start);
    const end = Number(cue.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const startMs = toMs(start);
    const endMs = toMs(end);
    if (endMs <= fromMs || startMs >= toMsValue) continue;
    i += 1;
    out.push({
      // Keep IDs stable across retries so commit idempotency remains valid.
      id: `sub-${String(i).padStart(3, '0')}-${startMs}`,
      // Use clipped times for this segment; the course archive keeps original cue times to avoid drift across segments.
      startMs: Math.max(startMs, fromMs),
      endMs: Math.min(endMs, toMsValue),
      sourceStartMs: startMs,
      sourceEndMs: endMs,
      text: String(cue.text ?? '').trim(),
    });
  }
  return out.filter((cue) => cue.text);
}

/**
 * Build a stable jobId from the video and time range. Reprocessing the same segment
 * is idempotent because enqueue returns the existing job when the ID is already present.
 */
function jobIdFor(sourceKey, startMs, endMs) {
  return `job:${segmentIdFor(sourceKey, startMs, endMs)}`;
}

/**
 * Normalize audio supplied by FollowSession. job.audio may be a Promise returned
 * by the asynchronous segmentAudio() call or an already-resolved object.
 *
 * Resolve the Promise before inspecting its shape. In real playback, treating the
 * Promise itself as an audio object made the bridge miss chunks and pcmBase64, which
 * silently discarded speech evidence. The regression was observed on a local video
 * without subtitles: two jobs committed, but neither contained audio.
 *
 * Target shape: { pcmBase64, sampleRate, startMs, endMs, seconds }.
 * Avoid the legacy float[][] chunk representation: JSON serialization can expand it
 * by more than 20x and it is unsuitable for the job store or IPC. Base64-encoded
 * Float32 bytes provide a compact representation of the same samples.
 *
 * Derive the audio range from the chunks' own playback start/end values. Do not
 * substitute the segment range: the ring buffer retains only its most recent 90 seconds,
 * so audio from the start of a long segment may no longer exist.
 */
async function audioFromJob(audio) {
  // Resolve the Promise first; a rejection means audio is unavailable, not that no audio was captured.
  let resolved = audio;
  if (resolved && typeof resolved.then === 'function') {
    try {
      resolved = await resolved;
    } catch (_) {
      return null;
    }
  }
  if (!resolved || typeof resolved !== 'object') return null;

  const sampleRate = Math.max(1, Math.round(Number(resolved.sampleRate) || 16000));

  // The current capture path already encodes PCM as base64 and includes its playback range.
  // Handle it first because this representation does not contain legacy chunks.
  if (typeof resolved.pcmBase64 === 'string' && resolved.pcmBase64) {
    const startMs = Math.max(0, Math.round(Number(resolved.startMs) || 0));
    const endMs = Math.max(startMs, Math.round(Number(resolved.endMs) || startMs));
    const seconds = Number(resolved.seconds) || 0;
    return { pcmBase64: resolved.pcmBase64, sampleRate, startMs, endMs, seconds };
  }

  const chunks = Array.isArray(resolved.chunks) ? resolved.chunks : [];
  if (!chunks.length) return null;
  const starts = chunks.map((c) => Number(c.start)).filter(Number.isFinite);
  const ends = chunks.map((c) => Number(c.end)).filter(Number.isFinite);
  if (!starts.length || !ends.length) return null;
  const startMs = Math.max(0, Math.round(Math.min(...starts) * 1000));
  const endMs = Math.max(startMs, Math.round(Math.max(...ends) * 1000));

  // Accept the legacy float[] chunk shape only when it can be converted; never claim audio was captured when conversion fails.
  const values = [];
  for (const chunk of chunks) {
    const list = chunk?.values;
    if (!list || !list.length) continue;
    for (let i = 0; i < list.length; i += 1) values.push(Number(list[i]) || 0);
  }
  if (!values.length) return null;
  const pcm = new Float32Array(values);
  const bytes = new Uint8Array(pcm.buffer);
  let binary = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
  }
  return {
    pcmBase64: Buffer.from(binary, 'binary').toString('base64'),
    sampleRate,
    startMs,
    endMs,
    seconds: pcm.length / sampleRate,
  };
}

/**
 * Convert a FollowSession segment into PipelineCoordinator.ingest input.
 *
 * This function is asynchronous only because job.audio may be a Promise; all other
 * conversions remain synchronous.
 *
 * @param {object} job       FollowSession segment: { binding, from, to, page, audio }
 * @param {object} [options]
 * @param {number} [options.durationMs] Total video duration in milliseconds, used by the media fingerprint
 * @param {number} [options.nowMs]      Job creation timestamp
 * @param {Array}  [options.transcripts] Existing transcripts, either pasted manually or returned by a prior transcription
 * @returns {Promise<object>} Input ready for coordinator.ingest
 */
async function toSegment(job, { durationMs = 0, nowMs = Date.now(), transcripts = [] } = {}) {
  const binding = job?.binding;
  if (!binding) throw new Error('片段缺少 binding，无法确定课程与目标笔记');
  const sourceKey = String(binding.key || '');
  if (!sourceKey) throw new Error('片段缺少 binding.key');

  const startMs = toMs(job.from);
  const endMs = toMs(job.to);
  if (endMs <= startMs) throw new Error(`片段区间非法：${startMs} → ${endMs}`);

  const media = mediaFromBinding(binding, { durationMs });
  // Category, uploader, and description inform note organization. Keep null on lookup
  // failure; a metadata request failure must not discard the segment's other evidence.
  // Image time links need the original video URL (BV `p` parameter, cheese episode link).
  // Earlier only the identity key was stored, so the embedder knew atMs but could not build a clickable link.
  if (binding.meta?.video) media.url = String(binding.meta.video);
  // Category/uploader/description decide knowledge versus record organization.
  // Missing values stay null; a metadata failure must not discard the segment's other evidence.
  if (binding.videoMeta) {
    media.videoMeta = await Promise.resolve(binding.videoMeta).catch(() => null);
  }
  const segmentId = segmentIdFor(sourceKey, startMs, endMs);
  const subtitles = subtitlesInRange(binding.cues, startMs, endMs);
  const samples = samplesFromPage(job.page, { startMs, endMs });

  return {
    jobId: jobIdFor(sourceKey, startMs, endMs),
    courseId: media.provider === 'bilibili' && media.videoId
      ? `bilibili:${media.videoId}`
      : sourceKey,
    sessionId: String(binding.sessionId || `session:${sourceKey}`),
    segmentId,
    media,
    // Leave this null when unavailable; bindTarget resolves the destination without guessing a default folder.
    targetPath: binding.file?.path ?? null,
    range: { startMs, endMs },
    samples,
    subtitles,
    // Forward available audio evidence. PipelineCoordinator handles persistence and transcription.
    // Do not use legacy asrDropped bookkeeping; the audio path is now integrated.
    audio: await audioFromJob(job.audio),
    transcripts: normalizeTranscripts(transcripts),
    nowMs,
  };
}

module.exports = {
  toSegment,
  toMs,
  mediaFromBinding,
  samplesFromPage,
  subtitlesInRange,
  jobIdFor,
  audioFromJob,
};
