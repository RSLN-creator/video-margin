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
    budget = null, maxAttemptsPerTopic = 3,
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
    return Boolean(this.visualCoordinator
      && typeof this.visualCoordinator.plan === 'function'
      && typeof this.visualCoordinator.materialize === 'function');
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
    try {
      planInfo = await this.visualCoordinator.plan(job, bundle, { signal });
      assets = await this.materializePlanned(job, planInfo, { courseKey, bundle, signal });
    } catch (error) {
      // 视觉整段失败：正文照原样提交，但必须留痕并标缺图
      this.report(error);
      return this.recordFailureOrFallback(draft, topicKey, {
        requests: requests.length,
        reason: `视觉处理失败：${error?.message ?? error}`,
        planned: planInfo?.planned?.length ?? 0,
      });
    }

    if (!assets.length) {
      return this.recordFailureOrFallback(draft, topicKey, {
        requests: requests.length,
        reason: '没有产出任何可用的图片资产',
        planned: planInfo?.planned?.length ?? 0,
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

    return this.record(embedded.draft, {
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
   * 按规划结果逐帧落盘。
   *
   * 刻意逐帧 try/catch：一帧失败不该让整段失去已有图片。
   * 这与 coordinator 里"截断一律 BLOCKED"是不同层面的问题——
   * 截断丢的是知识，图片失败丢的是插图，严重程度不同。
   */
  async materializePlanned(job, planInfo, { courseKey, bundle, signal }) {
    const planned = Array.isArray(planInfo?.planned) ? planInfo.planned : [];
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
