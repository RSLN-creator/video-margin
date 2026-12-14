'use strict';

/**
 * @role Coordinate durable segment processing from evidence capture to note commit.
 * @flow EvidenceBuilder→AssetStore→JobStore→AI→Assembler→NoteCommit.
 * @invariant Model success is not commit; failed tasks remain recoverable; jobId processing is idempotent.
 * @safety Resume repairs state only; BLOCKED is manual-only; truncated output is never auto-split or partially committed.
 */

const { createHash } = require('node:crypto');
const { courseAssetKey } = require('../domain/asset-key');
const coverageAuditLib = require('../domain/coverage-audit');
const writingDensity = require('../domain/writing-density');
const followContext = require('../domain/follow-context');
const { estimateInputTokens } = require('../ai/model-capabilities');
const { modelCost } = require('../pricing');
const { retrieveRelevantTranscriptEvidence, isHistoricalEntry } = require('../domain/transcript-retrieval');
const { buildSemanticTimelineEntries } = require('../domain/semantic-timeline');
const visualDiagnostics = require('./visual-diagnostics');
const outlineLib = require('../ai/course-outline');
const courseSummaryLib = require('../ai/course-summary');
const courseRewriteLib = require('../ai/course-rewrite');
const { dropExistingEmbeds } = require('../note/visual-embedder');
const { findInFlightCovering, isInFlightJobStatus, uncoveredRanges } = require('../domain/coverage-index');
const audioEvidenceLib = require('../domain/audio-evidence');

const {
  JOB_STATUS,
  BLOCK_REASON,
  ERROR_KIND,
  validateEvidenceBundle,
  validateNoteDraft,
  normalizeTranscripts,
} = require('../contracts');

/** Hash the note body to verify that the pre-generation snapshot still matches at commit time. */
const digest = (text) => createHash('sha256').update(String(text ?? '').replace(/\r\n/g, '\n')).digest('hex');
/** Test interval overlap using half-open ranges so only evidence intersecting a new content slice is retained. */
function intersectsRanges(startMs, endMs, ranges) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return false;
  return ranges.some((range) => startMs < range.endMs && endMs > range.startMs);
}

/** Keep original timestamps for repeated image appearances only when they fall inside the newly added time slice. */
function samplesInRanges(samples, ranges) {
  return (Array.isArray(samples) ? samples : []).flatMap((sample) => {
    if (!sample || !Number.isSafeInteger(sample.t) || sample.t < 0) return [];
    const sourceTimes = Array.isArray(sample.sourceTimes) && sample.sourceTimes.length
      ? sample.sourceTimes
      : [sample.t];
    const retained = [...new Set(sourceTimes.filter((time) => Number.isSafeInteger(time)
      && time >= 0 && ranges.some((range) => time >= range.startMs && time < range.endMs)))]
      .sort((a, b) => a - b);
    if (!retained.length) return [];
    return [{ ...sample, t: retained[0], sourceTimes: retained }];
  }).sort((a, b) => a.t - b.t);
}

/** Keep subtitle/ASR cues that overlap the new range; preserve original text and timestamps for cues crossing a boundary. */
function timedEvidenceInRanges(items, ranges) {
  return (Array.isArray(items) ? items : []).filter((item) =>
    intersectsRanges(Number(item?.startMs), Number(item?.endMs), ranges));
}

/** Clone each field into a plain-data snapshot because the persisted tree rejects shared object references. */
function copyMediaRanges(ranges) {
  return (Array.isArray(ranges) ? ranges : []).map((range) => ({
    startMs: range.startMs,
    endMs: range.endMs,
  }));
}

function copyAudioSegments(segments) {
  return (Array.isArray(segments) ? segments : []).map((segment) => ({
    audioPath: segment.audioPath,
    range: {
      startMs: segment.range.startMs,
      endMs: segment.range.endMs,
    },
  }));
}



const DEFAULT_RETRY_BACKOFF_MS = 800;
const MAX_RETRY_BACKOFF_MS = 30_000;

/** Missing evidence means a referenced asset no longer exists on disk, not merely that it is temporarily unavailable. */
class EvidenceUnavailable extends Error {
  constructor(message, blockReason = BLOCK_REASON.EVIDENCE_MISSING) {
    super(message);
    this.name = 'EvidenceUnavailable';
    this.blockReason = blockReason;
  }
}

/**
 * This error represents a temporarily unavailable environment; the job is intact and may succeed on retry.
 *
 * Keep it separate from AUTH/BALANCE (configuration problems) and BAD_REQUEST (invalid requests or code defects):
 * Configuration/request errors require user or code changes; environment failures may recover without changing the job.
 * After automatic retries are exhausted, retain these jobs as BLOCKED rather than FAILED.
 */
const RETRYABLE_KINDS = new Set([
  ERROR_KIND.NETWORK,
  ERROR_KIND.TIMEOUT,
  ERROR_KIND.RATE_LIMIT,
  ERROR_KIND.SERVER,
  ERROR_KIND.EMPTY,
]);

/** Collect valid evidence IDs used to validate evidenceRefs returned by the model. */
function evidenceIdsOf(bundle) {
  const ids = new Set();
  for (const cue of bundle?.subtitles ?? []) ids.add(cue.id);
  for (const frame of bundle?.frames ?? []) ids.add(frame.evidenceId);
  for (const t of bundle?.transcripts ?? []) ids.add(t.id);
  return ids;
}

/**
 * Derive a readable course identifier from the media fingerprint as a fallback for the prompt's course context.
 *
 * Use only fields already present in the fingerprint (videoId, pageId, sourceKey); do not make another network request.
 * The goal is to identify the current video and part for the model, not to retrieve a human-readable title.
 * A full title would require network access and must not be fetched from the commit path.
 */
function transcriptArchiveCourseId(job) {
  if (job?.media?.provider === 'bilibili' && job?.media?.videoId) {
    return 'bilibili:' + job.media.videoId;
  }
  return job?.courseId;
}

/** Milliseconds to mm:ss, used only for the leading marker of full-history transcript lines. */
function formatClock(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function titleFromMedia(media) {
  if (!media) return '';
  const sourceKey = String(media.sourceKey || '');
  // videoId is optional in the fingerprint; capture-bridge may derive it from sourceKey.
  // Parse sourceKey as a fallback so a missing upstream videoId does not become an empty identifier.
  const fromKey = /^(?:bilibili:)?(BV[0-9A-Za-z]{10})(?:#(.+))?$/.exec(sourceKey);
  const videoId = media.videoId || fromKey?.[1] || '';
  const pageId = media.pageId || fromKey?.[2] || '';
  if (videoId) return pageId ? `${videoId} P${pageId}` : String(videoId);
  // For local files such as vault:course/video.mp4, use the filename as the readable identifier.
  const tail = sourceKey.split(/[\\/:]/).filter(Boolean).pop() || '';
  return tail;
}

const SCREEN_NARRATION_PATTERN = /(左图|右图|上图|下图|图中|画面中|画面里|画面显示|画面底部|画面切到|画面切换|画面给出|本段画面|本段字幕|截图中|本图中|两幅图|如图所示|见左图|见右图)/g;
const META_BOILERPLATE_PATTERN = /(不新增正文|无关字幕说明|待核实事项|字幕(?:内容)?与.{0,16}无关|与.{0,12}(?:课程|模拟电子技术).{0,6}无关)/g;

function normalizeQualityText(text) {
  return String(text || '')
    .replace(/!\[\[[^\]]*\]\]/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)、]\s*)/gm, '')
    .replace(/[*_`~>#|]/g, '')
    .replace(/\s+/g, '')
    .replace(/[，。；：、！？,.;:!?（）()"'“”‘’]/g, '')
    .toLowerCase();
}

/**
 * Find quality defects that must trigger a bounded rewrite before a draft may reach the note.
 * This catches screen-position narration, subtitle/meta boilerplate, and paragraphs already in the note.
 */
function findDraftQualityIssues(draft, existingMarkdown = '') {
  const markdown = String(draft?.markdown || '');
  const issues = [];
  const screenHits = [...new Set(markdown.match(SCREEN_NARRATION_PATTERN) || [])];
  if (screenHits.length) issues.push(`出现看图说话/画面方位词：${screenHits.slice(0, 8).join('、')}`);
  const metaHits = [...new Set(markdown.match(META_BOILERPLATE_PATTERN) || [])];
  if (metaHits.length) issues.push(`出现无关字幕/待核实事项等元说明：${metaHits.slice(0, 6).join('、')}`);
  if (/^#{1,6}\s*(?:待核实事项|无关字幕说明|待核实|无关内容)\s*$/m.test(markdown)) {
    issues.push('出现空白或元说明章节标题');
  }
  const existing = new Set();
  for (const block of String(existingMarkdown || '').split(/\n\s*\n/)) {
    if (/^\s*(?:#|\$\$|>|\||!\[)/.test(block.trim())) continue;
    const normalized = normalizeQualityText(block);
    if (normalized.length >= 24) existing.add(normalized);
  }
  const seenDraft = new Set();
  for (const block of markdown.split(/\n\s*\n/)) {
    const trimmed = block.trim();
    if (!trimmed || /^(?:#|\$\$|>|\||!\[)/.test(trimmed)) continue;
    const normalized = normalizeQualityText(trimmed);
    if (normalized.length < 24) continue;
    if (existing.has(normalized)) {
      issues.push(`正文与前文已有段落重复：${trimmed.slice(0, 40)}…`);
      break;
    }
    if (seenDraft.has(normalized)) {
      issues.push(`本段正文内部重复：${trimmed.slice(0, 40)}…`);
      break;
    }
    seenDraft.add(normalized);
  }
  const claims = Array.isArray(draft?.uncertainClaims) ? draft.uncertainClaims : [];
  const claimText = claims.map((item) => String(item?.claim || '')).join('\n');
  const claimHits = [...new Set(claimText.match(SCREEN_NARRATION_PATTERN) || [])];
  if (claimHits.length) issues.push(`待核实项仍以画面方位指代：${claimHits.slice(0, 6).join('、')}`);
  return issues;
}

/**
 * @role Return the existing body from the managed lesson-notes section as no-rewrite context.
 * @scope Exclude frontmatter and unrelated user-authored sections from the prompt budget.
 * @owner domain/follow-context.js; kept here as a compatibility export for existing callers/tests.
 */
const previousBody = followContext.noteBody;

class PipelineCoordinator {
  /**
   * @param {object} deps
   * @param {object} deps.jobStore JobStore instance (the single source of persisted jobs)
   * @param {object} deps.assetStore AssetStore instance
   * @param {object} deps.model            { generate(request) → {raw, finishReason, usage} }
   * @param {object} deps.assembler        { normalizeSection, assembleBlock, mergeIntoNote, validateAssembly }
   * @param {object} deps.context          { applyDelta, buildContextView }
   * @param {object} deps.notes Note persistence adapter: { read(file), commit(file, raw, text) }
   * @param {object} deps.evidence         { selectFrames, buildSequence, frameOrderInSequence, splitAtEvidenceBoundary }
   * @param {object} deps.parser           { parseDraft }
   * @param {object} deps.retry            { classifyError, nextAction }
   * @param {object} deps.prompt           { buildSystemPrompt, buildUserMessage, PROMPT_VERSION, preferenceHash }
   * @param {() => (string|{customPrompt?:string})} [deps.getPreferences]
   * User writing-preference provider. This module does not read settings directly;
   * the composition layer (adapters/obsidian-pipeline.js) reads settings and injects the provider.
   * When no provider is configured, no preference section is added to the request.
   * A missing preference source is equivalent to an empty custom preference, not an implicit fallback.
   * Accept a string or { customPrompt }; settings currently store a string but the provider may later expose multiple preference dimensions.
   * Supporting both shapes avoids silent failures caused by mismatched field names.
     * @param {() => string} [deps.getOutputLanguage] Independent output-language provider
   * @param {() => string} [deps.getContextStrategy] Context strategy provider (compact / balanced / full)
   * @param {(state:object) => void} [deps.onState] State snapshot callback for the UI
   * @param {(error:Error) => void} [deps.onStateError] Callback for snapshot errors
   * @param {(ms:number) => Promise<void>} [deps.sleep]
   */
  constructor(deps) {
    const required = ['jobStore', 'model', 'assembler', 'context', 'notes', 'evidence', 'parser', 'retry', 'prompt'];
    for (const key of required) {
      if (!deps || !deps[key]) throw new Error(`PipelineCoordinator 缺少依赖：${key}`);
    }
    /**
     * @invariant Sanitizer and stripEmbeds are required; absence must never pass unverified embeds through.
     * @failure Validate wiring at construction, before capture or commit.
     */
    if (!deps.embedSanitizer || typeof deps.embedSanitizer.sanitizeEmbeds !== 'function') {
      throw new Error('PipelineCoordinator 缺少依赖：embedSanitizer（引用白名单过滤，不可省略）');
    }
    if (typeof deps.embedSanitizer.stripEmbeds !== 'function') {
      // Fallback must strip unverified embeds while preserving note text.
      throw new Error('PipelineCoordinator 缺少依赖：embedSanitizer.stripEmbeds（过滤异常时的兜底剥离）');
    }
    Object.assign(this, deps);
    /** Model cost cap per note in CNY; generation stops once exceeded so one note cannot burn budget. */
    this.costCapCny = Number.isFinite(deps.costCapCny) ? deps.costCapCny : 2;
    // Serialize ingest decisions through enqueue so simultaneous seek/replay events
    // cannot both miss an in-flight job before either one reaches the job store.
    this.ingestTail = Promise.resolve();
    /** Cache one course outline per course; cache an empty result after failure to avoid repeated model charges. */
    this.outlineCache = new Map();
    /** Per-video/course outline diagnostics: pending | ready | fallback | skipped. */
    this.outlineStatus = new Map();
    this.sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.onState = deps.onState || (() => {});
    this.onStateError = typeof deps.onStateError === 'function' ? deps.onStateError : null;
    /** Mutex flag indicating that one drain task is currently processing. */
    this.running = false;
    /** Number of segments currently waiting on a model request; used by the UI's generating state. */
    this.generating = 0;
    /** Stop dequeuing after dispose; this is distinct from cancelling an individual job. */
    this.stopped = false;
    /** Promise for the active drain loop, enforcing single concurrency. */
    this.draining = null;
    /** Lifecycle signal used to abort in-flight requests during dispose while keeping jobs queued for recovery. */
    this.abort = new AbortController();
    /** Job currently being processed so user cancellation can target the correct request. */
    this.active = null;
    /** Job IDs explicitly cancelled by the user; keep them separate from unload interruptions. */
    this.cancelRequested = new Set();
    this.stateErrors = [];
    /**
     * Invalid image references removed from model output. Keep these as diagnostic evidence of attempted path escape.
     * Cap the diagnostic list at 50 entries; it is troubleshooting metadata, not an unbounded audit log.
     */
    this.embedViolations = [];
  }

  /**
   * Read and normalize the user's writing-preference text.
   *
   * Design constraints:
   * 1. Do not swallow errors. Record preference-read failures in stateErrors and return an empty string.
   * Treating a read error as no preference would make saved settings appear ineffective without any diagnostic.
   * This was the user-visible failure mode tracked by F-02.
   * 2. Read the preference for every generation so newly saved changes apply to the next segment.
   * Caching it during construction would unexpectedly require a plugin restart.
   * 3. This module never reads settings; the composition layer injects the preference source.
   */
  readPreferences() {
    const source = this.getPreferences;
    if (typeof source !== 'function') return '';
    let raw;
    try {
      raw = source();
    } catch (error) {
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      return '';
    }
    // Accept both supported shapes: settings.prompt is currently a string but may later become an object.
    const text = raw && typeof raw === 'object' ? raw.customPrompt : raw;
    return this.prompt.normalizePreference
      ? this.prompt.normalizePreference(text)
      : String(text ?? '').replace(/\r\n/g, '\n').trim();
  }

  /**
   * Output language is independent of writing preferences; record read failures and safely fall back to the default language.
   */
  readOutputLanguage() {
    let value;
    try {
      value = typeof this.getOutputLanguage === 'function'
        ? this.getOutputLanguage()
        : this.prompt.DEFAULT_OUTPUT_LANGUAGE || 'zh-CN';
    } catch (error) {
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      value = this.prompt.DEFAULT_OUTPUT_LANGUAGE || 'zh-CN';
    }
    return this.prompt.normalizeOutputLanguage
      ? this.prompt.normalizeOutputLanguage(value)
      : String(value || 'zh-CN');
  }

  /**
   * @role Read the context strategy (compact / balanced / full); unknown values fall back to DEFAULT_CONTEXT_STRATEGY (full).
   * @invariant Read the value for each generation; caching it at construction would make a plugin restart unexpectedly necessary after settings change.
   * @failure If getContextStrategy is missing or throws, record the error in stateErrors and fall back to full without interrupting the segment.
   */
  readContextStrategy() {
    let value;
    try {
      value = typeof this.getContextStrategy === 'function' ? this.getContextStrategy() : undefined;
    } catch (error) {
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      value = undefined;
    }
    return followContext.normalizeContextStrategy(value);
  }

  /**
   * Return a read-only snapshot of the currently effective writing preferences for the settings preview.
   *
   * This makes it possible to distinguish an unapplied preference from a model that did not follow it.
   * Return the exact preference section injected into the request so the preview matches production behavior.
   * The value shown here is generated by the same implementation used by the request builder.
   * This turns preference application into a verifiable state rather than a guess.
   *
   * Return the hash as well so it can be compared with preferenceHash in the Job ledger.
   * This confirms which preference version produced a given note.
   */
  describePreferences() {
    const customPrompt = this.readPreferences();
    const section = this.prompt.buildPreferenceSection
      ? this.prompt.buildPreferenceSection(customPrompt)
      : '';
    const outputLanguage = this.readOutputLanguage();
    const outputLanguageSection = this.prompt.buildOutputLanguageSection
      ? this.prompt.buildOutputLanguageSection(outputLanguage)
      : '';
    return {
      promptVersion: this.prompt.PROMPT_VERSION,
      customPrompt,
      outputLanguage,
      outputLanguageSection,
      preferenceHash: this.prompt.preferenceHash
        ? this.prompt.preferenceHash(customPrompt)
        : null,
      /** Exact preference text injected into the user message (empty when no custom preference is set). */
      section,
      /** System-prompt length; it should remain stable so preference edits do not invalidate the shared cache key. */
      systemChars: this.prompt.buildSystemPrompt().length,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Capture and evidence ingestion */
  /* ------------------------------------------------------------------ */

  /**
   * Persist semantic-to-media anchors only after the Markdown note is committed.
   *
   * The model provides evidence references, never timestamps. The builder resolves
   * every reference against this job's own evidence bundle and derives source times.
   */
  async recordSemanticTimeline(job, draft = job?.draft) {
    if (!this.semanticTimelineStore
      || typeof this.semanticTimelineStore.appendMany !== 'function') {
      return { appended: 0, skipped: true };
    }
    if (!draft || typeof draft !== 'object') {
      throw new Error('semantic timeline cannot be reconstructed because the committed job has no saved draft');
    }
    const built = buildSemanticTimelineEntries({ job, draft, recordedAtMs: Date.now() });
    const courseId = transcriptArchiveCourseId(job);
    if (typeof courseId !== 'string' || !courseId.trim()
      || typeof (job?.targetPath ?? job?.evidence?.targetPath) !== 'string') {
      throw new Error('semantic timeline is missing a stable course or target-note identity');
    }
    const hasSemanticUnits = ['concepts', 'formulas', 'examples']
      .some((key) => Array.isArray(draft.contextDelta?.[key]) && draft.contextDelta[key].length > 0);
    if (built.reason && hasSemanticUnits) {
      throw new Error('semantic timeline cannot resolve committed direct evidence: ' + built.reason);
    }
    const result = await this.semanticTimelineStore.appendMany({
      courseId,
      entries: built.entries,
    });
    // Marker is written after the shard. If this patch fails, COMMITTING recovery
    // safely retries the same deterministic entries and then writes the marker.
    if (typeof this.jobStore?.patch === 'function' && job?.jobId) {
      await this.jobStore.patch(job.jobId, {
        semanticTimelineRecordedAtMs: Date.now(),
        semanticTimelineRejectedCount: built.rejected,
      });
    }
    return { ...result, rejected: built.rejected };
  }

  /**
   * Backfill timeline events from retained committed jobs without rerunning models.
   * JobStore retention bounds what can be backfilled; new events are archived permanently.
   */
  async backfillSemanticTimeline({ courseId, targetPath } = {}) {
    if (!this.semanticTimelineStore || typeof this.semanticTimelineStore.appendMany !== 'function') {
      return { scanned: 0, appended: 0, skipped: true, errors: [] };
    }
    if (typeof courseId !== 'string' || !courseId.trim()
      || typeof targetPath !== 'string' || !targetPath.trim()) {
      throw new Error('backfillSemanticTimeline requires courseId and targetPath');
    }
    if (typeof this.jobStore?.all !== 'function') {
      throw new Error('JobStore does not support committed timeline backfill');
    }
    const jobs = await this.jobStore.all();
    let scanned = 0;
    let appended = 0;
    let rejected = 0;
    const errors = [];
    for (const job of jobs) {
      if (job?.status !== JOB_STATUS.COMMITTED
        || (job.targetPath ?? job.evidence?.targetPath) !== targetPath
        || transcriptArchiveCourseId(job) !== courseId
        || job.semanticTimelineRecordedAtMs) continue;
      scanned += 1;
      try {
        const result = await this.recordSemanticTimeline(job, job.draft);
        appended += result.appended || 0;
        rejected += result.rejected || 0;
      } catch (error) {
        errors.push({ jobId: job.jobId, message: error?.message || String(error) });
      }
    }
    return { scanned, appended, rejected, errors };
  }

  /**
   * Persist the time ranges successfully written to Markdown in the course coverage index.
   *
   * The job is still COMMITTING when this method runs. Persist all new coverage ranges
   * atomically before changing the job to COMMITTED. This ensures concurrent ingest
   * always sees either the in-flight job or committed coverage, avoiding a race window
   * in which the same course interval could be queued twice.
   *
   * Failed, BLOCKED, or uncommitted jobs must never enter coverage. Recording unwritten
   * content would permanently prevent the user from processing that segment again.
   */
  async recordCoverage(job) {
    if (!this.coverage
      || (typeof this.coverage.appendMany !== 'function' && typeof this.coverage.append !== 'function')) return null;
    const targetPath = job.targetPath ?? job.evidence?.targetPath ?? null;
    if (!targetPath || !job.media || !job.range) return null;
    const ranges = Array.isArray(job.coverageRanges) && job.coverageRanges.length
      ? job.coverageRanges
      : [job.range];
    const entries = ranges.map((range) => ({
      media: job.media,
      targetPath,
      range,
      // A job may contain multiple disjoint new ranges; stable child IDs make each range idempotent across recovery.
      jobId: ranges.length === 1
        ? job.jobId
        : `${job.jobId}:coverage:${range.startMs}-${range.endMs}`,
      parentJobId: ranges.length > 1 ? job.jobId : null,
      committedAtMs: Date.now(),
    }));
    // Persist multiple ranges in one atomic coverageStore operation to avoid a partial index after a crash.
    let result;
    if (typeof this.coverage.appendMany === 'function') {
      result = await this.coverage.appendMany(entries);
    } else {
      if (entries.length > 1) {
        throw new Error('覆盖索引不支持 appendMany，拒绝非原子记录多个新增时间片');
      }
      // Keep the single-range path for legacy lightweight tests and adapters; production stores expose appendMany.
      result = await this.coverage.append(entries[0]);
    }

    // Record the confirmation time only after coverage is fully persisted. If the Job patch fails, resume can replay appendMany by stable range jobId without duplicates.
    // The coverage store operation is idempotent, so replaying appendMany cannot create duplicate entries.
    if (typeof this.jobStore.patch === 'function') {
      await this.jobStore.patch(job.jobId, {
        coverageRecordedAtMs: Date.now(),
      });
    }
    return result;
  }

  /**
   * @role Decide whether a coverage record may still suppress a segment: the target note must still exist.
   * @invariant Not knowing the answer must not suppress new work. A false "still covered" loses lesson content
   *   permanently, while a false "re-record it" only costs one extra generation; prefer the latter.
   * @failure A read error counts as "cannot confirm" and returns false. An adapter with no read() at all keeps
   *   the legacy behaviour (true) because those lightweight harnesses never model note deletion.
   */
  async targetNoteExists(targetPath) {
    if (!targetPath) return false;
    if (!this.notes || typeof this.notes.read !== 'function') return true;
    try {
      const raw = await this.notes.read(targetPath);
      return raw !== null && raw !== undefined;
    } catch (error) {
      // A read failure is not proof of deletion, but it also is not proof of presence.
      // Re-generating is recoverable; silently dropping the segment is not.
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      return false;
    }
  }

  /**
   * @role Reconcile a note's coverage records against its current Markdown body without modifying either.
   * @invariant Never delete records here. Missing entries may represent user edits and require explicit UI confirmation.
   * @failure Return ok:false when the note or coverage store is unavailable; never interpret an empty result as success.
   */
  async auditCoverage(targetPath) {
    if (!targetPath || typeof targetPath !== 'string') {
      return { ok: false, reason: '需要目标笔记路径' };
    }
    if (!this.coverage || typeof this.coverage.all !== 'function') {
      return { ok: false, reason: '覆盖索引未装配' };
    }
    if (!this.jobStore || typeof this.jobStore.all !== 'function') {
      return { ok: false, reason: '任务账本未装配' };
    }
    if (!this.notes || typeof this.notes.read !== 'function') {
      return { ok: false, reason: '笔记接口未装配' };
    }
    const note = await this.notes.read(targetPath);
    if (note === null || note === undefined) {
      return { ok: false, reason: '目标笔记不存在' };
    }
    const [records, jobs] = await Promise.all([this.coverage.all(), this.jobStore.all()]);
    const result = coverageAuditLib.auditCoverage({
      records,
      jobs,
      noteMarkdown: note,
      targetPath,
    });
    return { ok: true, targetPath, ...result };
  }

  /**
   * @role Clear stale coverage only after explicit user confirmation and a fresh reconciliation against the current note.
   * @invariant Delete only job IDs still classified as missing; leave present and unknown entries untouched.
   * @failure Return ok:false when no stale entries remain, avoiding accidental deletion.
   */
  async clearStaleCoverage(targetPath, jobIds) {
    if (!this.coverage || typeof this.coverage.removeByJobIds !== 'function') {
      return { ok: false, reason: '覆盖索引不支持选择性清除' };
    }
    const audit = await this.auditCoverage(targetPath);
    if (!audit.ok) return audit;
    const allowed = new Set(audit.summary.missingJobIds.map(String));
    const ids = [...new Set((Array.isArray(jobIds) ? jobIds : [])
      .map(String)
      .filter((id) => allowed.has(id)))];
    if (!ids.length) return { ok: false, reason: '没有仍处于 stale 的记录' };
    const result = await this.coverage.removeByJobIds(ids);
    return {
      ok: true,
      targetPath,
      removed: result.removed,
      jobIds: ids,
      remaining: result.total,
    };
  }

  /**
   * @role Persist captured evidence and enqueue only after target binding is known.
   * @states Bound: captured→persisted→queued; unbound: captured→persisted until bindTarget().
   * @failure Evidence-write failure aborts ingest; never queue missing assets or guess a target path.
   * @invariant Persist supplied raw audio before ASR so transcription failure remains recoverable.
   * @input Job/course/session/segment IDs, media/range, samples, subtitles and optional PCM audio.
   */
  ingest(input) {
    const task = this.ingestTail.then(() => this.ingestUnlocked(input));
    // Keep the serial chain alive after a failed ingest; callers still receive
    // their own rejection, and the failure enters the existing diagnostics channel.
    this.ingestTail = task.then(undefined, (error) => {
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      this.emit();
    });
    return task;
  }

  async ingestUnlocked(input) {
    const { jobId, courseId, sessionId, segmentId, media, range, samples, subtitles, nowMs = 0 } = input;
    const targetPath = input.targetPath ?? null;

    // Reject an explicitly supplied non-string target, but allow null/undefined to represent an unbound job.
    if (targetPath !== null && (typeof targetPath !== 'string' || !targetPath.trim())) {
      throw new Error('ingest 的 targetPath 必须是非空字符串或省略：空字符串无法区分"未绑定"与"绑定错"');
    }

    // Idempotency short-circuit: duplicate delivery of the same sourceKey and time range returns the existing job.
    // Return the existing job without persisting screenshots again or advancing the state machine.
    // Without this check, an already committed job would attempt an invalid committed -> persisted transition.
    // That would report a normal duplicate delivery as an error even though the data remains intact.
    const existing = await this.jobStore.get(jobId);
    if (existing) {
      return {
        job: existing,
        bundle: existing.evidence?.bundle ?? null,
        frames: existing.evidence?.bundle?.frames ?? [],
        deduplicated: true,
        covered: existing.status === JOB_STATUS.COMMITTED,
        inFlight: isInFlightJobStatus(existing.status),
        needsAttention: [
          JOB_STATUS.BLOCKED,
          JOB_STATUS.FAILED,
          JOB_STATUS.CANCELLED,
        ].includes(existing.status),
      };
    }

    // Course-level coverage deduplication converts partial overlap into the actual new content ranges.
    // Keep job.range/jobId as the original captured segment identity; coverageRanges records only the content newly added by this job.
    let coverageDecision = null;
    if (targetPath && this.coverage && typeof this.coverage.find === 'function') {
      coverageDecision = await this.coverage.find({
        segment: { media, targetPath, range, sessionId },
      });
      const decision = coverageDecision;
      if (decision && decision.status === 'covered') {
        // A coverage record only proves the interval was written once; it does not prove the content is still there.
        // The user can delete, rename, or clear the note, and this ledger is append-only, so it would keep
        // suppressing the segment forever and reporting "already recorded" while the note is gone.
        // Confirm the target note still exists before suppressing; when it is gone, treat the segment as new so
        // the normal path can recreate the note and write it again. commitDraft() still blocks on a missing note,
        // so this can never write into a path that does not exist.
        const noteExists = await this.targetNoteExists(targetPath);
        if (noteExists) {
          // Already-covered content is neither persisted nor queued; report it as a repeated view, not an error.
          // This is not a failure and must not produce new writes.
          return {
            job: existing ?? null,
            bundle: null,
            frames: [],
            covered: true,
            coverage: decision,
          };
        }
        coverageDecision = {
          ...decision,
          status: 'new',
          reason: `覆盖记录仍在，但目标笔记已不存在（${targetPath}），按新片段重新记录`,
          stale: true,
        };
      }
    }

    // A committed-coverage index cannot see queued/generating work. Check active
    // jobs as a second layer so a small playback-time drift cannot enqueue the
    // same lesson range twice. Failed/blocked/cancelled jobs are excluded by the
    // domain helper and therefore remain eligible for explicit recovery.
    if (targetPath && typeof this.jobStore.all === 'function') {
      const jobs = await this.jobStore.all();
      const decision = findInFlightCovering({
        segment: { media, targetPath, range },
        jobs,
        threshold: this.coverage?.threshold,
      });
      if (decision.status === 'covered' && decision.best?.job) {
        const activeJob = decision.best.job;
        return {
          job: activeJob,
          bundle: activeJob.evidence?.bundle ?? null,
          frames: activeJob.evidence?.bundle?.frames ?? [],
          inFlight: true,
          deduplicated: true,
          coverage: decision,
        };
      }
    }

    const incrementalRanges = coverageDecision?.status === 'partial'
      ? coverageDecision.uncoveredRanges
      : [{ startMs: range.startMs, endMs: range.endMs }];
    if (!Array.isArray(incrementalRanges) || incrementalRanges.length === 0) {
      throw new Error('覆盖判定返回 partial，但未提供有效的未覆盖时间区间；拒绝把已覆盖内容再次入账');
    }
    const partialOverlap = coverageDecision?.status === 'partial';
    const incrementalSamples = partialOverlap ? samplesInRanges(samples, incrementalRanges) : samples;
    const incrementalSubtitles = partialOverlap ? timedEvidenceInRanges(subtitles, incrementalRanges) : (Array.isArray(subtitles) ? subtitles : []);
    const incrementalTranscripts = partialOverlap
      ? timedEvidenceInRanges(input.transcripts, incrementalRanges)
      : (Array.isArray(input.transcripts) ? input.transcripts : []);
    // For partial overlap, retain PCM only for new ranges not already covered by subtitles or transcripts.
    // Never concatenate disjoint ranges or pay ASR again for text evidence that already exists.
    const existingTextRanges = [
      ...incrementalSubtitles,
      ...incrementalTranscripts,
    ].map((item) => ({
      startMs: item.startMs,
      endMs: item.endMs,
    }));
    const audioEvidenceRanges = partialOverlap
      ? incrementalRanges.flatMap((range) => uncoveredRanges(range, existingTextRanges))
      : incrementalRanges;
    const picked = this.evidence.selectFrames(incrementalSamples);
    const frames = [];
    // Use domain/asset-key as the single source of truth for attachment directory names.
    //
    // Derive the key once and persist it on the job; screenshots, crops, visual assets, and external images must reuse job.courseAssetKey.
    // Recomputing the key in each adapter can normalize separators differently and split one course across multiple asset directories.
    // Re-normalizing courseId in different modules with different separator rules can split one course's assets across directories.
    // Inconsistent handling of colons, slashes, and spaces can split one course's assets across different directories.
    const courseKey = courseAssetKey(media.sourceKey);
    for (const frame of picked) {
      if (!frame.dataUrl) continue;
      // Persist the asset first, then add the job reference. AssetStore returns the asset hash and evidence ID separately.
      const saved = await this.assetStore.saveFrame({
        courseKey,
        atMs: frame.t,
        dataUrl: frame.dataUrl,
      });
      frames.push({
        ...saved,
        // A deduplicated image has one persisted asset but may have appeared at
        // several moments. Keep those anchors in the durable evidence bundle.
        sourceTimes: Array.isArray(frame.sourceTimes) && frame.sourceTimes.length
          ? frame.sourceTimes.slice()
          : [frame.t],
      });
    }

    // For partial overlap, split PCM by each new time range; never concatenate disjoint speech into a false continuous timeline.
    let audioPath = null;
    let audioRange = null;
    const audioSegments = [];
    if (input.audio && typeof input.audio.pcmBase64 === 'string' && input.audio.pcmBase64) {
      if (!this.audio || typeof this.audio.wavFromPcmBase64 !== 'function') {
        const error = new Error('未注入音频编解码模块，本段音频无法落盘');
        if (partialOverlap) {
          // Partial capture must not silently discard audio that cannot be recaptured; the caller can ask the user to capture it again.
          throw error;
        }
        this.stateErrors.push(error);
        if (this.stateErrors.length > 20) this.stateErrors.shift();
      } else {
        const audioStartMs = Math.max(0, Math.round(Number(input.audio.startMs) || 0));
        const audioEndMs = Math.max(audioStartMs, Math.round(Number(input.audio.endMs) || audioStartMs));
        // The sample boundary in the player's ring buffer may differ from the capture window by tens or hundreds of milliseconds.
        // The full-capture path must also slice by the segment's half-open interval so audioSegments never exceed bundle.range.
        const slicePcm = typeof this.audio.slicePcmBase64 === 'function'
          ? this.audio.slicePcmBase64.bind(this.audio)
          : audioEvidenceLib.slicePcmBase64;
        const parts = slicePcm(
          input.audio.pcmBase64,
          input.audio.sampleRate,
          audioStartMs,
          audioEvidenceRanges,
        );

        for (const part of parts) {
          const wav = this.audio.wavFromPcmBase64(part.pcmBase64, part.sampleRate);
          if (!wav.length) continue;
          const savedAudio = await this.assetStore.saveAudio({
            courseKey,
            startMs: part.startMs,
            endMs: part.endMs,
            buffer: Buffer.from(wav),
          });
          audioSegments.push({
            audioPath: savedAudio.path,
            range: { startMs: part.startMs, endMs: part.endMs },
          });
        }
        if (audioSegments.length === 1) {
          audioPath = audioSegments[0].audioPath;
          audioRange = audioSegments[0].range;
        }
      }
    }

    // Persist the complete evidence bundle, including subtitle text and times, frame paths and hashes, and the source fingerprint.
    // These fields are required to reconstruct the bundle after restart.
    // Store file paths rather than embedding image/audio Base64 data in the job ledger.
    const normalized = normalizeTranscripts(incrementalTranscripts);
    const bundle = {
      segmentId,
      range: { startMs: range.startMs, endMs: range.endMs },
      subtitles: incrementalSubtitles.map((cue, i) => ({
        id: cue.id || `sub-${String(i + 1).padStart(3, '0')}`,
        startMs: cue.startMs,
        endMs: cue.endMs,
        ...(Number.isSafeInteger(cue.sourceStartMs) ? { sourceStartMs: cue.sourceStartMs } : {}),
        ...(Number.isSafeInteger(cue.sourceEndMs) ? { sourceEndMs: cue.sourceEndMs } : {}),
        text: cue.text,
      })).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs),
      frames: frames.map((f) => ({
        evidenceId: f.evidenceId,
        assetId: f.assetId,
        atMs: f.atMs,
        sourceTimes: Array.isArray(f.sourceTimes) && f.sourceTimes.length ? f.sourceTimes.slice() : [f.atMs],
        path: f.path,
        sha256: f.sha256,
      })).sort((a, b) => a.atMs - b.atMs),
      transcripts: normalized,
      audioPath,
      audioSegments: copyAudioSegments(audioSegments),
      incrementalRanges: copyMediaRanges(incrementalRanges),
      sourceFingerprint: media.sourceKey,
    };
    validateEvidenceBundle(bundle);

    const mediaTitle = String(media?.title || '').trim();
    const mediaCourseTitle = String(media?.courseTitle || '').trim();
    const title = String(input.title || mediaCourseTitle || mediaTitle || '').trim();
    const job = {
      schemaVersion: 2,
      jobId,
      courseId,
      sessionId,
      segmentId,
      media,
      range,
      targetPath,
      // Derive and persist the asset identity once; every later write (capture, crop, or external image) uses this directory key.
      // Do not derive it independently in each module, which can split one course across directories.
      courseAssetKey: courseKey,
      ...(title ? { title } : {}),
      evidence: {
        bundle,
        subtitleIds: bundle.subtitles.map((c) => c.id),
        frameEvidenceIds: bundle.frames.map((f) => f.evidenceId),
        framePaths: bundle.frames.map((f) => f.path),
        // Persist the audio interval separately because ASR timestamps must describe the audio coverage, not the broader segment range.
        // Persist the audio range separately because it is narrower than the overall bundle.range.
        audioRange: audioRange ? { startMs: audioRange.startMs, endMs: audioRange.endMs } : null,
        audioSegments: copyAudioSegments(audioSegments),
        coverageRanges: copyMediaRanges(incrementalRanges),
      },
      coverageRanges: copyMediaRanges(incrementalRanges),
      status: JOB_STATUS.CAPTURED,
      attempts: 0,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      lastError: null,
      promptVersion: this.prompt.PROMPT_VERSION,
      model: null,
    };

    await this.jobStore.enqueue(job);
    await this.jobStore.transition(jobId, JOB_STATUS.PERSISTED, { updatedAtMs: nowMs });
    if (targetPath) {
      await this.jobStore.transition(jobId, JOB_STATUS.QUEUED, { updatedAtMs: nowMs });
    } else {
      // Keep an unbound job in persisted: its evidence is safe, but it is not queued until bindTarget() supplies a destination.
      this.emit();
    }
    // Return the complete evidence for this run so the caller does not need to read it back from disk.
    return { job: await this.jobStore.get(jobId), bundle, frames, coverage: coverageDecision };
  }

  /**
   * Bind a destination note to a captured job and enqueue it.
   *
   * This is the only valid transition out of persisted and the only method allowed
   * to assign targetPath. Adapters must not guess a default folder or reuse a path
   * from another course. Once a job is bound, it cannot be rebound because that
   * would allow the same evidence to be written into two notes.
   */
  async bindTarget(jobId, targetPath) {
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      throw new Error('bindTarget 需要非空的笔记路径');
    }
    const job = await this.jobStore.get(jobId);
    if (!job) return { ok: false, status: 'missing', reason: '任务不存在' };
    if (job.status === JOB_STATUS.COMMITTED || job.status === JOB_STATUS.CANCELLED) {
      return { ok: false, status: job.status, reason: '任务已结束，不能再绑定目标' };
    }
    if (job.targetPath && job.targetPath !== targetPath) {
      return {
        ok: false,
        status: job.status,
        reason: `任务已绑定到 ${job.targetPath}，不允许改绑到 ${targetPath}`,
      };
    }
    const nowMs = Date.now();
    if (job.status === JOB_STATUS.PERSISTED) {
      try {
        const next = await this.jobStore.transition(jobId, JOB_STATUS.QUEUED, {
          targetPath,
          updatedAtMs: nowMs,
        });
        this.emit();
        return { ok: true, status: next.status, job: next };
      } catch (error) {
        throw this.storageError(jobId, error);
      }
    }
    if (job.status === JOB_STATUS.QUEUED || job.status === JOB_STATUS.GENERATED) {
      // For a legacy queued job missing its target path, add the path without changing its state.
      if (job.targetPath) return { ok: true, status: job.status, job };
      return this.attachPath(jobId, targetPath, nowMs);
    }
    // Rebind jobs blocked only by a missing destination and return them to the queue without requiring a separate retry action.
    if (job.status === JOB_STATUS.BLOCKED && job.blockReason === BLOCK_REASON.TARGET_MISSING) {
      try {
        const next = await this.jobStore.transition(jobId, JOB_STATUS.QUEUED, {
          targetPath,
          blockReason: null,
          lastError: null,
          nextAttemptAtMs: null,
          updatedAtMs: nowMs,
        });
        this.emit();
        return { ok: true, status: next.status, job: next };
      } catch (error) {
        throw this.storageError(jobId, error);
      }
    }
    return {
      ok: false,
      status: job.status,
      reason: `任务处于 ${job.status}，需先 resume() 或人工重新排队后再绑定目标`,
    };
  }

  /** Update targetPath in place without changing the job state; persist and return the latest job. */
  async attachPath(jobId, targetPath, nowMs = Date.now()) {
    try {
      const next = await this.jobStore.patch(jobId, { targetPath, updatedAtMs: nowMs });
      this.emit();
      return { ok: true, status: next.status, job: next };
    } catch (error) {
      throw this.storageError(jobId, error);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Recovery */
  /* ------------------------------------------------------------------ */

  /**
   * Rebuild an EvidenceBundle from persisted records and verify that all referenced
   * screenshots still exist.
   *
   * Do not guess, backfill, or silently skip missing evidence. Throw EvidenceUnavailable
   * when any reference cannot be verified so the caller can mark the job BLOCKED while
   * preserving its original record.
   */
  async bundleFromJob(job) {
    const stored = job?.evidence?.bundle;
    if (!stored) {
      throw new EvidenceUnavailable('任务记录里没有完整证据包（旧版任务），需要重新采集该片段');
    }
    let bundle;
    try {
      bundle = validateEvidenceBundle(stored);
    } catch (error) {
      throw new EvidenceUnavailable(`任务记录里的证据包已损坏：${error.message}`);
    }
    const missing = [];
    for (const frame of bundle.frames) {
      if (!(await this.assetStore.exists(frame.path))) missing.push(frame.path);
    }
    if (missing.length) {
      throw new EvidenceUnavailable(`证据图片缺失：${missing.join('、')}，需要重新采集该片段`);
    }
    return bundle;
  }

  /**
   * Recover interrupted jobs and reconcile their states without issuing model requests.
   *
   * The result distinguishes resumable jobs from BLOCKED jobs that require user action.
   * A failed state write must never be reported as successful recovery.
   */
  async resume() {
    const jobs = await this.jobStore.all();
    const counts = { resumable: 0, blocked: 0, unbound: 0, committed: 0, failed: 0, cancelled: 0, errors: [] };
    const nowMs = Date.now();

    // Recover interrupted jobs through valid transitions; captured jobs must pass through persisted before re-entering the queue.
    //
    // Do not roll COMMITTING back here: the Markdown write may have succeeded even though its confirmation did not.
    // Rolling it back to queued could trigger a second model request and append the same content again.
    // Keep COMMITTING for process() to reconcile; confirm it when the digest matches and retry only when it does not.
    const pathToQueued = {
      [JOB_STATUS.CAPTURED]: [JOB_STATUS.PERSISTED, JOB_STATUS.QUEUED],
      [JOB_STATUS.PERSISTED]: [JOB_STATUS.QUEUED],
      [JOB_STATUS.GENERATING]: [JOB_STATUS.QUEUED],
    };

    for (const job of jobs) {
      if (job.status === JOB_STATUS.COMMITTED) {
        counts.committed += 1;
        if (!job.coverageRecordedAtMs) {
          try {
            await this.recordCoverage(job);
          } catch (error) {
            counts.errors.push({
              jobId: job.jobId,
              message: `笔记已提交，但覆盖账本恢复失败：${error.message}`,
            });
          }
        }
        continue;
      }
      if (job.status === JOB_STATUS.CANCELLED) { counts.cancelled += 1; continue; }
      if (job.status === JOB_STATUS.FAILED) { counts.failed += 1; continue; }
      if (job.status === JOB_STATUS.BLOCKED) { counts.blocked += 1; continue; }

      // Jobs without a destination are not resumable because they cannot enter the processing queue.
      // Report them as waiting for note binding so the UI can ask the user to select a destination.
      const hasTarget = Boolean(job.targetPath);
      const steps = pathToQueued[job.status];

      if (job.status === JOB_STATUS.QUEUED || job.status === JOB_STATUS.GENERATED) {
        if (hasTarget) counts.resumable += 1;
        else counts.unbound += 1;
        continue;
      }

      // Preserve COMMITTING for process() to reconcile; the write may already have completed.
      if (job.status === JOB_STATUS.COMMITTING) {
        if (hasTarget) counts.resumable += 1;
        else counts.unbound += 1;
        continue;
      }

      if (!steps) {
        counts.errors.push({ jobId: job.jobId, message: `未知任务状态：${job.status}` });
        continue;
      }

      // Recover captured/persisted jobs without destinations only as far as persisted; do not enqueue them.
      const target = hasTarget ? steps : steps.filter((to) => to !== JOB_STATUS.QUEUED);
      if (!target.length) { counts.unbound += 1; continue; }

      try {
        for (const to of target) {
          await this.jobStore.transition(job.jobId, to, { updatedAtMs: nowMs });
        }
        if (hasTarget) counts.resumable += 1;
        else counts.unbound += 1;
      } catch (error) {
        // Record and report storage failures; never count them as successful recovery.
        counts.errors.push({ jobId: job.jobId, message: error.message });
      }
    }

    this.emit();
    return { ...counts, ok: counts.errors.length === 0 };
  }

  /* ------------------------------------------------------------------ */
  /* Job processing */
  /* ------------------------------------------------------------------ */

  /**
   * @role Process or resume one durable job through generation and commit.
   * @states QUEUED→GENERATING→GENERATED→COMMITTING→COMMITTED; valid GENERATED drafts skip model calls.
   * @input Job ID, optional evidence bundle/title/course context and abort signal.
   * @output {ok, status, reason?}.
   */
  async process(jobId, { bundle = null, title = '', courseContext = null, signal = null } = {}) {
    const job = await this.jobStore.get(jobId);
    if (!job) return { ok: false, status: 'missing', reason: '任务不存在' };
    if (job.status === JOB_STATUS.COMMITTED) {
      try {
        let timeline = null;
        if (this.semanticTimelineStore && !job.semanticTimelineRecordedAtMs) {
          timeline = await this.recordSemanticTimeline(job, job.draft);
        }
        let coverage = null;
        if (!job.coverageRecordedAtMs) coverage = await this.recordCoverage(job);
        const result = {
          ok: true,
          status: job.status,
          coverageRecorded: Boolean(job.coverageRecordedAtMs || coverage),
        };
        if (this.semanticTimelineStore) {
          result.semanticTimelineRecorded = Boolean(job.semanticTimelineRecordedAtMs || timeline);
        }
        return result;
      } catch (error) {
        this.stateErrors.push(error);
        if (this.stateErrors.length > 20) this.stateErrors.shift();
        const warning = {
          ok: true,
          status: job.status,
          coverageRecorded: Boolean(job.coverageRecordedAtMs),
          warning: `笔记已提交，但课程时间轴/覆盖账本尚未确认：${error.message}`,
        };
        if (this.semanticTimelineStore) {
          warning.semanticTimelineRecorded = Boolean(job.semanticTimelineRecordedAtMs);
        }
        return warning;
      }
    }
    if (job.status === JOB_STATUS.CANCELLED) return { ok: false, status: job.status, reason: '任务已取消，不再自动执行' };
    if (job.status === JOB_STATUS.FAILED) {
      return { ok: false, status: job.status, reason: job.lastError?.reason || '任务已失败，需人工重试' };
    }
    if (job.status === JOB_STATUS.BLOCKED) {
      return { ok: false, status: job.status, reason: job.lastError?.reason || '任务需要人工处理', blockReason: job.blockReason };
    }

    const taskSignal = this.mergeSignal(signal);
    let resolvedBundle;
    try {
      resolvedBundle = bundle ? validateEvidenceBundle(bundle) : await this.bundleFromJob(job);
    } catch (error) {
      const blockReason = error.blockReason || BLOCK_REASON.EVIDENCE_MISSING;
      return this.block(jobId, blockReason, error.message);
    }

    // COMMITTING means the previous attempt entered the write phase but did not confirm completion.
    // Compare the current note digest with the expected digest captured before commit.
    // If they match, the Markdown write succeeded and only the ledger update was missed; acknowledge it without regenerating or re-appending the draft.
    if (job.status === JOB_STATUS.COMMITTING) {
      const acknowledged = await this.acknowledgeCommitted(job);
      if (acknowledged) return acknowledged;
      // Reconciliation failed because the note does not match the expected post-write digest.
      // Reassemble and commit an existing valid draft through the GENERATED path.
      // Regenerate only when no valid draft exists; both paths use the same idempotent merge.
    }

    // GENERATED jobs, including COMMITTING jobs that could not be reconciled, reuse a valid draft instead of calling the model again.
    if (job.status === JOB_STATUS.GENERATED || job.status === JOB_STATUS.COMMITTING) {
      const draft = job.draft ? this.validateSavedDraft(job.draft, resolvedBundle) : null;
      if (draft) {
        return this.commitDraft(job, draft, { rawSnapshot: null, courseContext, signal: taskSignal });
      }
      const requeued = await this.transitionOrThrow(jobId, JOB_STATUS.QUEUED, {
        draft: null,
        expectedNoteDigest: null,
        nextAttemptAtMs: null,
        updatedAtMs: Date.now(),
        lastError: {
          reason: job.draft ? '已保存的草稿未通过校验，重新生成' : '缺少已保存的草稿，重新生成',
          at: Date.now(),
        },
      });
      return this.generateAndCommit(requeued, resolvedBundle, { title, courseContext, signal: taskSignal });
    }

    if (job.status !== JOB_STATUS.QUEUED) {
      return {
        ok: false,
        status: job.status,
        reason: `任务处于 ${job.status}，需先 resume() 或人工重新排队`,
        recoverable: true,
      };
    }
    return this.generateAndCommit(job, resolvedBundle, { title, courseContext, signal: taskSignal });
  }

  /**
   * Reconcile whether the previous note write succeeded even though the Job ledger
   * was not advanced to COMMITTED.
   *
   * The only success criterion is that the current Markdown digest equals the
   * expectedNoteDigest captured before commit. If it matches, the write already
   * landed and must not be repeated.
   *
   * Return null when reconciliation is impossible (missing digest, missing note, or
   * mismatched contents) so the caller can follow the normal recovery path.
   */
  async acknowledgeCommitted(job) {
    const jobId = job.jobId;
    const expected = job.expectedNoteDigest;
    if (!expected) return null;
    const targetPath = job.targetPath ?? job.evidence?.targetPath ?? null;
    if (!targetPath) return null;

    let raw;
    try {
      raw = await this.notes.read(targetPath);
    } catch (error) {
      // If the note cannot be read, do not assume the write succeeded; let normal recovery decide.
      return null;
    }
    if (raw === null || raw === undefined) return null;
    if (digest(raw) !== expected) return null;

    try {
      // Persist coverage completely while the job is COMMITTING; only then transition to COMMITTED.
      // Otherwise a concurrent ingest could see neither coverage nor an in-flight job and enqueue the same course interval.
      // This prevents another ingest from re-queuing the same course interval during the persistence window.
      await this.recordSemanticTimeline(job, job.draft);
      await this.recordCoverage(job);
      await this.transitionOrThrow(jobId, JOB_STATUS.COMMITTED, {
        expectedNoteDigest: null,
        noteBaseDigest: null,
        nextAttemptAtMs: null,
        lastError: null,
        updatedAtMs: Date.now(),
      });
      this.emit();
      return { ok: true, status: JOB_STATUS.COMMITTED, acknowledged: true, coverageRecorded: true };
    } catch (error) {
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      // When the note digest matches, keep COMMITTING if coverage persistence failed so recovery retries only the ledger, not the model or Markdown write.
      // Recovery then retries only the ledger write, without another model request or Markdown update.
      return {
        ok: false,
        status: JOB_STATUS.COMMITTING,
        acknowledged: false,
        recoverable: true,
        reason: `笔记已写入，但语义时间轴/覆盖账本尚未确认：${error.message}`,
      };
    }
  }

  /**
   * Persist subtitles and ASR results collected for this segment in the independent
   * course transcript archive.
   *
   * The archive stores source evidence; it is not a marker that Markdown committed.
   * Writes are content-idempotent, so retries do not append duplicates and do not
   * depend on JobStore retention.
   */
  async persistCourseTranscriptArchive(job, bundle) {
    if (!this.transcriptStore || typeof this.transcriptStore.appendMany !== 'function') {
      return { ok: true, skipped: true };
    }
    const subtitles = Array.isArray(bundle?.subtitles) ? bundle.subtitles : [];
    const transcripts = Array.isArray(bundle?.transcripts) ? bundle.transcripts : [];
    if (!subtitles.length && !transcripts.length) {
      return { ok: true, appended: 0, total: 0 };
    }
    // Legacy JobStore entries may retain part-level courseId values; normalize from stable media identity so queued jobs from earlier versions enter the same BV course archive.
    // Normalize legacy part-level course IDs from stable media identity so older queued jobs enter the same BV course archive.
    const courseId = transcriptArchiveCourseId(job);
    const targetPath = job?.targetPath ?? job?.evidence?.targetPath ?? null;
    if (typeof courseId !== 'string' || !courseId.trim()
      || typeof targetPath !== 'string' || !targetPath.trim()
      || !job?.media || !job?.jobId || !job?.sessionId || !job?.segmentId) {
      return this.block(
        job?.jobId,
        BLOCK_REASON.TRANSCRIPT_ARCHIVE,
        '课程字幕档案缺少课程、目标笔记或媒体来源身份，拒绝丢弃历史证据',
      );
    }
    try {
      const result = await this.transcriptStore.appendMany({
        courseId,
        targetPath,
        media: job.media,
        jobId: job.jobId,
        sessionId: job.sessionId,
        segmentId: job.segmentId,
        capturedAtMs: Number.isSafeInteger(job.createdAtMs) ? job.createdAtMs : Date.now(),
        subtitles,
        transcripts,
      });
      return { ok: true, appended: result.appended, total: result.total };
    } catch (error) {
      return this.block(
        job.jobId,
        BLOCK_REASON.TRANSCRIPT_ARCHIVE,
        `课程字幕档案写入失败：${error?.message ?? error}`,
      );
    }
  }

  /**
   * @role Convert persisted audio segments into timestamped transcript evidence.
   * @result ok=true is success; skipped=true is intentional; other failures are surfaced to UI/prompt.
   * @invariant ASR is enhancement and never a prerequisite for persisting raw classroom evidence.
   */
  async transcribe(bundle, job, { signal = null } = {}) {
    const already = Array.isArray(bundle?.transcripts) ? bundle.transcripts : [];
    const configured = this.transcriber && typeof this.transcriber.transcribe === 'function';
    if (!configured) {
      return already.length
        ? { ok: true, transcripts: already, cached: true }
        : { ok: false, skipped: true, reason: '未接入语音转写' };
    }

    // The new schema supports multiple disjoint audio segments; migrate legacy jobs from audioPath/audioRange.
    const segments = Array.isArray(bundle?.audioSegments) && bundle.audioSegments.length
      ? bundle.audioSegments
      : (bundle?.audioPath
        ? [{ audioPath: bundle.audioPath, range: job?.evidence?.audioRange ?? null }]
        : []);
    if (!segments.length) {
      return already.length
        ? { ok: true, transcripts: already, cached: true }
        : { ok: false, skipped: true, reason: '本段没有音频证据' };
    }

    const candidates = segments.filter((segment) => segment?.audioPath
      && segment.range
      && !already.some((item) => item.startMs <= segment.range.startMs
        && item.endMs >= segment.range.endMs));
    if (!candidates.length) return { ok: true, transcripts: already, cached: true };

    // Prefer subtitles: do not add ASR for an audio range already covered by subtitle text.
    // Avoid overlapping transcript sources while still transcribing new audio ranges that have no subtitles.
    const pending = candidates.filter((segment) => !(bundle.subtitles || []).some((cue) =>
      Number(cue.startMs) < segment.range.endMs
      && Number(cue.endMs) > segment.range.startMs));
    const skippedForSubtitles = candidates.length - pending.length;
    if (!pending.length) {
      return already.length
        ? { ok: true, transcripts: already, cached: true }
        : { ok: false, skipped: true, reason: '新增音频时间片已有字幕覆盖，不需要语音转写' };
    }

    const transcripts = already.slice();
    const failures = [];
    for (const segment of pending) {
      if (signal?.aborted) throw new Error('用户取消');
      const { audioPath, range } = segment;
      if (!range) {
        failures.push('音频缺少覆盖区间，无法标注转写时间范围');
        continue;
      }
      // Audio is already persisted; transcription is read-only and does not change job state on failure.
      const buffer = await this.assetStore.readBytes?.(audioPath);
      if (!buffer) {
        failures.push(`音频文件读不到：${audioPath}`);
        continue;
      }
      try {
        const result = await this.transcriber.transcribe({
          buffer, path: audioPath, range, signal,
        });
        const text = String(result?.text ?? '').trim();
        if (!text) {
          failures.push(`语音转写返回空文本：${range.startMs}–${range.endMs}ms`);
          continue;
        }
        // ASR provides interval-level text; clamp provider ranges to the actual audio segment and never invent word-level timestamps.
        const reportedStart = Number(result?.startMs ?? range.startMs);
        const reportedEnd = Number(result?.endMs ?? range.endMs);
        const startMs = Math.max(range.startMs, Math.min(range.endMs, Math.round(reportedStart)));
        const endMs = Math.max(startMs, Math.min(range.endMs, Math.round(reportedEnd)));
        if (endMs <= startMs) {
          failures.push(`语音转写时间范围无效：${range.startMs}–${range.endMs}ms`);
          continue;
        }
        transcripts.push({
          id: `asr-${startMs}-${endMs}`,
          startMs,
          endMs,
          text,
          source: 'asr',
        });
      } catch (error) {
        // Re-throw user cancellation so the caller can stop further work and avoid additional model charges.
        if (signal?.aborted) throw error;
        failures.push(`语音转写失败（${range.startMs}–${range.endMs}ms）：${error?.message ?? error}`);
      }
    }

    if (transcripts.length > already.length) {
      return {
        ok: true,
        transcripts: normalizeTranscripts(transcripts),
        reason: [
          ...failures,
          ...(skippedForSubtitles ? [`${skippedForSubtitles} 个新增音频片段已有字幕，按字幕优先规则跳过 ASR`] : []),
        ].join('；'),
      };
    }
    if (failures.length) return { ok: false, reason: failures.join('；') };
    if (skippedForSubtitles === candidates.length) {
      return already.length
        ? { ok: true, transcripts: already, cached: true }
        : { ok: false, skipped: true, reason: '新增音频时间片已有字幕覆盖，不需要语音转写' };
    }
    return already.length
      ? { ok: true, transcripts: already, cached: true }
      : { ok: false, skipped: true, reason: '没有可转写的新增音频样本' };
  }

  /**
   * Process a generation segment: snapshot the note, transcribe audio when needed,
   * call the model, validate the draft, persist it, and commit it to Markdown.
   */
  async generateAndCommit(job, bundle, { title = '', courseContext = null, signal = null } = {}) {
    const jobId = job.jobId;
    // Do not replace a missing path with an empty string; notes.read would treat it as a real path and defer the error until commit.
    const targetPath = job.targetPath ?? job.evidence?.targetPath ?? null;
    if (!targetPath) {
      return this.block(jobId, BLOCK_REASON.TARGET_MISSING, '任务缺少目标笔记路径，无法生成与提交');
    }

    const rawSnapshot = await this.notes.read(targetPath);
    if (rawSnapshot === null || rawSnapshot === undefined) {
      return this.block(jobId, BLOCK_REASON.TARGET_MISSING, `目标笔记不存在：${targetPath}`);
    }
    const spentCny = await this.noteSpendCny(targetPath).catch(() => 0);
    if (Number.isFinite(this.costCapCny) && this.costCapCny > 0 && spentCny >= this.costCapCny) {
      return this.block(
        jobId,
        BLOCK_REASON.COST_CAP,
        `这篇笔记的模型费用估算已达 ¥${spentCny.toFixed(2)}，超过单篇上限 ¥${this.costCapCny}；停止继续生成`,
      );
    }
    const noteBaseDigest = digest(rawSnapshot);

    // Complete transcription and add its output to the evidence bundle before requesting the model.
    // Transcribing after generation would make the transcript unavailable to the model and waste the ASR cost.
    // A transcript produced after generation would never reach this segment's note and would waste the ASR charge.
    let effectiveBundle = bundle;
    let transcriptNote = '';
    const hasAudioEvidence = Boolean(bundle.audioPath)
      || (Array.isArray(bundle.audioSegments) && bundle.audioSegments.length > 0);
    if (!(bundle.transcripts?.length) || hasAudioEvidence) {
      const speech = await this.transcribe(bundle, job, { signal });
      if (speech.ok) {
        effectiveBundle = {
          ...bundle,
          transcripts: normalizeTranscripts(speech.transcripts
            || [...(bundle.transcripts ?? []), ...(speech.transcript ? [speech.transcript] : [])]),
        };
        if (speech.reason) transcriptNote = speech.reason;
        // Persist ASR output in the job ledger immediately so recovery does not pay to transcribe the same audio again.
        // A repeated ASR request may return identical content and IDs, but the provider charge still applies.
        await this.jobStore.patch(jobId, {
          evidence: {
            ...job.evidence,
            bundle: { ...job.evidence.bundle, transcripts: effectiveBundle.transcripts },
          },
          updatedAtMs: Date.now(),
        }).catch((error) => {
          // If the ledger patch fails, continue this run with the in-memory transcript but record the failure for recovery and cost diagnostics.
          // Preserve the reason so a retry cannot incur another ASR charge without an explanation.
          this.stateErrors.push(error);
          if (this.stateErrors.length > 20) this.stateErrors.shift();
        });
      } else if (!speech.skipped) {
        // Record an ASR failure when audio required transcription so the prompt and UI can explain that speech evidence is missing.
        transcriptNote = speech.reason;
      }
    }

    // Persist subtitle/ASR evidence to the independent course archive before calling the model.
    // Stop generation when archive persistence fails; content-idempotent writes make retries safe.
    const archived = await this.persistCourseTranscriptArchive(job, effectiveBundle);
    if (!archived.ok) return archived;

    // Resolve the course title from the caller first, then persisted job metadata, then the media fingerprint.
    //
    // The real follow path may call process() with only a signal and no title.
    // The real follow path calls process() with only a signal, not a title.
    // A missing title would remove the course/part identity from the prompt and force the model to guess from subtitles.
    // Without the media-fingerprint fallback, the model would have to guess the course and part from subtitles.
    const courseTitle = title || job.media?.courseTitle || job.title || job.media?.title || titleFromMedia(job.media) || '';
    const view = courseContext ?? this.context.rebuildFromMarkdown(rawSnapshot);
    const contextSectionPath = Array.isArray(view?.currentSectionPath)
      ? view.currentSectionPath.filter((part) => typeof part === 'string' && part.trim()).slice(0, 8)
      : [];
    const generating = await this.transitionOrThrow(jobId, JOB_STATUS.GENERATING, {
      attempts: job.attempts + 1,
      targetPath,
      noteBaseDigest,
      ...(courseTitle ? { title: courseTitle } : {}),
      contextSectionPath,
      nextAttemptAtMs: null,
      updatedAtMs: Date.now(),
    });
    this.generating += 1;
    this.emit();

    const allowed = evidenceIdsOf(effectiveBundle);
    // Build the section list from the current Markdown body; the index is a cache, while the note body is authoritative.
    const sections = this.assembler.existingSections(rawSnapshot);
    // courseContext is optional. When absent, rebuild it deterministically from rawSnapshot without a model request.
    // When supplied, use it directly; sections and recentBody always come from the current note body.
    // contextView combines the current section, the title tree, and recent source text under the configured strategy and character budget.
    // Record the strategy and actual segment/character counts in the Job so context selection is auditable.
    const contextStrategy = this.readContextStrategy();
    let nearContext = followContext.selectNearContext(rawSnapshot, contextStrategy, {
      maxChars: Number.MAX_SAFE_INTEGER,
    });
    const treeBudget = followContext.treeBudgetFor(contextStrategy);
    const buildContextView = (candidate) => this.context.buildContextView(view, {
      sections,
      titleTree: true,
      treeBudget,
      recentBody: candidate.text,
      recentBudget: candidate.budgetChars,
      recentMeta: candidate,
    });
    let contextView = buildContextView(nearContext);
    let historicalEvidence = '';
    let fullTranscriptText = '';
    let courseOutlineText = '';
    let retrievalSummary = null;
    if (this.transcriptStore && typeof this.transcriptStore.all === 'function') {
      const archiveCourseId = transcriptArchiveCourseId(job);
      if (archiveCourseId && targetPath) {
        try {
          const archivedRows = await this.transcriptStore.all({
            courseId: archiveCourseId,
            targetPath,
          });
          // Full history transcript: only rows before this segment start, ordered by time, length-capped.
          // Placing it early and append-only is what keeps the prefix cache hit rate high.
          const currentRanges = effectiveBundle.incrementalRanges ?? [effectiveBundle.range];
          const historyLines = archivedRows
            .filter((row) => isHistoricalEntry(row, job.media, effectiveBundle.range, currentRanges))
            .sort((a, b) => a.startMs - b.startMs)
            .map((row) => `[${formatClock(row.startMs)}] ${String(row.text || '').replace(/\s+/g, ' ').trim()}`)
            .filter((line) => line.length > 10);
          // Keep the most recent history when the cap is reached; the immediately
          // preceding part matters more than the oldest rows of the course.
          const historyText = historyLines.join('\n');
          fullTranscriptText = historyText.length > 60000 ? historyText.slice(-60000) : historyText;
          const retrieval = retrieveRelevantTranscriptEvidence({
            entries: archivedRows,
            media: job.media,
            range: effectiveBundle.range,
            currentRanges: effectiveBundle.incrementalRanges ?? [effectiveBundle.range],
            bundle: effectiveBundle,
            contextText: contextView,
            maxResults: 8,
            maxChars: 1800,
          });
          historicalEvidence = retrieval.text;
          courseOutlineText = await this.buildCourseOutline({
            rows: archivedRows,
            title: courseTitle,
            key: archiveCourseId,
            videoMeta: job.media?.videoMeta ?? null,
            signal,
          });
          retrievalSummary = {
            source: 'course-transcript-archive',
            courseId: archiveCourseId,
            candidates: retrieval.candidates,
            selected: retrieval.selected,
            usedChars: retrieval.usedChars,
            queryTerms: retrieval.queryTerms,
            atMs: Date.now(),
          };
          this.lastTranscriptRetrieval = { jobId, ...retrievalSummary };
        } catch (error) {
          // Do not report failed historical retrieval as successful or discard direct evidence from the current segment.
          retrievalSummary = {
            source: 'course-transcript-archive',
            courseId: archiveCourseId,
            unavailable: true,
            atMs: Date.now(),
          };
          this.lastTranscriptRetrieval = { jobId, ...retrievalSummary };
          this.stateErrors.push(error);
          if (this.stateErrors.length > 20) this.stateErrors.shift();
          historicalEvidence = '历史字幕/ASR 档案本次无法读取；本次生成只依据下方当前片段直接证据和结构化课程索引，不得假设已检索到历史记录。';
        }
      }
    }
    // Persist only counts and budget diagnostics for historical retrieval;
    // do not duplicate transcript bodies in JobStore when they already live in the course archive.
    if (retrievalSummary && typeof this.jobStore?.patch === 'function') {
      try {
        await this.jobStore.patch(jobId, { transcriptRetrieval: retrievalSummary });
      } catch (error) {
        this.stateErrors.push(error);
        if (this.stateErrors.length > 20) this.stateErrors.shift();
      }
    }
    // Read the user's writing preferences once per generation so saved changes apply to the next segment.
    //
    // The production path previously built the system prompt without user preferences.
    // Preferences were only injected in Golden Set evaluation, so production output ignored settings-page changes.
    // Preferences now travel in the user message while the system prompt remains stable.
    const preference = this.readPreferences();
    const outputLanguage = this.readOutputLanguage();
    const notePlanMode = /笔记类型：(knowledge|record|mixed)/.exec(courseOutlineText || '')?.[1] || null;
    const buildMessageForContext = (candidateView, { full = true } = {}) => this.prompt.buildUserMessage({
      sequence: this.evidence.buildSequence(effectiveBundle),
      contextView: candidateView,
      historicalEvidence,
      // Full context: append-only historical subtitles first, then the complete note,
      // both before this segment's evidence. If the input budget is exceeded, the
      // builder below falls back to segmented context without these blocks.
      courseNoteContext: full && contextStrategy === 'full' ? rawSnapshot : '',
      historicalTranscript: full && contextStrategy === 'full' ? fullTranscriptText : '',
      title: courseTitle,
      // Category, uploader, and description help the model choose between explanatory and record-style note organization.
      videoMeta: job.media?.videoMeta ?? null,
      outline: courseOutlineText || null,
      rangeText: `${Math.round(effectiveBundle.range.startMs / 1000)}s – ${Math.round(effectiveBundle.range.endMs / 1000)}s`,
      incrementalRanges: effectiveBundle.incrementalRanges ?? null,
      // Tell the model when required ASR failed; otherwise it may turn a partial formula visible in a frame into a complete conclusion.
      // Include the failed transcription state so the model does not turn a partial formula in a frame into a complete conclusion.
      speechGap: transcriptNote,
      customPrompt: preference,
      outputLanguage,
    });
    let message = buildMessageForContext(contextView, { full: true });
    let includeFullContext = true;

    // The full strategy is not a hidden character cap. Build the complete
    // request first and only trim the recent-note block when the selected
    // model's real input budget would be exceeded.
    let inputBudgetTokens = null;
    try {
      inputBudgetTokens = typeof this.getInputBudgetTokens === 'function'
        ? this.getInputBudgetTokens()
        : null;
    } catch (error) {
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
    }
    if (Number.isFinite(inputBudgetTokens) && inputBudgetTokens > 0) {
      const systemForEstimate = this.prompt.buildSystemPrompt({});
      const fullEstimate = estimateInputTokens({
        text: `${systemForEstimate}\n${message}`,
        imageCount: Array.isArray(effectiveBundle.frames) ? effectiveBundle.frames.length : 0,
      });
      if (fullEstimate.estimatedTotalTokens > inputBudgetTokens) {
        // Over budget: rebuild without the complete transcript and note, keeping segment evidence.
        includeFullContext = false;
        message = buildMessageForContext(contextView, { full: false });
        this.stateErrors.push(Object.assign(new Error('全量上下文超出输入预算，已退回分段上下文'), {
          code: 'FULL_CONTEXT_BUDGET_EXCEEDED',
        }));
        if (this.stateErrors.length > 20) this.stateErrors.shift();
      }
      const imageCount = Array.isArray(effectiveBundle.frames) ? effectiveBundle.frames.length : 0;
      const fitted = followContext.fitNearContextToInputBudget({
        markdown: rawSnapshot,
        strategy: contextStrategy,
        inputBudgetTokens,
        estimate: (candidate) => {
          const candidateView = buildContextView(candidate);
          const candidateMessage = buildMessageForContext(candidateView, { full: includeFullContext });
          return estimateInputTokens({
            text: `${systemForEstimate}\n${candidateMessage}`,
            imageCount,
          }).estimatedTotalTokens;
        },
      });
      if (fitted.budgetLimited) {
        nearContext = fitted;
        contextView = buildContextView(nearContext);
        message = buildMessageForContext(contextView, { full: includeFullContext });
      }
    }

    let generated;
    try {
      generated = await this.generateWithRetry({
        job: generating, bundle: effectiveBundle, message, allowed, signal, preference, outputLanguage,
        existingMarkdown: rawSnapshot || '',
      });
    } finally {
      this.generating -= 1;
      this.emit();
    }

    if (!generated.ok) {
      if (generated.outcome === 'cancelled') return this.settleInterrupted(jobId);
      if (generated.outcome === 'blocked') return this.block(jobId, generated.blockReason, generated.reason);
      return this.settleFailure(jobId, {
        retryable: generated.outcome === 'retryable',
        reason: generated.reason,
        delayMs: generated.delayMs,
      });
    }

    // After cancellation, do not continue writing; a draft may be discarded, but the note must remain untouched.
    const interrupted = this.interruptKind(jobId);
    if (interrupted) return this.settleInterrupted(jobId);

    // Persist the draft and transition to GENERATED in the same atomic job-store write.
    const saved = await this.transitionOrThrow(jobId, JOB_STATUS.GENERATED, {
      draft: generated.draft,
      // Persist generation parameters so later reviews can explain why a note was produced this way.
      //
      // Record the values used by this request, not the plugin's current settings; later setting changes must not rewrite history.
      // Later setting changes must not rewrite the generation parameters recorded for this historical job.
      // The model adapter describes the same resolved parameters used to build the actual request.
      // Do not resolve the values again here, or the Job ledger may diverge from the request that was sent.
      promptVersion: this.prompt.PROMPT_VERSION,
      notePlanMode,
      outlinePresent: Boolean(courseOutlineText),
      // Context strategy and recent-body usage are separate variables from prompt version.
      // The three strategies expose different amounts of historical note text.
      // The title-tree budget is derived from strategy and is not included in contextView's recent-body character count.
      contextStrategy,
      contextStrategyEffective: nearContext.budgetLimited
        ? `${contextStrategy}-input-budget-capped`
        : contextStrategy,
      contextPolicy: {
        strategy: nearContext.strategy,
        requestedStrategy: nearContext.requestedStrategy || contextStrategy,
        budgetLimited: nearContext.budgetLimited === true,
        fitsInputBudget: nearContext.fitsInputBudget ?? null,
        inputBudgetTokens: nearContext.inputBudgetTokens ?? inputBudgetTokens,
        estimatedInputTokens: nearContext.estimatedInputTokens ?? null,
        reservedInputTokens: nearContext.reservedInputTokens ?? null,
        paragraphs: nearContext.paragraphCount,
        selectedParagraphs: nearContext.selectedParagraphs,
        totalParagraphs: nearContext.totalParagraphs,
        truncated: nearContext.truncated,
        chars: nearContext.text.length,
      },
      preferenceHash: this.prompt.preferenceHash ? this.prompt.preferenceHash(generated.preference) : null,
      outputLanguage: generated.outputLanguage || outputLanguage,
      model: generated.requestParams?.model || this.model.name || null,
      maxTokens: generated.requestParams?.maxTokens ?? null,
      outputBudgetTokens: generated.requestParams?.outputBudgetTokens ?? null,
      preferredOutputTokens: generated.requestParams?.preferredOutputTokens ?? null,
      thinking: generated.requestParams?.thinking ?? null,
      imageDetail: generated.requestParams?.imageDetail ?? null,
      inputBudgetTokens: generated.requestParams?.inputBudgetTokens ?? null,
      inputBudgetPercent: generated.requestParams?.inputBudgetPercent ?? null,
      outputBudgetPercent: generated.requestParams?.outputBudgetPercent ?? null,
      estimatedInputTokens: generated.requestParams?.estimatedInputTokens ?? null,
      inputEstimateMethod: generated.requestParams?.inputEstimateMethod ?? null,
      actualUsage: generated.requestParams?.actualUsage ?? null,
      modelCatalogFetchedAt: generated.requestParams?.modelCatalogFetchedAt ?? null,
      modelContextWindow: generated.requestParams?.modelContextWindow ?? null,
      modelBudgetSource: generated.requestParams?.modelBudgetSource ?? null,
      providerOutputLimit: generated.requestParams?.providerOutputLimit ?? null,
      providerInputModalities: generated.requestParams?.providerInputModalities ?? null,
      omittedImageCount: generated.requestParams?.omittedImageCount ?? 0,
      unavailableImageCount: generated.requestParams?.unavailableImageCount ?? 0,
      imageInputSupported: generated.requestParams?.imageInputSupported ?? null,
      noteBaseDigest,
      targetPath,
      nextAttemptAtMs: null,
      updatedAtMs: Date.now(),
    });
    this.emit();

    return this.commitDraft(saved, generated.draft, { rawSnapshot, courseContext, signal });
  }

  /**
   * @role Apply the embed allowlist before note commit.
   * @allow Only existing renderable raster assets under the configured asset prefix; log each removal.
   * @detect Delegate syntax detection to sanitizer.hasEmbedSyntax when available.
   * @failure Preserve prose and strip all embeds if sanitization throws; never pass unverified markup.
   */
  async sanitizeDraftEmbeds(draft) {
    const sanitizer = this.embedSanitizer;
    // Revalidate the required security gate at use time; missing/replaced sanitizer must fail closed.
    if (!sanitizer || typeof sanitizer.sanitizeEmbeds !== 'function' || typeof sanitizer.stripEmbeds !== 'function') {
      throw new Error('引用白名单过滤器不可用（embedSanitizer/stripEmbeds 缺失），拒绝提交未校验的嵌入');
    }
    const markdown = String(draft?.markdown ?? '');
    // Use the sanitizer's shared syntax predicate to prevent detector drift.
    const hasEmbeds = typeof sanitizer.hasEmbedSyntax === 'function'
      ? sanitizer.hasEmbedSyntax(markdown)
      : markdown.includes('![');
    if (!hasEmbeds) return draft;

    try {
      const result = await sanitizer.sanitizeEmbeds(markdown, {
        assetPrefix: this.assetPrefix || '',
        exists: this.assetStore && typeof this.assetStore.has === 'function'
          ? (path) => this.assetStore.has(path)
          : null,
      });
      if (result.removed.length) {
        // Keep removed references inspectable as evidence of a model attempt to escape the asset allowlist.
        this.embedViolations.push(...result.removed);
        if (this.embedViolations.length > 50) this.embedViolations.splice(0, this.embedViolations.length - 50);
      }
      return { ...draft, markdown: result.markdown };
    } catch (error) {
      // Fail closed for embeds but preserve note text; record the sanitizer failure.
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      const stripped = sanitizer.stripEmbeds(markdown);
      for (const item of stripped.removed) {
        this.embedViolations.push(item);
        if (this.embedViolations.length > 50) this.embedViolations.shift();
      }
      return { ...draft, markdown: stripped.markdown };
    }
  }

  /**
   * @role Delegate visual request enrichment to visualBridge.
   * @fallback Without a bridge or on failure, return the original draft.
   * @scope Geometry, source validation and asset persistence belong to visual coordinators.
   */
  async enrichVisuals(job, draft, { bundle = null, signal = null, existingMarkdown = '' } = {}) {
    if (!this.visualBridge) return draft;
    try {
      const result = await this.visualBridge.enrich(job, draft, {
        bundle,
        // Use the stable asset key; raw Bilibili source keys can create nested or mismatched folders.
        courseKey: job.courseAssetKey || courseAssetKey(job.courseId),
        signal,
        existingMarkdown,
      });
      if (result?.visual && job?.jobId && typeof this.jobStore?.patch === 'function') {
        const diagnostic = visualDiagnostics.summarizeVisualAttempt(
          result.visual,
          result.draft ?? draft,
          { requests: draft?.visualRequests, bundle },
        );
        try {
          await this.jobStore.patch(job.jobId, { visualDiagnostics: diagnostic });
        } catch (error) {
          this.stateErrors.push(error);
          if (this.stateErrors.length > 20) this.stateErrors.shift();
        }
      }
      return result?.draft ?? draft;
    } catch (error) {
      // Visual enrichment is best-effort; an image failure must not discard note text.
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      return draft;
    }
  }

  /**
   * Append later-stage visual diagnostics to the job.
   *
   * Diagnostics are best-effort metadata. They must not change the note commit result
   * or overwrite the original note body.
   */
  async patchVisualDiagnosticStages(jobId, additions) {
    if (!jobId || typeof this.jobStore?.get !== 'function' || typeof this.jobStore?.patch !== 'function') return;
    try {
      const current = await this.jobStore.get(jobId);
      if (!current?.visualDiagnostics) return;
      await this.jobStore.patch(jobId, {
        visualDiagnostics: { ...current.visualDiagnostics, ...additions },
      });
    } catch (error) {
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
    }
  }

  async recordPostSanitizationVisualDiagnostics(jobId, markdown) {
    const paths = visualDiagnostics.extractImageEmbedPaths(markdown)
      .map((path) => visualDiagnostics.redactImagePath(path));
    await this.patchVisualDiagnosticStages(jobId, {
      postSanitizationDraftUniqueImagePathCount: paths.length,
      postSanitizationDraftImagePaths: paths.slice(0, 12),
      postSanitizationAtMs: Date.now(),
    });
  }

  async recordCommittedNoteVisualDiagnostics(jobId, markdown) {
    const paths = visualDiagnostics.extractImageEmbedPaths(markdown)
      .map((path) => visualDiagnostics.redactImagePath(path));
    await this.patchVisualDiagnosticStages(jobId, {
      committedNoteUniqueImagePathCount: paths.length,
      committedNoteImagePaths: paths.slice(0, 12),
      committedNoteDiagnosticStage: 'note-commit-returned-success',
      committedNoteAtMs: Date.now(),
    });
  }

  /**
   * @role Validate and commit one draft without overwriting concurrent user edits.
   * @recovery RESTORE paths reread the note and compare noteBaseDigest when no raw snapshot exists.
   */
  async commitDraft(job, draft, { rawSnapshot = null, courseContext = null, signal = null } = {}) {
    const jobId = job.jobId;
    const targetPath = job.targetPath ?? job.evidence?.targetPath ?? null;
    if (!targetPath) {
      return this.block(jobId, BLOCK_REASON.TARGET_MISSING, '任务缺少目标笔记路径，无法提交');
    }

    let raw = rawSnapshot;
    if (raw === null) {
      raw = await this.notes.read(targetPath);
      if (raw === null || raw === undefined) {
        return this.block(jobId, BLOCK_REASON.TARGET_MISSING, `目标笔记不存在：${targetPath}`);
      }
      // During recovery, assume the user may have edited the note since the original generation.
      if (job.noteBaseDigest && digest(raw) !== job.noteBaseDigest) {
        return this.block(
          jobId,
          BLOCK_REASON.NOTE_CONFLICT,
          '目标笔记在生成之后被修改过，已停止自动提交并保留你的编辑；确认后可手动重新排队',
        );
      }
    }

    if (this.interruptKind(jobId, signal)) return this.settleInterrupted(jobId);

    // Enrich before section assembly so images use the same append and validation path as prose.
    // The bridge is best-effort; visual failure must never block supported note text.
    const enriched = await this.enrichVisuals(job, draft, {
      bundle: job.evidence?.bundle ?? null,
      signal,
      existingMarkdown: raw,
    });

    // Revalidate every new embed at commit time; prompt instructions are not a security boundary.
    const sanitized = await this.sanitizeDraftEmbeds(enriched, { bundle: job.evidence?.bundle ?? null });
    // After path validation, deduplicate embeds already present in the note; the model may repeat valid historical embeds.
    // A valid allowlisted path can still create duplicate image embeds if written more than once.
    const dedupedEmbeds = dropExistingEmbeds(sanitized.markdown, raw);
    if (dedupedEmbeds.removed.length) {
      this.embedViolations.push(...dedupedEmbeds.removed.map((item) => ({ ...item, reason: item.reason })));
      if (this.embedViolations.length > 50) this.embedViolations.splice(0, this.embedViolations.length - 50);
    }
    const deduped = dedupedEmbeds.markdown === sanitized.markdown
      ? sanitized
      : { ...sanitized, markdown: dedupedEmbeds.markdown };
    await this.recordPostSanitizationVisualDiagnostics(jobId, deduped.markdown);

    const sections = this.assembler.existingSections(raw);
    const normalized = this.assembler.normalizeSection(deduped, {
      sections,
      currentSectionId: courseContext?.currentSectionId ?? null,
    });
    const assembled = this.assembler.assembleBlock(normalized);
    const mergedRaw = this.assembler.mergeIntoNote(raw, assembled);
    const merged = typeof this.assembler.collapseDuplicateHeadings === 'function'
      ? this.assembler.collapseDuplicateHeadings(mergedRaw)
      : mergedRaw;
    const check = this.assembler.validateAssembly(raw, merged);
    if (!check.ok) {
      return this.block(jobId, BLOCK_REASON.DRAFT_INVALID, `组装校验失败：${check.reason}`);
    }

    if (this.interruptKind(jobId, signal)) return this.settleInterrupted(jobId);

    // Persist the expected post-commit note digest before writing Markdown.
    //
    // Markdown commit and the COMMITTED ledger transition are separate disk writes.
    // A crash between them leaves the note changed while the ledger still shows COMMITTING.
    // Without the expected digest, recovery could regenerate and append the same content twice.
    // If the disk digest matches expectedDigest, recovery can acknowledge the successful prior write.
    const expectedDigest = digest(merged);
    await this.transitionOrThrow(jobId, JOB_STATUS.COMMITTING, {
      // Keep the exact committed visual references and provenance with the recoverable draft.
      draft: normalized,
      expectedNoteDigest: expectedDigest,
      updatedAtMs: Date.now(),
    });
    this.emit();
    try {
      await this.notes.commit(job, raw, merged);
    } catch (error) {
      // On write failure, leave the job recoverable and do not mark it completed.
      return this.settleFailure(jobId, { retryable: true, reason: `写入失败：${error.message}` });
    }
    // notes.commit succeeded; keep this result distinct from the visual-bridge draft and sanitized draft.
    await this.recordCommittedNoteVisualDiagnostics(jobId, merged);

    // Record semantic timeline entries only for content actually committed to Markdown.
    // Recovery rebuilds the same deterministic IDs from the persisted draft without rerunning the model.
    try {
      await this.recordSemanticTimeline(job, normalized);
    } catch (error) {
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      this.emit();
      return {
        ok: false,
        status: JOB_STATUS.COMMITTING,
        recoverable: true,
        noteCommitted: true,
        reason: `笔记已写入，但语义时间轴账本尚未确认：${error.message}`,
      };
    }

    // Markdown has been written, but keep the job COMMITTING until the coverage ledger is fully persisted.
    // Concurrent ingest can then reuse the in-flight job and cannot enqueue the same segment in the gap between note and coverage writes.
    // This avoids reprocessing the same course interval between the Markdown write and the coverage-store write.
    try {
      await this.recordCoverage(job);
    } catch (error) {
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      this.emit();
      return {
        ok: false,
        status: JOB_STATUS.COMMITTING,
        recoverable: true,
        noteCommitted: true,
        reason: `笔记已写入，但覆盖账本尚未确认：${error.message}`,
      };
    }

    // Record density diagnostics without blocking commit; threshold decisions should follow real distributions.
    let writingMetrics = null;
    try {
      writingMetrics = writingDensity.metricsForCommit({ job, draft: job.draft ?? normalized });
    } catch (error) {
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      this.emit();
    }

    await this.transitionOrThrow(jobId, JOB_STATUS.COMMITTED, {
      expectedNoteDigest: null,
      nextAttemptAtMs: null,
      updatedAtMs: Date.now(),
      ...(writingMetrics ? { writingMetrics } : {}),
    });
    this.emit();

    // Update course context only after commit so the index reflects content that was actually written.
    if (courseContext && normalized.contextDelta) {
      const bundle = job.evidence?.bundle ?? {};
      const evidenceAtMs = {};
      for (const cue of Array.isArray(bundle.subtitles) ? bundle.subtitles : []) {
        if (cue?.id && Number.isInteger(cue.startMs) && cue.startMs >= 0) evidenceAtMs[cue.id] = cue.startMs;
      }
      for (const frame of Array.isArray(bundle.frames) ? bundle.frames : []) {
        if (frame?.evidenceId && Number.isInteger(frame.atMs) && frame.atMs >= 0) evidenceAtMs[frame.evidenceId] = frame.atMs;
      }
      this.context.applyDelta(courseContext, normalized.contextDelta, {
        segmentId: job.segmentId,
        atMs: Number.isInteger(job.range?.startMs) ? job.range.startMs : null,
        evidenceAtMs,
        visualAssets: Array.isArray(normalized.visualAssets) ? normalized.visualAssets : [],
        allowedEvidenceRefs: evidenceIdsOf(bundle),
        section: normalized.section,
      });
    }
    return { ok: true, status: JOB_STATUS.COMMITTED, draft: normalized };
  }

  /**
   * Normalize an exception into the shape expected by retry.classifyError.
   *
   * The legacy ModelAdapter may throw messages such as HTTP 401 with a response body.
   * Parse status codes so authentication/configuration errors remain distinct from
   * transient server errors; otherwise 401 and 500 could both be misclassified as
   * bad-request and the user would receive an incorrect message.
   */
  errorFacts(error, signal) {
    const message = String(error?.message ?? '');
    const facts = { message, cancelled: signal?.aborted };
    if (error?.kind) facts.kind = error.kind;
    const status = error?.httpStatus ?? /HTTP\s+(\d{3})\b/.exec(message)?.[1];
    if (status !== undefined && status !== null && status !== '') {
      const num = Number(status);
      if (Number.isInteger(num)) facts.httpStatus = num;
    }
    if (error?.code) facts.code = error.code;
    if (error?.timeout) facts.timeout = true;
    // Native fetch may throw TypeError: Failed to fetch when offline or interrupted.
    if (/failed to fetch|networkerror|network error|load failed/i.test(message)) facts.code = 'ECONNRESET';
    return facts;
  }

  /**
   * Treat truncated model output as BLOCKED. Do not automatically split the segment,
   * submit a partial draft, or mark the parent job successful.
   *
   * Parent/child job orchestration is out of scope here; this stage guarantees only
   * that incomplete content is neither lost nor reported as successfully committed.
   */
  /**
   * Build one course outline and reuse it for subsequent segments.
   *
   * Segment-level generation sees only a few minutes of a course at a time, which can
   * cause the model to repeat introductions or invent inconsistent section names.
   * A global outline gives it the course-wide structure and identifies the current part.
   * Return an empty string when planning fails or the transcript is insufficient; note
   * generation must continue without the outline.
   */
  /**
   * Prime the course outline from the complete course transcript before segment generation.
   *
   * The host calls this when a note is bound and the full subtitle set is available.
   * Waiting until segment processing begins would mean the first segment has no outline,
   * because the transcript archive initially contains only previously processed ranges.
   * Failure is non-blocking and is handled internally; this method does not wait for the result.
   */
  primeCourseOutline({ courseId = '', rows = [], title = '', videoMeta = null } = {}) {
    const key = String(courseId || '').split('#')[0];
    if (!key) return null;
    const cached = this.outlineCache?.get(key);
    if (cached) return null;
    if (this.outlineCache?.has(key) && !cached) {
      // A previous attempt may have been skipped because subtitles had not arrived yet.
      // Replace the empty cache entry once real cues are available.
      if (!outlineLib.shouldBuildOutline(rows)) return null;
      this.outlineCache.delete(key);
    }
    this.outlinePriming ||= new Map();
    if (this.outlinePriming.has(key)) return this.outlinePriming.get(key);
    const task = this.buildCourseOutline({ rows, title, key, videoMeta }).catch(() => '').finally(() => {
      this.outlinePriming.delete(key);
    });
    this.outlinePriming.set(key, task);
    return task;
  }

  async buildCourseOutline({ rows, title = '', key = '', videoMeta = null, signal = null } = {}) {
    this.outlineCache ||= new Map();
    this.outlineStatus ||= new Map();
    if (this.outlineCache.has(key)) {
      const cached = this.outlineCache.get(key);
      if (cached || !outlineLib.shouldBuildOutline(rows)) return cached;
      // A skipped/empty result from an earlier subtitle failure must not pin the video to no outline.
      this.outlineCache.delete(key);
    }
    // Follow mode already plans the outline in the background from the whole-episode transcript. If a
    // segment run reaches this point first it would build a truncated outline from the first segment,
    // cache it, and permanently displace the whole-episode outline.
    if (key && this.outlinePriming?.has(key)) {
      const pending = this.outlinePriming.get(key);
      if (pending && typeof pending.then === 'function') {
        // Never let one slow outline request block the first segment generation
        // beyond this bound; fall back to building from the available rows.
        await Promise.race([
          pending.catch(() => ''),
          new Promise((resolve) => { const timer = setTimeout(resolve, 20000); if (typeof timer.unref === 'function') timer.unref(); }),
        ]);
      }
      if (this.outlineCache.has(key)) return this.outlineCache.get(key);
    }
    if (key && this.outlinePersistence && typeof this.outlinePersistence.load === 'function') {
      try {
        const saved = await this.outlinePersistence.load(key);
        if (saved && saved.text && ['ready', 'fallback'].includes(saved.status)) {
          this.outlineCache.set(key, saved.text);
          this.outlineStatus.set(key, { ...saved, persistence: 'disk' });
          return saved.text;
        }
      } catch (error) {
        this.stateErrors.push(error);
        if (this.stateErrors.length > 20) this.stateErrors.shift();
      }
    }
    if (!outlineLib.shouldBuildOutline(rows)) {
      this.outlineCache.set(key, '');
      this.outlineStatus.set(key, { key, status: 'skipped', chars: 0, attempts: 0, reason: '字幕条数不足，无法生成大纲', updatedAtMs: Date.now() });
      return '';
    }
    let text = '';
    let attempts = 0;
    let status = 'failed';
    let reason = '';
    for (let attempt = 1; attempt <= 2 && !text; attempt += 1) {
      attempts = attempt;
      try {
        const response = await this.model.generate({
          system: outlineLib.OUTLINE_SYSTEM,
          message: outlineLib.buildOutlineMessage(rows, title, videoMeta)
            + (attempt > 1 ? '\n\n上一次没有返回可用大纲。本次只输出一个合法 JSON 对象，不要代码围栏或解释；必须包含非空 outline 数组和 plan 对象，每项 title 用简短中文知识点名。' : ''),
          images: [],
          signal,
          disableThinking: true,
          maxTokensCap: 3000,
        });
        text = outlineLib.formatOutline(response?.raw, { title, videoMeta, rows });
        if (text) {
          status = 'ready';
          reason = '';
          break;
        }
        reason = response?.finishReason === 'length' ? '大纲输出被截断' : '模型返回无法解析为大纲';
      } catch (error) {
        if (signal?.aborted) { reason = '已取消'; break; }
        reason = `大纲请求失败：${error?.message || error}`;
        this.stateErrors.push(error);
        if (this.stateErrors.length > 20) this.stateErrors.shift();
      }
    }
    if (!text) {
      text = outlineLib.fallbackOutline({ title, rows });
      if (text) status = 'fallback';
    }
    const record = {
      key, status, chars: text.length, attempts, reason, title: String(title || '').slice(0, 160), updatedAtMs: Date.now(),
    };
    this.outlineCache.set(key, text);
    this.outlineStatus.set(key, record);
    if (key && text && this.outlinePersistence && typeof this.outlinePersistence.save === 'function') {
      try { await this.outlinePersistence.save({ ...record, text }); }
      catch (error) {
        this.stateErrors.push(error);
        if (this.stateErrors.length > 20) this.stateErrors.shift();
      }
    }
    return text;
  }

  /**
   * Stable cache identity for one course. Uses courseId rather than jobId: every segment has a
   * different jobId, so keying on it would mean a fresh cache per segment.
   */
  cacheIdentityFor(job) {
    const course = String(job?.courseId || job?.media?.sourceKey || job?.media?.videoId || 'unknown')
      .trim()
      // Part number does not affect cache identity: all parts of one BV share a single course context.
      .replace(/#p\d+$/i, '');
    const normalized = course.replace(/[^A-Za-z0-9:._-]+/g, '-').slice(0, 56);
    return `vm:${normalized || 'unknown'}`;
  }

  /**
   * Cumulative model cost for one note in CNY, estimated on the higher-priced side.
   * Only metered usage counts; legacy unmetered jobs count as 0 and stay visible in diagnostics.
   */
  async noteSpendCny(targetPath) {
    if (!targetPath || !this.jobStore || typeof this.jobStore.all !== 'function') return 0;
    const jobs = await this.jobStore.all();
    let usd = 0;
    for (const job of jobs) {
      if (String(job?.targetPath || '') !== String(targetPath)) continue;
      const usage = job?.actualUsage;
      if (!usage) continue;
      const cost = modelCost(job?.model || 'deepseek-flash', usage);
      if (!cost) continue;
      usd += (cost.hit?.[1] || 0) + (cost.miss?.[1] || 0) + (cost.output?.[1] || 0);
    }
    return usd * 7.1;
  }

  /**
   * Synthesize one clean whole-course summary from the complete subtitle set and saved outline.
   * This is a single bounded call at playback end; it is independent of per-segment live-note jobs.
   */
  async synthesizeCourseSummary({
    targetPath, title = '', courseId = '', outline = '', rows = [], existingMarkdown = '', signal = null,
  } = {}) {
    let sourceRows = Array.isArray(rows) ? rows.filter((row) => row && String(row.text ?? row.content ?? '').trim()) : [];
    if (sourceRows.length < 20 && courseId && targetPath && this.transcriptStore && typeof this.transcriptStore.all === 'function') {
      try {
        const archived = await this.transcriptStore.all({ courseId, targetPath });
        if (Array.isArray(archived) && archived.length >= sourceRows.length) {
          sourceRows = archived.map((entry) => ({ startMs: entry.startMs, text: entry.text }));
        }
      } catch (error) {
        this.stateErrors.push(error);
        if (this.stateErrors.length > 20) this.stateErrors.shift();
      }
    }
    const message = courseSummaryLib.buildCourseSummaryMessage({ title, outline, rows: sourceRows, existingMarkdown });
    if (!message) return { ok: false, reason: '完整字幕不足，暂不能生成全课总结', attempts: 0 };
    let feedback = '';
    let lastReason = '';
    let attempts = 0;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      attempts = attempt;
      let response;
      try {
        response = await this.model.generate({
          system: courseSummaryLib.SUMMARY_SYSTEM,
          message: feedback ? `${message}\n\n${feedback}` : message,
          images: [],
          signal,
          disableThinking: true,
          maxTokensCap: 3200,
        });
      } catch (error) {
        if (signal?.aborted) return { ok: false, reason: '全课总结已取消', attempts };
        lastReason = `总结请求失败：${error?.message || error}`;
        continue;
      }
      const markdown = courseSummaryLib.normalizeSummaryBody(response?.raw);
      const issues = courseSummaryLib.findSummaryQualityIssues(markdown);
      if (!issues.length) {
        return {
          ok: true, markdown, attempts, usage: response?.usage || null,
          promptVersion: courseSummaryLib.SUMMARY_PROMPT_VERSION,
        };
      }
      lastReason = issues.join('；');
      feedback = [
        '【上一稿没有通过全课总结质量校验，请重写完整正文】',
        `问题：${lastReason}`,
        '要求：只用三级及以下标题；直接陈述学科知识；不写左图/右图/画面/本段/视频/字幕等素材旁白；不写待核实事项或无关字幕说明等元说明；不重复标题或段落；不得编造证据中没有的内容。',
      ].join('\n');
    }
    return { ok: false, reason: `全课总结未通过质量校验：${lastReason}`, attempts };
  }

  /**
   * Manual concise rewrite of the whole note. Returns Markdown with figure placeholders;
   * the host resolves figures to freshly recropped complete slides.
   */
  async synthesizeCourseRewrite({
    targetPath, title = '', courseId = '', outline = '', rows = [], existingMarkdown = '', figures = [], signal = null,
  } = {}) {
    let sourceRows = Array.isArray(rows) ? rows.filter((row) => row && String(row.text ?? row.content ?? '').trim()) : [];
    if (sourceRows.length < 20 && courseId && targetPath && this.transcriptStore && typeof this.transcriptStore.all === 'function') {
      try {
        const archived = await this.transcriptStore.all({ courseId, targetPath });
        if (Array.isArray(archived) && archived.length >= sourceRows.length) {
          sourceRows = archived.map((entry) => ({ startMs: entry.startMs, text: entry.text }));
        }
      } catch (error) {
        this.stateErrors.push(error);
        if (this.stateErrors.length > 20) this.stateErrors.shift();
      }
    }
    const message = courseRewriteLib.buildCourseRewriteMessage({ title, outline, rows: sourceRows, existingMarkdown, figures });
    if (!message) return { ok: false, reason: '完整字幕不足，暂不能重写本课', attempts: 0 };
    let feedback = '';
    let lastReason = '';
    let attempts = 0;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      attempts = attempt;
      let response;
      try {
        response = await this.model.generate({
          system: courseRewriteLib.REWRITE_SYSTEM,
          message: feedback ? `${message}\n\n${feedback}` : message,
          images: [],
          signal,
          disableThinking: true,
          maxTokensCap: 8192,
        });
      } catch (error) {
        if (signal?.aborted) return { ok: false, reason: '精简重写已取消', attempts };
        lastReason = `重写请求失败：${error?.message || error}`;
        continue;
      }
      const markdown = courseRewriteLib.normalizeRewriteBody(response?.raw);
      const issues = courseRewriteLib.findRewriteIssues(markdown, figures);
      if (!issues.length) {
        return {
          ok: true, markdown, attempts, usage: response?.usage || null,
          promptVersion: courseRewriteLib.REWRITE_PROMPT_VERSION,
        };
      }
      lastReason = issues.slice(0, 5).join('；');
      feedback = [
        '【上一稿没有通过精简重写校验，请重写完整正文】',
        `问题：${lastReason}`,
        '必须保留所有知识点与例题，直接用三级标题；不写看图说话、素材旁白、元说明；不重复标题或段落；每个配图占位符 {{figure:N}} 必须原样独占一行恰好出现一次。',
      ].join('\n');
    }
    return { ok: false, reason: `精简重写未通过质量校验：${lastReason}`, attempts };
  }

  async generateWithRetry({
    job, bundle, message, allowed, signal = null, preference = '',
    outputLanguage = this.prompt.DEFAULT_OUTPUT_LANGUAGE || 'zh-CN',
    existingMarkdown = '',
  }) {
    const allowedIds = allowed ?? evidenceIdsOf(bundle);
    let attempt = 0;
    let qualityFeedback = '';
    let qualityRetries = 0;

    while (attempt < 5) {
      if (this.interruptKind(job.jobId, signal)) return { ok: false, outcome: 'cancelled' };
      attempt += 1;

      let response;
      try {
        response = await this.model.generate({
          // Keep the system prompt stable; user preferences belong in the message so changing them does not invalidate the shared system cache.
          system: this.prompt.buildSystemPrompt({}),
          message: qualityFeedback ? `${message}\n\n${qualityFeedback}` : message,
          images: (bundle?.frames ?? []).map((f) => f.path),
          // One fixed cache identity per course. The official API caches prefixes automatically, so
          // this field serves compatible gateways with affinity routing and is harmless for the API.
          cacheKey: this.cacheIdentityFor(job),
          signal,
        });
      } catch (error) {
        // Respect an explicit error kind from the adapter (for example, missing credentials are AUTH rather than a network failure).
        // When no kind is supplied, classify by HTTP status, network code, and message.
        // Prefer error.httpStatus; otherwise parse messages such as HTTP 401 emitted by the legacy ModelAdapter.
        // Without parsing these messages, both 401 and 500 could be misclassified as bad-request.
        const kind = error.kind
          ? { kind: error.kind }
          : this.retry.classifyError(this.errorFacts(error, signal));
        const action = this.retry.nextAction(kind.kind, attempt);
        const outcome = this.outcomeFor(kind.kind, action, attempt);
        if (outcome.retry) { await this.sleep(outcome.delayMs); continue; }
        return outcome;
      }

      if (this.interruptKind(job.jobId, signal)) return { ok: false, outcome: 'cancelled' };

      const parsed = this.parser.parseDraft(response.raw, {
        finishReason: response.finishReason,
        allowedEvidenceIds: allowedIds,
      });
      if (parsed.ok) {
        // Deterministic formula guard: prompt instructions are soft constraints and real runs have still produced unsupported formula terms.
        // Check whether every formula term appears in source evidence; downgrade unsupported completions to \cdots and add a review claim.
        // This is a final evidence check, not a formula reconstruction step.
        // Change only symbols classified as model-added; preserve the rest of the generated body.
        const guarded = this.guardFormula
          ? this.guardFormula(parsed.draft, bundle)
          : { draft: parsed.draft, softened: false };
        if (guarded?.softened) {
          // Revalidate the draft after downgrading a formula because the replacement may leave an empty expression.
          try {
            validateNoteDraft(guarded.draft, { allowedEvidenceIds: allowedIds });
          } catch (error) {
            return { ok: false, outcome: 'blocked', blockReason: 'formula-guard', reason: error.message };
          }
        }
        const qualityIssues = findDraftQualityIssues(guarded.draft, existingMarkdown);
        if (qualityIssues.length) {
          if (qualityRetries < 2 && attempt < 5) {
            qualityRetries += 1;
            qualityFeedback = [
              '【上一稿未通过笔记质量校验，必须整段重写后再输出完整 JSON】',
              ...qualityIssues.map((issue) => `- ${issue}`),
              '- 不要写左图/右图/上图/下图/图中/画面中/画面切到/本段画面/本段字幕/截图中/如图所示/两幅图，也不要描述图片外观或画面停留。用电路拓扑、元件名、信号与反馈通路直接讲知识。',
              '- 不要写“无关字幕说明”“待核实事项”“不新增正文”等元说明空章节；与前文实质重复的段落整段删除，只保留新的知识；没有新知识就只写一句简短衔接。',
              '- 保留原有有效知识和 evidenceRefs，重新输出完整 JSON。',
            ].join('\n');
            continue;
          }
          return {
            ok: false, outcome: 'blocked', blockReason: BLOCK_REASON.DRAFT_INVALID,
            reason: `笔记质量校验失败：${qualityIssues.slice(0, 4).join('；')}`,
          };
        }
        return {
          ok: true,
          draft: guarded.draft,
          softened: Boolean(guarded?.softened),
          // Carry the exact preferences and generation parameters used by this segment into the commit stage.
          // Do not read preferences a second time; the user may have changed settings while generation was in progress.
          // A second read would make the ledger claim that the draft used a preference version that did not produce it.
          preference,
          outputLanguage: this.prompt.normalizeOutputLanguage
            ? this.prompt.normalizeOutputLanguage(outputLanguage)
            : outputLanguage,
          requestParams: response.requestParams ?? null,
        };
      }

      const kind = parsed.reason === 'TRUNCATED'
        ? ERROR_KIND.TRUNCATED
        : parsed.reason === 'EMPTY' ? ERROR_KIND.EMPTY : ERROR_KIND.BAD_REQUEST;
      const action = this.retry.nextAction(kind, attempt);
      const outcome = this.outcomeFor(kind, action, attempt, parsed.detail || parsed.reason);
      if (outcome.retry) { await this.sleep(outcome.delayMs); continue; }
      return outcome;
    }
    return { ok: false, outcome: 'failed', reason: '超过最大重试次数' };
  }

  /**
   * Map an error kind and retry decision to the job's concrete outcome.
   *
   * This method selects retry, BLOCKED, FAILED, or CANCELLED. It does not perform writes.
   */
  outcomeFor(kind, action, attempt, detail = '') {
    if (kind === ERROR_KIND.CANCELLED || action.action === 'stop') {
      return { ok: false, outcome: 'cancelled' };
    }
    if (kind === ERROR_KIND.TRUNCATED || action.action === 'split') {
      return {
        ok: false,
        outcome: 'blocked',
        blockReason: BLOCK_REASON.TRUNCATED,
        reason: '本段内容超出模型单次输出上限（输出被截断）。证据与时间范围已完整保留，'
          + '不会写入半段正文；请缩短单段时长或调整输出设置后手动重新排队。',
      };
    }
    if (kind === ERROR_KIND.AUTH || kind === ERROR_KIND.BALANCE) {
      return {
        ok: false,
        outcome: 'blocked',
        blockReason: BLOCK_REASON.AUTH,
        reason: action.reason || '鉴权或额度问题，请检查模型配置后手动重新排队',
      };
    }
    if (action.action === 'retry') {
      return { ok: false, retry: true, delayMs: action.delayMs };
    }
    // Network errors, timeouts, 5xx responses, and 429 responses indicate a temporarily unavailable environment.
    // Exhausting retries does not mean the captured lesson segment is invalid; the evidence remains intact.
    // The service is temporarily unreachable. Mark the job BLOCKED so it can be retried after connectivity or configuration is restored.
    // Mark the exhausted job BLOCKED so it can be retried after connectivity or configuration is restored.
    if (RETRYABLE_KINDS.has(kind)) {
      return {
        ok: false,
        outcome: 'blocked',
        blockReason: BLOCK_REASON.RETRY_EXHAUSTED,
        reason: (detail ? `${action.reason}（${detail}）` : action.reason)
          + '。网络或服务暂时不可用，证据与时间范围已完整保留；'
          + '网络恢复后请手动重新排队，不会重复写入已提交的内容。',
      };
    }
    return {
      ok: false,
      outcome: 'failed',
      reason: detail ? `${action.reason}（${detail}）` : action.reason,
    };
  }
  /* ------------------------------------------------------------------ */
  /* State convergence */
  /* ------------------------------------------------------------------ */

  /** Require user action; keep the job BLOCKED and do not retry automatically. */
  async block(jobId, blockReason, reason) {
    const job = await this.jobStore.get(jobId);
    if (!job) return { ok: false, status: 'missing', reason: '任务不存在' };
    if (job.status === JOB_STATUS.COMMITTED) return { ok: true, status: job.status };
    if (job.status === JOB_STATUS.CANCELLED) {
      return { ok: false, status: job.status, reason: '任务已取消，不再自动执行' };
    }
    const nowMs = Date.now();
    try {
      const next = await this.jobStore.transition(jobId, JOB_STATUS.BLOCKED, {
        blockReason,
        lastError: { reason, at: nowMs },
        nextAttemptAtMs: null,
        updatedAtMs: nowMs,
      });
      this.emit();
      return { ok: false, status: next.status, reason, blockReason };
    } catch (error) {
      // If even the BLOCKED state cannot be persisted, propagate the failure; do not pretend the job was handled.
      throw this.storageError(jobId, error);
    }
  }

  /** Return retryable jobs to the queue with their next eligible time; mark non-retryable jobs FAILED. */
  async settleFailure(jobId, { retryable, reason, delayMs = null }) {
    const job = await this.jobStore.get(jobId);
    if (!job) return { ok: false, status: 'missing', reason: '任务不存在' };
    if (job.status === JOB_STATUS.COMMITTED) return { ok: true, status: job.status };
    if (job.status === JOB_STATUS.CANCELLED) {
      return { ok: false, status: job.status, reason: '任务已取消，不再自动执行' };
    }
    const nowMs = Date.now();
    const backoff = delayMs ?? Math.min(MAX_RETRY_BACKOFF_MS, DEFAULT_RETRY_BACKOFF_MS * 2 ** Math.max(0, job.attempts - 1));
    try {
      if (retryable) {
        const next = await this.jobStore.transition(jobId, JOB_STATUS.QUEUED, {
          lastError: { reason, at: nowMs },
          nextAttemptAtMs: nowMs + Math.max(0, Math.round(backoff)),
          updatedAtMs: nowMs,
        });
        this.emit();
        return { ok: false, status: next.status, reason, retryAtMs: next.nextAttemptAtMs };
      }
      const next = await this.jobStore.transition(jobId, JOB_STATUS.FAILED, {
        lastError: { reason, at: nowMs },
        nextAttemptAtMs: null,
        updatedAtMs: nowMs,
      });
      this.emit();
      return { ok: false, status: next.status, reason };
    } catch (error) {
      throw this.storageError(jobId, error);
    }
  }

  /**
   * User cancellation transitions to CANCELLED; plugin unload returns the job to the queue for the next startup.
   * Keep these cases separate so unloading the plugin never discards captured lesson content.
   */
  async settleInterrupted(jobId) {
    const job = await this.jobStore.get(jobId);
    if (!job) return { ok: false, status: 'missing', reason: '任务不存在' };
    if (job.status === JOB_STATUS.COMMITTED) return { ok: true, status: job.status };
    if (job.status === JOB_STATUS.CANCELLED) {
      return { ok: false, status: job.status, reason: '任务已取消' };
    }
    const nowMs = Date.now();
    const byUser = this.cancelRequested.has(jobId);
    try {
      if (byUser) {
        const next = await this.jobStore.transition(jobId, JOB_STATUS.CANCELLED, {
          lastError: { reason: '用户取消', at: nowMs },
          nextAttemptAtMs: null,
          updatedAtMs: nowMs,
        });
        this.emit();
        return { ok: false, status: next.status, reason: '用户取消' };
      }
      const next = await this.jobStore.transition(jobId, JOB_STATUS.QUEUED, {
        lastError: { reason: '插件卸载中断，任务已保留', at: nowMs },
        nextAttemptAtMs: null,
        updatedAtMs: nowMs,
      });
      this.emit();
      return { ok: false, status: next.status, reason: '插件卸载中断，任务已保留' };
    } catch (error) {
      throw this.storageError(jobId, error);
    }
  }

  storageError(jobId, error) {
    const wrapped = new Error(`任务状态写入失败（${jobId}）：${error.message}`);
    wrapped.cause = error;
    wrapped.jobId = jobId;
    return wrapped;
  }

  /** Critical-path state transitions must throw on persistence failure and never report a false success. */
  async transitionOrThrow(jobId, to, patch = {}) {
    try {
      return await this.jobStore.transition(jobId, to, patch);
    } catch (error) {
      throw this.storageError(jobId, error);
    }
  }

  /** Cancel one job explicitly at the user's request; keep this distinct from dispose (plugin unload). */
  async cancel(jobId, reason = '用户取消') {
    this.cancelRequested.add(jobId);
    if (this.active && this.active.jobId === jobId) {
      this.active.controller.abort();
      // Let the active process() call perform the transition to CANCELLED so two writers do not race.
      return { ok: true, status: JOB_STATUS.GENERATING, deferred: true, reason };
    }
    const job = await this.jobStore.get(jobId);
    if (!job) return { ok: false, status: 'missing', reason: '任务不存在' };
    if (job.status === JOB_STATUS.COMMITTED) {
      this.cancelRequested.delete(jobId);
      return { ok: false, status: job.status, reason: '任务已提交，无法取消' };
    }
    if (job.status === JOB_STATUS.CANCELLED) return { ok: true, status: job.status };
    const nowMs = Date.now();
    try {
      const next = await this.jobStore.transition(jobId, JOB_STATUS.CANCELLED, {
        lastError: { reason, at: nowMs },
        nextAttemptAtMs: null,
        updatedAtMs: nowMs,
      });
      this.emit();
      return { ok: true, status: next.status };
    } catch (error) {
      throw this.storageError(jobId, error);
    }
  }

  /**
   * A BLOCKED job leaves that state only through an explicit user retry action.
   *
   * A job blocked by a missing destination must be bound with bindTarget() first; otherwise requeueing immediately blocks it again.
   * Reject the retry and explain the required binding action instead of creating a useless retry loop.
   */
  async requeue(jobId) {
    const job = await this.jobStore.get(jobId);
    if (!job) return { ok: false, status: 'missing', reason: '任务不存在' };
    if (job.status === JOB_STATUS.COMMITTED) return { ok: false, status: job.status, reason: '任务已提交' };
    if (job.status === JOB_STATUS.CANCELLED) return { ok: false, status: job.status, reason: '任务已取消' };
    if (!job.targetPath) {
      return {
        ok: false,
        status: job.status,
        reason: '任务还没有目标笔记路径，请先绑定目标（bindTarget）再重新排队',
        needsTarget: true,
      };
    }
    const nowMs = Date.now();
    try {
      const next = await this.jobStore.transition(jobId, JOB_STATUS.QUEUED, {
        blockReason: null,
        lastError: null,
        nextAttemptAtMs: null,
        updatedAtMs: nowMs,
      });
      this.cancelRequested.delete(jobId);
      this.emit();
      return { ok: true, status: next.status };
    } catch (error) {
      throw this.storageError(jobId, error);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Scheduling */
  /* ------------------------------------------------------------------ */

  /**
   * Drain due jobs with single concurrency, one job at a time, until no eligible job remains.
   *
   * Do not process BLOCKED, CANCELLED, FAILED, or COMMITTED jobs.
   * Respect nextAttemptAtMs so retryable jobs are not repeatedly dequeued in the same cycle.
   */
  async drain({ signal = null, maxJobs = 50 } = {}) {
    if (this.draining) return this.draining;
    const run = this.drainLoop({ signal, maxJobs });
    this.draining = run;
    try {
      return await run;
    } finally {
      this.draining = null;
    }
  }

  async drainLoop({ signal = null, maxJobs = 50 } = {}) {
    const results = [];
    while (!this.stopped && results.length < maxJobs) {
      const job = await this.nextQueued();
      if (!job) break;
      this.running = true;
      this.emit();
      const controller = new AbortController();
      this.active = { jobId: job.jobId, controller };
      try {
        const merged = this.mergeSignal(signal, controller.signal);
        const result = await this.process(job.jobId, { signal: merged });
        results.push({ jobId: job.jobId, ...result });
      } catch (error) {
        // Stop this drain cycle after a state-store failure; record the error and never report success.
        this.stateErrors.push(error);
        results.push({ jobId: job.jobId, ok: false, status: 'storage-error', reason: error.message });
        break;
      } finally {
        this.active = null;
        this.running = false;
        this.emit();
      }
    }
    return { processed: results.length, results, stopped: this.stopped };
  }

  /**
   * @role Select the oldest due job that can resume safely.
   * @accept QUEUED, GENERATED and COMMITTING jobs with targetPath and due retry time.
   * @reject BLOCKED, CANCELLED, FAILED, COMMITTED and unbound jobs; bindTarget owns unbound resumption.
   */
  async nextQueued(nowMs = Date.now()) {
    const jobs = await this.jobStore.all();
    const ready = jobs.filter((job) => {
      // COMMITTING may already have written; resume/confirm rather than regenerate.
      const runnable = job.status === JOB_STATUS.QUEUED
        || job.status === JOB_STATUS.GENERATED
        || job.status === JOB_STATUS.COMMITTING;
      if (!runnable) return false;
      if (!job.targetPath) return false;
      return job.nextAttemptAtMs === null || job.nextAttemptAtMs === undefined || job.nextAttemptAtMs <= nowMs;
    });
    ready.sort((a, b) => (a.createdAtMs - b.createdAtMs) || String(a.jobId).localeCompare(String(b.jobId)));
    return ready[0] ?? null;
  }

  /* ------------------------------------------------------------------ */
  /* Signals and state reporting */
  /* ------------------------------------------------------------------ */

  /** Combine lifecycle and per-job signals; either signal aborts the in-flight request. */
  mergeSignal(signal, extra = null) {
    const parts = [this.abort.signal];
    if (signal) parts.push(signal);
    if (extra) parts.push(extra);
    return parts.length === 1 ? parts[0] : AbortSignal.any(parts);
  }

  /** Interruption source: user means explicit cancellation; lifecycle means plugin unload. */
  interruptKind(jobId, signal = null) {
    if (this.cancelRequested.has(jobId)) return 'user';
    if (this.abort.signal.aborted) return 'lifecycle';
    if (signal?.aborted) return 'user';
    return null;
  }

  /** Validate a persisted draft; return null when invalid so the caller can regenerate it. */
  validateSavedDraft(draft, bundle) {
    try {
      validateNoteDraft(draft, { allowedEvidenceIds: evidenceIdsOf(bundle) });
      return draft;
    } catch (error) {
      return null;
    }
  }

  /** Current state snapshot for UI subscriptions; the UI must not access jobStore directly. */
  async snapshot() {
    const summary = typeof this.jobStore.summary === 'function'
      ? await this.jobStore.summary()
      : { counts: await this.jobStore.counts(), latestCommitted: null };
    const counts = summary.counts;
    return {
      pipeline: {
        generating: this.generating > 0 ? 1 : 0,
        running: this.running,
        pending: counts.pending,
        blocked: counts.blocked ?? 0,
        failed: counts.failed,
        committed: counts.committed,
        latestCommitted: summary.latestCommitted || null,
        // Expose diagnostic counts; otherwise recorded errors would remain unread internal data.
        // Keep only counts in the UI snapshot; do not expose full Error objects or private details.
        // Expose counts only because snapshots are pushed to the UI.
        stateErrorCount: this.stateErrors.length,
        embedViolationCount: this.embedViolations.length,
      },
    };
  }

  /**
   * Diagnostic details include bounded internal error summaries and invalid asset references removed from model output.
   *
   * The state snapshot is pushed after every update; including full error strings would make it unnecessarily heavy.
   * Expose counts in the snapshot and return detailed diagnostics through this separate method.
   * Keep the two outputs separate: snapshots expose counts, while this method returns details.
   *
   * @param {number} [limit] Maximum number of diagnostic entries to return
   */
  diagnostics({ limit = 10 } = {}) {
    const cap = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 10;
    return {
      stateErrors: this.stateErrors.slice(-cap).map((error) => ({
        message: String(error?.message ?? error),
        code: error?.code ?? null,
      })),
      embedViolations: this.embedViolations.slice(-cap).map((item) => ({
        target: item.target,
        reason: item.reason,
      })),
      stateErrorCount: this.stateErrors.length,
      embedViolationCount: this.embedViolations.length,
    };
  }

  emit() {
    void this.snapshot()
      .then((state) => this.onState(state))
      .catch((error) => {
        // A state-notification failure does not change the job result, but it must be recorded rather than swallowed.
        this.stateErrors.push(error);
        if (this.stateErrors.length > 20) this.stateErrors.shift();
        if (this.onStateError) this.onStateError(error);
      });
  }

  dispose() {
    this.stopped = true;
    this.abort.abort();
    this.running = false;
    for (const controller of this.active ? [this.active.controller] : []) controller.abort();
  }
}

module.exports = { PipelineCoordinator, EvidenceUnavailable, evidenceIdsOf, digest, previousBody };
