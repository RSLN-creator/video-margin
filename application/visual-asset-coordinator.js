'use strict';

/**
 * Coordinate visual assets by turning candidate regions into persisted images with traceable asset records.
 *
 * This application-layer coordinator does not perform geometric planning, completeness decisions, or image decoding.
 * Those responsibilities belong to the planner, completeness evaluator, and injected cropper respectively.
 * This module owns operation ordering and failure semantics: retrieve frame bytes, crop, sniff the real format,
 * persist the result, and only then create an asset.
 *
 * Data flow:
 * - plan(job, bundle) calls planner.planCandidates() for each frame and completeness.decide() to select evidence
 *   or fall back to the full frame when necessary.
 * - materialize(...) retrieves bytes, calls cropper.crop({ buffer, rect, mime }), validates the result with
 *   sniffImageMime, saves it through assetStore.saveVisual(), and returns the created asset.
 *
 * Invariants:
 * - Ordering is mandatory: return an asset only after persistence succeeds. Any failure returns
 *   `{ ok: false, code, reason }`; never return an asset pointing to a missing file.
 * - Never persist an unvalidated intermediate. A crop that fails MIME sniffing is not stored; a persistence error
 *   is propagated to the caller instead of being swallowed while processing another candidate.
 * - Idempotency has two layers: AssetStore deduplicates identical bytes by content hash, while this coordinator
 *   caches results by visualId so repeated calls do not crop or append the same candidate twice.
 * - Cancellation means stop, not failure. When the signal is aborted, return CANCELLED and report any assets
 *   already persisted; they are complete evidence and deleting them would lose data.
 * - This module does not require Obsidian or access the DOM. Callers provide frame bytes or AssetStore reads them.
 */

const {
  VISUAL_SOURCE, VISUAL_KIND, createVisualAsset, regionToPixels,
  createVisualRegion, createCropCandidate, cropCandidateId,
} = require('../contracts');
const { sniffImageMime } = require('../infrastructure/asset-store');

/** Coordinator version stored in provenance so the crop pipeline version can be identified later. */
const COORDINATOR_VERSION = 'visual-asset-coordinator/1';

/** Supported image formats. GIF can be detected but is not persisted because AssetStore has no extension mapping. */
const SUPPORTED_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);

/** Failure codes used by callers to choose between retry, skip, or quota guidance. */
const FAILURE_CODE = Object.freeze({
  FRAME_UNREADABLE: 'FRAME_UNREADABLE',
  CROP_FAILED: 'CROP_FAILED',
  CROP_INVALID: 'CROP_INVALID',
  INVALID_IMAGE: 'INVALID_IMAGE',
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  SAVE_FAILED: 'SAVE_FAILED',
  ASSET_INVALID: 'ASSET_INVALID',
  CANCELLED: 'CANCELLED',
  INVALID_INPUT: 'INVALID_INPUT',
});

const IMAGE_EXT = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' });

/** Cancellation must be distinct from a cropper failure; otherwise a user stop is reported as a system fault. */
function cancelledError() {
  const error = new Error('视觉资产处理已取消');
  error.name = 'AbortError';
  error.code = FAILURE_CODE.CANCELLED;
  return error;
}

function isAbortError(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === FAILURE_CODE.CANCELLED);
}

class VisualAssetCoordinator {
  /**
   * @param {object} deps
   * @param {object} deps.assetStore AssetStore instance implementing saveVisual, readBytes, and has.
   * @param {object} deps.planner Planner implementing planCandidates, fullFrameCandidate, and PLANNER_VERSION.
   * @param {object} deps.completeness Evaluator implementing evaluateCandidate and decide.
   * @param {object} deps.cropper Cropper implementing crop({ buffer, rect, mime }).
   * @param {(input:{buffer:Buffer, mime:string}) => Promise<string|null>} [deps.fingerprinter] Content hash used for near-duplicate suppression.
   * @param {(state:object) => void} [deps.onState] Progress callback used by the UI.
   * @param {(error:Error) => void} [deps.onError] Nonfatal errors that must still be recorded.
   */
  constructor(deps = {}) {
    for (const key of ['assetStore', 'planner', 'completeness', 'cropper']) {
      if (!deps || !deps[key]) throw new Error(`VisualAssetCoordinator 缺少依赖：${key}`);
    }
    this.assetStore = deps.assetStore;
    this.planner = deps.planner;
    this.completeness = deps.completeness;
    this.cropper = deps.cropper;
    this.fingerprinter = typeof deps.fingerprinter === 'function' ? deps.fingerprinter : null;
    this.semanticSelector = typeof deps.semanticSelector === 'function' ? deps.semanticSelector : null;
    this.onState = typeof deps.onState === 'function' ? deps.onState : () => {};
    this.onError = typeof deps.onError === 'function' ? deps.onError : null;
    /** Map visualId to persisted assets so repeated calls reuse results without cropping or appending again. */
    this.materialized = new Map();
    /** Retain nonfatal errors such as MIME mismatches and isolated frame failures; empty catches are forbidden. */
    this.failures = [];
    this.coordinatorVersion = COORDINATOR_VERSION;
  }

/** Record a nonfatal failure for both UI inspection and the injected callback. */
  recordFailure(failure) {
    this.failures.push(failure);
    if (this.failures.length > 50) this.failures.shift();
    if (this.onError) {
      const error = new Error(failure.reason);
      error.code = failure.code;
      error.context = failure;
      this.onError(error);
    }
  }

  emit(state) {
    try {
      this.onState(state);
    } catch (error) {
      // A subscriber failure must not interrupt persistence: the asset has already been saved, and discarding it
      // would lose valid evidence. Still record the callback error rather than swallowing it.
      this.recordFailure({ code: 'STATE_LISTENER_FAILED', reason: `状态回调抛出异常：${error.message}`, error });
    }
  }

/**
 * Plan visual candidates for one follow task.
 *
 * `job` supplies the frame list and course identity; `bundle` supplies evidence metadata (path, evidenceId, and atMs).
 * `layouts` contains already-extracted layout hints indexed by evidenceId. Extraction belongs to the adapter layer,
 * so this coordinator accepts plain data only. If a frame has no layout hint, record that limitation in `notes`;
 * do not invent a conclusion that the frame contains nothing worth cropping.
 *
 * @param {object} job
 * @param {object} bundle
 * @param {object} [options]
 * @param {Object<string,object>} [options.layouts] Layout data indexed by evidenceId.
 * @param {Object<string,object>} [options.evidence] Content evidence indexed by evidenceId for completeness checks.
 * @param {object} [options.plannerOptions]
 * @param {object} [options.thresholds]
 * @returns {Promise<{ok:boolean, frames:Array, skipped:Array, reasons:Array}>}
 */
  async plan(job, bundle, options = {}) {
    const layouts = options.layouts || {};
    const evidenceByFrame = options.evidence || {};
    const frames = Array.isArray(bundle?.frames) ? bundle.frames : [];
    if (!frames.length) {
      return { ok: true, frames: [], skipped: [], reasons: ['证据包里没有截图，未规划视觉候选'] };
    }

    const planned = [];
    const skipped = [];
    const reasons = [];
    const semanticSummary = {
      enabled: options.semanticEnabled === true && Boolean(this.semanticSelector),
      framesAttempted: 0,
      framesSelected: 0,
      totalCalls: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    };
    // Enforce a task-wide budget; each frame must not consume the full model-call budget independently.
    let semanticCallsRemaining = Math.min(6, Math.max(0,
      Number.isSafeInteger(options.maxSemanticCalls) ? options.maxSemanticCalls : 6));

    for (const frame of frames) {
      const evidenceId = frame.evidenceId ?? frame.id ?? `evidence-frame-${frame.atMs}`;
      const layout = layouts[evidenceId] ?? null;
      if (!layout) {
        skipped.push({ frameEvidenceId: evidenceId, atMs: frame.atMs, reason: '缺少该帧的版面线索' });
        continue;
      }

      let geometryCandidates;
      try {
        geometryCandidates = this.planner.planCandidates({
          frameEvidenceId: evidenceId,
          atMs: frame.atMs,
          frameWidth: layout.frameWidth ?? null,
          frameHeight: layout.frameHeight ?? null,
          layout,
          options: options.plannerOptions || {},
        });
      } catch (error) {
        const failure = {
          frameEvidenceId: evidenceId,
          code: FAILURE_CODE.CROP_INVALID,
          reason: `版面线索无法规划候选：${error.message}`,
        };
        skipped.push(failure);
        this.recordFailure(failure);
        continue;
      }

      const frameEvidence = evidenceByFrame[evidenceId] ?? {
        frameWidth: layout.frameWidth ?? null,
        frameHeight: layout.frameHeight ?? null,
      };
      let candidates = geometryCandidates;
      let decision = this.completeness.decide(candidates, {
        evidence: frameEvidence,
        thresholds: options.thresholds,
      });
      let selectionMethod = 'geometry';
      const semanticTrace = {
        status: semanticSummary.enabled ? 'not-attempted' : 'disabled',
        calls: 0,
        reason: '',
        usage: null,
      };

      const target = String(options.semanticTarget || '').trim().slice(0, 1200);
      if (semanticSummary.enabled && target && semanticCallsRemaining >= 2 && !options.signal?.aborted) {
        semanticSummary.framesAttempted += 1;
        semanticTrace.status = 'attempted';
        try {
          const frameBuffer = await this.readFrameBuffer({
            framePath: frame.path,
            frameBuffer: frame.bytes,
          });
          const frameMime = frameBuffer ? sniffImageMime(frameBuffer) : null;
          if (!frameBuffer || !frameMime) {
            semanticTrace.status = 'fallback';
            semanticTrace.reason = '原始帧字节不可读或图片格式无法识别';
          } else {
            const maxCalls = Math.min(3, semanticCallsRemaining);
            const subtitleRows = (Array.isArray(options.semanticSubtitles) ? options.semanticSubtitles : [])
              .filter((item) => item && typeof item.text === 'string')
              .filter((item) => {
                const start = Number.isFinite(item.startMs) ? item.startMs : null;
                const end = Number.isFinite(item.endMs) ? item.endMs : start;
                return start === null || end === null
                  || (end >= frame.atMs - 30000 && start <= frame.atMs + 30000);
              })
              .slice(0, 12)
              .map((item) => ({
                startMs: Number.isFinite(item.startMs) ? item.startMs : undefined,
                endMs: Number.isFinite(item.endMs) ? item.endMs : undefined,
                text: String(item.text).slice(0, 300),
              }));
            const result = await this.semanticSelector({
              frameBuffer,
              frameMime,
              target,
              subtitles: subtitleRows,
              geometryCandidates: geometryCandidates.slice(0, 12).map((candidate) => ({
                id: candidate.id,
                bbox: [candidate.region.x, candidate.region.y, candidate.region.w, candidate.region.h],
                confidence: candidate.score,
                role: candidate.kind,
                source: 'geometry',
              })),
              maxCalls,
              maxRegions: Math.min(2, maxCalls - 1),
              signal: options.signal || null,
              frameEvidenceId: evidenceId,
              atMs: frame.atMs,
            });
            const calls = Number.isSafeInteger(result?.calls) && result.calls > 0
              ? Math.min(maxCalls, result.calls) : 0;
            semanticTrace.calls = calls;
            semanticCallsRemaining = Math.max(0, semanticCallsRemaining - calls);
            semanticSummary.totalCalls += calls;
            const usage = result?.usage || {};
            for (const key of ['promptTokens', 'completionTokens', 'totalTokens']) {
              if (Number.isFinite(usage[key]) && usage[key] > 0) semanticSummary.usage[key] += usage[key];
            }
            semanticTrace.usage = {
              promptTokens: Number.isFinite(usage.promptTokens) ? usage.promptTokens : null,
              completionTokens: Number.isFinite(usage.completionTokens) ? usage.completionTokens : null,
              totalTokens: Number.isFinite(usage.totalTokens) ? usage.totalTokens : null,
            };

            if (options.signal?.aborted) {
              semanticTrace.status = 'cancelled';
              semanticTrace.reason = '用户取消了语义选框请求，沿用原几何结果';
            } else if (result?.status === 'selected' && Array.isArray(result.regions) && result.regions.length > 0) {
              const semanticCandidates = result.regions.map((region, index) => {
                const bbox = region.bbox;
                const visualRegion = createVisualRegion({
                  frameEvidenceId: evidenceId,
                  atMs: frame.atMs,
                  x: bbox[0], y: bbox[1], w: bbox[2], h: bbox[3],
                  frameWidth: layout.frameWidth ?? null,
                  frameHeight: layout.frameHeight ?? null,
                });
                const role = String(region.role || '').toLowerCase();
                const kind = /question|problem|题/.test(role) ? VISUAL_KIND.QUESTION
                  : /circuit|电路/.test(role) ? VISUAL_KIND.CIRCUIT
                    : /equation|formula|公式/.test(role) ? VISUAL_KIND.EQUATION
                      : /chart|graph|曲线|图表/.test(role) ? VISUAL_KIND.CHART
                        : /table|表格/.test(role) ? VISUAL_KIND.TABLE
                          : /diagram|示意|流程|结构/.test(role) ? VISUAL_KIND.DIAGRAM
                            : /text|文字|板书/.test(role) ? VISUAL_KIND.TEXT
                              : VISUAL_KIND.OTHER;
                const confidence = Number(region.confidence);
                const details = [
                  `semantic-selector: role=${String(region.role || 'other').slice(0, 60)}`,
                  `semantic-confidence=${confidence}`,
                  String(region.reason || '').slice(0, 240),
                  ...(Array.isArray(region.requiredContent)
                    ? region.requiredContent.slice(0, 6).map((item) => `required=${String(item).slice(0, 100)}`)
                    : []),
                ].filter(Boolean);
                return createCropCandidate({
                  id: cropCandidateId(evidenceId, visualRegion),
                  kind,
                  region: visualRegion,
                  score: confidence,
                  reasons: details,
                });
              });
              const semanticDecision = this.completeness.decide(semanticCandidates, {
                evidence: frameEvidence,
                thresholds: options.thresholds,
              });
              // Semantic result is accepted only as a complete set and only after
              // the same geometry-derived safety checks used by the baseline.
              if (semanticDecision.accepted.length === semanticCandidates.length
                && semanticDecision.rejected.length === 0) {
                candidates = semanticCandidates;
                decision = semanticDecision;
                selectionMethod = 'semantic';
                semanticTrace.status = 'selected';
                semanticSummary.framesSelected += 1;
              } else {
                semanticTrace.status = 'rejected-by-completeness';
                semanticTrace.reason = '语义区域未通过现有几何完整性检查，保留原几何结果';
              }
            } else {
              semanticTrace.status = 'fallback';
              semanticTrace.reason = String(result?.reason || '语义模型未返回可用区域').slice(0, 240);
            }
          }
        } catch (error) {
          semanticTrace.status = options.signal?.aborted ? 'cancelled' : 'error';
          semanticTrace.reason = String(error?.message || error).slice(0, 240);
        }
      } else if (semanticSummary.enabled) {
        semanticTrace.status = options.signal?.aborted
          ? 'cancelled'
          : (target ? 'budget-exhausted' : 'skipped-no-target');
        semanticTrace.reason = options.signal?.aborted
          ? '任务已取消，未发起语义选择请求'
          : (target ? '本任务语义模型调用预算已用完' : '当前视觉请求没有提供可用主题');
      }

      const forceCompleteFrame = options.preferCompleteFrame === true;
      let selected = forceCompleteFrame ? [] : decision.accepted.map((entry) => entry.candidate);
      // A table is the part of the page actually worth keeping: when the same frame also accepted a
      // full text band, choosing the band degrades to a whole-page screenshot. Prefer an accepted table.
      const acceptedTables = selected.filter((candidate) => candidate.kind === VISUAL_KIND.TABLE);
      if (acceptedTables.length) selected = acceptedTables;
      let fallback = forceCompleteFrame ? 'content-band' : decision.fallback;
      const frameReasons = [];
      if (!selected.length) {
        // Crop to the content band (black borders trimmed, player UI strip cut), not a whole-page screenshot.
        // PPT problems always use the complete band so a worked example's question and circuit stay intact.
        const full = this.planner.contentFrameCandidate
          ? this.planner.contentFrameCandidate({
            layout,
            frameEvidenceId: evidenceId,
            atMs: frame.atMs,
            frameWidth: layout.frameWidth ?? null,
            frameHeight: layout.frameHeight ?? null,
            kind: VISUAL_KIND.OTHER,
            reasons: [forceCompleteFrame ? 'PPT 例题优先完整题目与电路图，使用整页内容带' : '完整性判定未通过，使用内容带', ...decision.reasons],
          })
          : this.planner.fullFrameCandidate({
            frameEvidenceId: evidenceId,
            atMs: frame.atMs,
            frameWidth: layout.frameWidth ?? null,
            frameHeight: layout.frameHeight ?? null,
            kind: VISUAL_KIND.OTHER,
            reasons: ['完整性判定未通过，使用整帧', ...decision.reasons],
          });
        selected = [full];
        fallback = this.planner.contentFrameCandidate ? 'content-band' : 'full-frame';
        frameReasons.push(...(forceCompleteFrame ? ['PPT 例题保留完整题目与电路图，使用整页内容带'] : (decision.reasons.length ? decision.reasons : ['无可用候选'])));
        reasons.push(`${evidenceId}：${frameReasons.join('；')}`);
      } else if (fallback) {
        frameReasons.push(...decision.reasons);
        reasons.push(`${evidenceId}：${decision.reasons.join('；')}`);
      } else if (decision.needsReview.length) {
        frameReasons.push(`${decision.needsReview.length} 个候选置信度不足，标记待复核`);
      }

      planned.push({
        frameEvidenceId: evidenceId,
        atMs: frame.atMs,
        framePath: frame.path,
        frameSha256: frame.sha256 ?? null,
        frameWidth: layout.frameWidth ?? null,
        frameHeight: layout.frameHeight ?? null,
        candidates: selected,
        rejected: decision.rejected.map((entry) => ({
          id: entry.candidate.id,
          score: entry.score,
          violations: entry.violations,
        })),
        needsReview: decision.needsReview.map((entry) => entry.candidate.id),
        fallback,
        selectionMethod,
        semanticTrace,
        reasons: frameReasons,
      });
    }

    this.emit({ phase: 'plan', frames: planned.length, skipped: skipped.length, semantic: semanticSummary });
    return { ok: true, frames: planned, skipped, reasons, semanticSummary };
  }

/** Retrieve frame bytes from the supplied buffer first, or read them from AssetStore by path. */
  async readFrameBuffer({ framePath = null, frameBuffer = null }) {
    if (Buffer.isBuffer(frameBuffer) && frameBuffer.length) return frameBuffer;
    if (!framePath) return null;
    if (typeof this.assetStore.readBytes !== 'function') return null;
    return this.assetStore.readBytes(framePath);
  }

/**
 * Crop one candidate and persist it as an asset.
 *
 * Failure always returns `{ ok: false }`; success always includes a complete asset. There is no intermediate
 * success state: either saveVisual returns a path and hash, or the operation returns a failure.
 */
  async materializeOne({ courseKey, visualId, frameBuffer, frameMime, candidate, region, frameEvidenceId, atMs, fallback = null, fallbackReasons = [], signal }) {
    if (signal?.aborted) return { ok: false, code: FAILURE_CODE.CANCELLED, reason: '已取消，未裁剪', visualId };

    const cached = this.materialized.get(`${courseKey}:${visualId}`);
    if (cached) return { ok: true, asset: cached, reused: true, visualId };

    // Convert normalized regions to pixel rectangles through the shared contract helper.
    // Reimplementing rounding here could shift the crop by one pixel compared with regionToPixels().
    let rect;
    try {
      rect = regionToPixels(region, region.frameWidth, region.frameHeight);
    } catch (error) {
      return { ok: false, code: FAILURE_CODE.INVALID_INPUT, reason: `区域无法换算为像素矩形：${error.message}`, visualId };
    }

    let cropped;
    try {
      cropped = await this.cropper.crop({ buffer: frameBuffer, rect, mime: frameMime });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        return { ok: false, code: FAILURE_CODE.CANCELLED, reason: '裁剪过程中被取消', visualId };
      }
      return { ok: false, code: FAILURE_CODE.CROP_FAILED, reason: `裁剪器失败：${error.message}`, visualId };
    }

    if (signal?.aborted) return { ok: false, code: FAILURE_CODE.CANCELLED, reason: '裁剪完成后被取消，未落盘', visualId };

    if (!cropped || !Buffer.isBuffer(cropped.buffer)) {
      return { ok: false, code: FAILURE_CODE.CROP_INVALID, reason: '裁剪器没有返回图片字节', visualId };
    }
    if (!cropped.buffer.length) {
      return { ok: false, code: FAILURE_CODE.CROP_INVALID, reason: '裁剪结果字节为空，拒绝落盘', visualId };
    }

    // Trust file signatures, not the cropper's declared MIME type. A cropper may return PNG bytes while
    // reporting JPEG; trusting the declaration would produce a .jpg file containing PNG data.
    const sniffed = sniffImageMime(cropped.buffer);
    if (!sniffed) {
      return { ok: false, code: FAILURE_CODE.INVALID_IMAGE, reason: '裁剪结果不是可识别的位图（魔数不符）', visualId };
    }
    if (!SUPPORTED_IMAGE_MIMES.includes(sniffed)) {
      return { ok: false, code: FAILURE_CODE.UNSUPPORTED_FORMAT, reason: `不支持的图片格式：${sniffed}`, visualId };
    }

    // The content fingerprint only serves deduplication, so a failure never blocks the write:
    // no hash simply means this image has no fingerprint.
    let dhash = null;
    if (this.fingerprinter) {
      try {
        dhash = await this.fingerprinter({ buffer: cropped.buffer, mime: sniffed });
      } catch (error) {
        this.recordFailure({
          frameEvidenceId,
          code: FAILURE_CODE.CROP_INVALID,
          reason: `图片指纹计算失败：${error.message}`,
        });
      }
    }

    let saved;
    try {
      saved = await this.assetStore.saveVisual({
        courseKey,
        visualId,
        buffer: cropped.buffer,
        mime: sniffed,
      });
    } catch (error) {
      if (error?.code === 'QUOTA_EXCEEDED') {
        return { ok: false, code: FAILURE_CODE.QUOTA_EXCEEDED, reason: error.message, visualId };
      }
      if (isAbortError(error) || signal?.aborted) {
        return { ok: false, code: FAILURE_CODE.CANCELLED, reason: '落盘过程中被取消', visualId };
      }
      return { ok: false, code: FAILURE_CODE.SAVE_FAILED, reason: `图片落盘失败：${error.message}`, visualId };
    }

    let asset;
    try {
      asset = createVisualAsset({
        visualId,
        source: VISUAL_SOURCE.VIDEO_CROP,
        assetId: saved.assetId,
        evidenceId: frameEvidenceId,
        path: saved.path,
        sha256: saved.sha256,
        bytes: saved.bytes,
        kind: candidate?.kind ?? VISUAL_KIND.OTHER,
        region,
        atMs,
        provenance: {
          algorithm: candidate?.reasons?.some((reason) => String(reason).startsWith('semantic-selector:'))
            ? 'visual-semantic-selector/1'
            : (this.planner.PLANNER_VERSION || 'visual-region-planner'),
          geometryPlanner: this.planner.PLANNER_VERSION || 'visual-region-planner',
          selectionReasons: Array.isArray(candidate?.reasons) ? candidate.reasons.slice(0, 12) : [],
          coordinator: COORDINATOR_VERSION,
          crop: rect,
          frameMime: sniffed,
          sourceFrame: frameEvidenceId,
          candidateId: visualId,
          score: candidate?.score ?? 0,
          ...(dhash ? { dhash } : {}),
          ...(['full-frame', 'content-band'].includes(fallback) ? {
            fallback,
            fallbackArea: Math.round(Number(region?.w) * Number(region?.h) * 1000) / 1000,
            fallbackReasons: Array.isArray(fallbackReasons)
              ? fallbackReasons.filter((reason) => typeof reason === 'string' && reason.trim())
              : [],
          } : {}),
        },
        license: null,
        alt: '',
      });
    } catch (error) {
      // An invalid asset means the upstream region or timestamp violated the contract. The file already exists
      // on disk, but do not return it: exposing it would certify an invalid record as reusable evidence.
      return { ok: false, code: FAILURE_CODE.ASSET_INVALID, reason: `资产记录未通过契约校验：${error.message}`, visualId, path: saved.path };
    }

    this.materialized.set(`${courseKey}:${visualId}`, asset);
    return { ok: true, asset, reused: Boolean(saved.reused), visualId, mime: sniffed, ext: IMAGE_EXT[sniffed] };
  }

/**
 * Materialize all candidates for one frame.
 *
 * A failed candidate does not stop the remaining candidates; one bad crop must not remove all visual evidence
 * for the segment. The aggregate `ok` flag is true only when every candidate succeeds, and individual failures
 * remain available in `failures`. Callers can therefore use successful images without hiding partial failure.
 */
  async materialize({ courseKey, framePath = null, frameBuffer = null, frameMime = 'image/png', frameEvidenceId, atMs, candidates, fallback = null, fallbackReasons = [], signal = null } = {}) {
    if (!courseKey || typeof courseKey !== 'string') {
      return { ok: false, code: FAILURE_CODE.INVALID_INPUT, reason: 'materialize 缺少 courseKey', assets: [], failures: [] };
    }
    if (!frameEvidenceId || typeof frameEvidenceId !== 'string') {
      return { ok: false, code: FAILURE_CODE.INVALID_INPUT, reason: 'materialize 缺少 frameEvidenceId', assets: [], failures: [] };
    }
    if (!Number.isInteger(atMs) || atMs < 0) {
      return { ok: false, code: FAILURE_CODE.INVALID_INPUT, reason: 'materialize 的 atMs 必须是非负整数毫秒', assets: [], failures: [] };
    }
    const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
    if (!list.length) {
      return { ok: true, assets: [], failures: [], skipped: true };
    }

    const buffer = await this.readFrameBuffer({ framePath, frameBuffer });
    if (!buffer || !Buffer.isBuffer(buffer) || !buffer.length) {
      return {
        ok: false,
        code: FAILURE_CODE.FRAME_UNREADABLE,
        reason: framePath ? `读不到原始帧：${framePath}` : '既没有帧字节也没有帧路径',
        assets: [],
        failures: [],
      };
    }

    const assets = [];
    const failures = [];
    const seen = new Set();

    for (const candidate of list) {
      if (signal?.aborted) {
        const failure = { code: FAILURE_CODE.CANCELLED, reason: '已取消', visualId: candidate.id };
        failures.push(failure);
        // Report persisted assets accurately: they are complete images, and deleting them would discard evidence.
        return { ok: false, code: FAILURE_CODE.CANCELLED, reason: '视觉资产处理已取消', assets, failures };
      }

      // Different candidates in one batch may quantize to the same ID; process and append each ID only once.
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);

      this.emit({ phase: 'crop', visualId: candidate.id, atMs });

      const outcome = await this.materializeOne({
        courseKey,
        visualId: candidate.id,
        frameBuffer: buffer,
        frameMime,
        candidate,
        region: candidate.region,
        frameEvidenceId,
        atMs,
        fallback,
        fallbackReasons,
        signal,
      });

      if (outcome.ok) {
        // A materialized-cache hit must not append again; visualId defines result uniqueness.
        if (!assets.some((asset) => asset.visualId === outcome.asset.visualId)) assets.push(outcome.asset);
      } else {
        failures.push({ code: outcome.code, reason: outcome.reason, visualId: outcome.visualId, path: outcome.path ?? null });
        this.recordFailure({ code: outcome.code, reason: outcome.reason, visualId: outcome.visualId });
      }
    }

    this.emit({ phase: 'done', atMs, assets: assets.length, failures: failures.length });

    if (failures.length) {
      const first = failures[0];
      return {
        ok: false,
        code: first.code,
        reason: failures.length === 1 ? first.reason : `${failures.length} 个候选失败：${first.reason}`,
        assets,
        failures,
      };
    }
    return { ok: true, assets, failures, skipped: false };
  }
}

module.exports = {
  VisualAssetCoordinator,
  COORDINATOR_VERSION,
  FAILURE_CODE,
  SUPPORTED_IMAGE_MIMES,
  IMAGE_EXT,
};
