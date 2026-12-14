'use strict';

/**
 * Course-flow engine: outline-first, knowledge-point-scoped note production.
 *
 * The engine is host-agnostic. It receives an AI port, a note port and a
 * persistence store; no Obsidian or network API is used here. Runtime rules
 * follow docs/product-flow-blueprint-2026-12-14.md (v1.2).
 */

const { KnowledgeMap, hashValue } = require('../../domain/knowledge-map');
const { EvidenceLedger } = require('../../domain/evidence-ledger');
const { composeNote, parseNote, hashContent } = require('./note-ownership');

const STATUS_LABELS = Object.freeze({
  idle: '未开启',
  preparing: '准备中',
  following: '跟随中',
  stopped: '未开启',
  finalizing: '整理中',
  finalized: '已保存',
  error: '整理未完成',
  pending_confirm: '待确认',
  pending_update: '待更新',
});

function clone(value) {
  return value === null || value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function isAbort(error, signal) {
  return Boolean(signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR');
}

function normalizeRange(startMs, endMs) {
  const start = Math.max(0, Math.min(startMs, endMs));
  const end = Math.max(startMs, endMs);
  return { startMs: start, endMs: end };
}

function mergeRanges(ranges) {
  const sorted = ranges.map((range) => ({ ...range })).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.startMs <= last.endMs + 250) last.endMs = Math.max(last.endMs, range.endMs);
    else merged.push(range);
  }
  return merged;
}

function midpointWatched(entry, ranges) {
  const mid = entry.startMs + Math.max(0, entry.endMs - entry.startMs) / 2;
  return ranges.some((range) => mid >= range.startMs && mid <= range.endMs);
}

function formatScopeClock(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}` : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function emptyState(episodeId) {
  return {
    schemaVersion: 1,
    episodeId,
    title: '',
    notePath: '',
    fileId: null,
    phase: 'idle',
    map: null,
    evidence: { episodeId, entries: [], dispositions: {}, dispositionLog: [], tombstones: [] },
    records: {},
    staged: {},
    summary: null,
    stagedSummary: null,
    noteLedger: null,
    session: null,
    budget: { softCap: null, spent: 0, reserveForFinalize: 0 },
    config: { recordIntervalSec: 45, maxBatchChars: 12000, smartPointInterval: true },
    pendingConfirm: [],
    pendingUpdate: [],
    watchedRangesAll: [],
    coverageReport: null,
    reviewScope: null,
    budgetDegraded: false,
    finalizedAtMs: null,
    lastError: null,
    lastTransient: '',
    factSeq: 0,
    processedEvidenceIds: [],
    updatedAtMs: 0,
  };
}

class CourseFlowEngine {
  constructor({ episodeId, store, ai, notes, clock = Date.now, idSeq = 1 } = {}) {
    if (!episodeId) throw new Error('course flow engine requires an episodeId');
    if (!store) throw new Error('course flow engine requires a store');
    if (!ai) throw new Error('course flow engine requires an ai port');
    if (!notes) throw new Error('course flow engine requires a notes port');
    this.episodeId = episodeId;
    this.store = store;
    this.ai = ai;
    this.notes = notes;
    this.clock = typeof clock === 'function' ? clock : () => clock.now();
    this.idSeq = idSeq;
    this.state = null;
    this.map = null;
    this.ledger = null;
    this.abort = null;
    this.inflight = null;
    this.finalizeTask = null;
  }

  async load() {
    const loaded = await this.store.load(this.episodeId);
    this.state = loaded || emptyState(this.episodeId);
    this.map = this.state.map ? KnowledgeMap.fromSnapshot(this.state.map) : null;
    this.ledger = EvidenceLedger.fromSnapshot(this.state.evidence);
    return this.getStatus();
  }

  _ensureLoaded() {
    if (!this.state) throw new Error('engine not loaded');
  }

  _isFinalized() {
    return this.state?.finalizedAtMs !== null && this.state?.finalizedAtMs !== undefined;
  }

  _syncDomain() {
    if (this.map) this.state.map = this.map.toSnapshot();
    if (this.ledger) this.state.evidence = this.ledger.toSnapshot();
  }

  async _save() {
    this._syncDomain();
    const saved = await this.store.save(this.episodeId, this.state);
    this.state.updatedAtMs = saved.updatedAtMs;
  }

  getStatus() {
    this._ensureLoaded();
    const phase = this.state.phase;
    let label = STATUS_LABELS[phase] || '未开启';
    if (phase === 'following' && this.state.budgetDegraded) label = '仅存证';
    return {
      episodeId: this.episodeId,
      phase,
      label,
      budgetDegraded: Boolean(this.state.budgetDegraded),
      clickable: ['error', 'pending_confirm', 'pending_update'].includes(phase) || (phase === 'following' && this.state.budgetDegraded),
      canCancelPrepare: phase === 'preparing',
      canCancelFinalize: phase === 'finalizing',
      spent: Number(this.state.budget?.spent || 0),
      softCap: this.state.budget?.softCap ?? null,
    };
  }

  async preflight({ title = '', cues = [], intervalSec = 45, softCap = null } = {}) {
    const validCues = this._validateCues(cues);
    const totalMs = validCues.reduce((sum, cue) => sum + Math.max(0, cue.endMs - cue.startMs), 0);
    let estimate = null;
    if (typeof this.ai.estimate === 'function') {
      estimate = await this.ai.estimate({
        episodeId: this.episodeId, title, cues: validCues, intervalSec, softCap,
        smartPacing: (this.state?.config?.smartPointInterval ?? true) !== false,
      });
    }
    return {
      episodeId: this.episodeId,
      title,
      cueCount: validCues.length,
      totalMs,
      intervalSec,
      estimate,
      defaultSoftCap: estimate?.high ?? softCap,
      reserveForFinalize: estimate?.reserveForFinalize ?? 0,
    };
  }

  _validateCues(cues) {
    if (!Array.isArray(cues) || !cues.length) throw new Error('start requires non-empty full subtitles');
    const out = [];
    for (const [index, cue] of cues.entries()) {
      const startMs = Number(cue?.startMs);
      const endMs = Number(cue?.endMs);
      const text = String(cue?.text || '').replace(/\s+/g, ' ').trim();
      if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs <= startMs) throw new Error(`invalid cue range at ${index}`);
      if (!text) throw new Error(`empty cue text at ${index}`);
      out.push({ ...cue, startMs, endMs, text });
    }
    return out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  }

  _appendCues(cues) {
    const ids = [];
    for (const cue of cues) {
      if (cue.id && this.ledger.has(cue.id)) { ids.push(cue.id); continue; }
      const entry = this.ledger.append({
        kind: 'cue', source: cue.source || 'platform_subtitle', startMs: cue.startMs, endMs: cue.endMs,
        text: cue.text, revision: cue.revision || 0, supersedes: cue.supersedes || null, ordinal: cue.ordinal || 0,
      });
      ids.push(entry.id);
    }
    return ids;
  }

  _applyOutline(result, cueIds) {
    if (!result || !Array.isArray(result.points) || !result.points.length) throw new Error('outline returned no knowledge points');
    const map = KnowledgeMap.create({ episodeId: this.episodeId, title: this.state.title, noteType: result.noteType || 'knowledge' });
    const keyToId = new Map();
    for (const item of result.points) {
      const key = String(item.key || '').trim();
      if (!key || keyToId.has(key)) throw new Error(`outline point key missing or duplicated: ${key}`);
      const point = map.addPoint({ title: item.title, objectives: item.objectives || [], category: item.category || '', examples: item.examples || [] });
      keyToId.set(key, point.id);
    }
    if (Array.isArray(result.mustHaves) && result.mustHaves.length) map.setMustHaves(result.mustHaves);
    const assignments = result.assignments && typeof result.assignments === 'object' ? result.assignments : {};
    for (const id of cueIds) {
      const assignment = assignments[id];
      if (!assignment) throw new Error(`outline did not classify cue ${id}`);
      if (assignment.pointKey) {
        const pointId = keyToId.get(assignment.pointKey);
        if (!pointId) throw new Error(`outline assigned cue ${id} to unknown point ${assignment.pointKey}`);
        const secondary = Array.isArray(assignment.secondaryPointKeys) ? assignment.secondaryPointKeys.map((key) => keyToId.get(key)).filter(Boolean) : [];
        this.ledger.upsertDisposition(id, { type: 'point', pointId, secondaryPointIds: secondary, atMs: this.clock() });
      } else if (assignment.type === 'gap') {
        this.ledger.upsertDisposition(id, { type: 'gap', reason: assignment.reason || '课堂证据缺口', atMs: this.clock() });
      } else {
        this.ledger.upsertDisposition(id, { type: 'non_teaching', reason: assignment.reason || '非教学内容', atMs: this.clock() });
      }
    }
    const coverage = this.ledger.coverage({ isPointId: (id) => Boolean(map.getPoint(id)) });
    if (coverage.unassignedCount || coverage.unknownPoint.length) throw new Error(`outline coverage incomplete: ${coverage.unassignedCount} unassigned`);
    this.map = map;
    return map;
  }

  _draftBlocks() {
    const blocks = {};
    for (const point of this.map.activePoints()) {
      const record = this.state.records[point.id] || { facts: [] };
      const bullets = (record.facts || []).map((fact) => `- ${fact.text}`).join('\n');
      blocks[point.id] = `### ${point.title}${bullets ? `\n\n${bullets}` : ''}`;
    }
    return blocks;
  }

  async _publishDraft() {
    if (!this.state.notePath) return null;
    if (this.state.config.showDraft === false) return null;
    const read = await this.notes.read({ notePath: this.state.notePath, fileId: this.state.fileId, episodeId: this.episodeId });
    const raw = read?.raw ?? '';
    const composed = composeNote({
      raw, targetBlocks: this._draftBlocks(), ledger: this.state.noteLedger || read?.ledger || null,
      notePath: this.state.notePath, stage: 'draft',
    });
    if (composed.changed || !read?.exists) {
      const committed = await this.notes.commit({
        episodeId: this.episodeId, notePath: this.state.notePath, fileId: this.state.fileId,
        expectedRaw: read?.raw ?? null, exists: Boolean(read?.exists), text: composed.text, reason: 'draft',
      });
      if (committed?.fileId) this.state.fileId = committed.fileId;
    }
    this.state.noteLedger = composed.ledger;
    this.state.session.lastPublishedHash = composed.ledger.lastPublishedHash;
    return composed;
  }

  async start({ title = '', cues = [], notePath = '', intervalSec = 45, budget = {}, signal = null } = {}) {
    this._ensureLoaded();
    if (['preparing', 'finalizing'].includes(this.state.phase)) return { ok: false, reason: 'busy' };
    if (this.inflight) return { ok: false, reason: 'busy' };
    if (this.state.phase === 'following') return { ok: false, reason: 'already-following' };
    const validCues = this._validateCues(cues);
    if (!notePath) throw new Error('start requires notePath');
    this.state.title = title || this.state.title;
    this.state.notePath = notePath;
    this.state.config.recordIntervalSec = Math.max(5, Math.min(300, Math.round(Number(intervalSec) || 45)));
    const rawSoftCap = budget.softCap ?? this.state.budget?.softCap;
    const numericSoftCap = rawSoftCap === null || rawSoftCap === undefined ? null : Number(rawSoftCap);
    this.state.budget = {
      softCap: Number.isFinite(numericSoftCap) && numericSoftCap >= 0 ? numericSoftCap : null,
      // Prior stages (for example ASR audio before the text engine starts)
      // share the same per-course cap and must not be reset to zero.
      spent: Math.max(Number(this.state.budget?.spent || 0), Math.max(0, Number(budget.priorSpent) || 0)),
      reserveForFinalize: Math.max(0, Number(budget.reserveForFinalize || 0)),
    };
    this.state.budgetDegraded = false;
    this.state.lastError = null;
    this.state.lastTransient = '';
    const cueIds = this._appendCues(validCues);
    this.state.phase = 'preparing';
    await this._save();
    this.abort = new AbortController();
    if (signal) {
      if (signal.aborted) this.abort.abort();
      else signal.addEventListener('abort', () => this.abort.abort(), { once: true });
    }
    try {
      const reuseMap = Boolean(this.map);
      if (reuseMap) {
        const undisposed = cueIds.filter((id) => !this.ledger.dispositionFor(id));
        if (undisposed.length) {
          if (typeof this.ai.route !== 'function') throw new Error('new evidence requires a route classifier');
          const routed = await this.ai.route({
            episodeId: this.episodeId, points: this.map.activePoints().map((point) => ({ id: point.id, title: point.title, objectives: point.objectives })),
            evidence: undisposed.map((id) => this.ledger.get(id)), signal: this.abort.signal,
          });
          this.state.budget.spent += this._cost('route', routed);
          const activeIds = new Set(this.map.activePoints().map((point) => point.id));
          for (const id of undisposed) {
            const hit = routed?.assignments?.[id];
            if (hit?.pointId && activeIds.has(hit.pointId)) this.ledger.upsertDisposition(id, { type: 'point', pointId: hit.pointId, atMs: this.clock() });
            else this.ledger.upsertDisposition(id, { type: hit?.type === 'gap' ? 'gap' : 'non_teaching', reason: hit?.reason || '新证据未归入知识点', atMs: this.clock() });
          }
        }
      } else {
        const outline = await this.ai.outline({
          episodeId: this.episodeId, title: this.state.title,
          cues: cueIds.map((id) => this.ledger.get(id)), signal: this.abort.signal,
        });
        if (this.abort.signal.aborted) throw Object.assign(new Error('preparation cancelled'), { name: 'AbortError' });
        this.state.budget.spent += this._cost('outline', outline);
        this._applyOutline(outline, cueIds);
        for (const point of this.map.activePoints()) {
          if (!this.state.records[point.id]) this.state.records[point.id] = { facts: [], status: 'planned', revision: 0 };
        }
      }
      if (this.abort.signal.aborted) throw Object.assign(new Error('preparation cancelled'), { name: 'AbortError' });
      const now = this.clock();
      this.state.session = {
        id: `session-${this.idSeq++}`,
        startedAtMs: now, activePlayMs: 0, lastTickMs: now, lastAutoRequestPlayMs: 0,
        checkpointedEvidenceIds: [], watchedRanges: [], finalizedEvidenceIds: [],
        playing: false, positionMs: 0, durationMs: 0, endArmed: false, positionSeen: false, forwardMs: 0, playingForward: false, lastPublishedHash: null,
      };
      this.state.phase = 'following';
      this.state.pendingUpdate = [];
      // A published note stays frozen during a later follow session; drafts stay internal.
      if (!this._isFinalized()) await this._publishDraft();
      await this._save();
      return { ok: true, status: this.getStatus() };
    } catch (error) {
      if (isAbort(error, this.abort?.signal)) {
        this.state.phase = 'idle';
        this.state.lastError = null;
        await this._save();
        return { ok: false, cancelled: true, status: this.getStatus() };
      }
      this.state.phase = 'error';
      this.state.lastError = { stage: 'prepare', reason: String(error?.message || error) };
      await this._save();
      return { ok: false, reason: this.state.lastError.reason, status: this.getStatus() };
    } finally {
      this.abort = null;
    }
  }

  async cancelPreparation() {
    this._ensureLoaded();
    if (this.state.phase !== 'preparing') return false;
    this.abort?.abort();
    return true;
  }

  async stop() {
    this._ensureLoaded();
    if (this.state.phase !== 'following' && this.state.phase !== 'stopped') return false;
    if (this.state.phase === 'following') {
      this.state.phase = 'stopped';
      if (this.state.session) this.state.session.playing = false;
      await this._save();
    }
    return true;
  }

  async markWatched(startMs, endMs) {
    this._ensureLoaded();
    if (!this.state.session) return false;
    const { startMs: start, endMs: end } = normalizeRange(Number(startMs), Number(endMs));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return false;
    this.state.session.watchedRanges = mergeRanges([...this.state.session.watchedRanges, { startMs: start, endMs: end }]);
    this.state.watchedRangesAll = mergeRanges([...(this.state.watchedRangesAll || []), { startMs: start, endMs: end }]);
    return true;
  }

  reportPlayback({ positionMs, durationMs, playing = false, ended = false, seeking = false, nowMs = null } = {}) {
    this._ensureLoaded();
    const session = this.state.session;
    if (!session) return { ended: false };
    const prev = Number(session.positionMs) || 0;
    const next = Number(positionMs) || 0;
    const wasSeen = Boolean(session.positionSeen);
    const reportNow = nowMs !== null && nowMs !== undefined && Number.isFinite(Number(nowMs)) ? Number(nowMs) : null;
    const hasLastReport = session.lastReportAtMs !== null && session.lastReportAtMs !== undefined && Number.isFinite(Number(session.lastReportAtMs));
    const wallDelta = reportNow !== null && hasLastReport ? reportNow - Number(session.lastReportAtMs) : null;
    const plausibleAdvance = (distanceMs, elapsedMs) => {
      if (distanceMs < 0) return false;
      if (elapsedMs === null || elapsedMs === undefined) return distanceMs <= 5000;
      if (elapsedMs <= 0 || elapsedMs > 22000) return false;
      return distanceMs <= elapsedMs * 2.5 + 1500;
    };
    session.positionSeen = true;
    session.durationMs = Number(durationMs) || session.durationMs || 0;
    if (seeking) {
      // A user scrub disarms completion and is never counted as watched playback.
      session.positionMs = next;
      session.playing = false;
      session.endArmed = false;
      session.forwardMs = 0;
      session.playingForward = false;
      session.lastForwardPosition = null;
      if (reportNow !== null) session.lastReportAtMs = reportNow;
      return { ended: false, seeking: true };
    }
    // Wall-clock evidence distinguishes sparse background samples from a fast scrub.
    const forward = Boolean(playing) && next > prev && plausibleAdvance(next - prev, wallDelta);
    if (forward) {
      // The first sample has no trustworthy origin. Keep only a short lead-in
      // so starting mid-video is not misreported as watching from zero.
      const from = wasSeen ? prev : Math.max(0, next - 2000);
      if (next > from) {
        session.watchedRanges = mergeRanges([...session.watchedRanges, { startMs: from, endMs: next }]);
        this.state.watchedRangesAll = mergeRanges([...(this.state.watchedRangesAll || []), { startMs: from, endMs: next }]);
      }
      session.forwardMs = (Number(session.forwardMs) || 0) + (next - prev);
      session.lastForwardPosition = next;
      if (session.durationMs > 0 && next >= session.durationMs - 3000) session.endArmed = true;
    }
    session.positionMs = next;
    session.playing = Boolean(playing);
    const reachedForward = session.lastForwardPosition === prev;
    const endedAtTail = Boolean(ended) && wasSeen && session.durationMs > 0 && next >= session.durationMs - 1500
      && next >= prev && reachedForward && plausibleAdvance(session.durationMs - prev, wallDelta);
    const endedNaturally = Boolean(ended) && (session.endArmed || endedAtTail);
    const loopedBack = Boolean(playing) && session.durationMs > 0
      && prev >= session.durationMs * 0.9 && next <= 2000 && next < prev
      && (session.endArmed || session.lastForwardPosition === prev);
    const reachedEnd = forward && session.durationMs > 0 && next >= session.durationMs;
    session.playingForward = forward;
    if (reportNow !== null) session.lastReportAtMs = reportNow;
    const natural = endedNaturally || loopedBack || reachedEnd;
    if (endedNaturally && session.durationMs > prev && plausibleAdvance(session.durationMs - prev, wallDelta)) {
      const tail = { startMs: prev, endMs: session.durationMs };
      session.watchedRanges = mergeRanges([...session.watchedRanges, tail]);
      this.state.watchedRangesAll = mergeRanges([...(this.state.watchedRangesAll || []), tail]);
    }
    if (natural) session.endArmed = false;
    return { ended: natural };
  }

  async updateConfig({ intervalSec, smartPointInterval, showDraft, autoFinalize } = {}) {
    this._ensureLoaded();
    if (intervalSec !== undefined && Number.isFinite(Number(intervalSec))) {
      this.state.config.recordIntervalSec = Math.max(5, Math.min(300, Math.round(Number(intervalSec))));
    }
    if (smartPointInterval !== undefined) this.state.config.smartPointInterval = smartPointInterval !== false;
    if (showDraft !== undefined) this.state.config.showDraft = showDraft !== false;
    if (autoFinalize !== undefined) this.state.config.autoFinalize = autoFinalize !== false;
    if (this.state.config.showDraft && this.state.phase === 'following' && !this._isFinalized()) await this._publishDraft();
    await this._save();
    return this.getStatus();
  }

  _eligibleEvidence() {
    const session = this.state.session;
    if (!session || !this.map) return [];
    const checkpointed = new Set([...(this.state.processedEvidenceIds || []), ...session.checkpointedEvidenceIds]);
    return this.ledger.activeEntries()
      .filter((entry) => entry.kind === 'cue' || entry.kind === 'transcript')
      .filter((entry) => midpointWatched(entry, session.watchedRanges))
      .filter((entry) => !checkpointed.has(entry.id))
      .filter((entry) => {
        const disposition = this.ledger.dispositionFor(entry.id);
        return disposition?.type === 'point' && this.map.getPoint(disposition.pointId)?.status === 'active';
      })
      .sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
  }

  _takeBatch(entries) {
    const maxChars = Math.max(500, Number(this.state.config.maxBatchChars) || 12000);
    const batch = [];
    let used = 0;
    for (const entry of entries) {
      const size = String(entry.text || '').length + 32;
      if (batch.length && used + size > maxChars) break;
      batch.push(entry);
      used += size;
    }
    return batch;
  }

  /**
   * Smart cadence: when chronological pending evidence crosses into a new
   * knowledge point, return the completed-point runs only. The new point's
   * evidence stays pending for its own later checkpoint.
   */
  _earlyBoundaryBatch(pending) {
    if (!pending.length) return [];
    const runs = [];
    for (const entry of pending) {
      const pointId = this.map.resolvePointId(this.ledger.dispositionFor(entry.id).pointId);
      if (!runs.length || runs[runs.length - 1].pointId !== pointId) runs.push({ pointId, entries: [entry] });
      else runs[runs.length - 1].entries.push(entry);
    }
    if (runs.length < 2) return [];
    return runs.slice(0, -1).flatMap((run) => run.entries);
  }

  _spendableForCheckpoint(estimate) {
    const cap = this.state.budget.softCap;
    if (cap === null || cap === undefined) return true;
    const reserve = Number(this.state.budget.reserveForFinalize) || 0;
    return this.state.budget.spent + estimate <= cap - reserve + 1e-9;
  }

  _canAffordFinal(estimate) {
    const cap = this.state.budget.softCap;
    if (cap === null || cap === undefined) return true;
    return this.state.budget.spent + estimate <= cap + 1e-9;
  }

  _cost(stage, result) {
    if (result?.cost !== null && result?.cost !== undefined) {
      const direct = Number(result.cost);
      if (Number.isFinite(direct) && direct >= 0) return direct;
    }
    const configured = Number(this.configCosts?.[stage]);
    return Number.isFinite(configured) && configured > 0 ? configured : 0;
  }

  get configCosts() {
    return this.ai.costs || {};
  }

  async tick({ nowMs = this.clock(), playing = null } = {}) {
    this._ensureLoaded();
    const session = this.state.session;
    if (!session) return { ok: false, reason: 'no-session' };
    const last = Number.isFinite(session.lastTickMs) ? session.lastTickMs : nowMs;
    const delta = Math.max(0, nowMs - last);
    session.lastTickMs = nowMs;
    const isPlaying = playing === null ? Boolean(session.playing) : Boolean(playing);
    session.playing = isPlaying;
    if (this.state.phase === 'following' && isPlaying) session.activePlayMs += delta;
    if (this.state.phase !== 'following' || !isPlaying || this.inflight || this.state.phase === 'finalizing') return { ok: true, idle: true };
    const intervalMs = this.state.config.recordIntervalSec * 1000;
    const pending = this._eligibleEvidence();
    if (!pending.length) return { ok: true, empty: true };
    const estimate = Number(this.configCosts.checkpoint) || 0;
    if (!this._spendableForCheckpoint(estimate)) {
      if (!this.state.budgetDegraded) {
        this.state.budgetDegraded = true;
        await this._save();
      }
      return { ok: false, reason: 'budget', degraded: true, status: this.getStatus() };
    }
    if (session.activePlayMs - session.lastAutoRequestPlayMs >= intervalMs) {
      return this._checkpoint({ auto: true, estimate });
    }
    if (this.state.config.smartPointInterval) {
      const minEarly = Math.max(15000, Math.floor(intervalMs / 2));
      if (session.activePlayMs - session.lastAutoRequestPlayMs >= minEarly) {
        const early = this._earlyBoundaryBatch(pending);
        if (early.length) return this._checkpoint({ auto: true, estimate, entries: early });
      }
    }
    return { ok: true, waiting: true };
  }

  async checkpointNow() {
    this._ensureLoaded();
    if (!['following', 'stopped'].includes(this.state.phase) || !this.state.session) return { ok: false, reason: 'not-following' };
    if (this.inflight) return { ok: false, reason: 'busy' };
    const pending = this._eligibleEvidence();
    if (!pending.length) return { ok: false, reason: 'empty' };
    const estimate = Number(this.configCosts.checkpoint) || 0;
    if (this.state.budgetDegraded || !this._spendableForCheckpoint(estimate)) {
      return { ok: false, reason: 'budget', opensBudget: true };
    }
    return this._checkpoint({ auto: false, estimate });
  }

  _checkpoint({ auto, estimate = 0, entries = null }) {
    if (this.inflight) return this.inflight;
    const task = (async () => {
      try {
        const pending = Array.isArray(entries) && entries.length ? entries : this._eligibleEvidence();
        const batch = this._takeBatch(pending);
        if (!batch.length) return { ok: false, reason: 'empty' };
        const session = this.state.session;
        if (auto) session.lastAutoRequestPlayMs = session.activePlayMs;
        const grouped = new Map();
        for (const entry of batch) {
          const pointId = this.map.resolvePointId(this.ledger.dispositionFor(entry.id).pointId);
          if (!grouped.has(pointId)) grouped.set(pointId, []);
          grouped.get(pointId).push(entry);
        }
        const processedIds = [];
        for (const [pointId, entries] of grouped) {
          const point = this.map.getPoint(pointId);
          if (!point || point.status !== 'active') continue;
          if (!this._spendableForCheckpoint(estimate)) {
            this.state.budgetDegraded = true;
            break;
          }
          const record = this.state.records[pointId] ||= { facts: [], status: 'planned', revision: 0 };
          const result = await this.ai.checkpoint({
            episodeId: this.episodeId, point: { id: point.id, title: point.title, objectives: point.objectives },
            evidence: entries, existingFacts: record.facts || [], signal: this.abort?.signal || null,
          });
          const allowed = new Set(entries.map((entry) => entry.id));
          const facts = Array.isArray(result?.facts) ? result.facts : [];
          const existingFactKeys = new Set((record.facts || []).map((fact) => `${fact.text}\u0000${(fact.evidenceIds || []).join(',')}`));
          for (const fact of facts) {
            const text = String(fact?.text || '').trim();
            if (!text) continue;
            const refs = Array.isArray(fact.evidenceIds) ? [...new Set(fact.evidenceIds.map(String))] : [];
            if (!refs.length || refs.some((id) => !allowed.has(id))) throw new Error('checkpoint fact references evidence outside its batch');
            const factKey = `${text}\u0000${refs.join(',')}`;
            if (existingFactKeys.has(factKey)) continue;
            existingFactKeys.add(factKey);
            record.facts.push({
              id: `fact-${++this.state.factSeq}`, kind: String(fact.kind || 'other'), text,
              evidenceIds: refs, ...(fact.condition ? { condition: String(fact.condition) } : {}),
            });
          }
          this.state.budget.spent += this._cost('checkpoint', result);
          processedIds.push(...entries.map((entry) => entry.id));
        }
        session.checkpointedEvidenceIds = [...new Set([...session.checkpointedEvidenceIds, ...processedIds])];
        this.state.processedEvidenceIds = [...new Set([...(this.state.processedEvidenceIds || []), ...processedIds])];
        if (processedIds.length) {
          if (this._isFinalized() || this.state.phase !== 'following') {
            // A published note stays frozen while a later follow session keeps drafts internal.
          } else {
            await this._publishDraft();
          }
        }
        await this._save();
        return { ok: true, processed: processedIds.length, factsAdded: processedIds.length > 0, status: this.getStatus() };
      } catch (error) {
        this.state.lastError = { stage: 'checkpoint', reason: String(error?.message || error) };
        await this._save();
        return { ok: false, reason: this.state.lastError.reason };
      } finally {
        this.inflight = null;
      }
    })();
    this.inflight = task;
    return task;
  }

  _evidenceWatermark(entries) {
    return hashValue(entries.map((entry) => `${entry.id}:${entry.revision}`).sort());
  }

  _watchedPointEvidence(pointId) {
    const ranges = this.state.watchedRangesAll?.length ? this.state.watchedRangesAll : (this.state.session?.watchedRanges || []);
    return this.ledger.activeEntries()
      .filter((entry) => midpointWatched(entry, ranges))
      .filter((entry) => {
        const disposition = this.ledger.dispositionFor(entry.id);
        return disposition?.type === 'point' && this.map.resolvePointId(disposition.pointId) === pointId;
      });
  }

  /**
   * Derive human-readable viewing scope from actual playback ranges. Full
   * wording is allowed only when every active teaching evidence midpoint was
   * watched and playback started at the course beginning.
   */
  _reviewScope() {
    const session = this.state.session;
    const rawRanges = this.state.watchedRangesAll?.length ? this.state.watchedRangesAll : (session?.watchedRanges || []);
    const ranges = mergeRanges(rawRanges || []);
    const allEvidence = this.ledger?.activeEntries().filter((entry) => entry.kind === 'cue' || entry.kind === 'transcript') || [];
    const pointEntries = allEvidence.filter((entry) => {
      const disposition = this.ledger.dispositionFor(entry.id);
      return disposition?.type === 'point' && this.map?.getPoint(this.map.resolvePointId(disposition.pointId))?.status === 'active';
    });
    const maxEvidenceMs = allEvidence.reduce((max, entry) => Math.max(max, Number(entry.endMs) || 0), 0);
    const totalMs = Math.max(Number(session?.durationMs) || 0, maxEvidenceMs);
    const clipped = ranges
      .map((range) => ({ startMs: Math.max(0, range.startMs), endMs: totalMs > 0 ? Math.min(totalMs, range.endMs) : range.endMs }))
      .filter((range) => range.endMs - range.startMs >= 500);
    const pointIds = new Set(pointEntries.map((entry) => this.map.resolvePointId(this.ledger.dispositionFor(entry.id).pointId)));
    const watchedIds = new Set(pointEntries.filter((entry) => midpointWatched(entry, ranges))
      .map((entry) => this.map.resolvePointId(this.ledger.dispositionFor(entry.id).pointId)));
    const missing = [];
    if (!clipped.length) {
      missing.push('尚未记录到有效观看片段');
    } else {
      if (ranges[0].startMs > 2000) missing.push('未观看开头');
      for (let index = 1; index < clipped.length; index += 1) {
        if (clipped[index].startMs - clipped[index - 1].endMs > 2000) {
          missing.push(`跳过 ${formatScopeClock(clipped[index - 1].endMs)}–${formatScopeClock(clipped[index].startMs)}`);
        }
      }
      if (totalMs > 0 && clipped[clipped.length - 1].endMs < totalMs - 2000) missing.push('未观看结尾');
    }
    const fullWatched = missing.length === 0 && pointEntries.length > 0
      && pointEntries.every((entry) => midpointWatched(entry, ranges))
      && ranges.length > 0 && ranges[0].startMs <= 2000;
    const shown = clipped.length ? clipped.map((range) => `${formatScopeClock(range.startMs)}–${formatScopeClock(range.endMs)}`).join('、') : '无';
    const line = fullWatched
      ? `已观看 ${shown}；本课知识点均已覆盖。`
      : `已观看 ${shown}${missing.length ? `；${missing.join('，')}` : ''}。`;
    return { fullWatched, ranges: clipped, totalMs, watchedPoints: watchedIds.size, totalPoints: pointIds.size, line };
  }

  _summaryBlock(summary) {
    const heading = summary.heading || (summary.fullWatched ? '全课重点' : '本轮重点');
    const scopeLine = summary.scopeLine ? `> [!info] 观看范围\n> ${summary.scopeLine}\n\n` : '';
    return `## ${heading}\n\n${scopeLine}${summary.markdown}`;
  }

  _pointNeedsWrite(point) {
    const localHash = this.map.localDependencyHash(point.id);
    const evidence = this._watchedPointEvidence(point.id);
    const evidenceKey = this._evidenceWatermark(evidence);
    const pipeline = this._pipelineKey();
    if (!evidence.length) {
      // Partial viewing: unwatched points stay mapped for a later session but
      // are never sent to the model with empty evidence.
      return { needs: false, skipped: true, evidence, localHash, evidenceKey, pipeline };
    }
    const staged = this.state.staged[point.id];
    if (staged && staged.localHash === localHash && staged.evidenceWatermark === evidenceKey && staged.pipeline === pipeline) return { needs: false, useStaged: true, staged, localHash, evidenceKey, evidence, pipeline };
    const record = this.state.records[point.id];
    if (record?.status === 'final' && record.localHash === localHash && record.evidenceWatermark === evidenceKey && record.pipeline === pipeline) {
      return { needs: false, useExisting: true, record, localHash, evidenceKey, evidence, pipeline };
    }
    return { needs: true, localHash, evidenceKey, evidence, pipeline };
  }

  _pipelineKey() {
    return `course-flow/1:${this.ai.modelName || 'default'}:${this.ai.promptVersion || 'p1'}`;
  }

  async _handleNaturalEndOnFinalized() {
    const dirty = [];
    for (const point of this.map.activePoints()) {
      const info = this._pointNeedsWrite(point);
      if (info.needs) dirty.push({ pointId: point.id, title: point.title, reason: 'new-evidence-or-map' });
    }
    this.state.pendingUpdate = dirty;
    this.state.phase = 'pending_update';
    if (this.state.session) this.state.session.playing = false;
    await this._save();
    return { ok: true, updatedNeeded: dirty.length, pendingUpdate: dirty, status: this.getStatus() };
  }

  async handleNaturalEnd({ nowMs = this.clock() } = {}) {
    this._ensureLoaded();
    if (!['following', 'stopped', 'pending_update'].includes(this.state.phase)) return { ok: false, reason: 'not-active' };
    if (this.state.session) { this.state.session.playing = false; this.state.session.lastTickMs = nowMs; }
    if (this.state.config.autoFinalize === false && !this._isFinalized()) {
      this.state.phase = 'stopped';
      await this._save();
      return { ok: true, autoFinalize: false, status: this.getStatus() };
    }
    if (this._isFinalized()) return this._handleNaturalEndOnFinalized();
    return this.finalize({ trigger: 'ended' });
  }

  async cancelFinalize() {
    this._ensureLoaded();
    if (this.state.phase !== 'finalizing') return false;
    this.abort?.abort();
    return true;
  }

  finalize({ trigger = 'manual', signal = null } = {}) {
    this._ensureLoaded();
    if (this.finalizeTask) return this.finalizeTask;
    if (!this.map) return Promise.resolve({ ok: false, reason: 'not-prepared', status: this.getStatus() });
    if (!['following', 'stopped', 'error', 'finalized', 'pending_update', 'pending_confirm'].includes(this.state.phase)) {
      return Promise.resolve({ ok: false, reason: 'invalid-state' });
    }
    if (this._isFinalized() && trigger === 'ended') return this._handleNaturalEndOnFinalized();
    this.finalizeTask = this._runFinalize({ trigger, signal }).finally(() => { this.finalizeTask = null; });
    return this.finalizeTask;
  }

  async _runFinalize({ trigger, signal }) {
    const previousPhase = this.state.phase;
    const controller = new AbortController();
    this.abort = controller;
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    this.state.phase = 'finalizing';
    this.state.lastError = null;
    this.state.lastTransient = '';
    if (this.state.session) this.state.session.playing = false;
    await this._save();
    try {
      // Let an in-flight checkpoint finish writing its facts before we take the
      // map/evidence snapshot for finalization. Its draft publish is suppressed
      // because the phase is already finalizing.
      if (this.inflight) await this.inflight;
      const watchedPointCount = this.map.activePoints().filter((point) => this._watchedPointEvidence(point.id).length > 0).length;
      if (!watchedPointCount) {
        this.state.phase = trigger === 'ended' ? 'stopped' : previousPhase === 'following' ? 'following' : previousPhase;
        this.state.lastTransient = '';
        await this._save();
        return { ok: false, reason: 'no-watched-content', status: this.getStatus() };
      }
      this.map.finalize();
      await this._save();
      const failed = [];
      for (const point of this.map.activePoints()) {
        if (controller.signal.aborted) throw Object.assign(new Error('finalize cancelled'), { name: 'AbortError' });
        const info = this._pointNeedsWrite(point);
        if (!info.needs) continue;
        const estimate = Number(this.configCosts.writePoint) || 0;
        if (!this._canAffordFinal(estimate)) {
          failed.push({ pointId: point.id, reason: 'budget' });
          continue;
        }
        const record = this.state.records[point.id] ||= { facts: [], status: 'planned', revision: 0 };
        const examples = this.map.examplesForPoint(point.id);
        const mustHaves = this.map.mustHaves || [];
        let result;
        try {
          result = await this.ai.writePoint({
            episodeId: this.episodeId, point: { id: point.id, title: point.title, objectives: point.objectives, category: point.category },
            evidence: info.evidence, facts: record.facts || [], mustHaves, examples, signal: controller.signal,
          });
        } catch (error) {
          if (isAbort(error, controller.signal)) throw error;
          failed.push({ pointId: point.id, reason: String(error?.message || error) });
          continue;
        }
        if (controller.signal.aborted) throw Object.assign(new Error('finalize cancelled'), { name: 'AbortError' });
        const markdown = String(result?.markdown || '').trim();
        if (!markdown) { failed.push({ pointId: point.id, reason: 'empty-point-markdown' }); continue; }
        this.state.budget.spent += this._cost('writePoint', result);
        const revision = Number(record.revision || 0) + 1;
        this.state.staged[point.id] = {
          pointId: point.id, localHash: info.localHash, evidenceWatermark: info.evidenceKey,
          pipeline: info.pipeline,
          markdown, keyTakeaways: Array.isArray(result.keyTakeaways) ? result.keyTakeaways.map(String).filter(Boolean) : [],
          evidenceRefs: Array.isArray(result.evidenceRefs) ? result.evidenceRefs.map(String) : [],
          gaps: Array.isArray(result.gaps) ? clone(result.gaps) : [], revision, status: 'staged',
          mapVersion: this.map.version, generatedAtMs: this.clock(),
        };
      }
      if (failed.length) {
        this.state.phase = 'error';
        this.state.lastError = { stage: 'finalize', reason: failed.some((item) => item.reason === 'budget') ? 'budget' : 'points-failed', failed };
        await this._save();
        return { ok: false, reason: this.state.lastError.reason, failed, status: this.getStatus() };
      }

      const effective = [];
      for (const point of this.map.activePoints()) {
        const staged = this.state.staged[point.id];
        const record = this.state.records[point.id];
        if (staged) effective.push({ point, record: staged });
        else if (record?.status === 'final') effective.push({ point, record });
      }
      if (effective.length !== watchedPointCount) {
        this.state.phase = 'error';
        this.state.lastError = { stage: 'finalize', reason: 'points-missing', failed: [] };
        await this._save();
        return { ok: false, reason: 'points-missing', status: this.getStatus() };
      }
      const coverage = this.ledger.coverage({ isPointId: (id) => Boolean(this.map.getPoint(id)) });
      const gaps = this.ledger.activeEntries()
        .filter((entry) => this.ledger.dispositionFor(entry.id)?.type === 'gap')
        .map((entry) => ({
          evidenceId: entry.id, startMs: entry.startMs, endMs: entry.endMs,
          reason: this.ledger.dispositionFor(entry.id)?.reason || '证据缺口',
        }));
      this.state.coverageReport = {
        generatedAtMs: this.clock(),
        mapVersion: this.map.version,
        totalCount: coverage.totalCount,
        assignedCount: coverage.assignedCount,
        gapCount: coverage.gapCount,
        unassignedCount: coverage.unassignedCount,
        coverageRatio: coverage.coverageRatio,
        complete: coverage.complete,
        gaps,
        points: effective.map(({ point, record }) => ({
          pointId: point.id, title: point.title, evidenceCount: this._watchedPointEvidence(point.id).length,
          status: 'final',
        })),
      };
      const reviewScope = this._reviewScope();
      this.state.reviewScope = reviewScope;

      const readBeforeSummary = await this.notes.read({ notePath: this.state.notePath, fileId: this.state.fileId, episodeId: this.episodeId });
      const currentRaw = readBeforeSummary?.raw ?? '';
      const summaryOwned = this.state.noteLedger?.blocks?.summary?.ownership === 'user';
      let summaryMarkdown = null;
      if (!summaryOwned) {
        const authoritativeBlocks = new Map(parseNote(currentRaw).blocks.map((node) => [node.id, node.content]));
        const ownedNow = new Map();
        for (const { point } of effective) {
          const ledgerBlock = this.state.noteLedger?.blocks?.[point.id];
          const actual = authoritativeBlocks.get(point.id);
          const changedBlock = actual !== undefined && ledgerBlock && hashContent(actual) !== ledgerBlock.hash;
          ownedNow.set(point.id, ledgerBlock?.ownership === 'user' || Boolean(changedBlock));
        }
        const summaryInputs = effective.map(({ point, record }) => {
          const owned = ownedNow.get(point.id);
          return {
            pointId: point.id, title: point.title,
            keyTakeaways: owned ? [] : (record.keyTakeaways || []),
            ...(owned ? { authoritativeMarkdown: authoritativeBlocks.get(point.id) || '' } : {}),
          };
        });
        const summarySourceHash = hashValue({
          points: effective.map(({ point, record }) => ({
            pointId: point.id,
            key: record.localHash || record.hash || null,
            revision: record.revision || null,
            markdownHash: hashContent(record.markdown || ''),
            owned: ownedNow.get(point.id) || false,
            authoritativeHash: ownedNow.get(point.id) ? hashContent(authoritativeBlocks.get(point.id) || '') : null,
          })),
          title: this.state.title,
          scope: { fullWatched: reviewScope.fullWatched, line: reviewScope.line },
        });
        const cachedSummary = this.state.summary && this.state.summary.sourceHash === summarySourceHash
          ? this.state.summary : null;
        if (cachedSummary) {
          summaryMarkdown = cachedSummary.markdown;
        } else {
          const estimate = Number(this.configCosts.summary) || 0;
          if (!this._canAffordFinal(estimate)) {
            this.state.phase = 'error';
            this.state.lastError = { stage: 'finalize', reason: 'budget', failed: [{ pointId: 'summary', reason: 'budget' }] };
            await this._save();
            return { ok: false, reason: 'budget', status: this.getStatus() };
          }
      const summaryResult = await this.ai.summary({
        episodeId: this.episodeId, noteTitle: this.state.title, points: summaryInputs,
        fullWatched: reviewScope.fullWatched, scopeLine: reviewScope.line, signal: controller.signal,
      });
          if (controller.signal.aborted) throw Object.assign(new Error('finalize cancelled'), { name: 'AbortError' });
          summaryMarkdown = String(summaryResult?.markdown || '').trim();
          if (!summaryMarkdown) {
            this.state.phase = 'error';
            this.state.lastError = { stage: 'finalize', reason: 'empty-summary' };
            await this._save();
            return { ok: false, reason: 'empty-summary', status: this.getStatus() };
          }
          this.state.budget.spent += this._cost('summary', summaryResult);
          this.state.stagedSummary = {
            markdown: summaryMarkdown, keyTakeaways: (summaryResult.keyTakeaways || []).map(String),
            generatedAtMs: this.clock(), sourceHash: summarySourceHash,
            fullWatched: reviewScope.fullWatched, heading: reviewScope.fullWatched ? '全课重点' : '本轮重点', scopeLine: reviewScope.line,
          };
        }
      }
      if (controller.signal.aborted) throw Object.assign(new Error('finalize cancelled'), { name: 'AbortError' });

      const targetBlocks = {};
      if (summaryMarkdown) {
        const summaryMeta = this.state.stagedSummary || this.state.summary || {};
        targetBlocks.summary = this._summaryBlock({ ...summaryMeta, markdown: summaryMarkdown });
      }
      for (const { point, record } of effective) targetBlocks[point.id] = `### ${point.title}\n\n${record.markdown}`;
      const composed = composeNote({
        raw: currentRaw, targetBlocks, ledger: this.state.noteLedger || readBeforeSummary?.ledger || null,
        notePath: this.state.notePath, stage: 'final', allowReplaceUserOwned: [],
      });
      if (composed.changed || !readBeforeSummary?.exists) {
        const committed = await this.notes.commit({
          episodeId: this.episodeId, notePath: this.state.notePath, fileId: this.state.fileId,
          expectedRaw: readBeforeSummary?.raw ?? null, exists: Boolean(readBeforeSummary?.exists), text: composed.text, reason: 'final',
        });
        if (committed?.fileId) this.state.fileId = committed.fileId;
      } else if (!this.state.fileId && readBeforeSummary?.fileId) {
        this.state.fileId = readBeforeSummary.fileId;
      }
      this.state.noteLedger = composed.ledger;
      const pendingSet = new Set(composed.pendingConfirm);
      for (const { point } of effective) {
        const staged = this.state.staged[point.id];
        if (!staged) continue;
        const previous = this.state.records[point.id] || {};
        this.state.records[point.id] = {
          ...staged, status: pendingSet.has(point.id) ? 'pending_confirm' : 'final', facts: previous.facts || [],
          revision: staged.revision,
        };
      }
      this.state.staged = {};
      if (this.state.stagedSummary) {
        this.state.summary = { ...this.state.stagedSummary };
        this.state.stagedSummary = null;
      }
      this.state.pendingConfirm = [...new Set(composed.pendingConfirm)];
      this.state.pendingUpdate = [];
      this.state.finalizedAtMs = this.clock();
      this.state.lastTransient = '已保存';
      this.state.budgetDegraded = false;
      this.state.phase = this.state.pendingConfirm.length ? 'pending_confirm' : 'finalized';
      await this._save();
      return { ok: true, pendingConfirm: this.state.pendingConfirm, rendered: composed.rendered, status: this.getStatus() };
    } catch (error) {
      if (isAbort(error, controller.signal)) {
        this.state.phase = previousPhase === 'following' ? 'stopped' : previousPhase;
        this.state.lastError = null;
        await this._save();
        return { ok: false, cancelled: true, status: this.getStatus() };
      }
      this.state.phase = 'error';
      this.state.lastError = { stage: 'finalize', reason: String(error?.message || error) };
      await this._save();
      return { ok: false, reason: this.state.lastError.reason, status: this.getStatus() };
    } finally {
      this.abort = null;
    }
  }

  async resolvePendingConfirm(pointId, action = 'keep') {
    this._ensureLoaded();
    const id = this.map?.resolvePointId(pointId) || pointId;
    if (!this.state.pendingConfirm.includes(id)) return { ok: false, reason: 'not-pending' };
    if (action === 'keep') {
      const read = await this.notes.read({ notePath: this.state.notePath, fileId: this.state.fileId, episodeId: this.episodeId });
      const block = parseNote(read?.raw || '').blocks.find((node) => node.id === id);
      this.state.pendingConfirm = this.state.pendingConfirm.filter((item) => item !== id);
      if (this.state.noteLedger?.blocks?.[id]) {
        this.state.noteLedger.blocks[id].ownership = 'user';
        this.state.noteLedger.blocks[id].stage = 'final';
      }
      if (block) {
        const previous = this.state.records[id] || {};
        this.state.records[id] = {
          ...previous, status: 'final', markdown: block.content, keyTakeaways: [], evidenceRefs: [],
          revision: Number(previous.revision || 0), userOwned: true,
        };
      }
      this.state.phase = this.state.pendingConfirm.length ? 'pending_confirm' : 'finalized';
      await this._save();
      return { ok: true, action: 'keep', status: this.getStatus() };
    }
    if (action !== 'replace') return { ok: false, reason: 'unsupported-action' };
    const staged = this.state.staged[id] || this.state.records[id];
    if (!staged?.markdown) return { ok: false, reason: 'no-staged-final' };
    const read = await this.notes.read({ notePath: this.state.notePath, fileId: this.state.fileId, episodeId: this.episodeId });
    const targetBlocks = {};
    if (this.state.summary) targetBlocks.summary = this._summaryBlock(this.state.summary);
    for (const point of this.map.activePoints()) {
      const record = point.id === id ? staged : (this.state.records[point.id] || this.state.staged[point.id]);
      if (record?.markdown) targetBlocks[point.id] = `### ${point.title}\n\n${record.markdown}`;
    }
    const composed = composeNote({
      raw: read?.raw ?? '', targetBlocks, ledger: this.state.noteLedger,
      notePath: this.state.notePath, stage: 'final', allowReplaceUserOwned: [id],
    });
    await this.notes.commit({ episodeId: this.episodeId, notePath: this.state.notePath, fileId: this.state.fileId, expectedRaw: read?.raw ?? null, exists: Boolean(read?.exists), text: composed.text, reason: 'confirm-replace' });
    this.state.noteLedger = composed.ledger;
    const replacedRecord = this.state.records[id] || {};
    this.state.records[id] = { ...replacedRecord, ...staged, status: 'final' };
    this.state.summary = null;
    this.state.stagedSummary = null;
    this.state.pendingConfirm = this.state.pendingConfirm.filter((item) => item !== id);
    this.state.phase = this.state.pendingConfirm.length ? 'pending_confirm' : 'finalized';
    await this._save();
    if (!this.state.pendingConfirm.length) {
      // The first summary described the preserved user draft. Re-select the
      // summary from the replacement final body before reporting completion.
      const refreshed = await this.finalize({ trigger: 'manual' });
      if (refreshed?.status) return { ok: true, action: 'replace', status: refreshed.status };
    }
    return { ok: true, action: 'replace', status: this.getStatus() };
  }

  async updateBudget({ softCap, reserveForFinalize } = {}) {
    this._ensureLoaded();
    if (softCap !== undefined) {
      const value = Number(softCap);
      this.state.budget.softCap = Number.isFinite(value) && value >= 0 ? value : this.state.budget.softCap;
    }
    if (reserveForFinalize !== undefined) this.state.budget.reserveForFinalize = Math.max(0, Number(reserveForFinalize) || 0);
    if (this.state.budgetDegraded && this.state.phase === 'following') {
      const estimate = Number(this.configCosts.checkpoint) || 0;
      if (this._spendableForCheckpoint(estimate)) this.state.budgetDegraded = false;
    }
    await this._save();
    return this.getStatus();
  }

  async renameNote({ newPath, fileId = undefined } = {}) {
    this._ensureLoaded();
    if (!newPath) throw new Error('newPath is required');
    const oldPath = this.state.notePath;
    this.state.notePath = newPath;
    if (fileId !== undefined) this.state.fileId = fileId;
    if (this.state.noteLedger) this.state.noteLedger.notePath = newPath;
    await this._save();
    return { oldPath, newPath, fileId: this.state.fileId };
  }

  async handleTargetDeleted() {
    this._ensureLoaded();
    this.abort?.abort();
    if (this.state.session) this.state.session.playing = false;
    if (this.state.phase === 'finalizing') {
      // The in-flight task observes the abort and rolls back without writing.
      if (this.finalizeTask) await this.finalizeTask;
    }
    this.state.notePath = '';
    this.state.fileId = null;
    this.state.phase = 'stopped';
    this.state.lastError = { stage: 'target-deleted', reason: 'course note was deleted; evidence and staged drafts preserved' };
    await this._save();
    return this.getStatus();
  }
}

module.exports = { CourseFlowEngine, STATUS_LABELS, midpointWatched, mergeRanges };
