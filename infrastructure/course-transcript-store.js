'use strict';

const { createHash } = require('node:crypto');

const COURSE_TRANSCRIPT_SCHEMA_VERSION = 1;

function nonEmpty(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(label + ' must be a non-empty string');
  }
  return value.trim();
}

function mediaTime(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(label + ' must be a non-negative safe integer');
  }
  return value;
}

function emptyState() {
  return { schemaVersion: COURSE_TRANSCRIPT_SCHEMA_VERSION, revision: 0, entries: [] };
}

function validateStoredEntry(entry, index) {
  const label = 'entries[' + index + ']';
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(label + ' must be an object');
  }
  nonEmpty(entry.id, label + '.id');
  nonEmpty(entry.courseId, label + '.courseId');
  nonEmpty(entry.targetPath, label + '.targetPath');
  nonEmpty(entry.sourceKey, label + '.sourceKey');
  nonEmpty(entry.provider, label + '.provider');
  if (entry.videoId !== null) nonEmpty(entry.videoId, label + '.videoId');
  if (entry.pageId !== null) nonEmpty(entry.pageId, label + '.pageId');
  if (!['subtitle', 'transcript'].includes(entry.evidenceType)) {
    throw new Error(label + '.evidenceType is invalid');
  }
  nonEmpty(entry.source, label + '.source');
  mediaTime(entry.startMs, label + '.startMs');
  mediaTime(entry.endMs, label + '.endMs');
  if (entry.endMs <= entry.startMs) throw new Error(label + '.endMs must be after startMs');
  nonEmpty(entry.text, label + '.text');
  nonEmpty(entry.jobId, label + '.jobId');
  nonEmpty(entry.sessionId, label + '.sessionId');
  nonEmpty(entry.segmentId, label + '.segmentId');
  mediaTime(entry.capturedAtMs, label + '.capturedAtMs');
}

function parseState(raw, expectedCourseId = null) {
  if (raw === null || raw === undefined) return emptyState();
  if (typeof raw !== 'string') throw new Error('course transcript archive must be UTF-8 JSON text');
  let state;
  try {
    state = JSON.parse(raw);
  } catch (error) {
    throw new Error('course transcript archive JSON is corrupt: ' + error.message);
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('course transcript archive root must be an object');
  }
  if (state.schemaVersion !== COURSE_TRANSCRIPT_SCHEMA_VERSION) {
    throw new Error('unsupported course transcript archive schemaVersion: ' + state.schemaVersion);
  }
  if (!Number.isSafeInteger(state.revision) || state.revision < 0 || !Array.isArray(state.entries)) {
    throw new Error('course transcript archive structure is invalid');
  }
  const seen = new Set();
  for (const [index, entry] of state.entries.entries()) {
    validateStoredEntry(entry, index);
    if (expectedCourseId !== null && entry.courseId !== expectedCourseId) {
      throw new Error('course transcript archive contains an entry for a different courseId');
    }
    if (seen.has(entry.id)) throw new Error('duplicate course transcript archive entry id: ' + entry.id);
    seen.add(entry.id);
  }
  return { schemaVersion: COURSE_TRANSCRIPT_SCHEMA_VERSION, revision: state.revision, entries: state.entries };
}

function recordId(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function makeEntry({
  courseId, targetPath, media, jobId, sessionId, segmentId, capturedAtMs,
  evidenceType, source, cue,
}) {
  // Transcript archive timestamps are source media times, not the task-clipped
  // evidence window. Legacy rows without source bounds fall back to their stored times.
  const startMs = mediaTime(cue?.sourceStartMs ?? cue?.startMs, evidenceType + '.startMs');
  const endMs = mediaTime(cue?.sourceEndMs ?? cue?.endMs, evidenceType + '.endMs');
  if (endMs <= startMs) throw new Error(evidenceType + '.endMs must be after startMs');
  const text = nonEmpty(cue?.text, evidenceType + '.text');
  const sourceKey = nonEmpty(media?.sourceKey, 'media.sourceKey');
  const provider = nonEmpty(media?.provider, 'media.provider');
  const normalizedText = text.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const identity = [
    courseId, targetPath, sourceKey, evidenceType, source, startMs, endMs, normalizedText,
  ];
  return {
    id: recordId(identity),
    courseId,
    targetPath,
    sourceKey,
    provider,
    videoId: typeof media.videoId === 'string' && media.videoId ? media.videoId : null,
    pageId: typeof media.pageId === 'string' && media.pageId ? media.pageId : null,
    evidenceType,
    source,
    startMs,
    endMs,
    text,
    jobId,
    sessionId,
    segmentId,
    capturedAtMs,
  };
}

function cloneEntries(entries) {
  return entries.map((entry) => ({ ...entry }));
}

/**
 * Persistent, append-only course transcript archive.
 *
 * It is deliberately independent from JobStore so JobStore retention/pruning
 * cannot erase historical subtitle/ASR evidence. Writes are serialized and
 * update the in-memory snapshot only after the durable writer succeeds.
 */
function createCourseTranscriptStore({ read, write, now = Date.now }) {
  if (typeof read !== 'function' || typeof write !== 'function') {
    throw new TypeError('course transcript store requires read and write functions');
  }
  if (typeof now !== 'function') throw new TypeError('now must be a function');

  // Each course has an independent file, snapshot, initial-read promise and mutation queue.
  // A large archive for one course must not make every other course rewrite the same JSON.
  const states = new Map();
  const loading = new Map();
  const mutationTails = new Map();

  async function loadState(courseId) {
    if (states.has(courseId)) return states.get(courseId);
    let pending = loading.get(courseId);
    if (!pending) {
      pending = (async () => parseState(await read(courseId), courseId))();
      loading.set(courseId, pending);
    }
    try {
      const loaded = await pending;
      states.set(courseId, loaded);
      return loaded;
    } finally {
      if (loading.get(courseId) === pending) loading.delete(courseId);
    }
  }

  function serializeMutation(courseId, operation) {
    const tail = mutationTails.get(courseId) || Promise.resolve();
    const task = tail.then(operation, operation);
    mutationTails.set(courseId, task.then(() => undefined, () => undefined));
    return task;
  }

  async function all({ courseId, targetPath = null } = {}) {
    courseId = nonEmpty(courseId, 'courseId');
    if (targetPath !== null) nonEmpty(targetPath, 'targetPath');
    return serializeMutation(courseId, async () => {
      const current = await loadState(courseId);
      return cloneEntries(current.entries.filter((entry) => (
        targetPath === null || entry.targetPath === targetPath
      )));
    });
  }

  async function appendMany({
    courseId, targetPath, media, jobId, sessionId, segmentId,
    subtitles = [], transcripts = [], capturedAtMs = now(),
  }) {
    courseId = nonEmpty(courseId, 'courseId');
    targetPath = nonEmpty(targetPath, 'targetPath');
    jobId = nonEmpty(jobId, 'jobId');
    sessionId = nonEmpty(sessionId, 'sessionId');
    segmentId = nonEmpty(segmentId, 'segmentId');
    mediaTime(capturedAtMs, 'capturedAtMs');
    if (!media || typeof media !== 'object' || Array.isArray(media)) {
      throw new Error('media must be an object');
    }
    if (!Array.isArray(subtitles) || !Array.isArray(transcripts)) {
      throw new Error('subtitles and transcripts must be arrays');
    }

    const incoming = [
      ...subtitles.map((cue) => makeEntry({
        courseId, targetPath, media, jobId, sessionId, segmentId, capturedAtMs,
        evidenceType: 'subtitle', source: 'subtitle', cue,
      })),
      ...transcripts.map((cue) => makeEntry({
        courseId, targetPath, media, jobId, sessionId, segmentId, capturedAtMs,
        evidenceType: 'transcript', source: cue?.source || 'asr', cue,
      })),
    ];

    return serializeMutation(courseId, async () => {
      const current = await loadState(courseId);
      const known = new Set(current.entries.map((entry) => entry.id));
      const added = [];
      for (const entry of incoming) {
        if (known.has(entry.id)) continue;
        known.add(entry.id);
        added.push(entry);
      }
      if (!added.length) {
        return { appended: 0, total: current.entries.length, entries: [] };
      }

      const next = {
        schemaVersion: COURSE_TRANSCRIPT_SCHEMA_VERSION,
        revision: current.revision + 1,
        entries: [...current.entries, ...added],
      };
      await write(courseId, JSON.stringify(next, null, 2));
      states.set(courseId, next);
      return { appended: added.length, total: next.entries.length, entries: cloneEntries(added) };
    });
  }

  return Object.freeze({
    all,
    appendMany,
    revisionFor(courseId) {
      return states.get(courseId)?.revision ?? null;
    },
  });
}
module.exports = {
  COURSE_TRANSCRIPT_SCHEMA_VERSION,
  createCourseTranscriptStore,
  parseState,
};
