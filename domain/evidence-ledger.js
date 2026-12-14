'use strict';

/**
 * Append-only evidence ledger with explicit dispositions and pin-aware retention.
 *
 * A cue may be revised (for example by ASR); revisions are new entries that
 * supersede an older id. The old entry stays byte-for-byte intact.
 */

const { createHash } = require('node:crypto');

const DISPOSITION_TYPES = Object.freeze(['point', 'non_teaching', 'gap']);
const EVIDENCE_KINDS = Object.freeze(['cue', 'transcript', 'frame', 'audio']);

function digest(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function nonEmpty(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

function mediaMs(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`);
  return value;
}

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function makeEvidenceId({ episodeId, kind, source, startMs, endMs, revision = 0, ordinal = 0, text = '', frameHash = '' }) {
  const parts = [episodeId, kind, source, startMs, endMs, revision, ordinal, normalizeText(text), frameHash];
  return `${kind}-${digest(parts).slice(0, 24)}`;
}

class EvidenceLedger {
  constructor(snapshot = null) {
    const base = snapshot || {};
    this.episodeId = nonEmpty(base.episodeId || 'episode-unknown', 'episodeId');
    this.entries = Array.isArray(base.entries) ? JSON.parse(JSON.stringify(base.entries)) : [];
    this.byId = new Map(this.entries.map((entry) => [entry.id, entry]));
    this.dispositions = new Map(Object.entries(base.dispositions && typeof base.dispositions === 'object' ? base.dispositions : {}).map(([id, value]) => [id, JSON.parse(JSON.stringify(value))]));
    this.dispositionLog = Array.isArray(base.dispositionLog) ? JSON.parse(JSON.stringify(base.dispositionLog)) : [];
    this.tombstones = Array.isArray(base.tombstones) ? JSON.parse(JSON.stringify(base.tombstones)) : [];
  }

  static create(episodeId) {
    return new EvidenceLedger({ episodeId });
  }

  static fromSnapshot(snapshot) {
    return new EvidenceLedger(snapshot);
  }

  toSnapshot() {
    return JSON.parse(JSON.stringify({
      episodeId: this.episodeId,
      entries: this.entries,
      dispositions: Object.fromEntries(this.dispositions),
      dispositionLog: this.dispositionLog,
      tombstones: this.tombstones,
    }));
  }

  append({
    kind = 'cue', source, startMs, endMs, text = '', revision = 0, supersedes = null,
    frameHash = '', ocrText = '', ocrConfidence = null, ordinal = 0, capturedAtMs = 0,
  } = {}) {
    if (!EVIDENCE_KINDS.includes(kind)) throw new Error(`unsupported evidence kind: ${kind}`);
    nonEmpty(source, 'evidence.source');
    mediaMs(startMs, 'evidence.startMs');
    mediaMs(endMs, 'evidence.endMs');
    if (kind !== 'frame' && kind !== 'audio' && endMs <= startMs) throw new Error('evidence.endMs must be after startMs');
    if ((kind === 'frame' || kind === 'audio') && endMs < startMs) throw new Error('evidence.endMs must not precede startMs');
    if (supersedes) {
      if (!this.byId.has(supersedes)) throw new Error(`cannot supersede unknown evidence: ${supersedes}`);
      revision = Math.max(Number(revision) || 0, Number(this.byId.get(supersedes).revision || 0) + 1);
    }
    const normalized = normalizeText(text);
    const id = makeEvidenceId({ episodeId: this.episodeId, kind, source, startMs, endMs, revision, ordinal, text: normalized, frameHash });
    if (this.byId.has(id)) return JSON.parse(JSON.stringify(this.byId.get(id)));
    const entry = {
      id, kind, source, startMs, endMs, text: normalized, revision,
      ...(supersedes ? { supersedes } : {}),
      ...(frameHash ? { frameHash } : {}),
      ...(ocrText ? { ocrText: normalizeText(ocrText) } : {}),
      ...(ocrConfidence !== null && ocrConfidence !== undefined ? { ocrConfidence } : {}),
      capturedAtMs: Number.isFinite(capturedAtMs) ? capturedAtMs : 0,
    };
    this.entries.push(entry);
    this.byId.set(id, entry);
    return JSON.parse(JSON.stringify(entry));
  }

  has(id) {
    return this.byId.has(id);
  }

  get(id) {
    const entry = this.byId.get(id);
    return entry ? JSON.parse(JSON.stringify(entry)) : null;
  }

  /** Latest revision for a logical chain; superseded entries stay stored but are not active. */
  activeEntries(kind = null) {
    const superseded = new Set(this.entries.map((entry) => entry.supersedes).filter(Boolean));
    return this.entries.filter((entry) => !superseded.has(entry.id) && (!kind || entry.kind === kind));
  }

  upsertDisposition(evidenceId, disposition) {
    if (!this.byId.has(evidenceId)) throw new Error(`unknown evidence: ${evidenceId}`);
    if (!disposition || typeof disposition !== 'object') throw new Error('disposition must be an object');
    const type = disposition.type;
    if (!DISPOSITION_TYPES.includes(type)) throw new Error(`unsupported disposition type: ${type}`);
    let normalized;
    if (type === 'point') {
      normalized = { type, pointId: nonEmpty(disposition.pointId, 'disposition.pointId'), ...(Array.isArray(disposition.secondaryPointIds) && disposition.secondaryPointIds.length ? { secondaryPointIds: [...new Set(disposition.secondaryPointIds.map(String))] } : {}) };
    } else {
      normalized = { type, reason: nonEmpty(disposition.reason, 'disposition.reason') };
    }
    const before = this.dispositions.get(evidenceId) || null;
    this.dispositions.set(evidenceId, normalized);
    this.dispositionLog.push({ evidenceId, before, after: normalized, atMs: Number(disposition.atMs) || 0 });
    return JSON.parse(JSON.stringify(normalized));
  }

  dispositionFor(evidenceId) {
    const value = this.dispositions.get(evidenceId);
    return value ? JSON.parse(JSON.stringify(value)) : null;
  }

  evidenceForPoint(pointId) {
    return this.activeEntries().filter((entry) => this.dispositions.get(entry.id)?.type === 'point' && this.dispositions.get(entry.id)?.pointId === pointId);
  }

  unassignedEntries() {
    return this.activeEntries().filter((entry) => !this.dispositions.has(entry.id));
  }

  coverage({ isPointId = () => true } = {}) {
    let totalCount = 0;
    let totalMs = 0;
    let assignedMs = 0;
    let gapMs = 0;
    let nonTeachingMs = 0;
    let assignedCount = 0;
    let gapCount = 0;
    let unassignedCount = 0;
    const unassigned = [];
    const unknownPoint = [];
    for (const entry of this.activeEntries()) {
      totalCount += 1;
      const duration = Math.max(0, entry.endMs - entry.startMs);
      totalMs += duration;
      const disposition = this.dispositions.get(entry.id);
      if (!disposition) {
        unassignedCount += 1;
        unassigned.push(entry.id);
        continue;
      }
      if (disposition.type === 'gap') {
        gapCount += 1;
        gapMs += duration;
        continue;
      }
      if (disposition.type === 'non_teaching') {
        nonTeachingMs += duration;
        continue;
      }
      if (!isPointId(disposition.pointId)) unknownPoint.push({ evidenceId: entry.id, pointId: disposition.pointId });
      assignedCount += 1;
      assignedMs += duration;
    }
    const coveredMs = assignedMs + nonTeachingMs;
    return {
      totalCount, totalMs, assignedCount, gapCount, unassignedCount,
      assignedMs, gapMs, nonTeachingMs, coveredMs,
      coverageRatio: totalMs > 0 ? coveredMs / totalMs : 0,
      // Every active evidence item has a primary disposition. Explicit gaps are
      // a valid classification (reported separately), not an unclassified item.
      complete: unassignedCount === 0 && unknownPoint.length === 0,
      fullyCovered: unassignedCount === 0 && gapCount === 0 && unknownPoint.length === 0,
      unassigned, unknownPoint,
    };
  }

  /**
   * Only orphan evidence without any live reference can be expired. Referenced
   * evidence is pinned forever; cold archival is allowed because it preserves
   * the id, hash and bytes.
   */
  reclaimable({ pinnedIds = [], retentionDays = 0, nowMs = Date.now() } = {}) {
    // Any evidence with a recorded disposition is referenced by the course
    // map and cannot be expired as an orphan; callers may pin additional ids.
    const pinned = new Set([...this.dispositions.keys(), ...pinnedIds]);
    const retentionMs = Math.max(0, Number(retentionDays) || 0) * 86400000;
    return this.entries.filter((entry) => !pinned.has(entry.id)
      && (entry.kind === 'frame' || entry.kind === 'audio')
      && (nowMs - (entry.capturedAtMs || 0)) >= retentionMs).map((entry) => entry.id);
  }

  tombstone(ids, reason = 'orphan-retention', { pinnedIds = [] } = {}) {
    const pinned = new Set([...this.dispositions.keys(), ...pinnedIds]);
    const removed = [];
    for (const id of ids) {
      if (pinned.has(id)) continue;
      if (!this.byId.has(id)) continue;
      this.byId.delete(id);
      this.entries = this.entries.filter((entry) => entry.id !== id);
      this.dispositions.delete(id);
      this.tombstones.push({ id, reason, removedAtMs: Date.now() });
      removed.push(id);
    }
    return removed;
  }
}

module.exports = { EvidenceLedger, makeEvidenceId, DISPOSITION_TYPES, EVIDENCE_KINDS };
