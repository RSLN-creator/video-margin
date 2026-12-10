'use strict';

/**
 * 片段管道协调器：一段课堂内容从证据到写入的完整流程。
 *
 * 这个模块是什么：把 EvidenceBuilder → AssetStore → JobStore → AI → Assembler
 * → NoteCommit 串成一次可恢复的事务。它是 application 层的核心。
 *
 * 关键数据流：
 *   ingest(segment)  采集证据，图片落盘，证据包与目标路径入账，任务入队（queued）
 *   drain()          单并发取出到期的 queued 任务，逐个 process
 *   process(job)     恢复证据 → 生成 → 校验 → 持久化草稿 → 组装 → 提交 → committed
 *   resume()         插件启动时整理中断状态；只恢复状态，不隐式发请求
 *
 * 不可违反的约束：
 *   - 全部依赖通过构造参数注入（adapter 模式），本模块不 require obsidian。
 *   - 模型调用成功不等于写入成功，两者分别确认。
 *   - 任何阶段失败都保留任务，状态可恢复，绝不静默删除。
 *   - 一段任务最多提交一次；重复 process 相同 jobId 直接跳过（幂等）。
 *   - 任务状态迁移成功不等于任务成功：只有"证据完整 + 草稿已校验 + 目标笔记未被并发改动
 *     + 提交已确认"四件事同时成立，才算 committed。
 *   - 需要人处理的问题进 BLOCKED 并停在那里；自动调度器绝不重试 BLOCKED，
 *     否则模型持续截断会无限消耗额度。
 *   - 截断不做自动二分：宁可整段保留待人工处理，也不提交半段却报告成功。
 */

const { createHash } = require('node:crypto');
const { courseAssetKey } = require('../domain/asset-key');
const { retrieveRelevantTranscriptEvidence } = require('../domain/transcript-retrieval');
const { buildSemanticTimelineEntries } = require('../domain/semantic-timeline');
const visualDiagnostics = require('./visual-diagnostics');
const { findInFlightCovering, isInFlightJobStatus, uncoveredRanges } = require('../domain/coverage-index');

const {
  JOB_STATUS,
  BLOCK_REASON,
  ERROR_KIND,
  validateEvidenceBundle,
  validateNoteDraft,
  normalizeTranscripts,
} = require('../contracts');

/** 笔记内容摘要：用于确认"生成前的正文"与"提交时的正文"是同一份。 */
const digest = (text) => createHash('sha256').update(String(text ?? '').replace(/\r\n/g, '\n')).digest('hex');
/** 半开区间判断：只保留与某个真实新增时间片相交的证据。 */
function intersectsRanges(startMs, endMs, ranges) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return false;
  return ranges.some((range) => startMs < range.endMs && endMs > range.startMs);
}

/** 同图多次出现时，仅保留落在本次新增时间片中的原始出现时间。 */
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

/** 字幕/ASR 只保留与新增区间相交的整条证据；跨边界 cue 保留原文与原始时间。 */
function timedEvidenceInRanges(items, ranges) {
  return (Array.isArray(items) ? items : []).filter((item) =>
    intersectsRanges(Number(item?.startMs), Number(item?.endMs), ranges));
}

/** 持久化树不允许共享对象引用；为每个字段建立独立的纯数据快照。 */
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

/** 证据缺失：不是"暂时读不到"，而是记录里的引用已经对不上磁盘。 */
class EvidenceUnavailable extends Error {
  constructor(message, blockReason = BLOCK_REASON.EVIDENCE_MISSING) {
    super(message);
    this.name = 'EvidenceUnavailable';
    this.blockReason = blockReason;
  }
}

/**
 * 属于"环境暂时不可用"的错误种类：任务本身没坏，重试可能成功。
 *
 * 与 AUTH/BALANCE（配置错，重试无用）和 BAD_REQUEST（请求错，重试无用）分开：
 * 前两者要用户改配置，后者说明代码有问题，都该停在原状等人工判断；
 * 这一组只需等环境恢复，因此耗尽自动重试后进 BLOCKED 而不是 FAILED。
 */
const RETRYABLE_KINDS = new Set([
  ERROR_KIND.NETWORK,
  ERROR_KIND.TIMEOUT,
  ERROR_KIND.RATE_LIMIT,
  ERROR_KIND.SERVER,
  ERROR_KIND.EMPTY,
]);

/** 收集证据 ID，用于校验模型返回的 evidenceRefs。 */
function evidenceIdsOf(bundle) {
  const ids = new Set();
  for (const cue of bundle?.subtitles ?? []) ids.add(cue.id);
  for (const frame of bundle?.frames ?? []) ids.add(frame.evidenceId);
  for (const t of bundle?.transcripts ?? []) ids.add(t.id);
  return ids;
}

/**
 * 从媒体指纹里取一个可读的课程标识，作为提示词"课程："的兜底。
 *
 * 只用指纹里已有的字段（videoId / pageId / sourceKey），不额外请求接口：
 * 这里的目标是"让模型知道自己在整理哪个视频的哪一集"，
 * 不是拿到人类可读的完整标题（那需要网络，不能放在提交路径上）。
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
  // 指纹里的 videoId 不是必填（只有 capture-bridge 会从 sourceKey 解析）。
  // 这里同时对 sourceKey 做一次解析，避免上游没填时退化成空串。
  const fromKey = /^(?:bilibili:)?(BV[0-9A-Za-z]{10})(?:#(.+))?$/.exec(sourceKey);
  const videoId = media.videoId || fromKey?.[1] || '';
  const pageId = media.pageId || fromKey?.[2] || '';
  if (videoId) return pageId ? `${videoId} P${pageId}` : String(videoId);
  // vault:课程/a.mp4 这种本地视频，用文件名当标识
  const tail = sourceKey.split(/[\\/:]/).filter(Boolean).pop() || '';
  return tail;
}

/**
 * 从笔记全文取出"随堂笔记"里已写入的正文，交给模型当"别重写这些"的参照。
 *
 * 为什么不用整份文件：frontmatter、用户手写的其他小节与本文无关，
 * 占预算还会误导模型去评论它们。只取随堂笔记这一节。
 */
function previousBody(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^#{1,6}\s+随堂笔记\s*$/.test(line.trim()));
  if (start < 0) return '';
  const depth = (/^#+/.exec(lines[start].trim())?.[0].length) || 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s/.exec(lines[i]);
    if (m && m[1].length <= depth) { end = i; break; }
  }
  return lines.slice(start + 1, end).join('\n').trim();
}

class PipelineCoordinator {
  /**
   * @param {object} deps
   * @param {object} deps.jobStore         JobStore 实例（唯一）
   * @param {object} deps.assetStore       AssetStore 实例
   * @param {object} deps.model            { generate(request) → {raw, finishReason, usage} }
   * @param {object} deps.assembler        { normalizeSection, assembleBlock, mergeIntoNote, validateAssembly }
   * @param {object} deps.context          { applyDelta, buildContextView }
   * @param {object} deps.notes            { read(file), commit(file, raw, text) } 笔记提交接口
   * @param {object} deps.evidence         { selectFrames, buildSequence, frameOrderInSequence, splitAtEvidenceBoundary }
   * @param {object} deps.parser           { parseDraft }
   * @param {object} deps.retry            { classifyError, nextAction }
   * @param {object} deps.prompt           { buildSystemPrompt, buildUserMessage, PROMPT_VERSION, preferenceHash }
   * @param {() => (string|{customPrompt?:string})} [deps.getPreferences]
   * @param {() => string} [deps.getOutputLanguage] 独立输出语言配置来源
   *   用户写作偏好来源。**本模块不读 settings**：偏好属于插件配置，
   *   由装配层（adapters/obsidian-pipeline.js）从 settings 取出后注入。
   *   缺省时视为"用户没有设置偏好"，请求里就没有偏好段落——
   *   这与"偏好为空"是同一件事，不会变成"悄悄用了别的默认值"。
   *   返回值允许是字符串或 { customPrompt }：settings 里存的是字符串，
   *   而偏好来源将来可能扩成多个维度（语气、详略……），这里两种形状都收，
   *   避免又出现"字段名对不上导致静默不生效"的接缝错误。
   * @param {(state:object) => void} [deps.onState]  状态快照回调（给 UI）
   * @param {(error:Error) => void} [deps.onStateError] 状态快照失败回调
   * @param {(ms:number) => Promise<void>} [deps.sleep]
   */
  constructor(deps) {
    const required = ['jobStore', 'model', 'assembler', 'context', 'notes', 'evidence', 'parser', 'retry', 'prompt'];
    for (const key of required) {
      if (!deps || !deps[key]) throw new Error(`PipelineCoordinator 缺少依赖：${key}`);
    }
    /**
     * 引用白名单过滤器是**必需依赖**，与上面九个同级。
     *
     * 为什么不能可选（S6-C 修复）：上一版缺它时 sanitizeDraftEmbeds 直接返回原草稿，
     * 于是"没注入过滤器"等价于"嵌入完全不校验"，而且是静默的——
     * 生产装配碰巧总会传入，这个放行分支就永远不会暴露，直到某次重构漏传。
     * 安全闸门不允许有"依赖缺失时默认放行"的降级路径。
     *
     * 校验放在构造函数而不是首次提交：装配错误要在插件加载时立刻炸出来，
     * 而不是等到用户点了跟随、模型答完、才在提交路径上悄悄放行一次。
     */
    if (!deps.embedSanitizer || typeof deps.embedSanitizer.sanitizeEmbeds !== 'function') {
      throw new Error('PipelineCoordinator 缺少依赖：embedSanitizer（引用白名单过滤，不可省略）');
    }
    if (typeof deps.embedSanitizer.stripEmbeds !== 'function') {
      // stripEmbeds 是过滤异常时的兜底剥离能力。缺它时"过滤器抛错"就只剩
      // "原样放行"或"丢弃正文"两个坏结局，所以同样按缺依赖处理。
      throw new Error('PipelineCoordinator 缺少依赖：embedSanitizer.stripEmbeds（过滤异常时的兜底剥离）');
    }
    Object.assign(this, deps);
    // Serialize ingest decisions through enqueue so simultaneous seek/replay events
    // cannot both miss an in-flight job before either one reaches the job store.
    this.ingestTail = Promise.resolve();
    this.sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.onState = deps.onState || (() => {});
    this.onStateError = typeof deps.onStateError === 'function' ? deps.onStateError : null;
    /** 单任务处理中（drain 循环的互斥标志）。 */
    this.running = false;
    /** 正在请求模型的段数，供 UI 显示"生成中"。 */
    this.generating = 0;
    /** dispose 之后不再取新任务；与"用户取消某个任务"是两件事。 */
    this.stopped = false;
    /** 当前排空循环的 promise，保证单并发。 */
    this.draining = null;
    /** 生命周期信号：dispose 时终止在途请求，任务保留在队列。 */
    this.abort = new AbortController();
    /** 当前正在处理的任务，用于把用户取消精确投递给它。 */
    this.active = null;
    /** 用户明确取消的 jobId；与卸载中断分开处理。 */
    this.cancelRequested = new Set();
    this.stateErrors = [];
    /**
     * 被移除的非法图片引用。这是"模型试图越界"的证据，供诊断与 UI 提示。
     * 上限 50 条：它是排查线索，不是审计日志，不占无界内存。
     */
    this.embedViolations = [];
  }

  /**
   * 读取用户写作偏好文本（规范化后的字符串）。
   *
   * 三条设计约束：
   *   1. **不吞异常**：偏好读不到就如实记进 stateErrors 并返回空串。
   *      静默当成"没有偏好"会让用户改完设置发现毫无变化，又查不到原因——
   *      那正是 F-02 在界面上表现出的形态。
   *   2. **每次生成时现读**：用户改完偏好保存、重新跟随，这一段就该生效；
   *      构造时缓存一份会让"重启插件才生效"变成一个没人预期的行为。
   *   3. 本模块不碰 settings，来源由装配层注入。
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
    // 两种形状都收：settings.prompt 是字符串，未来可能扩展成对象
    const text = raw && typeof raw === 'object' ? raw.customPrompt : raw;
    return this.prompt.normalizePreference
      ? this.prompt.normalizePreference(text)
      : String(text ?? '').replace(/\r\n/g, '\n').trim();
  }

  /**
   * 当前输出语言独立于写作偏好；读取异常时记录并安全回退到默认语言。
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
   * 当前生效写作规则的只读快照，供设置页预览。
   *
   * 存在的理由：用户改完偏好、保存、重新跟随，如果输出风格没变，
   * 他没有任何手段判断"是我的偏好没生效，还是模型没照做"。
   * 这里返回**真正会被注入的段落**（与请求里那份同一实现），
   * 让"生效与否"从猜测变成可核对。
   *
   * 同时给出哈希：与 Job 记录里的 preferenceHash 对得上，
   * 就能确认"这条笔记确实是用这版偏好生成的"。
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
      /** 实际注入到用户消息里的那一段（空偏好时为空串）。 */
      section,
      /** system 提示词长度：恒定才能说明缓存键不随偏好变化。 */
      systemChars: this.prompt.buildSystemPrompt().length,
    };
  }

  /* ------------------------------------------------------------------ */
  /* 采集                                                                */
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
   * 采集一段内容：图片先落盘，证据包与目标笔记路径入账，任务再入队。
   *
   * 落盘失败时任务不进队列并抛出，调用方据此提示用户；
   * 不允许插入指向不存在文件的图片链接，也不允许提交到未知路径。
   *
   * 目标路径的两种合法形态（与 contracts.TARGET_REQUIRED_STATUSES 一致）：
   *   - 已知目标 → captured → persisted → queued，立即可处理；
   *   - 未绑定目标 → 只到 persisted，停在"已采集待绑定"，由 bindTarget() 补路径后入队。
   *     不会为缺失路径猜默认目录，也不会把证据写进其他课程的笔记。
   *
   * @param {object} input
   * @param {string} input.jobId
   * @param {string} input.courseId
   * @param {string} input.sessionId
   * @param {string} input.segmentId
   * @param {object} input.media 媒体指纹
   * @param {string|null} [input.targetPath] 目标笔记路径；缺省时任务停在 persisted 等待绑定
   * @param {{startMs:number,endMs:number}} input.range
   * @param {Array} input.samples 窗口内采样（含 dataUrl 与 feature）
   * @param {Array} input.subtitles 字幕区间
   * @param {{pcmBase64:string,sampleRate:number,startMs:number,endMs:number,seconds:number}|null} [input.audio]
   *   播放器采集到的音频。给了就**立即落盘**——音频是最贵的证据（拿不回来），
   *   必须比"转写成功"更早持久化；转写失败也能重来。
   * @param {number} [input.nowMs]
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
        const parts = partialOverlap
          ? (() => {
            if (typeof this.audio.slicePcmBase64 !== 'function') {
              throw new Error('当前音频适配器不支持按新增时间片切片；拒绝重复处理已覆盖语音');
            }
            return this.audio.slicePcmBase64(
              input.audio.pcmBase64,
              input.audio.sampleRate,
              audioStartMs,
              audioEvidenceRanges,
            );
          })()
          : [{
            pcmBase64: input.audio.pcmBase64,
            sampleRate: input.audio.sampleRate,
            startMs: audioStartMs,
            endMs: audioEndMs,
          }];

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
   * 处理一个任务。
   *
   * 状态推进：queued → generating → generated → committing → committed
   * 已有合法草稿的 generated 任务直接从 generated → committing，不重新请求模型。
   *
   * @param {string} jobId
   * @param {object} [options]
   * @param {object} [options.bundle] 同一次流程手里已有的证据包；缺省时从任务记录重建
   * @param {string} [options.title]
   * @param {object} [options.courseContext]
   * @param {AbortSignal} [options.signal] 单任务取消信号（与生命周期信号合并）
   * @returns {Promise<{ok:boolean, status:string, reason?:string}>}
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
   * 语音转写阶段：把已落盘的音频变成带区间的文本证据。
   *
   * 为什么独立成一步而不是在 ingest 里做：
   *   ingest 是“采集”，必须快且必然成功（否则丢课堂内容）；转写是“增强”，
   *   会网络失败、会超时、会没配密钥。两者失败后果完全不同。
   *
   * 返回三种结果，调用方必须区分：
   *   { ok: true, transcript }   成功，带上覆盖区间
   *   { ok: false, reason, skipped: true }  不该转（音频已有字幕 / 无音频 / 关闭）
   *   { ok: false, reason }       该转但失败了——要在界面与提示词里如实说明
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
    // 章节清单必须来自**磁盘上的正文**，不是内存里的索引。
    // 索引是缓存，重载/换设备后可能为空；正文才是权威数据。
    const sections = this.assembler.existingSections(rawSnapshot);
    // courseContext 由调用方按需传入；真实跟随链路不维护这个索引实例，
    // 因此缺省时从正文重建一份。重建是确定性的（标题 + 加粗术语），不调模型。
    //
    // 这里曾经直接依赖调用方传入：生产链路从不传，于是 contextView 恒为空串，
    // "把已写入正文交给模型"这条改进在真机上从未生效——docs/p2-course-regression.md
    // 观察到的"第二段仍新建近似标题"，根因就在这里。
    // 结构化课程索引是紧凑的章节/概念目录；不要把整篇 Markdown 正文再次注入模型。
    const contextView = this.context.buildContextView(view, { sections });
    let historicalEvidence = '';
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
    const message = this.prompt.buildUserMessage({
      sequence: this.evidence.buildSequence(effectiveBundle),
      contextView,
      historicalEvidence,
      // rawSnapshot 仅作为提交 CAS 基线与 Markdown 组装输入；不再把整篇笔记默认注入模型。
      title: courseTitle,
      rangeText: `${Math.round(effectiveBundle.range.startMs / 1000)}s – ${Math.round(effectiveBundle.range.endMs / 1000)}s`,
      incrementalRanges: effectiveBundle.incrementalRanges ?? null,
      // 该转写却没转成功时必须进提示词：否则模型不知道自己只有截图，
      // 会把画面里看到的半个公式编成本段结论。
      speechGap: transcriptNote,
      customPrompt: preference,
      outputLanguage,
    });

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
   * 引用白名单过滤：模型正文里任何无法证明合法的嵌入都会被移除。
   *
   * 三条边界：
   *   - 只放行**资产目录下、真实存在、可渲染位图**，其余一律移除；
   *   - 移除必须留痕（进 embedViolations 供诊断），不能悄悄吞掉；
   *   - 过滤本身出错时**保留正文、剥离嵌入**，而不是让整段提交失败，
   *     也不是原样放行（见下方 catch 分支的取舍）。
   *
   * 为什么不再按 `![` 决定是否过滤（这是一次真实修复）：
   *   上一版在这里写了 `if (!markdown.includes('![')) return draft`，
   *   而过滤器同时负责清理 HTML `<img>`/`<iframe>`/`<object>` 与内联 SVG。
   *   于是一份**只含 HTML 图片、不含 Markdown 图片语法**的草稿会整段跳过过滤，
   *   过滤器里的 HTML 规则永远不执行——写了闸门却不装上。
   *   现在改为按"是否存在任何嵌入语法"判定（`hasEmbedSyntax`），
   *   判据由过滤器自己的 EMBED_PATTERNS 推导，两处不会漂移。
   *
   * @param {object} draft
   * @returns {Promise<object>}
   */
  async sanitizeDraftEmbeds(draft) {
    const sanitizer = this.embedSanitizer;
    // 走到这里说明依赖在构造时校验过、但运行时被换掉了。
    // 抛错而不是返回 draft：放行未校验的嵌入比中止这一段更危险，
    // 而调用方的 catch 会把本条任务判成可重试失败，正文不会写坏。
    if (!sanitizer || typeof sanitizer.sanitizeEmbeds !== 'function' || typeof sanitizer.stripEmbeds !== 'function') {
      throw new Error('引用白名单过滤器不可用（embedSanitizer/stripEmbeds 缺失），拒绝提交未校验的嵌入');
    }
    const markdown = String(draft?.markdown ?? '');
    // 过滤器若提供了统一判据就用它的，避免本文件另写一份正则而漂移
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
      // 过滤器自身出错：正文保留，嵌入剥离。理由见函数头注释：
      // 原样放行等于把未经校验的越界引用写进用户笔记，整段丢弃则让知识不可逆消失，
      // 两者都不能选，所以退到"宁可少一张图，也必须留下正文"这一档，并明确留痕。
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
   * 视觉素材增强：把草稿里的 visualRequests 换成真实图片引用。
   *
   * 未装配 `visualBridge` 时**原样返回**，行为与未引入本能力时完全一致——
   * 这是"新能力默认不改变既有链路"的保证，也让关闭视觉能力成为可行选项。
   *
   * 这里只做"转发 + 兜底"，不做任何几何、格式或落盘判断：
   * 那些在 visual-asset-coordinator（顺序与失败语义）与 visual-embedder（插入规则）里。
   *
   * @param {object} job
   * @param {object} draft
   * @param {object} [options]
   * @returns {Promise<object>} 恒为草稿对象；失败时是原草稿或带缺图说明的草稿
   */
  async enrichVisuals(job, draft, { bundle = null, signal = null } = {}) {
    if (!this.visualBridge) return draft;
    try {
      const result = await this.visualBridge.enrich(job, draft, {
        bundle,
        // 用任务上已定好的资产身份，不用原始 courseId：
        // 原始值是 `bilibili:BV1xx#p3`，直接当目录名会产生多层目录
        // 或与整帧截图落进不同目录（第一轮审查 P1 之问题 C）。
        courseKey: job.courseAssetKey || courseAssetKey(job.courseId),
        signal,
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
      // bridge 自己的契约是永不抛错，这里是第二道防线：
      // 万一它还是抛了，也不能让整段知识因为插图失败而丢掉。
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
   * 提交阶段：校验并发编辑 → 组装 → 校验 → 写入 → 标记完成。
   *
   * rawSnapshot 为同一次流程里的正文快照；从 RESTORE 路径进入时为 null，
   * 此时用持久化的 noteBaseDigest 判断正文是否被改过。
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

    // 视觉素材增强（Q4 接线）：在章节判定**之前**把图片插进正文。
    //
    // 为什么放在 normalizeSection 之前：图片是正文的一部分，不是外挂附件。
    // 若放到组装之后再往成品里塞，就必须绕开 assembleBlock 的段落处理，
    // 等于在"只追加"通道旁边开第二个写入口——那正是规范 §5.3 禁止的。
    //
    // 为什么它不改变失败语义：enrich 的契约是**永不抛错**，图片拿不到就原样返回正文
    // 并在末尾标"待补充图示"。视觉失败绝不能导致知识写不进去
    // （规范 §1.3：课堂证据完整 > 图片真实完整）。
    const enriched = await this.enrichVisuals(job, draft, { bundle: job.evidence?.bundle ?? null, signal });

    // 引用白名单过滤：真实越权的兜底闸门。
    //
    // 为什么必须有，而且必须在提交路径上：
    //   提示词已经写明"AI 不输出文件路径"，但模型仍可照写。
    //   实测 `![[../../Secret/凭据笔记]]` 与 `![[.../不存在.png]]` 都能穿过
    //   validateAssembly 进入成品（那个校验只看历史行有没有被改，
    //   不看新增内容里有没有越界引用）。
    //   后果：模型可诱导用户把库内任意文件嵌进笔记，也可制造坏链接。
    //   规范 §5.3 要求"图片资产实际存在""资源引用合法"，这一层就是它的执行点。
    const sanitized = await this.sanitizeDraftEmbeds(enriched, { bundle: job.evidence?.bundle ?? null });
    await this.recordPostSanitizationVisualDiagnostics(jobId, sanitized.markdown);

    const sections = this.assembler.existingSections(raw);
    const normalized = this.assembler.normalizeSection(sanitized, {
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

    await this.transitionOrThrow(jobId, JOB_STATUS.COMMITTED, {
      expectedNoteDigest: null,
      nextAttemptAtMs: null,
      updatedAtMs: Date.now(),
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
   * 选出下一个可执行任务。
   *
   * 除 QUEUED 外还要把 GENERATED 纳入：它有已校验的草稿，直接提交即可，
   * 若只认 QUEUED，重启后带草稿的任务将永远无人推进（既不再请求模型，也不提交）。
   * BLOCKED / CANCELLED / FAILED / COMMITTED 一律不取。
   *
   * 缺 targetPath 的不取：取出只会推成 BLOCKED(target-missing)，而 requeue 回
   * queued 又要求路径，用户就再也救不回来。让它留在队列里等 bindTarget() 补路径。
   */
  async nextQueued(nowMs = Date.now()) {
    const jobs = await this.jobStore.all();
    const ready = jobs.filter((job) => {
      // COMMITTING 也要取：它可能已经写成功只是没确认，直接认账比重新生成安全得多。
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
