'use strict';

const { createHash } = require('node:crypto');

const MAX_ITEMS_PER_JOB = 60;
const MAX_ANCHORS_PER_ITEM = 24;
const MAX_LABEL_CHARS = 160;
const MAX_SECTION_DEPTH = 8;

function cleanText(value, max = MAX_LABEL_CHARS) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function mediaTime(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(label + ' must be a non-negative safe integer');
  }
  return value;
}

function evidenceTimeMap(bundle) {
  const byId = new Map();
  for (const cue of Array.isArray(bundle?.subtitles) ? bundle.subtitles : []) {
    if (!cue?.id) continue;
    const startMs = cue.sourceStartMs ?? cue.startMs;
    const endMs = cue.sourceEndMs ?? cue.endMs;
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || endMs < startMs) continue;
    byId.set(cue.id, [{
      evidenceRef: cue.id,
      evidenceType: 'subtitle',
      startMs,
      endMs,
    }]);
  }
  for (const transcript of Array.isArray(bundle?.transcripts) ? bundle.transcripts : []) {
    if (!transcript?.id || !Number.isSafeInteger(transcript.startMs)
      || !Number.isSafeInteger(transcript.endMs) || transcript.endMs < transcript.startMs) continue;
    byId.set(transcript.id, [{
      evidenceRef: transcript.id,
      evidenceType: 'transcript',
      startMs: transcript.startMs,
      endMs: transcript.endMs,
    }]);
  }
  for (const frame of Array.isArray(bundle?.frames) ? bundle.frames : []) {
    const id = frame?.evidenceId ?? frame?.id;
    if (!id || !Number.isSafeInteger(frame.atMs)) continue;
    const times = Array.isArray(frame.sourceTimes) && frame.sourceTimes.length
      ? frame.sourceTimes
      : [frame.atMs];
    byId.set(id, [...new Set(times.filter((time) => Number.isSafeInteger(time) && time >= 0))]
      .sort((a, b) => a - b)
      .map((atMs) => ({
        evidenceRef: id,
        evidenceType: 'frame',
        startMs: atMs,
        endMs: atMs,
      })));
  }
  return byId;
}

function sectionPathFor(job, draft) {
  const requested = Array.isArray(job?.contextSectionPath)
    ? job.contextSectionPath.map((item) => cleanText(item, 120)).filter(Boolean).slice(0, MAX_SECTION_DEPTH)
    : [];
  if (draft?.section?.action === 'start') {
    const title = cleanText(draft.section.title, 120);
    return title ? [title] : requested;
  }
  if (requested.length) return requested;
  const sectionId = cleanText(draft?.section?.sectionId, 120);
  return sectionId ? [sectionId] : [];
}

function semanticItems(delta) {
  const rows = [];
  const categories = [
    ['concept', 'concepts', (item) => item?.name],
    ['formula', 'formulas', (item) => item?.expression],
    ['example', 'examples', (item) => item?.questionSummary],
  ];
  for (const [kind, field, labelOf] of categories) {
    for (const item of Array.isArray(delta?.[field]) ? delta[field] : []) {
      const label = cleanText(labelOf(item));
      if (!label || !Array.isArray(item?.evidenceRefs)) continue;
      rows.push({ kind, label, item });
      if (rows.length >= MAX_ITEMS_PER_JOB) return rows;
    }
  }
  return rows;
}

/**
 * Build timeline occurrences exclusively from the current committed job's direct evidence.
 *
 * Model-provided evidenceRefs are pointers only. Every pointer must resolve to a cue,
 * transcript or captured frame in this exact bundle; model-supplied timestamps are ignored.
 */
function buildSemanticTimelineEntries({ job, draft, recordedAtMs = null } = {}) {
  const bundle = job?.evidence?.bundle;
  const courseId = job?.media?.provider === 'bilibili' && job?.media?.videoId
    ? 'bilibili:' + job.media.videoId
    : job?.courseId;
  const targetPath = job?.targetPath ?? job?.evidence?.targetPath ?? null;
  if (!job?.jobId || !job?.sessionId || !job?.segmentId || !job?.media
    || typeof courseId !== 'string' || !courseId.trim()
    || typeof targetPath !== 'string' || !targetPath.trim()
    || !bundle || typeof bundle !== 'object') {
    return { entries: [], rejected: 0, reason: 'missing-job-identity-or-bundle' };
  }

  const evidenceById = evidenceTimeMap(bundle);
  const sectionPath = sectionPathFor(job, draft);
  const rows = semanticItems(draft?.contextDelta);
  const entries = [];
  let rejected = 0;

  for (const row of rows) {
    const refs = [...new Set(row.item.evidenceRefs.filter((ref) => typeof ref === 'string' && ref.trim()))];
    if (!refs.length || refs.length > MAX_ANCHORS_PER_ITEM
      || refs.some((ref) => !evidenceById.has(ref))) {
      rejected += 1;
      continue;
    }
    const anchors = refs.flatMap((ref) => evidenceById.get(ref) || [])
      .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs
        || a.evidenceRef.localeCompare(b.evidenceRef));
    const uniqueAnchors = [];
    const seenAnchors = new Set();
    for (const anchor of anchors) {
      const key = [anchor.evidenceRef, anchor.startMs, anchor.endMs, anchor.evidenceType].join('\u0000');
      if (seenAnchors.has(key)) continue;
      seenAnchors.add(key);
      uniqueAnchors.push(anchor);
      if (uniqueAnchors.length >= MAX_ANCHORS_PER_ITEM) break;
    }
    if (!uniqueAnchors.length) {
      rejected += 1;
      continue;
    }

    const startMs = uniqueAnchors[0].startMs;
    const endMs = uniqueAnchors.reduce((maximum, anchor) => Math.max(maximum, anchor.endMs), startMs);
    const unitIdentity = cleanText(row.item.conceptId || row.item.formulaId || row.item.exampleId
      || row.label.toLowerCase(), 200);
    const sectionIdentity = sectionPath.join('/');
    const identity = [
      job.jobId, row.kind, unitIdentity, sectionIdentity,
      uniqueAnchors.map((anchor) => [
        anchor.evidenceRef, anchor.startMs, anchor.endMs, anchor.evidenceType,
      ].join(':')).join(','),
    ].join('\u0000');
    const id = createHash('sha256').update(identity).digest('hex');

    entries.push({
      id,
      courseId,
      targetPath,
      provider: String(job.media.provider),
      sourceKey: String(job.media.sourceKey),
      videoId: typeof job.media.videoId === 'string' ? job.media.videoId : null,
      pageId: typeof job.media.pageId === 'string' ? job.media.pageId : null,
      kind: row.kind,
      label: row.label,
      sectionPath,
      startMs,
      endMs,
      anchors: uniqueAnchors,
      evidenceRefs: refs,
      jobId: String(job.jobId),
      sessionId: String(job.sessionId),
      segmentId: String(job.segmentId),
      recordedAtMs: Number.isSafeInteger(recordedAtMs)
        ? recordedAtMs
        : (Number.isSafeInteger(job.createdAtMs) ? job.createdAtMs : 0),
    });
  }

  return { entries, rejected, reason: null };
}

module.exports = {
  MAX_ITEMS_PER_JOB,
  evidenceTimeMap,
  buildSemanticTimelineEntries,
};
