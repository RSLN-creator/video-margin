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
const { retrieveRelevantTranscriptEvidence } = require('../domain/transcript-retrieval');
const { buildSemanticTimelineEntries } = require('../domain/semantic-timeline');
const visualDiagnostics = require('./visual-diagnostics');
const outlineLib = require('../ai/course-outline');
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

/**
 @role Return the existing body from the managed lesson-notes section as no-rewrite context.
 * @scope Exclude frontmatter and unrelated user-authored sections from the prompt budget.
 * @owner domain/follow-context.js; kept here as a compatibility export for existing callers/tests.
 */
const previousBody = followContext.noteBody;

class PipelineCoordinator {
  /**
   * @param {object} deps
   @param {object} deps.jobStore JobStore instance (the single source of persisted jobs)
   @param {object} deps.assetStore AssetStore instance
   * @param {object} deps.model            { generate(request) → {raw, finishReason, usage} }
   * @param {object} deps.assembler        { normalizeSection, assembleBlock, mergeIntoNote, validateAssembly }
   * @param {object} deps.context          { applyDelta, buildContextView }
   @param {object} deps.notes Note persistence adapter: { read(file), commit(file, raw, text) }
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
   *   避免又出现"字段名对不上导致静默不生效"的接缝错误。
   @param {() => string} [deps.getOutputLanguage] Independent output-language provider
   @param {() => string} [deps.getContextStrategy] Context strategy provider (compact / balanced / full)
   @param {(state:object) => void} [deps.onState] State snapshot callback for the UI
   @param {(error:Error) => void} [deps.onStateError] Callback for snapshot errors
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
    // Serialize ingest decisions through enqueue so simultaneous seek/replay events
    // cannot both miss an in-flight job before either one reaches the job store.
    this.ingestTail = Promise.resolve();
    /** Cache one course outline per course; cache an empty result after failure to avoid repeated model charges. */
    this.outlineCache = new Map();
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
   * 把已经成功写入 Markdown 的任务区间写进课程覆盖索引。
   *
   * 调用时任务仍处于 COMMITTING：必须先原子持久化全部新增区间，再转为 COMMITTED。
   * 这样并发 ingest 始终能从 in-flight 任务或 committed coverage 至少看到一个，
   * 不会在两者之间出现可重复排队的竞态窗口。写入失败时保留 COMMITTING，恢复只补账本。
   * 未成功写入 Markdown 的任务（失败 / BLOCKED / 未提交）一律不记覆盖，
   * 否则用户会永久丢掉那一段内容。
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
      // 一个任务可能生成多个不连续新增时间片；用稳定子 ID 保证恢复时逐条幂等认账。
      jobId: ranges.length === 1
        ? job.jobId
        : `${job.jobId}:coverage:${range.startMs}-${range.endMs}`,
      parentJobId: ranges.length > 1 ? job.jobId : null,
      committedAtMs: Date.now(),
    }));
    // 多区间必须使用 coverageStore 的单次原子写入，避免崩溃留下半份覆盖索引。
    let result;
    if (typeof this.coverage.appendMany === 'function') {
      result = await this.coverage.appendMany(entries);
    } else {
      if (entries.length > 1) {
        throw new Error('覆盖索引不支持 appendMany，拒绝非原子记录多个新增时间片');
      }
      // 单区间兼容旧的轻量测试/适配器；生产 store 提供 appendMany。
      result = await this.coverage.append(entries[0]);
    }

    // 覆盖数据完全持久化之后再记录确认时间。若 Job patch 失败，下一次 resume
    // 会通过稳定 range jobId 重放 appendMany；覆盖 store 的操作幂等，不会生成副本。
    if (typeof this.jobStore.patch === 'function') {
      await this.jobStore.patch(job.jobId, {
        coverageRecordedAtMs: Date.now(),
      });
    }
    return result;
  }

  /**
   * @role 只读对账某篇笔记的 coverage 记录与当前正文。
   * @invariant 不删除任何记录；missing 可能包含用户手改，必须由 UI 显式确认后清除。
   * @failure 笔记不存在/覆盖索引未装配时返回 ok:false，不把空结果当成“全部正常”。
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
   * @role 用户显式确认后清除 stale coverage；清除前按当前正文重新对账。
   * @invariant 只删当前仍被判定 missing 的 jobId；present/unknown 一律不动。
   * @failure 没有仍 stale 的记录时返回 ok:false，不误删。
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

    // 只拒绝"给了但不是字符串"这种明确错误；null/缺省是合法的"未绑定"，不是缺参。
    if (targetPath !== null && (typeof targetPath !== 'string' || !targetPath.trim())) {
      throw new Error('ingest 的 targetPath 必须是非空字符串或省略：空字符串无法区分"未绑定"与"绑定错"');
    }

    // 幂等短路：同一段（jobId 由 sourceKey + 时间范围稳定推导）重复投递时，
    // 直接返回既有任务，不再落盘截图、不再推进状态机。
    // 不做这一步的话，已提交的段会撞上 "committed → persisted" 被状态机拒绝，
    // 用户看到的是报错，虽然数据没坏，但把"正常重复"说成了"异常"。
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

    // 课程覆盖去重：partial 不再只是诊断状态，而是据此切出真正的新内容区间。
    // job.range/jobId 仍保留采集到的原始片段身份；coverageRanges 独立记录本任务实际新增的内容。
    let coverageDecision = null;
    if (targetPath && this.coverage && typeof this.coverage.find === 'function') {
      coverageDecision = await this.coverage.find({
        segment: { media, targetPath, range, sessionId },
      });
      const decision = coverageDecision;
      if (decision && decision.status === 'covered') {
        // 已覆盖：不落盘、不入队，如实告诉调用方这是重复观看。
        // 这不是错误，也不该写入任何东西。
        return {
          job: existing ?? null,
          bundle: null,
          frames: [],
          covered: true,
          coverage: decision,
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
    // 部分重叠时只对没有字幕/已有转写覆盖的新增时间片保留原始 PCM。
    // 不把不连续区间拼接，也不对已有文字证据重复付 ASR 费用。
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
    // 附件目录名：**全链路唯一来源**是 domain/asset-key。
    //
    // 在这里生成一次，写进任务对象（job.courseAssetKey），后续截图裁剪、
    // 视觉资产、外部图片全部用它。上一版在这里清洗一次、在视觉桥里用
    // 原始 `courseId` 又清洗一次、外部图片更是直接传 `courseId`，
    // 三处对冒号/斜杠/空格的处置不一致，同一门课的图可能落进不同目录。
    const courseKey = courseAssetKey(media.sourceKey);
    for (const frame of picked) {
      if (!frame.dataUrl) continue;
      // 先落盘，再进任务。资产哈希与证据 ID 由 AssetStore 分开返回。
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

    // 音频落盘：部分重叠时按每个新增时间片分别切 PCM，绝不把不连续语音拼成一条假时间轴。
    let audioPath = null;
    let audioRange = null;
    const audioSegments = [];
    if (input.audio && typeof input.audio.pcmBase64 === 'string' && input.audio.pcmBase64) {
      if (!this.audio || typeof this.audio.wavFromPcmBase64 !== 'function') {
        const error = new Error('未注入音频编解码模块，本段音频无法落盘');
        if (partialOverlap) {
          // partial capture 必须拒绝静默丢弃不可重采的语音；调用方可以明确提示并重新采集。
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

    // 完整证据包入账：字幕正文与起止时间、帧路径与哈希、源指纹都要在，
    // 否则重启后没有依据重建 bundle，只能报"缺少证据包"。
    // 仍然不存 Base64 —— 图片与音频只保留路径引用。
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

    const job = {
      schemaVersion: 2,
      jobId,
      courseId,
      sessionId,
      segmentId,
      media,
      range,
      targetPath,
      // 资产身份在这里定一次、随任务持久化：后续所有落盘（截图/裁剪/外部图）
      // 都用它做目录名。不放在各模块各自推导，是因为那正是上一版目录分裂的成因。
      courseAssetKey: courseKey,
      evidence: {
        bundle,
        subtitleIds: bundle.subtitles.map((c) => c.id),
        frameEvidenceIds: bundle.frames.map((f) => f.evidenceId),
        framePaths: bundle.frames.map((f) => f.path),
        // 音频区间必须单独入账：转写要用它标注覆盖范围，
        // 而 bundle.range 是片段区间，两者不是一回事。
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
      // 未绑定目标：停在 persisted。既没进队列，也没丢证据，等 bindTarget() 补路径。
      this.emit();
    }
    // 返回完整证据，供同一次流程直接使用（不必从磁盘回读）
    return { job: await this.jobStore.get(jobId), bundle, frames };
  }

  /**
   * 给"已采集但未绑定笔记"的任务补上目标路径并入队。
   *
   * 这是 persisted 唯一的前进方式，也是唯一允许写入 targetPath 的地方——
   * 适配器不得自行猜测默认目录或复用上一门课的路径。
   * 已绑定过的任务不允许改绑：改绑会让同一段证据写到两份笔记里。
   *
   * @param {string} jobId
   * @param {string} targetPath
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
      // 已经在队列里但缺路径（旧账本）：补上路径即可，状态不动
      if (job.targetPath) return { ok: true, status: job.status, job };
      return this.attachPath(jobId, targetPath, nowMs);
    }
    // 因缺路径被卡住的任务：补路径并直接回队列，用户不必再点一次"重新排队"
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

  /** 就地补写 targetPath，不改状态。会写盘并返回最新任务。 */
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
  /* 恢复                                                                */
  /* ------------------------------------------------------------------ */

  /**
   * 从磁盘记录重建 EvidenceBundle，并确认所有截图仍在。
   *
   * 不猜、不回填、不跳过：任何一项对不上都抛 EvidenceUnavailable，
   * 由调用方把任务置为 BLOCKED 并保留原记录。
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
   * 恢复：整理中断任务的状态，**不**发起任何模型请求。
   *
   * 返回值区分 resumable（可继续处理）与 blocked（需人工处理），
   * 并且不把状态写入失败算成恢复成功。
   */
  async resume() {
    const jobs = await this.jobStore.all();
    const counts = { resumable: 0, blocked: 0, unbound: 0, committed: 0, failed: 0, cancelled: 0, errors: [] };
    const nowMs = Date.now();

    // 中断态回到队列必须走合法迁移：captured 只能经 persisted 再入队。
    //
    // COMMITTING 刻意不在这里回滚：它可能已经写成功、只是没确认，
    // 回滚成 queued 会让调度器重新生成并再次追加正文。
    // 让它保持 committing 交给 process() 认账——认得上就直接确认，认不上才重来。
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

      // 缺目标路径的任务不计入 resumable：它进不了队列，进队列也只会在
      // 第一行就 BLOCKED。如实算作"等待绑定"，让 UI 能提示用户去选笔记。
      const hasTarget = Boolean(job.targetPath);
      const steps = pathToQueued[job.status];

      if (job.status === JOB_STATUS.QUEUED || job.status === JOB_STATUS.GENERATED) {
        if (hasTarget) counts.resumable += 1;
        else counts.unbound += 1;
        continue;
      }

      // COMMITTING 原样保留，交给 process() 认账（可能只是没来得及写 COMMITTED）
      if (job.status === JOB_STATUS.COMMITTING) {
        if (hasTarget) counts.resumable += 1;
        else counts.unbound += 1;
        continue;
      }

      if (!steps) {
        counts.errors.push({ jobId: job.jobId, message: `未知任务状态：${job.status}` });
        continue;
      }

      // captured/persisted 且没有目标：只恢复到 persisted 为止，不推进到 queued
      const target = hasTarget ? steps : steps.filter((to) => to !== JOB_STATUS.QUEUED);
      if (!target.length) { counts.unbound += 1; continue; }

      try {
        for (const to of target) {
          await this.jobStore.transition(job.jobId, to, { updatedAtMs: nowMs });
        }
        if (hasTarget) counts.resumable += 1;
        else counts.unbound += 1;
      } catch (error) {
        // 存储异常必须被记录并如实上报，不能算成恢复成功
        counts.errors.push({ jobId: job.jobId, message: error.message });
      }
    }

    this.emit();
    return { ...counts, ok: counts.errors.length === 0 };
  }

  /* ------------------------------------------------------------------ */
  /* 处理                                                                */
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

    // COMMITTING：上一次已经进入写入阶段，但没来得及确认完成。
    // 先看磁盘正文是否恰好等于当时的"期望摘要"——相等就说明写成功了，
    // 只是账本没跟上；此时必须直接认账，绝不能重新生成再合并一遍（那会重复追加正文）。
    if (job.status === JOB_STATUS.COMMITTING) {
      const acknowledged = await this.acknowledgeCommitted(job);
      if (acknowledged) return acknowledged;
      // 认不了账：正文不等于期望摘要，说明写入没完成或被改过。
      // 此时若已有草稿，走 GENERATED 分支直接重新组装提交；
      // 没有草稿就只能重新生成——两种情况都用同一套幂等合并，不会重复追加。
    }

    // GENERATED（含认账失败的 COMMITTING）：有合法草稿就直接提交，不重复请求模型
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
   * 认账：判断"上次写入其实成功了，只是账本没确认"。
   *
   * 判据只有一个——磁盘正文的摘要等于提交前记下的 expectedNoteDigest。
   * 相等说明 Markdown 已经落笔且没被别人改过，那就不该再写一次。
   *
   * 返回 null 表示无法认账（没有期望摘要、笔记不存在、内容对不上），
   * 由调用方按正常流程重新处理。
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
      // 读不到就不是"已写成功"，交给正常流程判断
      return null;
    }
    if (raw === null || raw === undefined) return null;
    if (digest(raw) !== expected) return null;

    try {
      // 覆盖必须在 COMMITTING 期间完整持久化，之后才允许转 COMMITTED。
      // 否则另一个 ingest 可能同时看不到覆盖记录、也看不到 in-flight 任务，
      // 在极短窗口内重新排队同一段课程内容。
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
      // 笔记摘要已匹配，说明正文确实写入；覆盖失败时保留 COMMITTING，
      // 让下一次恢复只重试账本，不重新请求模型或改写 Markdown。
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
   * 将本段已经获得的字幕与 ASR 结果写入独立课程档案。
   * 档案记录来源证据，不是 Markdown 提交成功标记；写入具备内容幂等性，
   * 因此任务重试不会重复追加，也不依赖 JobStore 保留期。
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
    // 旧 JobStore 任务可能仍保留分P级 courseId；优先从稳定媒体身份归一化，
    // 确保升级前排队、升级后才执行的任务也进入同一 BV 课程档案。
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

    // 新格式支持多个不连续音频片段；旧任务继续从 audioPath/audioRange 迁移读取。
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

    // 保持字幕优先：某段音频只要已有字幕与其时间相交，就不再为该段追加 ASR，
    // 避免同一时间同时出现两份不同来源的文本；但不让一段字幕跳过其他无字幕的增量音频。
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
      // 音频已经落盘，转写只读不写；失败不改变任务状态，由调用方决定提示方式。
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
        // ASR 只提供区间级文本；把供应商区间限制在真实音频片段内，不推造词级时间戳。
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
        // 用户取消必须原样抛给上层，否则可能继续烧额度。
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
   * 生成阶段：快照正文 → 转写（若需要）→ 请求模型 → 校验 → 持久化草稿 → 提交。
   */
  async generateAndCommit(job, bundle, { title = '', courseContext = null, signal = null } = {}) {
    const jobId = job.jobId;
    // 不退回空字符串：'' 会被 notes.read 当成"读空路径"，错误会推迟到写盘时才暴露。
    const targetPath = job.targetPath ?? job.evidence?.targetPath ?? null;
    if (!targetPath) {
      return this.block(jobId, BLOCK_REASON.TARGET_MISSING, '任务缺少目标笔记路径，无法生成与提交');
    }

    const rawSnapshot = await this.notes.read(targetPath);
    if (rawSnapshot === null || rawSnapshot === undefined) {
      return this.block(jobId, BLOCK_REASON.TARGET_MISSING, `目标笔记不存在：${targetPath}`);
    }
    const noteBaseDigest = digest(rawSnapshot);

    // 语音转写必须在请求模型前完成，并把结果写进证据包——
    // 转写发生在生成之后的话，模型已经写完正文，转写文本就只是"额外信息"，
    // 永远进不了这一段笔记，等于白花钱。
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
        // 转写结果必须立刻落进任务账本：否则进程崩溃后重来一遍要再付一次 ASR 费用，
        // 而且用户会看到同一段音频被转了两次（内容相同、ID 相同，但费用是真的）。
        await this.jobStore.patch(jobId, {
          evidence: {
            ...job.evidence,
            bundle: { ...job.evidence.bundle, transcripts: effectiveBundle.transcripts },
          },
          updatedAtMs: Date.now(),
        }).catch((error) => {
          // 只写不进去不算致命：本次仍用内存里的转写继续，
          // 但必须留痕，否则用户会遇到"重试后又付一次钱"却查不到原因。
          this.stateErrors.push(error);
          if (this.stateErrors.length > 20) this.stateErrors.shift();
        });
      } else if (!speech.skipped) {
        // 该转却转不了：如实记录，让提示词与界面都能说明"这段缺语音文本"。
        transcriptNote = speech.reason;
      }
    }

    // 独立于 JobStore 生命周期持久化字幕/ASR 历史证据，再调用模型。
    // 写入失败时阻止生成；重试依靠档案内容幂等，不会重复追加。
    const archived = await this.persistCourseTranscriptArchive(job, effectiveBundle);
    if (!archived.ok) return archived;

    // 课程标题：优先用调用方给的，其次用任务上已入账的，最后从媒体指纹兜底。
    //
    // 为什么要兜底：真实跟随链路（main.js:ingestIntoSegment）调 process() 时
    // 只传 signal，从不传 title。若这里直接落到空串，提示词里的"课程：xxx"
    // 整行消失——模型失去"这是哪门课、哪个分P"的唯一线索，
    // 写出来的标题就只能靠字幕内容猜。
    const courseTitle = title || job.title || titleFromMedia(job.media) || '';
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
    // 章节清单必须来自磁盘正文；索引是缓存，正文才是权威。
    const sections = this.assembler.existingSections(rawSnapshot);
    // courseContext 可选：缺省时从 rawSnapshot 确定性重建（标题 + 加粗术语，不调模型）；
    // 传入时直接使用，不与磁盘正文对账。sections / recentBody 始终来自磁盘正文。
    // contextView = 当前章节 + 标题树（始终）+ 最近原文（按 contextStrategy 与字符预算）。
    // 本次 strategy 与实际段数/字符数写进 Job，保证“设置改了但请求没变”可回溯。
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
          // 历史检索失败不能伪装成成功，也不应吞掉当前片段直接证据。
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
    // 持久化仅含数量/预算的检索诊断，便于复盘模型实际拿到多少历史上下文；
    // 不复制历史字幕正文，避免把原始档案在 JobStore 里再存一份。
    if (retrievalSummary && typeof this.jobStore?.patch === 'function') {
      try {
        await this.jobStore.patch(jobId, { transcriptRetrieval: retrievalSummary });
      } catch (error) {
        this.stateErrors.push(error);
        if (this.stateErrors.length > 20) this.stateErrors.shift();
      }
    }
    // 用户写作偏好：每次生成现读一次，改完设置重新跟随就生效。
    //
    // 这一段曾经是空的（F-02）：这里调的是 buildSystemPrompt({})，
    // 偏好只在 Golden Set 评测链路里被传进去，于是"设置页改了偏好、
    // 生产输出完全不变"成为默认行为。现在偏好走用户消息，system 保持恒定。
    const preference = this.readPreferences();
    const outputLanguage = this.readOutputLanguage();
    const notePlanMode = /笔记类型：(knowledge|record|mixed)/.exec(courseOutlineText || '')?.[1] || null;
    const buildMessageForContext = (candidateView) => this.prompt.buildUserMessage({
      sequence: this.evidence.buildSequence(effectiveBundle),
      contextView: candidateView,
      historicalEvidence,
      // rawSnapshot 仅作为提交 CAS 基线与 Markdown 组装输入；不再把整篇笔记默认注入模型。
      title: courseTitle,
      // 分区/UP/简介：决定这篇按知识笔记还是记录笔记组织。
      videoMeta: job.media?.videoMeta ?? null,
      outline: courseOutlineText || null,
      rangeText: `${Math.round(effectiveBundle.range.startMs / 1000)}s – ${Math.round(effectiveBundle.range.endMs / 1000)}s`,
      incrementalRanges: effectiveBundle.incrementalRanges ?? null,
      // 该转写却没转成功时必须进提示词：否则模型不知道自己只有截图，
      // 会把画面里看到的半个公式编成本段结论。
      speechGap: transcriptNote,
      customPrompt: preference,
      outputLanguage,
    });
    let message = buildMessageForContext(contextView);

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
      const imageCount = Array.isArray(effectiveBundle.frames) ? effectiveBundle.frames.length : 0;
      const fitted = followContext.fitNearContextToInputBudget({
        markdown: rawSnapshot,
        strategy: contextStrategy,
        inputBudgetTokens,
        estimate: (candidate) => {
          const candidateView = buildContextView(candidate);
          const candidateMessage = buildMessageForContext(candidateView);
          return estimateInputTokens({
            text: `${systemForEstimate}\n${candidateMessage}`,
            imageCount,
          }).estimatedTotalTokens;
        },
      });
      if (fitted.budgetLimited) {
        nearContext = fitted;
        contextView = buildContextView(nearContext);
        message = buildMessageForContext(contextView);
      }
    }

    let generated;
    try {
      generated = await this.generateWithRetry({
        job: generating, bundle: effectiveBundle, message, allowed, signal, preference, outputLanguage,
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

    // 取消之后不得继续写入：草稿可以丢，笔记不能被改
    const interrupted = this.interruptKind(jobId);
    if (interrupted) return this.settleInterrupted(jobId);

    // 先落盘草稿，再进 GENERATED —— 两者在同一次原子写里完成
    const saved = await this.transitionOrThrow(jobId, JOB_STATUS.GENERATED, {
      draft: generated.draft,
      // 生成参数一并入账：以后能回答"这条笔记为什么这样生成"。
      //
      // 这里记的是**本次实际使用的值**，不是插件的当前设置——
      // 用户在生成之后改设置，历史任务的可追溯性不能跟着变。
      // 取值由模型适配器描述（它和真正拼请求体的是同一份参数解析），
      // 本模块不自己算，否则又会出现"账本写的和实际发的不一致"。
      promptVersion: this.prompt.PROMPT_VERSION,
      notePlanMode,
      outlinePresent: Boolean(courseOutlineText),
      // 上下文策略与最近原文用量是另一维变量：同一 Prompt 版本下，
      // 三档策略会让模型看到不同长度的历史正文；chars 只是最近正文长度，
      // 标题树长度由 strategy 推导，不是 contextView 总长。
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
        // 被移除的引用必须可查：这是"模型试图越界"的证据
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
   * 补写视觉诊断的后续阶段快照。诊断是 best-effort 元数据，
   * 不得改变笔记提交结果，也不得覆盖原始 note body。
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
      // 恢复提交：生成可能发生在很久以前，用户很可能改过正文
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
    // 安全校验之后再按"笔记已有"去重：模型会照抄历史正文里的 ![[...]]，
    // 它们路径合法、能过白名单，但会让同一张图在笔记里出现两三次。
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
    const merged = this.assembler.mergeIntoNote(raw, assembled);
    const check = this.assembler.validateAssembly(raw, merged);
    if (!check.ok) {
      return this.block(jobId, BLOCK_REASON.DRAFT_INVALID, `组装校验失败：${check.reason}`);
    }

    if (this.interruptKind(jobId, signal)) return this.settleInterrupted(jobId);

    // 提交前把"写完之后正文应有的摘要"一并入账。
    //
    // 为什么必须这样做：写入 Markdown 与写 COMMITTED 是两次独立的磁盘操作，
    // 中间崩溃就会出现"正文已改、账本不知道"的状态。若不记录期望摘要，
    // 恢复时只能重新生成再合并一次，正文就会重复追加（标题去重掩盖不了这一点）。
    // 有了 expectedDigest，恢复时只要磁盘正文恰好等于它，就能确认"上次其实写成功了"。
    const expectedDigest = digest(merged);
    await this.transitionOrThrow(jobId, JOB_STATUS.COMMITTING, {
      expectedNoteDigest: expectedDigest,
      updatedAtMs: Date.now(),
    });
    this.emit();
    try {
      await this.notes.commit(job, raw, merged);
    } catch (error) {
      // 写入失败：任务留在待恢复，不标记完成
      return this.settleFailure(jobId, { retryable: true, reason: `写入失败：${error.message}` });
    }
    // notes.commit 已成功返回；与视觉桥草稿、sanitizer 后草稿分开记录。
    await this.recordCommittedNoteVisualDiagnostics(jobId, merged);

    // 时间轴只记录真实提交的语义单元；写入失败时任务仍留在 COMMITTING，
    // 恢复会从已持久化 draft 重建同一组确定性 ID，不会重跑模型。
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

    // Markdown 已成功写入，但任务仍保持 COMMITTING，直到覆盖账本完整持久化。
    // 这样其它并发 ingest 始终能通过 in-flight 索引复用这个任务，不会从
    // “笔记已写”到“coverage 写盘”的间隙重复处理同一段课程内容。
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

    // 只记录不阻塞：密度异常留给真实分布决定阈值；计算失败不能拖垮已写入的笔记。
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

    // 提交成功后才更新课程上下文（索引用的是已提交内容）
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
   * 把异常翻译成 retry.classifyError 认识的输入。
   *
   * 旧链路的 ModelAdapter 抛的是 `HTTP 401 {...}` 这种字符串，
   * 不解析状态码就会把 401（该去改配置）和 500（该等一等）统统判成 bad-request，
   * 结果用户看到"请求参数被拒绝"却找不到真正原因。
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
    // fetch 在断网/被中断时抛的就是 TypeError: Failed to fetch
    if (/failed to fetch|networkerror|network error|load failed/i.test(message)) facts.code = 'ECONNRESET';
    return facts;
  }

  /**
   *
   * 截断一律 BLOCKED：不做自动二分，不提交半段，不把父任务标记为成功。
   * 父子任务模型留给后续阶段，本轮只保证"不丢、不假成功"。
   */
  /**
   * 课程大纲：一门课只规划一次，之后每段都带着它写。
   *
   * 为什么需要：分段生成时每段只看到自己那几分钟，同一门课的框架会被反复介绍、
   * 章节名各写各的。给一份全局大纲，模型知道"这门课一共讲什么、这段是第几块"。
   * 失败或字幕不足时返回空串，不影响生成本身。
   */
  /**
   * 用整门课的字幕提前规划大纲（宿主在绑定笔记、拿到全部字幕时调用）。
   *
   * 为什么要在生成前做：大纲的输入是"整门课字幕"，而生成时能读到的转写档案
   * 只有已处理过的段。不提前规划，第一段永远没有大纲，要等跑完几段才生效。
   * 失败不影响生成（内部已兜底），这里也不等待结果。
   */
  primeCourseOutline({ courseId = '', rows = [], title = '', videoMeta = null } = {}) {
    const key = String(courseId || '').split('#')[0];
    if (!key) return null;
    if (this.outlineCache?.has(key)) return null;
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
    if (this.outlineCache.has(key)) return this.outlineCache.get(key);
    if (!outlineLib.shouldBuildOutline(rows)) {
      this.outlineCache.set(key, '');
      return '';
    }
    let text = '';
    try {
      const response = await this.model.generate({
        system: outlineLib.OUTLINE_SYSTEM,
        message: outlineLib.buildOutlineMessage(rows, title, videoMeta),
        images: [],
        signal,
      });
      text = outlineLib.formatOutline(response?.raw, { title, videoMeta, rows });
    } catch (error) {
      // 大纲只是增益：失败就按没有大纲继续，但留痕便于排查。
      this.stateErrors.push(error);
      if (this.stateErrors.length > 20) this.stateErrors.shift();
      text = '';
    }
    this.outlineCache.set(key, text);
    return text;
  }

  async generateWithRetry({
    job, bundle, message, allowed, signal = null, preference = '',
    outputLanguage = this.prompt.DEFAULT_OUTPUT_LANGUAGE || 'zh-CN',
  }) {
    const allowedIds = allowed ?? evidenceIdsOf(bundle);
    let attempt = 0;

    while (attempt < 5) {
      if (this.interruptKind(job.jobId, signal)) return { ok: false, outcome: 'cancelled' };
      attempt += 1;

      let response;
      try {
        response = await this.model.generate({
          // system 恒定：用户偏好走 message，不在这里拼，否则一改偏好就整段缓存失效
          system: this.prompt.buildSystemPrompt({}),
          message,
          images: (bundle?.frames ?? []).map((f) => f.path),
          signal,
        });
      } catch (error) {
        // 适配器可以在错误上标 kind（例如"没配密钥"属于 AUTH 而不是网络问题），
        // 有 kind 就尊重它，否则按 HTTP 状态码/网络码/消息分类。
        // 状态码优先从 error.httpStatus 取；没有就从 "HTTP 401 ..." 这种消息里解析——
        // 旧链路的 ModelAdapter 正是这样抛的，不解析会把 401/500 全判成 bad-request。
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
        // 确定性兜底：提示词是软约束，实测同一批证据连跑 5 次仍有 2 次
        // 把板书写成 ∫∫E_r r dφ dz（画面没有 dz）。这里按"证据里出现过没有"
        // 做最后一次拦截，命中的公式降级为 \cdots 并写进待核对清单。
        // 只动被判定为补全的符号，其余正文原样保留。
        const guarded = this.guardFormula
          ? this.guardFormula(parsed.draft, bundle)
          : { draft: parsed.draft, softened: false };
        if (guarded?.softened) {
          // 降级后必须重新过契约校验：替换可能让公式变空，不能带病提交
          try {
            validateNoteDraft(guarded.draft, { allowedEvidenceIds: allowedIds });
          } catch (error) {
            return { ok: false, outcome: 'blocked', blockReason: 'formula-guard', reason: error.message };
          }
        }
        return {
          ok: true,
          draft: guarded.draft,
          softened: Boolean(guarded?.softened),
          // 把"这一段实际用了什么偏好、什么生成参数"原样带回提交阶段入账。
          // 偏好不能在这里重新读：读第二次可能拿到用户刚改的新值，
          // 账本就会记成"用新偏好生成的"，而正文其实是旧偏好写的。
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
   * 把「错误种类 + 重试动作」翻译成对任务的实际后果。
   * 这里只决定"重试 / 阻塞 / 失败 / 取消"，不产生任何写入。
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
    // 网络/超时/5xx/429 这一类是"环境暂时不可用"，任务本身没坏。
    // 同一轮里重试耗尽不等于这段内容失败：课堂已录下、证据完整，
    // 只是此刻连不上。判成 FAILED 会让第二天网络恢复后也没人继续处理，
    // 等于让课堂内容静默丢失。因此耗尽后进 BLOCKED，等网络/配置恢复再人工排队。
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
  /* 状态收敛                                                            */
  /* ------------------------------------------------------------------ */

  /** 需要人处理：停在 BLOCKED，不自动重试。 */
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
      // 连"卡住"都写不进磁盘，必须让调用方知道，不能装作已处理
      throw this.storageError(jobId, error);
    }
  }

  /** 可重试：回到队列并设下次可执行时间；不可重试：FAILED。 */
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
   * 被中断：用户取消 → CANCELLED；插件卸载 → 回队列等下次启动。
   * 两者不能混为一谈，否则卸载会永久丢掉课堂片段。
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

  /** 关键路径上的状态迁移：写不进磁盘就抛，绝不返回"处理成功"。 */
  async transitionOrThrow(jobId, to, patch = {}) {
    try {
      return await this.jobStore.transition(jobId, to, patch);
    } catch (error) {
      throw this.storageError(jobId, error);
    }
  }

  /** 用户明确取消一段任务。与 dispose（插件卸载）严格区分。 */
  async cancel(jobId, reason = '用户取消') {
    this.cancelRequested.add(jobId);
    if (this.active && this.active.jobId === jobId) {
      this.active.controller.abort();
      // 由正在运行的 process 收敛为 CANCELLED，避免两个写入者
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
   * BLOCKED 任务由用户处理后重新排队；这是离开 BLOCKED 的显式动作。
   *
   * 因缺目标路径被卡住时，必须先 bindTarget() 补路径，否则重新排队会立刻
   * 再次 BLOCKED，形成"点了没用"的死循环。这里直接拒绝并说明该怎么做。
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
  /* 调度                                                                */
  /* ------------------------------------------------------------------ */

  /**
   * 单并发排空：一次只处理一个到期任务，直到没有可处理项。
   *
   * 不会碰 BLOCKED / CANCELLED / FAILED / COMMITTED；
   * 会尊重 nextAttemptAtMs，所以可重试任务不会在同一轮里被反复取出。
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
        // 状态写入失败等存储层异常：记录并停止本轮，绝不假装处理成功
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
  /* 信号与状态出口                                                      */
  /* ------------------------------------------------------------------ */

  /** 合并生命周期信号与单任务信号，任一触发都终止在途请求。 */
  mergeSignal(signal, extra = null) {
    const parts = [this.abort.signal];
    if (signal) parts.push(signal);
    if (extra) parts.push(extra);
    return parts.length === 1 ? parts[0] : AbortSignal.any(parts);
  }

  /** 中断来源：user 表示用户取消，lifecycle 表示插件卸载。 */
  interruptKind(jobId, signal = null) {
    if (this.cancelRequested.has(jobId)) return 'user';
    if (this.abort.signal.aborted) return 'lifecycle';
    if (signal?.aborted) return 'user';
    return null;
  }

  /** 校验已持久化的草稿；不合法返回 null，由调用方决定重新生成。 */
  validateSavedDraft(draft, bundle) {
    try {
      validateNoteDraft(draft, { allowedEvidenceIds: evidenceIdsOf(bundle) });
      return draft;
    } catch (error) {
      return null;
    }
  }

  /** 当前状态快照，供 UI 订阅。UI 不应直接访问 jobStore。 */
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
        // 诊断计数必须暴露出去，否则"留痕"只是代码里 push 了几下、没人看得见。
        // 第二轮盲评指出：8 处 push 无一处读取，等于静默吞错（规范 §6.2 第 8 条）。
        // 这里只给**数量**，不给内容：状态快照进 UI，不能塞完整 Error 对象。
        stateErrorCount: this.stateErrors.length,
        embedViolationCount: this.embedViolations.length,
      },
    };
  }

  /**
   * 诊断详情：内部错误的文字摘要与被移除的非法引用。
   *
   * 为什么不放进 snapshot：snapshot 每处状态变化都会推给 UI，
   * 塞完整错误串会让推送变重；而排障时需要的是"到底出了什么错"。
   * 因此分成两个出口：快照给计数，这个方法给内容。
   *
   * @param {number} [limit] 最多返回多少条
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
        // 状态出口失败不影响任务本身，但必须留痕，不能静默吞掉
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
