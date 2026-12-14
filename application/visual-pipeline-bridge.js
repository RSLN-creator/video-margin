'use strict';

/**
 * Q4 visual wiring: connect visual assets to the existing PipelineCoordinator instead of creating a parallel pipeline.
 *
 * This module is an **adapter and orchestration layer** between the coordinator and visual coordinators.
 * It decides whether a commit needs visual processing and how to handle failures without changing note content,
 * then passes the result to `note/visual-embedder.js` for insertion into the note body.
 *
 * Data flow:
 *   coordinator.commitDraft(job, draft)
 *     -> this.enrich(job, draft)                 <- this module
 *         1. Continue only when visualRequests are present; otherwise return the draft unchanged at zero cost.
 *         2. visualCoordinator.plan and materialize produce visual assets.
 *         3. visualEmbedder.embedVisuals produces the updated note body.
 *     -> the coordinator continues through normalizeSection -> mergeIntoNote -> validateAssembly.
 *
 * Invariants:
 *   - **Do not change commit semantics.** Visual processing only replaces the body with a version containing images;
 *     section selection, evidence validation, append-only behavior, and compare-and-swap writes remain the responsibility of the coordinator and assembler.
 *   - **Visual failures must not block note generation.** Keep the note body unchanged and record the failure in diagnostics.
 *     Never reject a knowledge segment or insert placeholder prose because image processing failed. This follows priority 2 in §1.3.
 *     Preserving lesson evidence takes priority over producing a complete image.
 *   - Use deterministic geometric planning by default. Inject a vision-model selector only when the experimental setting is explicitly enabled.
 *     Semantic candidates must pass the same completeness gate. On model failure, cancellation, out-of-bounds results, or insufficient evidence, fall back to geometric candidates.
 *     Vision-model calls have a hard per-job limit and use the shared image-capability, budget, cancellation, and usage accounting.
 *   - Do not require Obsidian, access the DOM, or perform network requests.
 */

const { VISUAL_SOURCE } = require('../contracts');
const { VisualAttemptBudget, ATTEMPT_OUTCOME, buildTextFallbackNote } = require('../domain/visual-attempt-budget');
const imageNecessityLib = require('../domain/image-necessity');

/**
 * Detects the image type from magic bytes. The fingerprint uses it to pick a decoder, so a misdetection
 * costs only the fingerprint and never the write.
 */
function mimeOfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return '';
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.toString('latin1', 0, 4) === 'RIFF') return 'image/webp';
  return '';
}

/**
 * Maximum number of images to process per segment.
 *
 * Why the limit is one: a real-course test produced one image per segment, many of which repeated information already explained in the body
 * including course introductions and table-of-contents pages. The result was harder to read. The product requires
 * Request an image only when genuine visual evidence materially improves understanding or recall; one image per segment is usually sufficient.
 */
const MAX_VISUAL_REQUESTS_PER_SEGMENT = 1;
/** Fallback crops covering most of the source frame are uncropped screenshots, not useful teaching figures. */
const MAX_FALLBACK_CROP_AREA = 0.65;

const EXTERNAL_QUERY_HINTS = Object.freeze([
  ['瞬时极性法', 'negative feedback amplifier'],
  ['功率放大', 'power amplifier circuit'],
  ['差分放大', 'differential amplifier circuit'],
  ['负反馈', 'negative feedback amplifier'],
  ['正反馈', 'positive feedback amplifier'],
  ['运算放大器', 'operational amplifier circuit'],
  ['电流镜', 'current mirror circuit'],
  ['镜像电流源', 'current mirror circuit'],
  ['场效应管', 'MOSFET circuit'],
  ['三极管', 'BJT transistor circuit'],
  ['晶体管', 'transistor circuit'],
  ['共射', 'common emitter amplifier'],
  ['共集', 'common collector amplifier'],
  ['共基', 'common base amplifier'],
  ['逻辑门', 'logic gate circuit'],
  ['特性曲线', 'characteristic curve'],
  ['电路图', 'circuit diagram'],
  ['电路', 'circuit diagram'],
  ['波形', 'waveform diagram'],
  ['符号', 'symbol diagram'],
]);

/** Pick a concise English query for Commons; explicit model searchQuery always wins. */
function deriveExternalSearchQuery(request) {
  const explicit = String(request?.searchQuery || '').trim();
  if (explicit && /[A-Za-z]{3,}/.test(explicit)) return explicit.slice(0, 120);
  const alt = String(request?.alt || '').trim();
  if (alt && /[A-Za-z]{4,}/.test(alt) && !/[\u3400-\u9fff]/.test(alt)) return alt.slice(0, 120);
  const combined = [request?.relatedTopic, request?.purpose, alt].map((value) => String(value || '')).join(' ');
  const hints = [];
  for (const [term, query] of EXTERNAL_QUERY_HINTS) {
    if (!combined.includes(term)) continue;
    if (!hints.some((hint) => hint.includes(query) || query.includes(hint))) hints.push(query);
    if (hints.length >= 2) break;
  }
  if (hints.length) return hints.join(' ').slice(0, 120);
  const candidates = [request?.relatedTopic, alt, request?.purpose]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  return candidates.find((value) => /[A-Za-z]{3,}/.test(value)) || candidates[0] || '';
}

const PPT_PROBLEM_PATTERN = /(例题|习题|练习|原题|题目|题干|考题|试题|例\s*[一二三四五六七八九十\d]|PPT|课件|problem|example|exercise)/i;

/**
 * PPT problem figures are evidence of the actual question: keep the complete slide
 * content band instead of replacing it with a generic licensed picture.
 */
function isPptProblemRequest(request) {
  if (!request || typeof request !== 'object') return false;
  if (String(request.problemId || '').trim()) return true;
  return PPT_PROBLEM_PATTERN.test([request.relatedTopic, request.purpose, request.alt].map((value) => String(value || '')).join(' '));
}

/** Result categories used by the UI and diagnostics. */
const VISUAL_OUTCOME = Object.freeze({
  SKIPPED_NO_REQUEST: 'skipped-no-request',
  SKIPPED_NOT_NEEDED: 'skipped-not-needed',
  SKIPPED_DISABLED: 'skipped-disabled',
  SKIPPED_EXISTING: 'skipped-existing',
  /** The topic has exhausted its image attempts; switch to a concise text explanation as required by the product. */
  SKIPPED_EXHAUSTED: 'skipped-exhausted',
  SUCCEEDED: 'succeeded',
  PARTIAL: 'partial',
  FAILED: 'failed',
});

/**
 * @param {object} deps
 * @param {object} [deps.visualCoordinator] { plan, materialize }; when absent, disable this layer
 * @param {object} deps.embedder { embedVisuals }
 * @param {object} [deps.assetStore] Must expose has() to verify persisted assets
 * @param {(state:object)=>void} [deps.onState]
 * @param {(error:Error)=>void} [deps.onError]
 */
class VisualPipelineBridge {
  constructor({
    visualCoordinator = null, embedder, assetStore = null, onState = null, onError = null,
    budget = null, maxAttemptsPerTopic = 3, layoutExtractor = null, externalImages = null,
    semanticSelectionEnabled = false, imageNeedPlanner = null, imageNecessity = null,
    externalImagePolicy = 'whitelist', imageFingerprint = null,
  } = {}) {
    if (!embedder || typeof embedder.embedVisuals !== 'function') {
      throw new Error('VisualPipelineBridge 需要 embedder.embedVisuals');
    }
    this.visualCoordinator = visualCoordinator;
    this.embedder = embedder;
    this.assetStore = assetStore;
    this.onState = typeof onState === 'function' ? onState : () => {};
    this.onError = typeof onError === 'function' ? onError : null;
    /**
     * Layout extractor: `({buffer, mime}) => Promise<{ok, layout?, code?, reason?}>`
     *
     * Why the bridge invokes the extractor instead of making the coordinator capture and analyze frames itself:
     *   The coordinator is a data layer and must receive already-extracted layout cues.
     *   Frame-byte access and platform decoding belong to adapters; this bridge sits between those responsibilities.
     *   Without this layer, `plan()` would always receive an empty `layouts` object,
     *   and the planner would skip every frame as lacking layout evidence.
     *   This was the reason the previous visual pipeline was logically wired but could not crop any frames.
     */
    this.layoutExtractor = typeof layoutExtractor === 'function' ? layoutExtractor : null;
    this.semanticSelectionEnabled = semanticSelectionEnabled === true;
    /**
     * External-image coordinator (Q3). When injected, it can provide an external image when video cropping produces no usable result;
     * when absent, use video crops only, preserving the pre-Q3 behavior.
     *
     * Why external-image fallback belongs here instead of in a separate writing pipeline:
     *   Both sources produce the same artifact shape: a persisted visualAsset.
     *   Only provenance and license differ. Routing both through embedVisuals
     *   keeps one insertion rule; two separate paths would inevitably drift.
     */
    this.externalImages = externalImages && typeof externalImages.resolve === 'function'
      ? externalImages
      : null;
    /**
     * Image-need planner (`ai/image-need-planner.js`). It decides whether this segment should search the web for an image:
     * do not search when the original video already supplies the figure or when the segment is a formula derivation; otherwise a web image could replace what the instructor actually drew.
     * Without an injected planner, preserve the historical behavior and search directly from the request topic, but without this additional restraint.
     */
    this.imageNeedPlanner = imageNeedPlanner && typeof imageNeedPlanner.planImageNeeds === 'function'
      ? imageNeedPlanner
      : null;
    this.imageNecessity = imageNecessity && typeof imageNecessity.decideImageUse === 'function'
      ? imageNecessity
      : null;
    this.externalImagePolicy = String(externalImagePolicy || 'whitelist');
    this.imageFingerprint = typeof imageFingerprint === 'function' ? imageFingerprint : null;
    this.hashCache = new Map();
    /**
     * Cross-segment near-duplicate screenshot dedup: the same slide requested by two adjacent segments
     * hashes differently because it was encoded twice, so only topic plus a close timestamp can match it.
     * In-memory only and empty after a plugin reload; an extra block beats dropping a distinct page.
     */
    this.recentVisuals = new Map();
    /**
     * Image-attempt limit. The product requires stopping after N unsuccessful attempts for one topic,
     * then switching to a concise text explanation instead of retrying indefinitely or leaving an empty placeholder.
     * Share the counter across segments for the same topic so a new segment does not reset the limit.
     */
    this.budget = budget || new VisualAttemptBudget({ maxAttempts: maxAttemptsPerTopic });
    /** Most recent processing result for the UI and diagnostics. */
    this.last = null;
  }

  /**
   * Read the dHash of a persisted image; return null when unreadable or when
   * decoding is unavailable. Cache by path so each existing image is decoded once.
   */
  async fingerprintPath(path) {
    const key = String(path || '');
    if (!key || !this.imageFingerprint || !this.assetStore) return null;
    if (this.hashCache.has(key)) return this.hashCache.get(key);
    let hash = null;
    try {
      if (typeof this.assetStore.readBytes === 'function') {
        const bytes = await this.assetStore.readBytes(key);
        const mime = mimeOfBuffer(bytes);
        if (bytes && mime) hash = await this.imageFingerprint({ buffer: bytes, mime });
      }
    } catch (_) {
      hash = null;
    }
    this.hashCache.set(key, hash);
    return hash;
  }

  /** Whether visual processing is available. Skip the layer when no coordinator is configured; never fail a note commit for this reason. */
  get enabled() {
    // Any one available source is sufficient:
    //   - a video coordinator enables frame cropping;
    //   - an external coordinator enables web image search.
    // The previous version required a video coordinator, so configurations with only web image search enabled were treated as
    // unavailable; users enabled the setting but could not obtain any images.
    const videoReady = Boolean(this.visualCoordinator
      && typeof this.visualCoordinator.plan === 'function'
      && typeof this.visualCoordinator.materialize === 'function');
    const externalReady = Boolean(this.externalImages);
    return videoReady || externalReady;
  }
  /**
   * Main entry point: enrich a draft with visual assets.
   *
   * Always return `{ draft, visual }` and **never throw**:
   * visual enhancement must never become a new failure point on the commit path.
   *
   * @param {object} job
   * @param {object} draft
   * @param {object} [options]
   * @param {object} [options.bundle] Evidence bundle used to retrieve frames
   * @param {string} [options.courseKey] Asset subdirectory
   * @param {AbortSignal} [options.signal]
   */
  async enrich(job, draft, { bundle = null, courseKey = null, signal = null, existingMarkdown = '' } = {}) {
    const declared = Array.isArray(draft?.visualRequests) ? draft.visualRequests : [];
    // Image quotas are hard limits and must not rely on model restraint; a real-course test showed that one image per segment turns notes into image walls.
    // Drop and count requests above the limit; do not plan, download, or crop them.
    let requests = declared.slice(0, MAX_VISUAL_REQUESTS_PER_SEGMENT);
    const droppedRequests = declared.length - requests.length;
    if (!requests.length) {
      return this.record(draft, { outcome: VISUAL_OUTCOME.SKIPPED_NO_REQUEST, requests: 0 });
    }
    if (signal?.aborted) {
      return this.record(draft, { outcome: VISUAL_OUTCOME.SKIPPED_DISABLED, requests: requests.length, reason: '已取消' });
    }

    // visualRequests.kind expresses source intent, not priority:
    // external explicitly means the required image is absent from the lesson frame; never substitute an unrelated video frame.
    // Requests without kind are treated as video_crop to preserve compatibility with previously generated jobs.
    const declaredKind = requests[0]?.kind || null;
    const legacyRequest = !declaredKind;
    const videoReady = Boolean(this.visualCoordinator
      && typeof this.visualCoordinator.plan === 'function'
      && typeof this.visualCoordinator.materialize === 'function');
    // For legacy jobs without kind, preserve the previous video-first behavior and search externally only when cropping fails.
    // Apply strict source semantics only when the model explicitly declares a source; do not fall back across source types.
    let requestKind = declaredKind || (videoReady ? 'legacy-video-first' : VISUAL_SOURCE.EXTERNAL);
    let preAnalyzedLayouts = null;
    let preAnalyzedEvidence = null;
    let preLayoutNotes = [];
    let necessity = null;
    if (this.imageNecessity && videoReady && bundle) {
      try {
        const analyzed = await this.extractLayouts(bundle, { signal });
        preAnalyzedLayouts = analyzed.layouts;
        preAnalyzedEvidence = analyzed.evidence;
        preLayoutNotes = analyzed.notes;
        necessity = this.imageNecessity.decideImageUse({
          request: requests[0],
          layouts: analyzed.layouts,
          partition: job?.media?.videoMeta?.partition || '',
          externalPolicy: this.externalImagePolicy,
          // The necessity gate must see the note body: otherwise a duplicate such as a table already
          // written as Markdown is invisible and every model request still becomes a screenshot.
          // Only this segment's draft is safe to use for the table gate. The full
          // note may contain an unrelated table, and suppressing a needed image is
          // worse than occasionally repeating a cross-segment table.
          draftMarkdown: draft?.markdown || '',
        });
        if (necessity.source === 'none') {
          return this.record(draft, {
            outcome: VISUAL_OUTCOME.SKIPPED_NOT_NEEDED,
            requests: requests.length,
            reason: necessity.reason,
            imageNecessity: necessity,
            layoutNotes: preLayoutNotes,
          });
        }
        if (necessity.source === 'internal_crop') {
          requestKind = VISUAL_SOURCE.VIDEO_CROP;
          requests = [{
            ...requests[0],
            kind: VISUAL_SOURCE.VIDEO_CROP,
            sourceEvidenceRefs: necessity.evidenceIds.slice(),
          }];
        } else if (necessity.source === 'external') {
          requestKind = VISUAL_SOURCE.EXTERNAL;
          requests = [{ ...requests[0], kind: VISUAL_SOURCE.EXTERNAL }];
        }
      } catch (error) {
        this.report(error);
        necessity = { source: requestKind === VISUAL_SOURCE.EXTERNAL ? 'external' : 'internal_crop', reason: `图片必要性检查失败，保留原来源：${error?.message ?? error}` };
      }
    }

    if (requestKind === VISUAL_SOURCE.EXTERNAL && !this.externalImages) {
      return this.recordWithPendingNote(draft, {
        outcome: VISUAL_OUTCOME.SKIPPED_DISABLED,
        requests: requests.length,
        reason: legacyRequest
          ? '未接入视觉处理能力；历史视觉需求不会被其他来源的无关图片替代'
          : '本段明确请求外部参考图，但联网搜图未开启；不会用无关课堂截图替代',
      });
    }
    if (requestKind === VISUAL_SOURCE.VIDEO_CROP && !videoReady) {
      return this.recordWithPendingNote(draft, {
        outcome: VISUAL_OUTCOME.SKIPPED_DISABLED,
        requests: requests.length,
        reason: '本段请求裁取课堂原图，但本地视频裁图未开启或宿主解码能力不可用',
      });
    }
    if (requestKind === 'legacy-video-first' && !videoReady && !this.externalImages) {
      return this.recordWithPendingNote(draft, {
        outcome: VISUAL_OUTCOME.SKIPPED_DISABLED,
        requests: requests.length,
        reason: '未接入课堂截图或外部图片补充能力',
      });
    }
    if (!legacyRequest && requestKind !== VISUAL_SOURCE.VIDEO_CROP && requestKind !== VISUAL_SOURCE.EXTERNAL) {
      return this.recordWithPendingNote(draft, {
        outcome: VISUAL_OUTCOME.SKIPPED_DISABLED,
        requests: requests.length,
        reason: '视觉需求的来源类型无法识别；未尝试替换图片来源',
      });
    }

    // Apply the quota gate before processing: topics at the limit must not consume additional search or download budget,
    // and should instead be explained in text.
    const topicKey = this.topicKeyOf(job, draft, requests);
    const gate = this.budget.canAttempt(topicKey);
    if (!gate.allowed) {
      if (gate.reason === 'already-succeeded') {
        return this.record(draft, {
          outcome: VISUAL_OUTCOME.SKIPPED_DISABLED,
          requests: requests.length,
          reason: '该知识点已有配图，不重复取图',
        });
      }
      const topic = this.topicLabelOf(draft, requests);
      return this.recordWithTextFallback(draft, {
        outcome: VISUAL_OUTCOME.SKIPPED_EXHAUSTED,
        requests: requests.length,
        topic,
        attempts: gate.attempts,
        reason: '已达该知识点的配图尝试上限',
      });
    }

    let assets = [];
    let planInfo = null;
    let external = null;
    const pptProblem = isPptProblemRequest(requests[0]);
    let layoutAnalyzedCount = 0;
    let layoutNotes = [];
    let materializeFailures = [];
    if (requestKind === VISUAL_SOURCE.EXTERNAL) {
      // An explicit external request uses only the web-image fallback and does not read or analyze lesson frames.
      external = await this.resolveExternal(draft, requests, { courseKey, signal });
      if (external.ok && external.assets.length) assets = external.assets;
    } else {
      // New image order: clean external images first, then classroom frames.
      // Requests that must preserve a worked problem, the board, or handwriting need the classroom frame:
      // an external image cannot carry this lecture's problem numbers, red-pen marks, or derivation order.
      if (requestKind === VISUAL_SOURCE.VIDEO_CROP
        && this.externalImages
        && this.shouldTryExternalFirst(requests[0])
        && !signal?.aborted) {
        try {
          external = await this.resolveExternal(draft, requests, { courseKey, signal });
          if (external.ok && external.assets.length) assets = external.assets;
        } catch (error) {
          // An external search failure falls through to cropping the classroom frame,
          // so the external service never blocks this segment.
          this.report(error);
        }
      }
      if (!assets.length) {
      try {
        // video_crop requests and legacy requests without kind are planned from lesson frames; legacy requests retain the historical web-search fallback.
        const analyzed = preAnalyzedLayouts
          ? { layouts: preAnalyzedLayouts, evidence: preAnalyzedEvidence, notes: preLayoutNotes }
          : await this.extractLayouts(bundle, { signal });
        const { layouts, evidence, notes } = analyzed;
        layoutAnalyzedCount = Object.keys(layouts).length;
        layoutNotes = notes;
        const semanticTarget = requests
          .map((request) => [request?.relatedTopic, request?.alt, request?.purpose]
            .map((value) => String(value || '').trim())
            .filter(Boolean)
            .join('；'))
          .filter(Boolean)
          .join('\n')
          .slice(0, 1200);
        const semanticSubtitles = [
          ...(Array.isArray(bundle?.subtitles) ? bundle.subtitles : []),
          ...(Array.isArray(bundle?.transcripts) ? bundle.transcripts : []),
        ];
        planInfo = await this.visualCoordinator.plan(job, bundle, {
          signal,
          layouts,
          evidence,
          preferCompleteFrame: pptProblem,
          semanticEnabled: this.semanticSelectionEnabled,
          semanticTarget,
          semanticSubtitles,
          maxSemanticCalls: 6,
        });
        planInfo.layoutNotes = notes;
        const materialized = await this.materializePlanned(job, planInfo, {
          courseKey, bundle, signal, allowLargeFallback: pptProblem,
        });
        assets = materialized.assets;
        // One image per knowledge unit: when a segment accepts several candidates keep only the
        // highest score, otherwise the reader sees two or three near-identical board crops for one point.
        if (assets.length > 1) {
          assets = [...assets].sort((a, b) => (b?.provenance?.score ?? 0) - (a?.provenance?.score ?? 0)).slice(0, 1);
        }
        materializeFailures = materialized.failures;
      } catch (error) {
        this.report(error);
        this.lastError = error?.message ?? String(error);
        planInfo = null;
      }
      }
    }

    // Preserve the historical video-first -> external behavior only for legacy drafts without an explicit source.
    if (!assets.length && requestKind === 'legacy-video-first' && this.externalImages && !signal?.aborted) {
      external = await this.resolveExternal(draft, requests, { courseKey, signal });
      if (external.ok && external.assets.length) assets = external.assets;
    }

    const planFrames = Array.isArray(planInfo?.frames) ? planInfo.frames : (Array.isArray(planInfo?.planned) ? planInfo.planned : []);
    const trace = {
      layoutAnalyzedCount,
      layoutNotes,
      // Count requests dropped by quotas so diagnostics can distinguish "the model requested an image" from "the policy did not allow it."
      droppedVisualRequests: droppedRequests,
      plannedFrameCount: planFrames.length,
      candidateCount: planFrames.reduce((sum, frame) => sum + (Array.isArray(frame?.candidates) ? frame.candidates.length : 0), 0),
      planSkipped: Array.isArray(planInfo?.skipped) ? planInfo.skipped.slice(0, 12) : [],
      planReasons: Array.isArray(planInfo?.reasons) ? planInfo.reasons.slice(0, 12) : [],
      semanticSummary: planInfo?.semanticSummary ?? null,
      semanticFrames: planFrames
        .filter((frame) => frame?.semanticTrace)
        .slice(0, 12)
        .map((frame) => ({
          evidenceId: frame.frameEvidenceId,
          selectionMethod: frame.selectionMethod || 'geometry',
          ...frame.semanticTrace,
        })),
      materializeFailures,
      imageNecessity: necessity,
      externalAttempt: external ? {
        ok: external.ok === true,
        reason: external.reason || '',
        query: external.query || '',
        provider: external.provider || null,
        planner: external.planner || null,
      } : null,
      assetRecords: assets.slice(0, 12).map((asset) => ({
        path: asset.path, assetId: asset.assetId, source: asset.source, kind: asset.kind,
        evidenceId: asset.evidenceId, atMs: asset.atMs,
      })),
    };

    if (!assets.length) {
      const parts = [];
      if (requestKind !== VISUAL_SOURCE.EXTERNAL) {
        parts.push(planInfo
          ? '视频裁切未产出图片（计划 ' + (planInfo.frames?.length ?? planInfo.planned?.length ?? 0)
            + ' 帧，跳过原因：' + ((planInfo.layoutNotes || []).slice(0, 2).join('；') || '无') + '）'
          : '视频裁切阶段失败（视觉处理失败）：' + (this.lastError || '未知原因'));
      }
      if (external) parts.push('外部图片补充失败：' + (external.reason || '未产出可用资产'));
      const reason = parts.join('；') || '没有产出任何可用的图片资产';
      return this.recordFailureOrFallback(draft, topicKey, {
        ...trace,
        requests: requests.length,
        reason,
        planned: planInfo?.frames?.length ?? planInfo?.planned?.length ?? 0,
      });
    }

    let embedded;
    try {
      const recentKey = String(job?.targetPath || '');
      const recentVisuals = this.recentVisuals.get(recentKey) || [];
      // The quota applies to the embedder as well. Passing the original draft
      // would let it mark dropped requests as "pending illustration" and attach
      // an asset to a request that was never planned.
      // Always pass the planned requests: necessity/planning may rewrite
      // sourceEvidenceRefs without changing the array length.
      const embedDraft = { ...draft, visualRequests: requests };
      embedded = await this.embedder.embedVisuals(embedDraft, assets, {
        exists: this.assetStore && typeof this.assetStore.has === 'function'
          ? (path) => this.assetStore.has(path)
          : null,
        existingMarkdown,
        // Time links use the source video URL; a legacy job without the field simply gets no link.
        // job.media always survives JobStore persistence while bundles lose fields on some rebuild paths.
        videoUrl: job?.media?.url || bundle?.media?.url || '',
        recentVisuals,
        fingerprintPath: (path) => this.fingerprintPath(path),
      });
      if (embedded.inserted.length) {
        const merged = recentVisuals.concat(embedded.inserted.map((item) => ({
          topic: item.relatedTopic || '',
          atMs: item.atMs,
        }))).slice(-50);
        this.recentVisuals.set(recentKey, merged);
      }
    } catch (error) {
      this.report(error);
      return this.recordFailureOrFallback(draft, topicKey, {
        ...trace,
        requests: requests.length,
        reason: '图片插入失败：' + (error?.message ?? error),
      });
    }

    const insertedCount = embedded.inserted.length;
    const skippedItems = embedded.skipped || [];
    const skippedCount = skippedItems.length;
    // Use the same reason format for embedder skips/unmatched assets and processing failures so diagnostics can answer
    // why an image was not inserted instead of exposing only a counter.
    const embedReasons = {
      skipReasons: skippedItems.map((item) => item?.reason).filter(Boolean).slice(0, 12),
      unmatchedReasons: (embedded.unmatched || []).map((item) => item?.reason).filter(Boolean).slice(0, 12),
    };
    const onlyExistingAssets = skippedCount > 0
      && skippedItems.every((item) => item?.duplicate === true || item?.reason === '同一图片已在已有笔记中');
    if (!insertedCount && onlyExistingAssets) {
      // The requested visual slot is already fulfilled by the existing note.
      // This is idempotent success, not a failed attempt and not a missing-image warning.
      return this.record(draft, {
        ...trace,
        outcome: VISUAL_OUTCOME.SKIPPED_EXISTING,
        requests: requests.length,
        inserted: 0,
        skipped: skippedCount,
        reason: skippedItems.some((item) => String(item?.reason || '').includes('dHash'))
          ? '同一页的近似图片已在现有笔记中'
          : '同一图片已在现有笔记中',
        ...embedReasons,
      });
    }
    let outcome = VISUAL_OUTCOME.SUCCEEDED;
    if (insertedCount > 0) {
      this.budget.record(topicKey, { outcome: ATTEMPT_OUTCOME.SUCCEEDED });
    }
    if (!insertedCount) return this.recordFailureOrFallback(draft, topicKey, {
      ...trace,
      requests: requests.length,
      reason: '候选图均未能插入正文',
      skipped: skippedCount,
      ...embedReasons,
    });
    if (skippedCount > 0) outcome = VISUAL_OUTCOME.PARTIAL;

    const visualAssets = embedded.inserted.map((item) => ({
      path: item.path,
      assetId: item.assetId,
      visualId: item.visualId,
      source: item.source,
      kind: item.kind,
      evidenceId: item.evidenceId,
      atMs: item.atMs,
      sourceEvidenceRefs: item.sourceEvidenceRefs,
      relatedTopic: item.relatedTopic,
      alt: item.alt,
      provenance: item.provenance,
      license: item.license,
      fallback: item.fallback ?? null,
    }));
    return this.record({ ...embedded.draft, visualAssets }, {
      ...trace,
      outcome,
      requests: requests.length,
      inserted: insertedCount,
      skipped: skippedCount,
      // Use the same failure semantics: persist skip and unmatched reasons alongside the result.
      ...embedReasons,
      pendingNote: Boolean(embedded.pendingNote),
      assetIds: embedded.inserted.map((item) => item.assetId).filter(Boolean),
    });
  }

  /**
   * Unified failure exit: record one actual attempt, then decide whether to keep the image marked as pending or switch to a text explanation.
   *
   * The quota determines the next action: when attempts remain, keep the pending-image note because a later attempt may succeed;
   * when the quota is exhausted, switch to text so readers do not see a pending image that can never be supplied.
   */
  recordFailureOrFallback(draft, topicKey, { requests, reason, planned = 0, ...trace }) {
    const after = this.budget.record(topicKey, { outcome: ATTEMPT_OUTCOME.TRIED, reason });
    if (after.exhausted) {
      return this.recordWithTextFallback(draft, {
        outcome: VISUAL_OUTCOME.SKIPPED_EXHAUSTED,
        requests,
        topic: this.topicLabelOf(draft, draft?.visualRequests || []),
        attempts: after.attempts,
        reason,
        planned,
        ...trace,
      });
    }
    return this.recordWithPendingNote(draft, {
      outcome: VISUAL_OUTCOME.FAILED,
      requests,
      reason,
      planned,
      ...trace,
      attemptsUsed: after.attempts,
      attemptsLeft: after.remaining,
    });
  }

  /**
   * Build a grouping key for a knowledge topic.
   *
   * Do not use jobId: the same topic may appear in multiple segments, and a job-based key would allow
   * each segment to receive a fresh set of N attempts, making the limit ineffective.
   * Prefer the model-provided relatedTopic; if unavailable, fall back to the first evidence ID in the segment.
   * The fallback is more granular and counts per segment, but it still prevents topic-less requests from retrying indefinitely.
   */
  topicKeyOf(job, draft, requests) {
    const topics = (requests || [])
      .map((r) => String(r?.relatedTopic || '').trim())
      .filter(Boolean);
    if (topics.length) return `topic:${topics[0]}`;
    const ref = (requests || []).map((r) => r?.sourceEvidenceRefs?.[0]).find(Boolean);
    if (ref) return `evidence:${ref}`;
    return `job:${job?.jobId || 'unknown'}`;
  }

  /** Human-readable topic name used in the text explanation (for example, "diagram of ..."). */
  topicLabelOf(draft, requests) {
    const request = (requests || [])[0];
    return String(request?.alt || request?.relatedTopic || request?.purpose || '此处示意').trim();
  }

  /** Convert the body into a form that explains why an image is missing instead of leaving a blank placeholder. */
  async recordWithTextFallback(draft, { outcome, requests, topic, attempts, reason, planned = 0, ...trace }) {
    let markdown = String(draft?.markdown ?? '');
    try {
      const note = buildTextFallbackNote({ topic, reason, attempts });
      if (note) markdown = markdown.replace(/\s+$/, '') + `\n\n${note}`;
    } catch (error) {
      this.report(error);
    }
    return this.record({ ...draft, markdown }, {
      outcome, requests, topic, attempts, reason, planned, ...trace,
    });
  }

  /**
   * Extract layout cues from each frame and build the two indexes required by the planner.
   *
   * Both indexes must use keys matching `bundle.frames[].evidenceId`:
   * the planner reads layout cues from `layouts[evidenceId]` and supporting evidence for completeness checks from `evidence[evidenceId]`.
   * A key mismatch makes every frame appear to lack layout cues and is indistinguishable from a frame containing no content;
   * record the reason in notes instead of silently skipping the frame.
   *
   * @returns {Promise<{layouts:Object, evidence:Object, notes:Array}>} Layout and evidence indexes plus extraction notes
   */
  async extractLayouts(bundle, { signal = null } = {}) {
    const layouts = {};
    const evidence = {};
    const notes = [];
    const frames = Array.isArray(bundle?.frames) ? bundle.frames : [];
    if (!frames.length) return { layouts, evidence, notes };

    if (!this.layoutExtractor) {
      notes.push('未接入版面提取器，全部帧跳过视觉规划');
      return { layouts, evidence, notes };
    }

    for (const frame of frames) {
      if (signal?.aborted) {
        notes.push('已取消，剩余帧未提版面');
        break;
      }
      const evidenceId = frame.evidenceId ?? frame.id ?? `evidence-frame-${frame.atMs}`;
      const buffer = await this.readFrameBytes(frame);
      if (!buffer) {
        notes.push(`${evidenceId}：读不到帧字节，跳过`);
        continue;
      }
      let analyzed;
      try {
        analyzed = await this.layoutExtractor({ buffer, mime: frame.mime ?? null, evidenceId, atMs: frame.atMs });
      } catch (error) {
        this.report(error);
        notes.push(`${evidenceId}：版面提取抛错（${error?.message ?? error}）`);
        continue;
      }
      if (!analyzed || analyzed.ok !== true || !analyzed.layout) {
        notes.push(`${evidenceId}：版面提取失败（${analyzed?.code ?? 'UNKNOWN'}）${analyzed?.reason ? `：${analyzed.reason}` : ''}`);
        continue;
      }
      layouts[evidenceId] = analyzed.layout;
      // Pass the geometric evidence actually provided by the extractor to completeness validation:
      // textLines are detected ink-line bounds (not OCR text); textBlocks are merged layout regions.
      // figureBlocks are estimated figure regions. Do not fabricate OCR text or fillRatio.
      const layout = analyzed.layout;
      evidence[evidenceId] = {
        frameWidth: layout.frameWidth ?? null,
        frameHeight: layout.frameHeight ?? null,
        ...(Array.isArray(layout.textLines) ? {
          textLines: layout.textLines.map((line) => ({
            bbox: line.bbox,
            groupId: line.groupId ?? null,
            text: line.text ?? '',
          })),
        } : {}),
        ...(Array.isArray(layout.textBlocks) ? {
          textBlocks: layout.textBlocks.map((block) => ({
            id: block.id ?? null,
            bbox: block.bbox,
            text: block.text ?? '',
            kind: block.kind ?? null,
          })),
        } : {}),
        ...(Array.isArray(layout.figureBlocks) ? {
          figureBlocks: layout.figureBlocks.map((block) => ({ bbox: block.bbox, kind: block.kind ?? null })),
        } : {}),
        ...(Array.isArray(layout.exclusions) ? {
          exclusions: layout.exclusions.map((item) => ({ bbox: item.bbox, kind: item.kind ?? null })),
        } : {}),
        ...(layout.contentBox ? { contentBox: layout.contentBox } : {}),
      };
    }

    return { layouts, evidence, notes };
  }

  /** Read a frame's original bytes, preferring the cached bundle value and otherwise loading it from the asset store by path. */
  async readFrameBytes(frame) {
    if (Buffer.isBuffer(frame?.bytes) && frame.bytes.length) return frame.bytes;
    if (!frame?.path) return null;
    if (!this.assetStore || typeof this.assetStore.readBytes !== 'function') return null;
    try {
      const buffer = await this.assetStore.readBytes(frame.path);
      return Buffer.isBuffer(buffer) && buffer.length ? buffer : null;
    } catch (error) {
      // A missing frame does not mean the frame contains no board content; record the failure so it can be investigated.
      this.report(error);
      return null;
    }
  }

  /**
   * When video cropping cannot provide an image, search the web using the model's visual request.
   *
   * Build search terms only from the **visual request already supplied by the model** (alt / relatedTopic / purpose);
   * this layer has no course context, so inventing search terms here would likely return unrelated images.
   * Abandon the search when no usable term is available; do not guess.
   *
   * @returns {Promise<{ok:boolean, assets:Array, reason?:string}>} Search result and any failure reason
   */
  /**
   * Images already present for this topic in the current draft (count only assets that still exist in the vault).
   *
   * Why this is needed: the planner uses this evidence to avoid web searches when the video already covers the topic.
   * Allow a replacement when the user deletes an asset, so verify path existence instead of trusting stale records.
   */
  async existingVisualsForTopic(draft, topicKey) {
    const assets = Array.isArray(draft?.visualAssets) ? draft.visualAssets : [];
    if (!assets.length || !topicKey) return [];
    const matched = assets.filter((asset) => {
      if (!asset || !asset.path) return false;
      const keys = Array.isArray(asset.topicKeys) && asset.topicKeys.length ? asset.topicKeys : [];
      if (keys.includes(topicKey)) return true;
      const related = String(asset.relatedTopic || '').trim();
      return Boolean(related) && (related === topicKey || `topic:${related.replace(/\s+/g, '').toLowerCase()}` === topicKey);
    });
    if (!this.assetStore || typeof this.assetStore.has !== 'function') return matched;
    const present = [];
    for (const asset of matched) {
      try {
        if (await this.assetStore.has(asset.path)) present.push(asset);
      } catch (error) {
        this.report(error);
      }
    }
    return present;
  }

  async resolveExternal(draft, requests, { courseKey, signal, existingVisuals = null, coverage = null } = {}) {
    const first = (requests || []).find((request) => request && typeof request === 'object');
    // Prefer the query term that contains Latin letters: Commons finds almost nothing for Chinese topics.
    // The model is told to put an English term in alt (3.22.2); older data falls back to the topic.
    let query = deriveExternalSearchQuery(first);
    if (!query) {
      return { ok: false, assets: [], reason: '视觉需求里没有可用于检索的主题词', query: '' };
    }
    const topicKey = this.topicKeyOf(null, draft, requests);
    // The planner decides whether to search and what to search for. If it cannot produce a decision, preserve the historical behavior and search using the original request,
    // but retain the reason so diagnostics can distinguish "planner did not run" from "planner decided not to search."
    let planner = null;
    if (this.imageNeedPlanner && typeof this.imageNeedPlanner.planImageNeeds === 'function') {
      try {
        const existing = Array.isArray(existingVisuals)
          ? existingVisuals
          : await this.existingVisualsForTopic(draft, topicKey);
        const [plan] = this.imageNeedPlanner.planImageNeeds({
          topics: [{ topicKey, title: query, kind: first?.kind }],
          existingVisuals: existing,
          coverage,
        }) || [];
        if (plan) {
          planner = { need: plan.need === true, query: plan.query || '', reason: plan.reason || '', existingCount: existing.length };
          // The original video already covers the topic or the segment is a formula derivation: skip web search and record the reason in diagnostics.
          if (!planner.need) {
            return { ok: false, assets: [], reason: planner.reason || '图片规划判定不需要外部图', planner, query };
          }
          if (planner.query) query = planner.query;
        }
      } catch (error) {
        this.report(error);
        planner = { need: null, query: '', reason: `图片规划失败，按原查询检索：${error?.message ?? error}` };
      }
    }
    if (!courseKey) {
      return { ok: false, assets: [], reason: '缺少课程资产身份，无法确定图片落盘目录', planner, query };
    }
    try {
      const result = await this.externalImages.resolve({
        courseKey,
        topicKey,
        // Insert at most one image per visualRequest to avoid downloading or paying for unused candidates.
        limit: 1,
        // Topic keys may contain topic: or evidence: prefixes; search only with the human-readable topic.
        query,
        kind: first?.kind ?? undefined,
        signal,
      });
      if (!result || result.ok !== true) {
        const firstReject = Array.isArray(result?.rejected) ? result.rejected[0] : null;
        const detail = firstReject?.reason ? `（${String(firstReject.reason).slice(0, 200)}）` : '';
        return { ok: false, assets: [], reason: `${result?.reason || '外部图片解析未产出可用资产'}${detail}`, planner, query, provider: result?.provider || null };
      }
      // Preserve the exact request topic on this processing copy. External image titles may be in English
      // and may not contain the original search terms; the embedder must match deterministically by the requested topic rather than guessing from title similarity.
      const assets = Array.isArray(result.assets) ? result.assets : [];
      return {
        ok: true,
        assets: assets.slice(0, 1).map((asset) => ({ ...asset, relatedTopic: String(first?.relatedTopic || first?.alt || query).trim() || query })),
        planner,
        query,
        provider: result.provider || null,
      };
    } catch (error) {
      // Network access is optional for this layer and must not block a commit when it fails, but the failure must be recorded.
      this.report(error);
      return { ok: false, assets: [], reason: `外部图片检索抛错：${error?.message ?? error}`, planner, query };
    }
  }

  /**
   * Whether to try an external image first.
   *
   * PPT problem figures (problemId or explicit problem wording) stay in the
   * classroom slide so the complete question and circuit are preserved.
   * Explanation-style visual requests prefer licensed external sources first,
   * then fall back to a classroom crop.
   */
  shouldTryExternalFirst(request) {
    const text = [request?.relatedTopic, request?.alt, request?.purpose]
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .join(' ');
    if (!text) return false;
    return !isPptProblemRequest(request);
  }

  /**
   * Persist each planned frame asset.
   *
   * Catch errors per frame so one failed frame does not discard images already produced for the segment.
   * This is different from the coordinator rule that truncated model output becomes BLOCKED:
   * truncation can lose knowledge, while an image failure loses only an illustration; their severity differs.
   *
   * **The field name must be `frames`**: the coordinator's plan() returns `{ ok, frames, skipped, reasons }`.
   * This code previously read `planInfo.planned`, treated undefined as an empty array,
   * and reported zero planned frames for every segment. The modules were correct; the data flow broke on a single field name.
   * The defect was found in the actual app because unit-test doubles returned planned directly and masked the mismatch.
   * Accept both shapes now to prevent silent failure if one side renames the field again.
   */
  async materializePlanned(job, planInfo, { courseKey, bundle, signal, allowLargeFallback = false }) {
    const planned = Array.isArray(planInfo?.frames)
      ? planInfo.frames
      : (Array.isArray(planInfo?.planned) ? planInfo.planned : []);
    if (!planned.length) return { assets: [], failures: [] };
    const key = courseKey || job?.courseId || 'unknown-course';
    const assets = [];
    const failures = [];

    for (const frame of planned) {
      if (signal?.aborted) break;
      try {
        const result = await this.visualCoordinator.materialize({
          courseKey: key,
          framePath: frame.framePath,
          frameEvidenceId: frame.frameEvidenceId,
          atMs: frame.atMs,
          candidates: frame.candidates,
          fallback: frame.fallback ?? null,
          fallbackReasons: Array.isArray(frame.reasons) ? frame.reasons : [],
          signal,
        });
        // materialize may return one asset or an array; accept both shapes without guessing their meaning.
        const produced = Array.isArray(result) ? result : (result?.assets ?? (result?.ok ? [result.asset] : []));
        for (const item of produced) {
          const fallback = item?.provenance?.fallback;
          const fallbackArea = Number(item?.provenance?.fallbackArea);
          if (item && item.path && fallback && Number.isFinite(fallbackArea) && fallbackArea >= MAX_FALLBACK_CROP_AREA && !allowLargeFallback) {
            const reason = `${fallback} 回退覆盖原帧 ${Math.round(fallbackArea * 100)}%，没有形成有效裁剪，不插入笔记`;
            failures.push({ frameEvidenceId: frame.frameEvidenceId, atMs: frame.atMs, code: 'CROP_FALLBACK_TOO_LARGE', reason });
            this.report(new Error(`帧 ${frame.frameEvidenceId} ${reason}`));
            continue;
          }
          if (item && item.path) assets.push(item);
        }
        if (Array.isArray(result?.failures)) {
          for (const failure of result.failures) failures.push({
            frameEvidenceId: frame.frameEvidenceId,
            atMs: frame.atMs,
            code: failure?.code || '',
            reason: failure?.reason || '候选图片处理失败',
          });
        }
        if (result && result.ok === false) {
          const reason = result.reason ?? '未知原因';
          failures.push({ frameEvidenceId: frame.frameEvidenceId, atMs: frame.atMs, code: result.code || '', reason });
          this.report(new Error(`帧 ${frame.frameEvidenceId} 裁切失败：${reason}`));
        }
      } catch (error) {
        failures.push({
          frameEvidenceId: frame.frameEvidenceId,
          atMs: frame.atMs,
          code: error?.code || '',
          reason: error?.message ?? String(error),
        });
        this.report(error);
      }
    }

    // Keep only video-crop assets here; external images use the separate Q3 path, and mixing them would make provenance ambiguous.
    return {
      assets: assets.filter((a) => a && a.source === VISUAL_SOURCE.VIDEO_CROP),
      failures,
    };
  }

  record(draft, visual) {
    this.last = { ...visual, atMs: Date.now() };
    this.onState({ visual: this.last });
    return { draft, visual: this.last };
  }

  /** Record visual failures in diagnostics only; never alter note content to signal a missing image. */
  async recordWithPendingNote(draft, visual) {
    return this.record(draft, visual);
  }

  report(error) {
    if (this.onError) this.onError(error);
  }
}

/**
 * Missing-image explanation block.
 *
 * Write this into the note body rather than only logging it, for the same reason as visual-embedder.pendingVisualNote:
 * readers need to know that an image was expected but was not produced; otherwise they may think they missed it.
 */
function buildPendingBlock(visual) {
  void visual;
  return '';
}

module.exports = { VisualPipelineBridge, VISUAL_OUTCOME, buildPendingBlock, deriveExternalSearchQuery, isPptProblemRequest };
