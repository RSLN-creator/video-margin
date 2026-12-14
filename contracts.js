'use strict';

/**
 * Core contracts for Video Margin 2.0.
 *
 * This module defines state enums, stable identity helpers, and validators for the core data objects.
 *
 * Data flow: any module that creates or receives a Course / Session / Segment / EvidenceBundle /
 * Job / NoteDraft must validate them here first. Domain and infrastructure layers must import enums from this module
 * rather than duplicating string literals.
 *
 * Invariants:
 *   - Media time always uses integer milliseconds in mediaMs; wall-clock time uses wallClockMs. Never mix them.
 *   - This module does not depend on Obsidian, the DOM, or the network.
 *   - Validators check structure only and never infer missing values. A missing field is an error; do not silently supply defaults.
 */

const SCHEMA_VERSION = 2;

/*
 * Type identifier for the plugin's own player view.
 *
 * Keep this in the contracts layer rather than player.js: adapters that identify media views do not depend on Obsidian,
 * while player.js requires('obsidian') at module load time. Keeping the identifier there would force
 * adapters to require it and crash in plain Node.js (this failed once in both the app and Node during the split).
 * Both player.js and adapters now import the identifier from this single definition.
 */
const PLAYER_VIEW_TYPE = 'video-margin-player';

/**
 * Persisted job state machine.
 *
 * Keep these states distinct; they must not be collapsed into a generic failure state:
 *   - FAILED    Unrecoverable; a person must decide whether to discard the job.
 *   - BLOCKED   Requires user action before continuing (truncated output, missing evidence, expired authorization, or note conflicts).
 *               The automatic scheduler must **never** retry BLOCKED jobs; persistent truncation could otherwise consume unlimited model credits.
 *   - CANCELLED means the user explicitly cancelled the job. Plugin unload is an interruption, not cancellation, and remains recoverable.
 *
 * RETRY_WAIT is represented by queued + nextAttemptAtMs rather than a separate state; both mean
 * waiting for the next automatic attempt, with the latter adding a time gate.
 */
const JOB_STATUS = Object.freeze({
  CAPTURED: 'captured',
  PERSISTED: 'persisted',
  QUEUED: 'queued',
  GENERATING: 'generating',
  GENERATED: 'generated',
  COMMITTING: 'committing',
  COMMITTED: 'committed',
  FAILED: 'failed',
  BLOCKED: 'blocked',
  CANCELLED: 'cancelled',
});

/**
 * States that require a target note path. This is the **single authoritative definition** of when targetPath is required.
 *
 * The boundary is between persisted and queued:
 *   - captured / persisted may omit a path (evidence has been captured but not yet bound to a note; this is valid staging).
 *   - queued and later states always require a path; entering the queue means the job will eventually write a file,
 *     and a pathless job can only write to the wrong file or an empty path.
 *   - blocked / failed / cancelled do not require a path because they are parked states and will not write notes automatically.
 *
 * Requiredness is therefore a state rule, not an input rule. Adapters must never guess a default path.
 */
const TARGET_REQUIRED_STATUSES = Object.freeze([
  'queued',
  'generating',
  'generated',
  'committing',
  'committed',
]);

/**
 * Reason for a blocked job. BLOCKED must include a reason so users know whether to change settings or recapture evidence.
 */
const BLOCK_REASON = Object.freeze({
  TRUNCATED: 'truncated',
  EVIDENCE_MISSING: 'evidence-missing',
  NOTE_CONFLICT: 'note-conflict',
  AUTH: 'auth',
  TARGET_MISSING: 'target-missing',
  DRAFT_INVALID: 'draft-invalid',
  /** Automatic retry limit exhausted: the network may be unavailable long-term; a person must check connectivity or configuration before retrying. */
  RETRY_EXHAUSTED: 'retry-exhausted',
  /** The separate course subtitle/ASR archive could not be persisted. */
  TRANSCRIPT_ARCHIVE: 'transcript-archive',
  /** One note reached the configured model cost cap, so generation stopped. */
  COST_CAP: 'cost-cap',
});

/** Allowed state transitions. Reject every transition not listed; do not allow approximate matches. */
const JOB_TRANSITIONS = Object.freeze({
  captured: ['persisted', 'blocked', 'failed', 'cancelled'],
  persisted: ['queued', 'blocked', 'failed', 'cancelled'],
  queued: ['generating', 'blocked', 'failed', 'cancelled'],
  // An interruption during generation (unload or crash) returns the job to queued for regeneration; model calls may repeat, but commits are idempotent.
  generating: ['generated', 'queued', 'blocked', 'failed', 'cancelled'],
  // generated may return to queued only when the draft is missing or corrupt; if a valid draft exists, submit it directly.
  generated: ['committing', 'queued', 'blocked', 'failed', 'cancelled'],
  committing: ['committed', 'queued', 'blocked', 'failed', 'cancelled'],
  committed: [],
  failed: ['queued', 'cancelled'],
  blocked: ['queued', 'failed', 'cancelled'],
  cancelled: [],
});

/** Terminal states: no automatic progress is allowed; only an explicit user action may leave them. */
const JOB_TERMINAL = Object.freeze(['committed', 'cancelled']);

/**
 * Failure classification. The same exception can require different handling under different HTTP statuses,
 * so this module separates error kinds from retry actions. ai/retry-policy.js decides the action.
 */
const ERROR_KIND = Object.freeze({
  AUTH: 'auth',
  BALANCE: 'balance',
  BAD_REQUEST: 'bad-request',
  TIMEOUT: 'timeout',
  RATE_LIMIT: 'rate-limit',
  SERVER: 'server',
  NETWORK: 'network',
  TRUNCATED: 'truncated',
  EMPTY: 'empty',
  CANCELLED: 'cancelled',
});

/** Section action: continue appends to an existing section; only start may create a new heading. */
const SECTION_ACTION = Object.freeze({
  START: 'start',
  CONTINUE: 'continue',
});

/** Learning state is separate from viewing state; finishing a video does not mean the material has been learned. */
const WATCH_STATUS = Object.freeze({
  UNKNOWN: 'unknown',
  PARTIAL: 'partial',
  MAIN_CONTENT: 'main-content',
  COMPLETE: 'complete',
});

const NOTE_STATUS = Object.freeze({
  PENDING: 'pending',
  COMPLETE: 'complete',
  FAILED: 'failed',
});

const LEARNING_STATUS = Object.freeze({
  NOT_REVIEWED: 'not-reviewed',
  IN_PROGRESS: 'in-progress',
  REVIEWED: 'reviewed',
});

const PROVIDER = Object.freeze({
  BILIBILI: 'bilibili',
  VAULT: 'vault',
  WEB: 'web',
});

/* ------------------------------------------------------------------ */
/* Basic assertions                                                            */
/* ------------------------------------------------------------------ */

class ContractError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ContractError';
    this.field = field;
  }
}

const fail = (field, message) => { throw new ContractError(message, field); };

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || !value.trim()) fail(field, `${field} 必须是非空字符串`);
  return value;
}

/** Media time must be finite, non-negative integer milliseconds. Floating-point seconds violate the contract. */
function requireMediaMs(value, field) {
  if (!Number.isInteger(value) || value < 0) fail(field, `${field} 必须是非负整数毫秒`);
  return value;
}

function requireRange(range, field = 'range') {
  if (!range || typeof range !== 'object') fail(field, `${field} 缺失`);
  requireMediaMs(range.startMs, `${field}.startMs`);
  requireMediaMs(range.endMs, `${field}.endMs`);
  if (range.endMs < range.startMs) fail(`${field}.endMs`, `${field}.endMs 不得早于 startMs`);
  return range;
}

/** Incremental time ranges must be sorted, non-overlapping, and have positive duration. */
function validateMediaRanges(ranges, field = 'ranges') {
  if (!Array.isArray(ranges) || ranges.length === 0) fail(field, `${field} 必须是非空数组`);
  let previousEnd = -1;
  for (const [index, range] of ranges.entries()) {
    requireRange(range, `${field}[${index}]`);
    if (range.endMs <= range.startMs) fail(`${field}[${index}]`, '增量时间片必须具有正时长');
    if (range.startMs < previousEnd) fail(`${field}[${index}]`, '增量时间片必须按时间排序且不得重叠');
    previousEnd = range.endMs;
  }
  return ranges;
}

function validateRangesWithin(container, ranges, field = 'ranges') {
  requireRange(container, `${field}.container`);
  validateMediaRanges(ranges, field);
  for (const [index, range] of ranges.entries()) {
    if (range.startMs < container.startMs || range.endMs > container.endMs) {
      fail(`${field}[${index}]`, '增量时间片必须位于原始片段范围内');
    }
  }
  return ranges;
}

function validateAudioSegments(segments, field = 'audioSegments') {
  if (!Array.isArray(segments)) fail(field, `${field} 必须是数组`);
  const ranges = segments.map((segment) => segment?.range);
  if (ranges.length > 0) validateMediaRanges(ranges, `${field}.ranges`);
  for (const [index, segment] of segments.entries()) {
    if (!segment || typeof segment !== 'object') fail(`${field}[${index}]`, '音频片段必须是对象');
    requireNonEmptyString(segment.audioPath, `${field}[${index}].audioPath`);
    requireRange(segment.range, `${field}[${index}].range`);
    if (segment.range.endMs <= segment.range.startMs) {
      fail(`${field}[${index}].range`, '音频片段必须具有正时长');
    }
  }
  return segments;
}

/* ------------------------------------------------------------------ */
/* Media fingerprint                                                            */
/* ------------------------------------------------------------------ */

/**
 * Media-source fingerprint. Bilibili parts and subtitle ownership depend on this identity; switching parts must change the fingerprint.
 * sourceKey is a restart-stable identity string, such as `bilibili:BV1xx#p3` or `vault:<path>`.
 */
function createMediaFingerprint({ provider, sourceKey, videoId = null, pageId = null, durationMs }) {
  requireNonEmptyString(provider, 'provider');
  requireNonEmptyString(sourceKey, 'sourceKey');
  requireMediaMs(durationMs, 'durationMs');
  return Object.freeze({ provider, sourceKey, videoId, pageId, durationMs });
}

function validateMediaFingerprint(media) {
  if (!media || typeof media !== 'object') fail('media', 'media 缺失');
  const allowed = Object.values(PROVIDER);
  if (!allowed.includes(media.provider)) fail('media.provider', `media.provider 必须是 ${allowed.join(' / ')}`);
  requireNonEmptyString(media.sourceKey, 'media.sourceKey');
  requireMediaMs(media.durationMs, 'media.durationMs');
  if (media.videoId !== null && media.videoId !== undefined) requireNonEmptyString(media.videoId, 'media.videoId');
  if (media.pageId !== null && media.pageId !== undefined) requireNonEmptyString(media.pageId, 'media.pageId');
  return media;
}

/* ------------------------------------------------------------------ */
/* Course / Session / Segment                                          */
/* ------------------------------------------------------------------ */

/**
 * A course. Its identity is determined by the media fingerprint and does not change when the note is renamed.
 * A course may have multiple sessions (for example, watch halfway today, continue tomorrow, or review again).
 */
function createCourse({ courseId, media, notePath = null, title = '' }) {
  requireNonEmptyString(courseId, 'courseId');
  validateMediaFingerprint(media);
  return Object.freeze({ schemaVersion: SCHEMA_VERSION, courseId, media, notePath, title });
}

function validateCourse(course) {
  if (!course || typeof course !== 'object') fail('course', 'course 缺失');
  if (course.schemaVersion !== SCHEMA_VERSION) fail('course.schemaVersion', `course.schemaVersion 必须是 ${SCHEMA_VERSION}`);
  requireNonEmptyString(course.courseId, 'courseId');
  validateMediaFingerprint(course.media);
  if (course.notePath !== null) requireNonEmptyString(course.notePath, 'course.notePath');
  return course;
}

/** One actual follow session. Without sessionId, repeated viewing cannot be distinguished from continuous progress. */
function createSession({ sessionId, courseId, startedAtMs, finishedAtMs = null }) {
  requireNonEmptyString(sessionId, 'sessionId');
  requireNonEmptyString(courseId, 'courseId');
  requireMediaMs(startedAtMs, 'startedAtMs');
  if (finishedAtMs !== null) requireMediaMs(finishedAtMs, 'finishedAtMs');
  return Object.freeze({ schemaVersion: SCHEMA_VERSION, sessionId, courseId, startedAtMs, finishedAtMs });
}

function validateSession(session) {
  if (!session || typeof session !== 'object') fail('session', 'session 缺失');
  if (session.schemaVersion !== SCHEMA_VERSION) fail('session.schemaVersion', `session.schemaVersion 必须是 ${SCHEMA_VERSION}`);
  requireNonEmptyString(session.sessionId, 'sessionId');
  requireNonEmptyString(session.courseId, 'courseId');
  requireMediaMs(session.startedAtMs, 'startedAtMs');
  if (session.finishedAtMs !== null) requireMediaMs(session.finishedAtMs, 'session.finishedAtMs');
  return session;
}

/**
 * Segment identity. Derive segmentId deterministically from the media fingerprint and time range,
 * so retries of the same segment receive the same ID and note commits remain idempotent.
 */
function segmentIdFor(sourceKey, startMs, endMs) {
  requireNonEmptyString(sourceKey, 'sourceKey');
  requireMediaMs(startMs, 'startMs');
  requireMediaMs(endMs, 'endMs');
  return `seg:${sourceKey}:${startMs}-${endMs}`;
}

function createSegment({ sourceKey, sessionId, startMs, endMs, ordinal = 0 }) {
  const segmentId = segmentIdFor(sourceKey, startMs, endMs);
  requireNonEmptyString(sessionId, 'sessionId');
  if (!Number.isInteger(ordinal) || ordinal < 0) fail('ordinal', 'ordinal 必须是非负整数');
  return Object.freeze({ schemaVersion: SCHEMA_VERSION, segmentId, sessionId, sourceKey, startMs, endMs, ordinal });
}

function validateSegment(segment) {
  if (!segment || typeof segment !== 'object') fail('segment', 'segment 缺失');
  if (segment.schemaVersion !== SCHEMA_VERSION) fail('segment.schemaVersion', `segment.schemaVersion 必须是 ${SCHEMA_VERSION}`);
  requireNonEmptyString(segment.segmentId, 'segmentId');
  requireNonEmptyString(segment.sessionId, 'sessionId');
  requireNonEmptyString(segment.sourceKey, 'sourceKey');
  if (segment.segmentId !== segmentIdFor(segment.sourceKey, segment.startMs, segment.endMs)) {
    fail('segmentId', 'segmentId 必须与 sourceKey 和时间范围一致');
  }
  return segment;
}

/* ------------------------------------------------------------------ */
/* EvidenceBundle                                                      */
/* ------------------------------------------------------------------ */

/**
 * Evidence bundle: subtitles (continuous intervals), speech transcripts (continuous intervals), and screenshots (discrete timestamps)
 * share one media timeline. They do not need one-to-one correspondence; a 45-second segment may contain many subtitle cues but only three screenshots.
 *
 * Keep the two screenshot identities separate:
 *   evidenceId is determined by timestamp (the same image at 02:00 and 02:30 represents two distinct evidence events).
 *   assetId is determined by content hash (the same image reuses one file).
 * Persist only paths and hashes, never Base64. An image must be persisted successfully before Markdown may reference it.
 *
 * Why transcripts use intervals instead of word-level timestamps:
 *   DeepSeek ASR returns a complete text segment without word-level timestamps. Any `words: [{t, w}]`
 *   would be fabricated. Record only the playback interval covered by the transcript,
 *   and require startMs/endMs to match the audio's actual coverage.
 */
function createEvidenceBundle({
  segmentId, range, subtitles = [], frames = [], transcripts = [],
  audioPath = null, audioSegments = [], incrementalRanges = null, sourceFingerprint,
}) {
  requireNonEmptyString(segmentId, 'segmentId');
  requireRange(range);
  requireNonEmptyString(sourceFingerprint, 'sourceFingerprint');
  const subs = subtitles.map((cue, i) => {
    requireNonEmptyString(cue.id, `subtitles[${i}].id`);
    requireMediaMs(cue.startMs, `subtitles[${i}].startMs`);
    requireMediaMs(cue.endMs, `subtitles[${i}].endMs`);
    if (cue.sourceStartMs !== undefined || cue.sourceEndMs !== undefined) {
      requireMediaMs(cue.sourceStartMs, `subtitles[${i}].sourceStartMs`);
      requireMediaMs(cue.sourceEndMs, `subtitles[${i}].sourceEndMs`);
      if (cue.sourceEndMs <= cue.sourceStartMs) {
        fail(`subtitles[${i}].sourceEndMs`, '原始字幕结束时间必须晚于开始时间');
      }
    }
    requireNonEmptyString(cue.text, `subtitles[${i}].text`);
    if (cue.endMs < cue.startMs) fail(`subtitles[${i}].endMs`, '字幕结束时间不得早于开始时间');
    return { id: cue.id, startMs: cue.startMs, endMs: cue.endMs, text: cue.text };
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const pics = frames.map((f, i) => {
    requireMediaMs(f.atMs, `frames[${i}].atMs`);
    requireNonEmptyString(f.path, `frames[${i}].path`);
    requireNonEmptyString(f.sha256, `frames[${i}].sha256`);
    // When omitted, derive the evidence ID from the timestamp for callers that provide only time.
    const evidenceId = f.evidenceId ?? `evidence-frame-${f.atMs}`;
    const assetId = f.assetId ?? `sha256-${f.sha256.slice(0, 16)}`;
    requireNonEmptyString(evidenceId, `frames[${i}].evidenceId`);
    requireNonEmptyString(assetId, `frames[${i}].assetId`);
    const rawSourceTimes = f.sourceTimes === undefined ? [f.atMs] : f.sourceTimes;
    if (!Array.isArray(rawSourceTimes) || !rawSourceTimes.length) {
      fail(`frames[${i}].sourceTimes`, 'sourceTimes 必须是非空毫秒数组');
    }
    const sourceTimes = [...new Set(rawSourceTimes)].sort((a, b) => a - b);
    for (const [j, atMs] of sourceTimes.entries()) requireMediaMs(atMs, `frames[${i}].sourceTimes[${j}]`);
    if (sourceTimes.length !== rawSourceTimes.length) {
      fail(`frames[${i}].sourceTimes`, 'sourceTimes 不得包含重复时间');
    }
    if (!sourceTimes.includes(f.atMs)) {
      fail(`frames[${i}].sourceTimes`, 'sourceTimes 必须包含代表帧 atMs');
    }
    return { evidenceId, assetId, atMs: f.atMs, sourceTimes, path: f.path, sha256: f.sha256 };
  }).sort((a, b) => a.atMs - b.atMs);
  const speech = normalizeTranscripts(transcripts);
  if (incrementalRanges !== null) validateRangesWithin(range, incrementalRanges, 'incrementalRanges');
  validateAudioSegments(audioSegments, 'audioSegments');
  if (audioSegments.length) {
    validateRangesWithin(range, audioSegments.map((segment) => segment.range), 'audioSegments.ranges');
  }
  return Object.freeze({
    segmentId,
    range,
    subtitles: subs,
    frames: pics,
    transcripts: speech,
    audioPath,
    ...(audioSegments.length ? { audioSegments: audioSegments.slice() } : {}),
    ...(incrementalRanges !== null ? { incrementalRanges: incrementalRanges.slice() } : {}),
    sourceFingerprint,
  });
}

/**
 * Speech-transcript evidence. These fields are required:
 *   id        Stable ID including the interval (retries of the same segment must produce the same ID for idempotent commits).
 *   startMs / endMs   Playback interval covered by the transcript, derived from actual audio samples rather than the segment range.
 *   text      Transcript text.
 *   source    'asr' | 'manual'. Manually pasted transcripts are supported but must identify their source.
 */
function normalizeTranscripts(transcripts) {
  if (!Array.isArray(transcripts)) {
    if (transcripts === undefined || transcripts === null) return [];
    fail('transcripts', 'transcripts 必须是数组');
  }
  return transcripts.map((t, i) => {
    requireNonEmptyString(t?.text, `transcripts[${i}].text`);
    requireMediaMs(t.startMs, `transcripts[${i}].startMs`);
    requireMediaMs(t.endMs, `transcripts[${i}].endMs`);
    if (t.endMs < t.startMs) fail(`transcripts[${i}].endMs`, '转写结束时间不得早于开始时间');
    const source = t.source === 'manual' ? 'manual' : 'asr';
    const id = t.id ?? `asr-${t.startMs}-${t.endMs}`;
    requireNonEmptyString(id, `transcripts[${i}].id`);
    return { id, startMs: t.startMs, endMs: t.endMs, text: String(t.text), source };
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

/** Set of all evidence IDs, used to validate evidenceRefs returned by the model. */
function evidenceIds(bundle) {
  const ids = new Set();
  for (const cue of bundle.subtitles) ids.add(cue.id);
  for (const frame of bundle.frames) ids.add(frame.evidenceId);
  for (const t of bundle.transcripts ?? []) ids.add(t.id);
  return ids;
}

function validateEvidenceBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') fail('bundle', 'evidence bundle 缺失');
  requireNonEmptyString(bundle.segmentId, 'segmentId');
  requireRange(bundle.range);
  requireNonEmptyString(bundle.sourceFingerprint, 'sourceFingerprint');
  if (!Array.isArray(bundle.subtitles)) fail('subtitles', 'subtitles 必须是数组');
  if (!Array.isArray(bundle.frames)) fail('frames', 'frames 必须是数组');
  for (const [i, cue] of bundle.subtitles.entries()) {
    requireNonEmptyString(cue.id, `subtitles[${i}].id`);
    requireMediaMs(cue.startMs, `subtitles[${i}].startMs`);
    requireMediaMs(cue.endMs, `subtitles[${i}].endMs`);
    requireNonEmptyString(cue.text, `subtitles[${i}].text`);
  }
  for (const [i, frame] of bundle.frames.entries()) {
    requireNonEmptyString(frame.evidenceId ?? frame.id, `frames[${i}].evidenceId`);
    requireMediaMs(frame.atMs, `frames[${i}].atMs`);
    requireNonEmptyString(frame.path, `frames[${i}].path`);
    requireNonEmptyString(frame.sha256, `frames[${i}].sha256`);
    if (frame.assetId !== undefined) requireNonEmptyString(frame.assetId, `frames[${i}].assetId`);
    if (frame.sourceTimes !== undefined) {
      if (!Array.isArray(frame.sourceTimes) || !frame.sourceTimes.length) {
        fail(`frames[${i}].sourceTimes`, 'sourceTimes 必须是非空毫秒数组');
      }
      let previous = -1;
      let includesRepresentative = false;
      for (const [j, atMs] of frame.sourceTimes.entries()) {
        requireMediaMs(atMs, `frames[${i}].sourceTimes[${j}]`);
        if (atMs <= previous) fail(`frames[${i}].sourceTimes`, 'sourceTimes 必须严格递增且不重复');
        previous = atMs;
        if (atMs === frame.atMs) includesRepresentative = true;
      }
      if (!includesRepresentative) fail(`frames[${i}].sourceTimes`, 'sourceTimes 必须包含代表帧 atMs');
    }
  }
  // transcripts was added in 2.0. Legacy ledgers do not contain it, so treat it as "no transcript" when reading,
  // rather than marking the evidence as corrupt and making already captured lesson content unusable.
  if (bundle.transcripts !== undefined && bundle.transcripts !== null) {
    if (!Array.isArray(bundle.transcripts)) fail('transcripts', 'transcripts 必须是数组');
    for (const [i, t] of bundle.transcripts.entries()) {
      requireNonEmptyString(t.id, `transcripts[${i}].id`);
      requireMediaMs(t.startMs, `transcripts[${i}].startMs`);
      requireMediaMs(t.endMs, `transcripts[${i}].endMs`);
      requireNonEmptyString(t.text, `transcripts[${i}].text`);
    }
  }
  // If audioPath exists, a transcript must be present or the job must explicitly state that transcription is pending. Audio is evidence itself,
  // but "audio without text" must be represented accurately in the UI and prompt; it is not a source of transcript text.
  if (bundle.audioPath !== undefined && bundle.audioPath !== null) {
    requireNonEmptyString(bundle.audioPath, 'audioPath');
  }
  if (bundle.audioSegments !== undefined) {
    validateAudioSegments(bundle.audioSegments, 'audioSegments');
    if (bundle.audioSegments.length) {
      validateRangesWithin(bundle.range, bundle.audioSegments.map((segment) => segment.range), 'audioSegments.ranges');
    }
  }
  if (bundle.incrementalRanges !== undefined) {
    validateRangesWithin(bundle.range, bundle.incrementalRanges, 'incrementalRanges');
  }
  return bundle;
}

/* ------------------------------------------------------------------ */
/* Job                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Persisted job. Only serializable data and references to local resources are allowed:
 * DOM nodes, Promises, player instances, and functions are forbidden.
 */
function createJob({ jobId, courseId, sessionId, segmentId, media, range, evidence, status = JOB_STATUS.CAPTURED, nowMs = 0, targetPath = null }) {
  requireNonEmptyString(jobId, 'jobId');
  requireNonEmptyString(courseId, 'courseId');
  requireNonEmptyString(sessionId, 'sessionId');
  requireNonEmptyString(segmentId, 'segmentId');
  validateMediaFingerprint(media);
  requireRange(range);
  if (!evidence || typeof evidence !== 'object') fail('evidence', 'evidence 缺失');
  if (!Object.values(JOB_STATUS).includes(status)) fail('status', 'status 非法');
  requireMediaMs(nowMs, 'nowMs');
  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    jobId,
    courseId,
    sessionId,
    segmentId,
    media,
    range,
    evidence,
    targetPath,
    status,
    attempts: 0,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    lastError: null,
    promptVersion: null,
    model: null,
  });
}

function validateJob(job) {
  if (!job || typeof job !== 'object') fail('job', 'job 缺失');
  if (job.schemaVersion !== SCHEMA_VERSION) fail('job.schemaVersion', `job.schemaVersion 必须是 ${SCHEMA_VERSION}`);
  requireNonEmptyString(job.jobId, 'jobId');
  requireNonEmptyString(job.courseId, 'courseId');
  requireNonEmptyString(job.sessionId, 'sessionId');
  requireNonEmptyString(job.segmentId, 'segmentId');
  validateMediaFingerprint(job.media);
  requireRange(job.range);
  if (job.coverageRanges !== undefined) {
    validateMediaRanges(job.coverageRanges, 'job.coverageRanges');
    validateRangesWithin(job.range, job.coverageRanges, 'job.coverageRanges');
  }
  if (!Object.values(JOB_STATUS).includes(job.status)) fail('job.status', `job.status 非法：${job.status}`);
  if (!Number.isInteger(job.attempts) || job.attempts < 0) fail('job.attempts', 'job.attempts 必须是非负整数');
  requireMediaMs(job.createdAtMs, 'createdAtMs');
  requireMediaMs(job.updatedAtMs, 'updatedAtMs');
  if (job.lastError !== null && typeof job.lastError !== 'object') fail('job.lastError', 'job.lastError 必须是对象或 null');

  // ---- Optional fields: legacy ledgers may omit these; the processing flow decides whether manual intervention is required ----
  if (job.targetPath !== undefined && job.targetPath !== null) {
    requireNonEmptyString(job.targetPath, 'targetPath');
  }
  // targetPath requiredness is determined by **state**, not input shape. A job without a path after queued
  // can only write to the wrong file or an empty path. captured/persisted may be staged; the flow must bind a path before enqueueing.
  if (TARGET_REQUIRED_STATUSES.includes(job.status)) {
    requireNonEmptyString(job.targetPath, 'targetPath');
  }
  if (job.noteBaseDigest !== undefined && job.noteBaseDigest !== null) {
    requireNonEmptyString(job.noteBaseDigest, 'noteBaseDigest');
  }
  // Digest of the expected note body recorded before commit. Recovery uses it to verify the outcome:
  // if the on-disk body matches, the previous write succeeded and must not be repeated.
  if (job.expectedNoteDigest !== undefined && job.expectedNoteDigest !== null) {
    requireNonEmptyString(job.expectedNoteDigest, 'expectedNoteDigest');
  }
  if (job.nextAttemptAtMs !== undefined && job.nextAttemptAtMs !== null) {
    requireMediaMs(job.nextAttemptAtMs, 'nextAttemptAtMs');
  }
  if (job.coverageRecordedAtMs !== undefined && job.coverageRecordedAtMs !== null) {
    requireMediaMs(job.coverageRecordedAtMs, 'coverageRecordedAtMs');
  }
  if (job.semanticTimelineRecordedAtMs !== undefined && job.semanticTimelineRecordedAtMs !== null) {
    requireMediaMs(job.semanticTimelineRecordedAtMs, 'semanticTimelineRecordedAtMs');
  }
  if (job.semanticTimelineRejectedCount !== undefined && job.semanticTimelineRejectedCount !== null
    && (!Number.isSafeInteger(job.semanticTimelineRejectedCount) || job.semanticTimelineRejectedCount < 0)) {
    fail('semanticTimelineRejectedCount', 'semanticTimelineRejectedCount 必须是非负安全整数');
  }
  if (job.contextSectionPath !== undefined) {
    if (!Array.isArray(job.contextSectionPath)
      || job.contextSectionPath.length > 8
      || job.contextSectionPath.some((part) => typeof part !== 'string' || !part.trim())) {
      fail('contextSectionPath', 'contextSectionPath 必须是最多 8 项的非空字符串数组');
    }
  }
  if (job.writingMetrics !== undefined && job.writingMetrics !== null) {
    const metrics = job.writingMetrics;
    if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) {
      fail('writingMetrics', 'writingMetrics 必须是对象');
    }
    requireMediaMs(metrics.measuredAtMs, 'writingMetrics.measuredAtMs');
    for (const key of ['durationMs', 'draftChars', 'subtitleChars', 'transcriptChars', 'evidenceChars']) {
      if (!Number.isSafeInteger(metrics[key]) || metrics[key] < 0) {
        fail(`writingMetrics.${key}`, `writingMetrics.${key} 必须是非负安全整数`);
      }
    }
    for (const key of ['charsPerMinute', 'evidenceRatio']) {
      if (metrics[key] !== null && (!Number.isFinite(metrics[key]) || metrics[key] < 0)) {
        fail(`writingMetrics.${key}`, `writingMetrics.${key} 必须是非负有限数字或 null`);
      }
    }
  }
  if (job.blockReason !== undefined && job.blockReason !== null) {
    const allowed = Object.values(BLOCK_REASON);
    if (!allowed.includes(job.blockReason)) fail('job.blockReason', `job.blockReason 必须是 ${allowed.join(' / ')}`);
  }
  // BLOCKED must explain why; otherwise users only see that the job is stuck and cannot decide what to do.
  if (job.status === JOB_STATUS.BLOCKED && !job.blockReason) {
    fail('blockReason', 'blocked 状态必须带 blockReason');
  }
  return job;
}

/** Validate whether a transition from -> to is allowed. Return a reason on rejection so the caller can decide whether to abandon the job. */
function canTransition(from, to) {
  const allowed = JOB_TRANSITIONS[from];
  if (!allowed) return { ok: false, reason: `未知的起始状态：${from}` };
  if (!allowed.includes(to)) return { ok: false, reason: `不允许 ${from} → ${to}` };
  return { ok: true };
}

function assertTransition(from, to) {
  const result = canTransition(from, to);
  if (!result.ok) fail('status', result.reason);
  return to;
}

/* ------------------------------------------------------------------ */
/* NoteDraft (model response)                                                */
/* ------------------------------------------------------------------ */

/**
 * Reserve this ID prefix for claims whose explanation is already written in the corresponding place in the note body.
 * The renderer skips these entries to avoid duplicating the same explanation.
 *
 * The only current producer is the formula guard (ai/formula-guard), which places an explanation of a rewritten formula
 * immediately after the body, making it easier to identify which formula changed than collecting it in a general claims section.
 * Keep this convention in contracts rather than either implementation because both sides
 * (ai/formula-guard writes it and note/markdown-assembler reads it) must agree on the exact prefix.
 */
const INLINE_CLAIM_ID_PREFIX = 'uc-inline-';

/**
 * One structured claim requiring verification.
 *
 * Why use an object instead of a plain sentence: a sentence is readable by people, but code cannot use it to decide
 * whether to render it, which evidence it references, or what information is missing. The previous version only checked that the field was an array,
 * so entries could neither enter the note body nor be rendered elsewhere; persisting them was equivalent to discarding them.
 *
 * Field requirements:
 *   - claim is required: an entry that cannot identify what is uncertain has no verification value.
 *   - evidenceRefs is a required array but **may be empty**: the formula guard may determine that a claim never appears in the available evidence,
 *     which is negative evidence. No evidence ID can support it, and inventing one would falsely imply traceability.
 *     An empty array explicitly declares that no evidence can be cited; this differs from omitting the field, so the field itself remains required.
 *   - reason / impact / verificationHint are optional, but if provided they must be non-empty strings;
 *     an empty string would only pretend to explain the uncertainty.
 *   - Ignore unknown fields, matching validateNoteDraft's handling of other draft fields (neither reject nor copy them),
 *     so adding future fields does not require a breaking migration.
 */
function validateUncertainClaim(item, field = 'uncertainClaims[0]', { allowedEvidenceIds = null } = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    fail(field, `${field} 必须是对象（旧版纯字符串写法已不再接受）`);
  }
  requireNonEmptyString(item.claim, `${field}.claim`);
  if (!Array.isArray(item.evidenceRefs)) {
    fail(`${field}.evidenceRefs`, `${field}.evidenceRefs 必须是数组；没有可引用证据时写空数组`);
  }
  if (allowedEvidenceIds) {
    for (const ref of item.evidenceRefs) {
      if (!allowedEvidenceIds.has(ref)) fail(`${field}.evidenceRefs`, `引用了不存在的证据：${ref}`);
    }
  }
  for (const key of ['id', 'reason', 'impact', 'verificationHint']) {
    if (item[key] !== undefined && item[key] !== null) requireNonEmptyString(item[key], `${field}.${key}`);
  }
  return item;
}

/**
 * Structured draft returned by the model. The body remains natural Markdown,
 * but section ownership, evidence references, and context deltas must be structured for local validation.
 */
function validateNoteDraft(draft, { allowedEvidenceIds = null } = {}) {
  if (!draft || typeof draft !== 'object') fail('draft', 'draft 缺失');
  const section = draft.section;
  if (!section || typeof section !== 'object') fail('section', 'section 缺失');
  const actions = Object.values(SECTION_ACTION);
  if (!actions.includes(section.action)) fail('section.action', `section.action 必须是 ${actions.join(' / ')}`);
  requireNonEmptyString(section.sectionId, 'section.sectionId');
  if (section.action === SECTION_ACTION.START) requireNonEmptyString(section.title, 'section.title');
  requireNonEmptyString(draft.markdown, 'markdown');
  if (!Array.isArray(draft.evidenceRefs) || draft.evidenceRefs.length === 0) {
    fail('evidenceRefs', 'evidenceRefs 必须是非空数组——无证据的正文不允许落笔');
  }
  if (allowedEvidenceIds) {
    for (const ref of draft.evidenceRefs) {
      if (!allowedEvidenceIds.has(ref)) fail('evidenceRefs', `引用了不存在的证据：${ref}`);
    }
  }
  if (draft.visualRequests !== undefined) {
    if (!Array.isArray(draft.visualRequests)) fail('visualRequests', 'visualRequests 必须是数组');
    if (draft.visualRequests.length > 3) {
      fail('visualRequests', '每段最多只能请求三张图；同一对象的重复需求请合并');
    }
    draft.visualRequests.forEach((request, i) => {
      const field = 'visualRequests[' + i + ']';
      if (!request || typeof request !== 'object' || Array.isArray(request)) {
        fail(field, field + ' 必须是对象');
      }
      if (request.kind !== undefined && request.kind !== null
        && !Object.values(VISUAL_SOURCE).includes(request.kind)) {
        fail(field + '.kind', field + '.kind 必须是 video_crop 或 external');
      }
      for (const key of ['relatedTopic', 'purpose', 'alt', 'searchQuery']) {
        if (request[key] !== undefined && request[key] !== null) {
          requireNonEmptyString(request[key], field + '.' + key);
        }
      }
      if (request.problemId !== undefined && request.problemId !== null) {
        requireNonEmptyString(request.problemId, field + '.problemId');
        if (String(request.problemId).length > 64) {
          fail(field + '.problemId', field + '.problemId 最长 64 字符');
        }
      }
      if (request.sourceInterval !== undefined && request.sourceInterval !== null) {
        const interval = request.sourceInterval;
        if (!interval || typeof interval !== 'object' || Array.isArray(interval)) {
          fail(field + '.sourceInterval', field + '.sourceInterval 必须是 {startMs,endMs} 对象');
        }
        if (!Number.isInteger(interval.startMs) || interval.startMs < 0) {
          fail(field + '.sourceInterval.startMs', 'startMs 必须是非负整数毫秒');
        }
        if (!Number.isInteger(interval.endMs) || interval.endMs < interval.startMs) {
          fail(field + '.sourceInterval.endMs', 'endMs 必须是不早于 startMs 的整数毫秒');
        }
      }
      if (request.sourceEvidenceRefs !== undefined) {
        if (!Array.isArray(request.sourceEvidenceRefs)) {
          fail(field + '.sourceEvidenceRefs', field + '.sourceEvidenceRefs 必须是数组');
        }
        if (allowedEvidenceIds) {
          for (const ref of request.sourceEvidenceRefs) {
            if (!allowedEvidenceIds.has(ref)) {
              fail(field + '.sourceEvidenceRefs', '引用了不存在的证据：' + ref);
            }
          }
        }
      }
    });
  }
  if (draft.uncertainClaims !== undefined) {
    if (!Array.isArray(draft.uncertainClaims)) {
      fail('uncertainClaims', 'uncertainClaims 必须是数组');
    }
    draft.uncertainClaims.forEach((item, i) => {
      validateUncertainClaim(item, `uncertainClaims[${i}]`, { allowedEvidenceIds });
    });
  }
  if (draft.contextDelta !== undefined) {
    const d = draft.contextDelta;
    if (!d || typeof d !== 'object') fail('contextDelta', 'contextDelta 必须是对象');
    for (const key of ['concepts', 'formulas', 'examples']) {
      if (d[key] !== undefined && !Array.isArray(d[key])) fail(`contextDelta.${key}`, `contextDelta.${key} 必须是数组`);
    }
  }
  return draft;
}

/* ------------------------------------------------------------------ */
/* Visual assets (Q2 video crops / Q3 external images)                                */
/* ------------------------------------------------------------------ */

/**
 * Learning-value category. Used for candidate ranking and UI display; it **does not participate in safety decisions**:
 * whether an image may be embedded in a note is decided by completeness and provenance checks, not by category.
 */
const VISUAL_KIND = Object.freeze({
  QUESTION: 'question',
  CIRCUIT: 'circuit',
  EQUATION: 'equation',
  DIAGRAM: 'diagram',
  CHART: 'chart',
  TABLE: 'table',
  TEXT: 'text',
  OTHER: 'other',
});

/**
 * Visual-asset source. The two source types require different evidence and must not be combined into one kind:
 *   - video_crop: must trace back to the original frame, timestamp, normalized region, and crop-algorithm version;
 *   - external: must trace back to the source page, image URL, and license information.
 * Combining them could allow images without adequate provenance to pass validation.
 */
const VISUAL_SOURCE = Object.freeze({
  VIDEO_CROP: 'video_crop',
  EXTERNAL: 'external',
});

/** Tolerance for normalized coordinates. Floating-point boundaries such as 0.9999 + 0.0001 must not be rejected. */
const REGION_EPSILON = 1e-6;

/**
 * Create a normalized visual region.
 *
 * Coordinates are relative to the **original video frame** (frameWidth × frameHeight), not the scaled display size;
 * otherwise resizing the player would change the physical content represented by the same region and invalidate historical evidence.
 *
 * @param {object} input
 * @param {string} input.frameEvidenceId Original evidence-event ID (not the asset hash)
 * @param {number} input.atMs Media timestamp of the frame
 * @param {number} input.x Left boundary, normalized to 0..1
 * @param {number} input.y Top boundary, normalized to 0..1
 * @param {number} input.w Width, normalized to 0..1
 * @param {number} input.h Height, normalized to 0..1
 * @param {number} [input.frameWidth] Original frame width in pixels, used only for provenance and conversion
 * @param {number} [input.frameHeight]
 */
function createVisualRegion({ frameEvidenceId, atMs, x, y, w, h, frameWidth = null, frameHeight = null }) {
  requireNonEmptyString(frameEvidenceId, 'frameEvidenceId');
  requireMediaMs(atMs, 'atMs');
  for (const [key, value] of Object.entries({ x, y, w, h })) {
    if (!Number.isFinite(value)) fail(key, `region.${key} 必须是有限数`);
  }
  if (w <= 0 || h <= 0) fail('region', 'region 宽高必须为正数');
  if (x < -REGION_EPSILON || y < -REGION_EPSILON) fail('region', 'region 起点不得为负');
  if (x + w > 1 + REGION_EPSILON || y + h > 1 + REGION_EPSILON) {
    fail('region', 'region 超出画面：x+w 与 y+h 不得超过 1');
  }
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  return Object.freeze({
    frameEvidenceId,
    atMs,
    x: clamp01(x),
    y: clamp01(y),
    w: clamp01(w),
    h: clamp01(h),
    frameWidth: Number.isFinite(frameWidth) && frameWidth > 0 ? Math.round(frameWidth) : null,
    frameHeight: Number.isFinite(frameHeight) && frameHeight > 0 ? Math.round(frameHeight) : null,
  });
}

function validateVisualRegion(region) {
  if (!region || typeof region !== 'object') fail('region', 'region 缺失');
  requireNonEmptyString(region.frameEvidenceId, 'region.frameEvidenceId');
  requireMediaMs(region.atMs, 'region.atMs');
  for (const key of ['x', 'y', 'w', 'h']) {
    if (!Number.isFinite(region[key])) fail(`region.${key}`, `region.${key} 必须是有限数`);
    if (region[key] < -REGION_EPSILON || region[key] > 1 + REGION_EPSILON) {
      fail(`region.${key}`, `region.${key} 必须在 0..1`);
    }
  }
  if (region.w <= 0 || region.h <= 0) fail('region', 'region 宽高必须为正数');
  if (region.x + region.w > 1 + REGION_EPSILON || region.y + region.h > 1 + REGION_EPSILON) {
    fail('region', 'region 超出画面');
  }
  return region;
}

/** Convert a normalized region to an original-frame pixel rectangle. The crop executor consumes this result and performs no additional rounding. */
function regionToPixels(region, frameWidth, frameHeight) {
  validateVisualRegion(region);
  const width = Math.round(Number(frameWidth));
  const height = Math.round(Number(frameHeight));
  if (!Number.isInteger(width) || width <= 0) fail('frameWidth', 'frameWidth 必须是正整数');
  if (!Number.isInteger(height) || height <= 0) fail('frameHeight', 'frameHeight 必须是正整数');
  const x = Math.min(width - 1, Math.max(0, Math.floor(region.x * width)));
  const y = Math.min(height - 1, Math.max(0, Math.floor(region.y * height)));
  const right = Math.min(width, Math.max(x + 1, Math.round((region.x + region.w) * width)));
  const bottom = Math.min(height, Math.max(y + 1, Math.round((region.y + region.h) * height)));
  return Object.freeze({ x, y, width: right - x, height: bottom - y });
}

/** Intersection-over-union of two normalized regions. Used for candidate deduplication (NMS) and detecting accidental inclusion of neighboring questions. */
function regionIoU(a, b) {
  const ax2 = a.x + a.w;
  const ay2 = a.y + a.h;
  const bx2 = b.x + b.w;
  const by2 = b.y + b.h;
  const iw = Math.min(ax2, bx2) - Math.max(a.x, b.x);
  const ih = Math.min(ay2, by2) - Math.max(a.y, b.y);
  if (iw <= 0 || ih <= 0) return 0;
  const inter = iw * ih;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Crop candidate. Its ID must be **content-derived** (frameEvidenceId + quantized region),
 * so repeated planning of the same frame yields the same IDs and job retries remain idempotent.
 *
 * Do not include score in the ID: a scoring-algorithm update would change IDs,
 * causing the same region to be persisted twice as separate images.
 */
function createCropCandidate({ id, kind, region, score = 0, reasons = [] }) {
  requireNonEmptyString(id, 'candidate.id');
  const allowed = Object.values(VISUAL_KIND);
  if (!allowed.includes(kind)) fail('candidate.kind', `candidate.kind 必须是 ${allowed.join(' / ')}`);
  validateVisualRegion(region);
  if (!Number.isFinite(score)) fail('candidate.score', 'candidate.score 必须是有限数');
  if (!Array.isArray(reasons)) fail('candidate.reasons', 'candidate.reasons 必须是数组');
  return Object.freeze({ schemaVersion: SCHEMA_VERSION, id, kind, region, score, reasons: [...reasons] });
}

/** Candidate ID: frame identity plus a region quantized to 0.1%. Score changes do not affect the ID. */
function cropCandidateId(frameEvidenceId, region) {
  requireNonEmptyString(frameEvidenceId, 'frameEvidenceId');
  const q = (v) => String(Math.round(v * 1000)).padStart(4, '0');
  return `crop:${frameEvidenceId}:${q(region.x)}-${q(region.y)}-${q(region.w)}-${q(region.h)}`;
}

/**
 * A persisted visual asset.
 *
 * Keep these three identities separate, as with screenshots:
 *   assetId     Content SHA-256; identical images reuse the same file.
 *   evidenceId  Evidence event (video_crop only); the same image at different timestamps represents two evidence events.
 *   visualId    Crop-decision identity (candidate); one evidence event may have multiple different crops.
 */
function createVisualAsset({
  visualId, source, assetId, evidenceId = null, path, sha256, bytes = 0,
  kind = VISUAL_KIND.OTHER, region = null, atMs = null,
  provenance = null, license = null, alt = '',
}) {
  requireNonEmptyString(visualId, 'visualAsset.visualId');
  const sources = Object.values(VISUAL_SOURCE);
  if (!sources.includes(source)) fail('visualAsset.source', `visualAsset.source 必须是 ${sources.join(' / ')}`);
  requireNonEmptyString(assetId, 'visualAsset.assetId');
  requireNonEmptyString(path, 'visualAsset.path');
  requireNonEmptyString(sha256, 'visualAsset.sha256');
  if (ownerKindInvalid(kind)) fail('visualAsset.kind', `visualAsset.kind 非法：${kind}`);
  if (source === VISUAL_SOURCE.VIDEO_CROP) {
    if (!region) fail('visualAsset.region', 'video_crop 资产必须带 region');
    validateVisualRegion(region);
    if (!Number.isInteger(atMs) || atMs < 0) fail('visualAsset.atMs', 'video_crop 资产必须带 atMs');
    if (!provenance || typeof provenance !== 'object') {
      fail('visualAsset.provenance', 'video_crop 资产必须带裁剪来源（算法与版本）');
    }
    requireNonEmptyString(provenance.algorithm, 'visualAsset.provenance.algorithm');
  }
  if (source === VISUAL_SOURCE.EXTERNAL) {
    // Reject external images without a source; they are not traceable.
    if (!provenance || typeof provenance !== 'object') {
      fail('visualAsset.provenance', '外部图片必须带来源（页面地址与取得方式）');
    }
    requireNonEmptyString(provenance.pageUrl, 'visualAsset.provenance.pageUrl');
    if (!license || typeof license !== 'object') {
      fail('visualAsset.license', '外部图片必须带许可信息');
    }
    requireNonEmptyString(license.status, 'visualAsset.license.status');
  }
  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    visualId, source, assetId, evidenceId, path, sha256,
    bytes: Number.isFinite(bytes) ? bytes : 0,
    kind, region, atMs,
    provenance: provenance ? Object.freeze({ ...provenance }) : null,
    license: license ? Object.freeze({ ...license }) : null,
    alt: String(alt || ''),
  });
}

/** Keep the validation predicate separate so createVisualAsset's failure order remains readable. */
function ownerKindInvalid(kind) {
  return !Object.values(VISUAL_KIND).includes(kind);
}

module.exports = {
  SCHEMA_VERSION,
  PLAYER_VIEW_TYPE,
  JOB_STATUS,
  BLOCK_REASON,
  JOB_TRANSITIONS,
  JOB_TERMINAL,
  TARGET_REQUIRED_STATUSES,
  ERROR_KIND,
  SECTION_ACTION,
  WATCH_STATUS,
  NOTE_STATUS,
  LEARNING_STATUS,
  PROVIDER,
  VISUAL_KIND,
  VISUAL_SOURCE,
  REGION_EPSILON,
  ContractError,
  requireNonEmptyString,
  requireMediaMs,
  requireRange,
  createMediaFingerprint,
  validateMediaFingerprint,
  createCourse,
  validateCourse,
  createSession,
  validateSession,
  segmentIdFor,
  createSegment,
  validateSegment,
  createEvidenceBundle,
  normalizeTranscripts,
  evidenceIds,
  validateEvidenceBundle,
  createJob,
  validateJob,
  canTransition,
  assertTransition,
  validateNoteDraft,
  validateUncertainClaim,
  INLINE_CLAIM_ID_PREFIX,
  createVisualRegion,
  validateVisualRegion,
  regionToPixels,
  regionIoU,
  createCropCandidate,
  cropCandidateId,
  createVisualAsset,
};
