'use strict';

/**
 * Q4 视觉接线：把视觉素材能力挂到既有 PipelineCoordinator 上，不另建平行管线。
 *
 * 这个模块是什么：一层**适配与编排**，夹在 coordinator 与视觉协调器之间。
 * 它决定"这次提交要不要处理视觉素材""处理失败时正文怎么办"，
 * 并把结果交给 `note/visual-embedder.js` 插入正文。
 *
 * 关键数据流：
 *   coordinator.commitDraft(job, draft)
 *     → this.enrich(job, draft)                 ← 本模块
 *         1. 有 visualRequests 才继续，否则原样返回（零成本）
 *         2. visualCoordinator.plan + materialize 产出资产
 *         3. visualEmbedder.embedVisuals 得到新正文
 *     → coordinator 继续走 normalizeSection → mergeIntoNote → validateAssembly
 *
 * 不可违反的约束：
 *   - **不改变既有提交语义**。视觉处理只是"把正文换成带图的正文"，
 *     章节判定、证据校验、只追加、CAS 写入全部仍由 coordinator 与 assembler 负责。
 *   - **Visual failures must not block note generation.** Keep the note body unchanged and record the failure in diagnostics.
 *     Never reject a knowledge segment or insert placeholder prose because image processing failed. This follows priority 2 in §1.3.
 *     "课堂证据完整"高于"图片真实完整"。
 *   - 默认仍只运行确定性几何规划；显式打开实验设置后，适配层才注入视觉模型选择器。
 *     语义候选必须再通过同一完整性闸门；模型失败、取消、越界或证据不足都回退几何结果。
 *     视觉模型调用有任务级硬上限，并沿用统一的图像能力、预算、取消与 usage 账本。
 *   - 不 require obsidian；不读 DOM；不联网。
 */

const { VISUAL_SOURCE } = require('../contracts');
const { VisualAttemptBudget, ATTEMPT_OUTCOME, buildTextFallbackNote } = require('../domain/visual-attempt-budget');
const imageNecessityLib = require('../domain/image-necessity');

/**
 * 每段最多处理几张图。
 *
 * 取 1 的依据：真机上一门课的笔记被写成“每段一图”，大量图片只重复正文
 * 已经说清的内容（课程介绍页、目录页也在内），读者反而更难读。产品要求
 * Request an image only when genuine visual evidence materially improves understanding or recall; one image per segment is usually sufficient.
 */
const MAX_VISUAL_REQUESTS_PER_SEGMENT = 1;

/** 视觉处理的结果分类，给 UI 与日志用。 */
const VISUAL_OUTCOME = Object.freeze({
  SKIPPED_NO_REQUEST: 'skipped-no-request',
  SKIPPED_NOT_NEEDED: 'skipped-not-needed',
  SKIPPED_DISABLED: 'skipped-disabled',
  SKIPPED_EXISTING: 'skipped-existing',
  /** 该知识点已用完配图尝试次数，按产品要求转为简洁文字讲解 */
  SKIPPED_EXHAUSTED: 'skipped-exhausted',
  SUCCEEDED: 'succeeded',
  PARTIAL: 'partial',
  FAILED: 'failed',
});

/**
 * @param {object} deps
 * @param {object} [deps.visualCoordinator] { plan, materialize }；缺失则整层停用
 * @param {object} deps.embedder { embedVisuals }
 * @param {object} [deps.assetStore] 需要 has() 做落盘校验
 * @param {(state:object)=>void} [deps.onState]
 * @param {(error:Error)=>void} [deps.onError]
 */
class VisualPipelineBridge {
  constructor({
    visualCoordinator = null, embedder, assetStore = null, onState = null, onError = null,
    budget = null, maxAttemptsPerTopic = 3, layoutExtractor = null, externalImages = null,
    semanticSelectionEnabled = false, imageNeedPlanner = null, imageNecessity = null,
    externalImagePolicy = 'whitelist',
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
     * 版面提取器：`({buffer, mime}) => Promise<{ok, layout?, code?, reason?}>`
     *
     * 为什么由桥来调、而不是让协调器自己取帧再分析：
     *   协调器是纯数据层（拿到的必须是已提取好的版面线索），
     *   取帧字节与平台解码是适配器能力。桥正好夹在两者之间。
     *   少了这一层，`plan()` 的 `layouts` 永远是空对象，
     *   规划器会为每一帧记"缺少该帧的版面线索"并全部跳过——
     *   这正是上一版"视觉链路逻辑就绪但一帧也裁不出图"的真因。
     */
    this.layoutExtractor = typeof layoutExtractor === 'function' ? layoutExtractor : null;
    this.semanticSelectionEnabled = semanticSelectionEnabled === true;
    /**
     * 外部图片协调器（Q3）。给了就在"视频裁切拿不到图"时补一张外部图；
     * 不给就只走视频裁切，行为与未接入 Q3 前一致。
     *
     * 为什么外部补充放在这里、而不是另开一条写作管线：
     *   两种图的**产物形态完全相同**（都是已落盘的 visualAsset），
     *   差别只在 provenance 与 license。让它们都经 embedVisuals 进正文，
     *   就只需要维护一个插入规则；分开写两套必然漂移。
     */
    this.externalImages = externalImages && typeof externalImages.resolve === 'function'
      ? externalImages
      : null;
    /**
     * 图片需求规划器（`ai/image-need-planner.js`）。回答"这段该不该去网上找图"：
     * 视频原图已覆盖、纯公式推导都不该搜，否则会把"老师当时画了什么"换成一张网图。
     * 没注入时保持历史行为（直接按请求主题检索），只是少了这层克制。
     */
    this.imageNeedPlanner = imageNeedPlanner && typeof imageNeedPlanner.planImageNeeds === 'function'
      ? imageNeedPlanner
      : null;
    this.imageNecessity = imageNecessity && typeof imageNecessity.decideImageUse === 'function'
      ? imageNecessity
      : null;
    this.externalImagePolicy = String(externalImagePolicy || 'whitelist');
    /**
     * 配图尝试上限。产品要求：一个知识点试 N 次还拿不到图，就不再试，
     * 转为简洁文字讲解——而不是无限重试或留一个空洞。
     * 计数按知识点跨片段共享，避免"换一段就重置"。
     */
    this.budget = budget || new VisualAttemptBudget({ maxAttempts: maxAttemptsPerTopic });
    /** 最近一次处理结果，给 UI 与诊断用。 */
    this.last = null;
  }

  /** 是否具备处理能力。缺协调器就整体跳过，而不是抛错让提交失败。 */
  get enabled() {
    // 只要有任一来源可用就能工作：
    //   - 有视频协调器 → 能裁截图；
    //   - 有外部协调器 → 能搜外部图。
    // 上一版要求必须有视频协调器，于是"只开了联网搜图"的配置会被判成
    // 整个视觉层不可用——用户开了开关却一张图也拿不到。
    const videoReady = Boolean(this.visualCoordinator
      && typeof this.visualCoordinator.plan === 'function'
      && typeof this.visualCoordinator.materialize === 'function');
    const externalReady = Boolean(this.externalImages);
    return videoReady || externalReady;
  }
  /**
   * 主入口：给草稿补上图片。
   *
   * 返回值恒为 `{ draft, visual }`，**永不抛错**：
   * 提交路径上的视觉增强不允许成为新的失败点。
   *
   * @param {object} job
   * @param {object} draft
   * @param {object} [options]
   * @param {object} [options.bundle] 证据包（取帧路径用）
   * @param {string} [options.courseKey] 资产子目录
   * @param {AbortSignal} [options.signal]
   */
  async enrich(job, draft, { bundle = null, courseKey = null, signal = null, existingMarkdown = '' } = {}) {
    const declared = Array.isArray(draft?.visualRequests) ? draft.visualRequests : [];
    // 图片配额是硬约束，不听模型自觉：真机上"每段都配一张"会让笔记变成图片墙。
    // 超出的请求直接丢弃并计数，不进入规划、不下载、不裁图。
    let requests = declared.slice(0, MAX_VISUAL_REQUESTS_PER_SEGMENT);
    const droppedRequests = declared.length - requests.length;
    if (!requests.length) {
      return this.record(draft, { outcome: VISUAL_OUTCOME.SKIPPED_NO_REQUEST, requests: 0 });
    }
    if (signal?.aborted) {
      return this.record(draft, { outcome: VISUAL_OUTCOME.SKIPPED_DISABLED, requests: requests.length, reason: '已取消' });
    }

    // visualRequests.kind 是来源意图，不是优先级提示：
    // external 明确表示本段课堂画面里没有目标图，绝不能裁一张无关视频帧来替代。
    // 旧版本没有 kind 的请求按 video_crop 处理，兼容此前生成的任务。
    const declaredKind = requests[0]?.kind || null;
    const legacyRequest = !declaredKind;
    const videoReady = Boolean(this.visualCoordinator
      && typeof this.visualCoordinator.plan === 'function'
      && typeof this.visualCoordinator.materialize === 'function');
    // 兼容旧任务：没有 kind 的历史请求维持 video-first，裁不到时再外搜。
    // 新模型显式声明来源后才启用严格来源语义，不允许跨来源兜底。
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

    // 配额闸门必须在实际处理前：已达上限的知识点不再花搜索/下载额度，
    // 而应直接把正文转为文字讲解。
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
    let layoutAnalyzedCount = 0;
    let layoutNotes = [];
    let materializeFailures = [];
    if (requestKind === VISUAL_SOURCE.EXTERNAL) {
      // 显式 external 只走联网补充链，不读取/分析课堂帧。
      external = await this.resolveExternal(draft, requests, { courseKey, signal });
      if (external.ok && external.assets.length) assets = external.assets;
    } else {
      try {
        // video_crop 与无 kind 的旧任务都从课堂帧规划；后者保留历史外搜回退。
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
          semanticEnabled: this.semanticSelectionEnabled,
          semanticTarget,
          semanticSubtitles,
          maxSemanticCalls: 6,
        });
        planInfo.layoutNotes = notes;
        const materialized = await this.materializePlanned(job, planInfo, { courseKey, bundle, signal });
        assets = materialized.assets;
        materializeFailures = materialized.failures;
      } catch (error) {
        this.report(error);
        this.lastError = error?.message ?? String(error);
        planInfo = null;
      }
    }

    // 仅对没有声明来源的旧草稿保留 video-first → external 的历史行为。
    if (!assets.length && requestKind === 'legacy-video-first' && this.externalImages && !signal?.aborted) {
      external = await this.resolveExternal(draft, requests, { courseKey, signal });
      if (external.ok && external.assets.length) assets = external.assets;
    }

    const planFrames = Array.isArray(planInfo?.frames) ? planInfo.frames : (Array.isArray(planInfo?.planned) ? planInfo.planned : []);
    const trace = {
      layoutAnalyzedCount,
      layoutNotes,
      // 被配额丢掉的请求数：诊断里要能看出"模型想要图、但按规则没给"。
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
      embedded = await this.embedder.embedVisuals(draft, assets, {
        exists: this.assetStore && typeof this.assetStore.has === 'function'
          ? (path) => this.assetStore.has(path)
          : null,
        existingMarkdown,
      });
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
    // 插入器的"跳过 / 未匹配"原因与失败出口同一口径：诊断要能回答
    // "为什么这张图没进来"，而不能只剩一个计数。
    const embedReasons = {
      skipReasons: skippedItems.map((item) => item?.reason).filter(Boolean).slice(0, 12),
      unmatchedReasons: (embedded.unmatched || []).map((item) => item?.reason).filter(Boolean).slice(0, 12),
    };
    const onlyExistingAssets = skippedCount > 0
      && skippedItems.every((item) => item?.reason === '同一图片已在已有笔记中');
    if (!insertedCount && onlyExistingAssets) {
      // The requested visual slot is already fulfilled by the existing note.
      // This is idempotent success, not a failed attempt and not a missing-image warning.
      return this.record(draft, {
        ...trace,
        outcome: VISUAL_OUTCOME.SKIPPED_EXISTING,
        requests: requests.length,
        inserted: 0,
        skipped: skippedCount,
        reason: '同一图片已在现有笔记中',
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
      fallback: item.fallback ?? null,
    }));
    return this.record({ ...embedded.draft, visualAssets }, {
      ...trace,
      outcome,
      requests: requests.length,
      inserted: insertedCount,
      skipped: skippedCount,
      // 与失败出口同一口径：跳过与未匹配的原因必须随结果一起落盘。
      ...embedReasons,
      pendingNote: Boolean(embedded.pendingNote),
      assetIds: embedded.inserted.map((item) => item.assetId).filter(Boolean),
    });
  }

  /**
   * 失败时的统一出口：记账一次真实尝试，然后判断该继续标"待补充"还是转文字讲解。
   *
   * 两种处理的分界就是配额：还有次数就保留"待补充图示"（下次可能拿到），
   * 用完了就必须转文字——否则读者会一直看到"待补充"却永远补不上。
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
   * 按知识点聚合出一把键。
   *
   * 为什么不用 jobId：同一知识点会在多个片段里被讲到，用 jobId 会让
   * "每段都重新有 N 次机会"，上限形同虚设。
   * 优先用模型给的 relatedTopic；没有就退到本段第一条证据 ID——
   * 后者粒度更细（每个片段独立计数），但至少不会让无主题需求无限重试。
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

  /** 给用户看的主题名（用于文字讲解那句"某某示意图"）。 */
  topicLabelOf(draft, requests) {
    const request = (requests || [])[0];
    return String(request?.alt || request?.relatedTopic || request?.purpose || '此处示意').trim();
  }

  /** 把正文转成"图没了但说清为什么不补"的形态。 */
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
   * 逐帧提版面线索，产出规划器要的两本索引。
   *
   * 两本索引的键都必须与 `bundle.frames[].evidenceId` 一致：
   * 规划器用 `layouts[evidenceId]` 查版面，用 `evidence[evidenceId]` 查完整性判定
   * 要用的内容证据。键对不上时的表现是"所有帧都缺版面线索"，与"这一帧没内容"
   * 无法区分——所以这里宁可把原因写进 notes 也不能默默跳过。
   *
   * @returns {Promise<{layouts:Object, evidence:Object, notes:Array}>}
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
      // 把提取器真实提供的几何证据传给完整性判定：
      // textLines 是检测到的墨迹行边界（无 OCR 文本）；textBlocks 是合并后的版面块。
      // figureBlocks 是图形区域估计；不构造不存在的 OCR 文本或 fillRatio。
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

  /** 取一帧的原始字节：优先用 bundle 里已缓存的，否则按路径从资产存储读回。 */
  async readFrameBytes(frame) {
    if (Buffer.isBuffer(frame?.bytes) && frame.bytes.length) return frame.bytes;
    if (!frame?.path) return null;
    if (!this.assetStore || typeof this.assetStore.readBytes !== 'function') return null;
    try {
      const buffer = await this.assetStore.readBytes(frame.path);
      return Buffer.isBuffer(buffer) && buffer.length ? buffer : null;
    } catch (error) {
      // 读不到帧不是"这一帧没有板书"，必须留痕让人能查
      this.report(error);
      return null;
    }
  }

  /**
   * 视频裁切拿不到图时，按模型给的视觉需求去联网补一张。
   *
   * 检索词只从**模型已经写出的需求**里取（alt / relatedTopic / purpose），
   * 不让本层自己发挥：本层没有课程上下文，自己编关键词只会搜到无关图片。
   * 拿不到检索词就直接放弃，不猜。
   *
   * @returns {Promise<{ok:boolean, assets:Array, reason?:string}>}
   */
  /**
   * 这一主题在本草稿里已经有的图（只算还在 Vault 里的）。
   *
   * 为什么要有：规划器判定"视频原图已覆盖就不用再搜网图"依赖这条证据。
   * 用户删掉文件后必须允许重新补图，所以路径存在性要现查，不能只信记录。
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
    let query = String(first?.relatedTopic || first?.purpose || first?.alt || '').trim();
    if (!query) {
      return { ok: false, assets: [], reason: '视觉需求里没有可用于检索的主题词' };
    }
    const topicKey = this.topicKeyOf(null, draft, requests);
    // 规划器回答"该不该搜、搜什么"。拿不到结论时保持历史行为（直接用请求原文搜），
    // 但把原因带回去，免得"规划器没跑"和"规划器说不用搜"在诊断里长得一样。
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
          // 视频原图已覆盖 / 纯公式推导：不搜外部图，理由直接进诊断。
          if (!planner.need) {
            return { ok: false, assets: [], reason: planner.reason || '图片规划判定不需要外部图', planner };
          }
          if (planner.query) query = planner.query;
        }
      } catch (error) {
        this.report(error);
        planner = { need: null, query: '', reason: `图片规划失败，按原查询检索：${error?.message ?? error}` };
      }
    }
    if (!courseKey) {
      return { ok: false, assets: [], reason: '缺少课程资产身份，无法确定图片落盘目录', planner };
    }
    try {
      const result = await this.externalImages.resolve({
        courseKey,
        topicKey,
        // 一条 visualRequest 只插一张图，避免为未被使用的候选多下载/多计费。
        limit: 1,
        // 主题键里带有 topic: / evidence: 前缀，检索时只用可读主题
        query,
        kind: first?.kind ?? undefined,
        signal,
      });
      if (!result || result.ok !== true) {
        return { ok: false, assets: [], reason: result?.reason || '外部图片解析未产出可用资产', planner };
      }
      // 将确切的 request-topic 保留在这次处理副本上。外部图片标题可能是英文，
      // 不一定包含中文检索词；embedder 应按来源请求的主题确定性匹配，而非猜标题相似度。
      const assets = Array.isArray(result.assets) ? result.assets : [];
      return {
        ok: true,
        assets: assets.slice(0, 1).map((asset) => ({ ...asset, relatedTopic: String(first?.relatedTopic || first?.alt || query).trim() || query })),
        planner,
      };
    } catch (error) {
      // 联网是本层的可选能力，失败不能拖垮提交；但必须留痕
      this.report(error);
      return { ok: false, assets: [], reason: `外部图片检索抛错：${error?.message ?? error}`, planner };
    }
  }

  /**
   * 按规划结果逐帧落盘。
   *
   * 刻意逐帧 try/catch：一帧失败不该让整段失去已有图片。
   * 这与 coordinator 里"截断一律 BLOCKED"是不同层面的问题——
   * 截断丢的是知识，图片失败丢的是插图，严重程度不同。
   *
   * **字段名必须是 `frames`**：协调器的 plan() 返回 `{ ok, frames, skipped, reasons }`。
   * 这里曾经读 `planInfo.planned`，读到 undefined 后当空数组处理，
   * 于是每一段都表现为"计划 0 帧"——模块全对、数据流断在一个字段名上。
   * 真机才发现（单测里喂的替身直接返回 planned，把缺陷盖住了）。
   * 现在两种形状都接受，避免再因为一端改字段名而静默失效。
   */
  async materializePlanned(job, planInfo, { courseKey, bundle, signal }) {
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
        // materialize 的返回形状可能是单数或数组，两种都接受但不猜语义
        const produced = Array.isArray(result) ? result : (result?.assets ?? (result?.ok ? [result.asset] : []));
        for (const item of produced) {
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

    // 只保留视频裁切来源：外部图片走 Q3 独立链路，混进来会让来源不可判定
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
 * 缺图说明块。
 *
 * 写进正文而不是只记日志，理由同 visual-embedder 的 pendingVisualNote：
 * 读者必须知道"这里本该有图但没生成"，否则会以为自己看漏了。
 */
function buildPendingBlock(visual) {
  void visual;
  return '';
}

module.exports = { VisualPipelineBridge, VISUAL_OUTCOME, buildPendingBlock };
