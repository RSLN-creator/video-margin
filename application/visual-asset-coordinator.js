'use strict';

/**
 * 视觉资产协调：把"候选区域"变成"磁盘上的一张图 + 一条可追溯资产记录"。
 *
 * 这个模块是什么：application 层的协调器。它不做几何判断（规划层负责）、
 * 不做完整性裁量（判定层负责）、不自己解码图片（裁剪器注入）。
 * 它只负责**顺序与失败语义**：先取帧、再裁剪、再嗅探真实格式、再落盘、最后造资产。
 *
 * 关键数据流：
 *   plan(job, bundle)
 *     → planner.planCandidates（每帧一批候选）
 *     → completeness.decide（按证据取舍，必要时整帧回退）
 *   materialize({...})
 *     → 取帧字节 → cropper.crop({buffer, rect, mime}) → sniffImageMime 校验
 *     → assetStore.saveVisual → createVisualAsset → 返回资产
 *
 * 不可违反的约束：
 *   - 顺序不可调换：**先落盘成功，才返回资产**。任何一步失败都返回
 *     `{ok:false, code, reason}`，绝不返回一个指向不存在文件的资产。
 *   - 不落半成品：裁剪结果没通过格式嗅探就不进 AssetStore；落盘抛错就把错误如实
 *     上传给调用方，而不是吞掉后继续下一个候选假装"部分成功"。
 *   - 幂等有两层：AssetStore 按内容哈希去重（同一份字节只存一份文件），
 *     本模块另按 visualId 记忆结果（同一候选重复调用不重复 append、不重复裁剪）。
 *   - 取消是"停止"不是"失败"：signal 已中止时立即返回 code CANCELLED，
 *     并把**已经真正落盘**的那几张如实报出来——它们不是半成品，删掉才是丢证据。
 *   - 本模块不 require obsidian，也不读 DOM；帧字节由调用方给或经 AssetStore 读回。
 */

const {
  VISUAL_SOURCE, VISUAL_KIND, createVisualAsset, regionToPixels,
  createVisualRegion, createCropCandidate, cropCandidateId,
} = require('../contracts');
const { sniffImageMime } = require('../infrastructure/asset-store');

/** 协调器版本，写进 provenance 便于追溯"这张图是哪版链路裁的"。 */
const COORDINATOR_VERSION = 'visual-asset-coordinator/1';

/** 支持的图片格式。GIF 能被嗅探出来但不支持落盘（AssetStore 无扩展名映射）。 */
const SUPPORTED_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);

/** 失败码。调用方据此决定是"重试"、"跳过这张"还是"提示配额"。 */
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

/** 取消：AbortError 的语义与"裁剪器自己坏了"必须分开，否则取消会被报成故障。 */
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
   * @param {object} deps.assetStore   AssetStore 实例（saveVisual / readBytes / has）
   * @param {object} deps.planner      { planCandidates, fullFrameCandidate, PLANNER_VERSION }
   * @param {object} deps.completeness { evaluateCandidate, decide }
   * @param {object} deps.cropper      { crop({buffer, rect, mime}) → Promise<{buffer, mime}> }
   * @param {(state:object) => void} [deps.onState] 状态回调（供 UI 显示进度）
   * @param {(error:Error) => void} [deps.onError]  非致命但必须留痕的错误
   */
  constructor(deps = {}) {
    for (const key of ['assetStore', 'planner', 'completeness', 'cropper']) {
      if (!deps || !deps[key]) throw new Error(`VisualAssetCoordinator 缺少依赖：${key}`);
    }
    this.assetStore = deps.assetStore;
    this.planner = deps.planner;
    this.completeness = deps.completeness;
    this.cropper = deps.cropper;
    this.semanticSelector = typeof deps.semanticSelector === 'function' ? deps.semanticSelector : null;
    this.onState = typeof deps.onState === 'function' ? deps.onState : () => {};
    this.onError = typeof deps.onError === 'function' ? deps.onError : null;
    /** visualId → 已落盘资产。重复调用直接复用，不重复裁剪也不重复 append。 */
    this.materialized = new Map();
    /** 非致命错误记录（格式不符、单帧失败等）。空 catch 禁止，错误必须留痕。 */
    this.failures = [];
    this.coordinatorVersion = COORDINATOR_VERSION;
  }

  /** 记录一条非致命失败：既进内存列表供 UI 读，也交给注入的回调。 */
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
      // 订阅者抛错不能中断落盘：资产已经写成功，把它丢弃才是真正的损失。
      // 但必须留痕，不能静默吞掉。
      this.recordFailure({ code: 'STATE_LISTENER_FAILED', reason: `状态回调抛出异常：${error.message}`, error });
    }
  }

  /**
   * 规划一次跟随任务里的视觉候选。
   *
   * job 只用来取帧列表与课程身份；bundle 是证据包（帧 path/evidenceId/atMs）。
   * `layouts` 是**已提取好的版面线索**，按 evidenceId 索引——提取本身属于适配器层，
   * 这里拿到的必须是纯数据。缺某帧的版面线索时该帧产不出候选，如实记进 notes，
   * 不伪造"这一帧没有值得裁的内容"。
   *
   * @param {object} job
   * @param {object} bundle
   * @param {object} [options]
   * @param {Object<string,object>} [options.layouts]  evidenceId → layout
   * @param {Object<string,object>} [options.evidence] evidenceId → completeness 用的内容证据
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
    // 任务级硬上限：不允许每帧各自消耗完整的模型调用预算。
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

      let selected = decision.accepted.map((entry) => entry.candidate);
      let fallback = decision.fallback;
      const frameReasons = [];
      if (!selected.length) {
        const full = this.planner.fullFrameCandidate({
          frameEvidenceId: evidenceId,
          atMs: frame.atMs,
          frameWidth: layout.frameWidth ?? null,
          frameHeight: layout.frameHeight ?? null,
          kind: VISUAL_KIND.OTHER,
          reasons: ['完整性判定未通过，使用整帧', ...decision.reasons],
        });
        selected = [full];
        fallback = 'full-frame';
        frameReasons.push(...(decision.reasons.length ? decision.reasons : ['无可用候选']));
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

  /** 取帧字节：优先用调用方给的 buffer，否则按路径从 AssetStore 读回。 */
  async readFrameBuffer({ framePath = null, frameBuffer = null }) {
    if (Buffer.isBuffer(frameBuffer) && frameBuffer.length) return frameBuffer;
    if (!framePath) return null;
    if (typeof this.assetStore.readBytes !== 'function') return null;
    return this.assetStore.readBytes(framePath);
  }

  /**
   * 把一个候选裁成图片并落盘。
   *
   * 失败一定返回 `{ok:false}`，成功一定带完整资产。中间态不存在：
   * 要么 `saveVisual` 返回了路径与哈希，要么返回失败。
   */
  async materializeOne({ courseKey, visualId, frameBuffer, frameMime, candidate, region, frameEvidenceId, atMs, fallback = null, fallbackReasons = [], signal }) {
    if (signal?.aborted) return { ok: false, code: FAILURE_CODE.CANCELLED, reason: '已取消，未裁剪', visualId };

    const cached = this.materialized.get(`${courseKey}:${visualId}`);
    if (cached) return { ok: true, asset: cached, reused: true, visualId };

    // 归一化区域 → 像素矩形由契约换算，协调层不自己做取整，
    // 否则与 regionToPixels 的取整规则不一致会导致裁偏一个像素。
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

    // 格式以魔数为准，不信裁剪器自报的 mime：JPEG 裁剪器返回 PNG 字节并不罕见，
    // 按自报 mime 命名会得到 .jpg 里装着 PNG 的文件，Obsidian 与外部工具都会读错。
    const sniffed = sniffImageMime(cropped.buffer);
    if (!sniffed) {
      return { ok: false, code: FAILURE_CODE.INVALID_IMAGE, reason: '裁剪结果不是可识别的位图（魔数不符）', visualId };
    }
    if (!SUPPORTED_IMAGE_MIMES.includes(sniffed)) {
      return { ok: false, code: FAILURE_CODE.UNSUPPORTED_FORMAT, reason: `不支持的图片格式：${sniffed}`, visualId };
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
          ...(fallback === 'full-frame' ? {
            fallback: 'full-frame',
            fallbackReasons: Array.isArray(fallbackReasons)
              ? fallbackReasons.filter((reason) => typeof reason === 'string' && reason.trim())
              : [],
          } : {}),
        },
        license: null,
        alt: '',
      });
    } catch (error) {
      // 资产对象不合契约说明上游给的 region/atMs 有问题。文件已在盘上，
      // 但**不返回它**——返回就等于承认这是一条可引用的资产。
      return { ok: false, code: FAILURE_CODE.ASSET_INVALID, reason: `资产记录未通过契约校验：${error.message}`, visualId, path: saved.path };
    }

    this.materialized.set(`${courseKey}:${visualId}`, asset);
    return { ok: true, asset, reused: Boolean(saved.reused), visualId, mime: sniffed, ext: IMAGE_EXT[sniffed] };
  }

  /**
   * 批量物化一帧的全部候选。
   *
   * 单个候选失败不打断其余候选（一张图坏了不该让整段没有视觉证据），
   * 但整体 `ok` 只在**全部**成功时为 true，失败明细进 `failures`。
   * 这样调用方既能拿到可用的图，也不会把部分失败当成全部成功。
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
        // 已落盘的资产如实上报：它们是完整的图，删掉才是丢证据。
        return { ok: false, code: FAILURE_CODE.CANCELLED, reason: '视觉资产处理已取消', assets, failures };
      }

      // 同一批候选里可能因浮点量化撞出同一个 id：只处理一次，结果不重复 append。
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
        // materialized 记忆命中时也不会重复 append：视觉 ID 决定结果唯一。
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
