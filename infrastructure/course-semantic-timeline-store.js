'use strict';

const SCHEMA_VERSION = 1;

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
  return { schemaVersion: SCHEMA_VERSION, revision: 0, entries: [] };
}

function validateEntry(entry, index, courseId) {
  const label = 'entries[' + index + ']';
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(label + ' must be an object');
  }
  nonEmpty(entry.id, label + '.id');
  if (entry.courseId !== courseId) throw new Error(label + '.courseId does not match shard identity');
  nonEmpty(entry.targetPath, label + '.targetPath');
  nonEmpty(entry.provider, label + '.provider');
  nonEmpty(entry.sourceKey, label + '.sourceKey');
  if (entry.videoId !== null) nonEmpty(entry.videoId, label + '.videoId');
  if (entry.pageId !== null) nonEmpty(entry.pageId, label + '.pageId');
  if (!['concept', 'formula', 'example'].includes(entry.kind)) {
    throw new Error(label + '.kind is invalid');
  }
  nonEmpty(entry.label, label + '.label');
  if (!Array.isArray(entry.sectionPath) || entry.sectionPath.length > 8
    || entry.sectionPath.some((part) => typeof part !== 'string' || !part.trim())) {
    throw new Error(label + '.sectionPath must be an array of at most 8 non-empty strings');
  }
  mediaTime(entry.startMs, label + '.startMs');
  mediaTime(entry.endMs, label + '.endMs');
  if (entry.endMs < entry.startMs) throw new Error(label + '.endMs must not precede startMs');
  if (!Array.isArray(entry.anchors) || !entry.anchors.length || entry.anchors.length > 24) {
    throw new Error(label + '.anchors must contain 1–24 evidence anchors');
  }
  const anchorKeys = new Set();
  for (const [anchorIndex, anchor] of entry.anchors.entries()) {
    const anchorLabel = label + '.anchors[' + anchorIndex + ']';
    nonEmpty(anchor.evidenceRef, anchorLabel + '.evidenceRef');
    if (!['subtitle', 'transcript', 'frame'].includes(anchor.evidenceType)) {
      throw new Error(anchorLabel + '.evidenceType is invalid');
    }
    mediaTime(anchor.startMs, anchorLabel + '.startMs');
    mediaTime(anchor.endMs, anchorLabel + '.endMs');
    if (anchor.endMs < anchor.startMs) throw new Error(anchorLabel + '.endMs must not precede startMs');
    const key = [anchor.evidenceRef, anchor.startMs, anchor.endMs, anchor.evidenceType].join('\u0000');
    if (anchorKeys.has(key)) throw new Error(anchorLabel + ' duplicates an evidence anchor');
    anchorKeys.add(key);
  }
  if (!Array.isArray(entry.evidenceRefs) || !entry.evidenceRefs.length
    || entry.evidenceRefs.length > 24
    || entry.evidenceRefs.some((ref) => typeof ref !== 'string' || !ref.trim())
    || new Set(entry.evidenceRefs).size !== entry.evidenceRefs.length) {
    throw new Error(label + '.evidenceRefs must contain 1–24 unique non-empty strings');
  }
  nonEmpty(entry.jobId, label + '.jobId');
  nonEmpty(entry.sessionId, label + '.sessionId');
  nonEmpty(entry.segmentId, label + '.segmentId');
  mediaTime(entry.recordedAtMs, label + '.recordedAtMs');
}

function parseState(raw, courseId) {
  if (raw === null || raw === undefined) return emptyState();
  if (typeof raw !== 'string') throw new Error('semantic timeline archive must be UTF-8 JSON text');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error('semantic timeline archive JSON is corrupt: ' + error.message);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('semantic timeline archive root must be an object');
  }
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new Error('unsupported semantic timeline schemaVersion: ' + parsed.schemaVersion);
  }
  if (!Number.isSafeInteger(parsed.revision) || parsed.revision < 0 || !Array.isArray(parsed.entries)) {
    throw new Error('semantic timeline archive structure is invalid');
  }
  const seen = new Set();
  for (const [index, entry] of parsed.entries.entries()) {
    validateEntry(entry, index, courseId);
    if (seen.has(entry.id)) throw new Error('duplicate semantic timeline entry id: ' + entry.id);
    seen.add(entry.id);
  }
  return { schemaVersion: SCHEMA_VERSION, revision: parsed.revision, entries: parsed.entries };
}

function cloneEntry(entry) {
  return {
    ...entry,
    sectionPath: entry.sectionPath.slice(),
    anchors: entry.anchors.map((anchor) => ({ ...anchor })),
    evidenceRefs: entry.evidenceRefs.slice(),
  };
}

function stableEntry(entry) {
  const { recordedAtMs, ...stable } = entry;
  return JSON.stringify(stable);
}

/**
 * Append-only semantic occurrence archive, sharded by course identity.
 *
 * Each course has its own snapshot, first-read single-flight and serialized writer.
 * Rows are appended only after the Markdown commit succeeds; a COMMITTING job can
 * safely retry the same append after a crash because entry IDs are deterministic.
 */
function createCourseSemanticTimelineStore({ read, write } = {}) {
  if (typeof read !== 'function' || typeof write !== 'function') {
    throw new TypeError('semantic timeline store requires read and write functions');
  }

  const states = new Map();
  const loading = new Map();
  const tails = new Map();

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

  function serialize(courseId, operation) {
    const previous = tails.get(courseId) || Promise.resolve();
    const task = previous.then(operation, operation);
    tails.set(courseId, task.then(() => undefined, () => undefined));
    return task;
  }

  async function appendMany({ courseId, entries } = {}) {
    courseId = nonEmpty(courseId, 'courseId');
    if (!Array.isArray(entries)) throw new Error('entries must be an array');
    const incoming = entries.map((entry, index) => {
      const copy = cloneEntry(entry);
      validateEntry(copy, index, courseId);
      return copy;
    });
    if (!incoming.length) return { appended: 0, total: (await loadState(courseId)).entries.length, entries: [] };

    return serialize(courseId, async () => {
      const current = await loadState(courseId);
      const known = new Map(current.entries.map((entry) => [entry.id, entry]));
      const added = [];
      for (const entry of incoming) {
        const previous = known.get(entry.id);
        if (previous) {
          if (stableEntry(previous) !== stableEntry(entry)) {
            throw new Error('semantic timeline entry identity collision: ' + entry.id);
          }
          continue;
        }
        known.set(entry.id, entry);
        added.push(entry);
      }
      if (!added.length) {
        return { appended: 0, total: current.entries.length, entries: [] };
      }
      const next = {
        schemaVersion: SCHEMA_VERSION,
        revision: current.revision + 1,
        entries: [...current.entries, ...added],
      };
      await write(courseId, JSON.stringify(next, null, 2));
      states.set(courseId, next);
      return { appended: added.length, total: next.entries.length, entries: added.map(cloneEntry) };
    });
  }

  async function all({ courseId, targetPath = null } = {}) {
    courseId = nonEmpty(courseId, 'courseId');
    if (targetPath !== null) nonEmpty(targetPath, 'targetPath');
    return serialize(courseId, async () => {
      const current = await loadState(courseId);
      return current.entries
        .filter((entry) => targetPath === null || entry.targetPath === targetPath)
        .map(cloneEntry)
        .sort((a, b) => {
          const aPage = /^p?(\d+)$/i.exec(String(a.pageId || ''));
          const bPage = /^p?(\d+)$/i.exec(String(b.pageId || ''));
          const pageDelta = (Number(aPage?.[1]) || 0) - (Number(bPage?.[1]) || 0);
          return pageDelta || a.startMs - b.startMs || a.label.localeCompare(b.label);
        });
    });
  }

  return Object.freeze({
    appendMany,
    all,
    revisionFor(courseId) {
      return states.get(courseId)?.revision ?? null;
    },
  });
}

module.exports = {
  COURSE_SEMANTIC_TIMELINE_SCHEMA_VERSION: SCHEMA_VERSION,
  createCourseSemanticTimelineStore,
  parseCourseSemanticTimelineState: parseState,
};
