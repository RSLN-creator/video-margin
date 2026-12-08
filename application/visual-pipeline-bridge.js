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
 *   - **视觉失败不拖垮笔记**。图没生成出来时，正文照原样提交并在末尾标"待补充图示"，
 *     绝不因为图片问题让整段知识写不进去。这是规范 §1.3 优先级第 2 条：
 *     "课堂证据完整"高于"图片真实完整"。
 *   - **不在提交路径里调模型**。裁剪器、规划器都是确定性组件；
 *     视觉模型的接入留给后续（规范 §9 Q2 明确"不要第一版就引入昂贵模型链"）。
 *   - 不 require obsidian；不读 DOM；不联网。
 */

const { VISUAL_SOURCE } = require('../contracts');
const { VisualAttemptBudget, ATTEMPT_OUTCOME, buildTextFallbackNote } = require('../domain/visual-attempt-budget');

/** 视觉处理的结果分类，给 UI 与日志用。 */
const VISUAL_OUTCOME = Object.freeze({
  SKIPPED_NO_REQUEST: 'skipped-no-request',
  SKIPPED_DISABLED: 'skipped-disabled',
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
  async enrich(job, draft, { bundle = null, courseKey = null, signal = null } = {}) {
    const requests = Array.isArray(draft?.visualRequests) ? draft.visualRequests : [];
    if (!requests.length) {
      return this.record(draft, { outcome: VISUAL_OUTCOME.SKIPPED_NO_REQUEST, requests: 0 });
    }
    if (!this.enabled) {
      // 有需求但没有协调器：不能假装图会有，要在正文里标出来
      return this.recordWithPendingNote(draft, {
        outcome: VISUAL_OUTCOME.SKIPPED_DISABLED,
        requests: requests.length,
        reason: '未接入视觉处理能力',
      });
    }
    if (signal?.aborted) {
      return this.record(draft, { outcome: VISUAL_OUTCOME.SKIPPED_DISABLED, requests: requests.length, reason: '已取消' });
    }

    // 配额闸门必须在**发请求之前**：已经放弃的知识点不该再花一次搜索/下载，
    // 而应直接把正文转成文字讲解。这是"上限"真正生效的位置。
    const topicKey = this.topicKeyOf(job, draft, requests);
    const gate = this.budget.canAttempt(topicKey);
    if (!gate.allowed) {
      if (gate.reason === 'already-succeeded') {
        // 这个知识点已经有图了，本段不需要再取第二张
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
    // 视频裁切是可选的：只开了联网搜图时 coordinafor 为 null。
    // 这里必须显式判空——上一版直接调 `this.visualCoordinator.plan`，
    // 于是"只开联网搜图"的配置会在第一行就抛 TypeError，
    // 被 catch 成"视觉处理失败"，用户看到的是一张图也拿不到。
    const videoReady = Boolean(this.visualCoordinator
      && typeof this.visualCoordinator.plan === 'function'
      && typeof this.visualCoordinator.materialize === 'function');
    if (videoReady) {
      try {
        // 先提版面，再规划：顺序不能反。
        // 规划器需要每帧的 textBlocks/figureBlocks/exclusions 才能产出候选；
        // 直接调 plan() 会让它认为"所有帧都缺版面线索"并全部跳过，
        // 表面上是"这段没有值得裁的内容"，实际是一帧都没分析过。
        const { layouts, evidence, notes } = await this.extractLayouts(bundle, { signal });
        planInfo = await this.visualCoordinator.plan(job, bundle, { signal, layouts, evidence });
        planInfo.layoutNotes = notes;
        assets = await this.materializePlanned(job, planInfo, { courseKey, bundle, signal });
      } catch (error) {
        // 视觉整段失败：正文照原样提交，但必须留痕并标缺图
        this.report(error);
        this.lastError = error?.message ?? String(error);
        planInfo = null;
      }
    }

    // 视频裁切没拿到图时补一张外部图。
    //
    // 为什么在这里补、而不是另开一条写作路径：
    //   两种图产物形态相同（都是已落盘的 visualAsset），差别只在 provenance
    //   与 license。让它们都经 embedVisuals 进正文，只需维护一套插入规则。
    // 先视频、后外部是刻意的优先序：现场截图是**本课证据**，
    // 外部图是**补充材料**，能用前者就不该用后者。
    if (!assets.length && this.externalImages && !signal?.aborted) {
      external = await this.resolveExternal(draft, requests, { courseKey, signal });
      if (external.ok && external.assets.length) assets = external.assets;
    }

    if (!assets.length) {
      // 视频路线失败、外部也没补上时，把两边的真实原因都带上：
      // 只说"没有产出任何可用的图片资产"，排查时分不清是版面提不出来、
      // 还是裁不出来、还是外部搜不到。
      const parts = [];
      if (videoReady) {
        parts.push(planInfo
          ? `视频裁切未产出图片（计划 ${planInfo.planned?.length ?? 0} 帧，跳过原因：${(planInfo.layoutNotes || []).slice(0, 2).join('；') || '无' }）`
          : `视频裁切阶段失败（视觉处理失败）：${this.lastError || '未知原因'}`);
      }
      if (external) parts.push(`外部补充：${external.reason || '未产出'}`);
      if (!this.externalImages) parts.push('未接入外部图片补充');
      return this.recordFailureOrFallback(draft, topicKey, {
        requests: requests.length,
        reason: parts.length ? parts.join('；') : '没有产出任何可用的图片资产',
        planned: (planInfo?.frames?.length ?? planInfo?.planned?.length ?? 0),
      });
    }

    let embedded;
    try {
      embedded = await this.embedder.embedVisuals(draft, assets, {
        exists: this.assetStore && typeof this.assetStore.has === 'function'
          ? (path) => this.assetStore.has(path)
          : null,
      });
    } catch (error) {
      this.report(error);
      return this.recordFailureOrFallback(draft, topicKey, {
        requests: requests.length,
        reason: `图片插入失败：${error?.message ?? error}`,
      });
    }

    const insertedCount = embedded.inserted.length;
    const skippedCount = (embedded.skipped || []).length;
    let outcome = VISUAL_OUTCOME.SUCCEEDED;
    // 只有真的插进了图才算成功。一张都没插进去却报 SUCCEEDED，
    // 就是在"把未完成伪装成成功"（规范 §6.2 第 9 条）。
    if (insertedCount > 0) {
      this.budget.record(topicKey, { outcome: ATTEMPT_OUTCOME.SUCCEEDED });
    }
    if (!insertedCount) return this.recordFailureOrFallback(draft, topicKey, {
      requests: requests.length,
      reason: '候选图均未能插入正文',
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
    }));
    return this.record({ ...embedded.draft, visualAssets }, {
      outcome,
      requests: requests.length,
      inserted: insertedCount,
      skipped: skippedCount,
      pendingNote: Boolean(embedded.pendingNote),
      assetIds: embedded.inserted.map((i) => i.assetId).filter(Boolean),
    });
  }

  /**
   * 失败时的统一出口：记账一次真实尝试，然后判断该继续标"待补充"还是转文字讲解。
   *
   * 两种处理的分界就是配额：还有次数就保留"待补充图示"（下次可能拿到），
   * 用完了就必须转文字——否则读者会一直看到"待补充"却永远补不上。
   */
  recordFailureOrFallback(draft, topicKey, { requests, reason, planned = 0 }) {
    const after = this.budget.record(topicKey, { outcome: ATTEMPT_OUTCOME.TRIED, reason });
    if (after.exhausted) {
      return this.recordWithTextFallback(draft, {
        outcome: VISUAL_OUTCOME.SKIPPED_EXHAUSTED,
        requests,
        topic: this.topicLabelOf(draft, draft?.visualRequests || []),
        attempts: after.attempts,
        reason,
        planned,
      });
    }
    return this.recordWithPendingNote(draft, {
      outcome: VISUAL_OUTCOME.FAILED,
      requests,
      reason,
      planned,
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
  async recordWithTextFallback(draft, { outcome, requests, topic, attempts, reason, planned = 0 }) {
    let markdown = String(draft?.markdown ?? '');
    try {
      const note = buildTextFallbackNote({ topic, reason, attempts });
      if (note) markdown = markdown.replace(/\s+$/, '') + `\n\n${note}`;
    } catch (error) {
      this.report(error);
    }
    return this.record({ ...draft, markdown }, {
      outcome, requests, topic, attempts, reason, planned,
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
      // 完整性判定只用到帧尺寸这一项内容证据；
      // 文本行覆盖率等更强证据留给后续版本，这里不伪造。
      evidence[evidenceId] = {
        frameWidth: analyzed.layout.frameWidth ?? null,
        frameHeight: analyzed.layout.frameHeight ?? null,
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
  async resolveExternal(draft, requests, { courseKey, signal } = {}) {
    const first = (requests || []).find((request) => request && typeof request === 'object');
    const query = String(first?.relatedTopic || first?.purpose || first?.alt || '').trim();
    if (!query) {
      return { ok: false, assets: [], reason: '视觉需求里没有可用于检索的主题词' };
    }
    if (!courseKey) {
      return { ok: false, assets: [], reason: '缺少课程资产身份，无法确定图片落盘目录' };
    }
    const topicKey = this.topicKeyOf(null, draft, requests);
    try {
      const result = await this.externalImages.resolve({
        courseKey,
        topicKey,
        // 主题键里带有 `topic:` / `evidence:` 前缀，检索时去掉，只用可读主题
        query,
        kind: first?.kind ?? undefined,
        signal,
      });
      if (!result || result.ok !== true) {
        return { ok: false, assets: [], reason: result?.reason || '外部图片解析未产出可用资产' };
      }
      return { ok: true, assets: Array.isArray(result.assets) ? result.assets : [] };
    } catch (error) {
      // 联网是本层的可选能力，失败不能拖垮提交；但必须留痕
      this.report(error);
      return { ok: false, assets: [], reason: `外部图片检索抛错：${error?.message ?? error}` };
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
    if (!planned.length) return [];
    const key = courseKey || job?.courseId || 'unknown-course';
    const assets = [];

    for (const frame of planned) {
      if (signal?.aborted) break;
      try {
        const result = await this.visualCoordinator.materialize({
          courseKey: key,
          framePath: frame.framePath,
          frameEvidenceId: frame.frameEvidenceId,
          atMs: frame.atMs,
          candidates: frame.candidates,
          signal,
        });
        // materialize 的返回形状可能是单数或数组，两种都接受但不猜语义
        const produced = Array.isArray(result) ? result : (result?.assets ?? (result?.ok ? [result.asset] : []));
        for (const item of produced) {
          if (item && item.path) assets.push(item);
        }
        if (result && result.ok === false) {
          this.report(new Error(`帧 ${frame.frameEvidenceId} 裁切失败：${result.reason ?? '未知原因'}`));
        }
      } catch (error) {
        this.report(error);
      }
    }

    // 只保留视频裁切来源：外部图片走 Q3 独立链路，混进来会让来源不可判定
    return assets.filter((a) => a && a.source === VISUAL_SOURCE.VIDEO_CROP);
  }

  record(draft, visual) {
    this.last = { ...visual, atMs: Date.now() };
    this.onState({ visual: this.last });
    return { draft, visual: this.last };
  }

  /** 有需求但拿不到图：正文末尾标"待补充图示"，而不是留一个空想。 */
  async recordWithPendingNote(draft, visual) {
    let markdown = String(draft?.markdown ?? '');
    try {
      const note = buildPendingBlock(visual);
      if (note) markdown = markdown.replace(/\s+$/, '') + `\n\n${note}`;
    } catch (error) {
      this.report(error);
    }
    return this.record({ ...draft, markdown }, visual);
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
  const reason = visual?.reason || '图片未生成';
  return `> **待补充图示**\n> ${reason}。本段正文仍按证据完整保留。`;
}

module.exports = { VisualPipelineBridge, VISUAL_OUTCOME, buildPendingBlock };
