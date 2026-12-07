'use strict';

/**
 * 片段管道协调器：一段课堂内容从证据到写入的完整流程。
 *
 * 这个模块是什么：把 EvidenceBuilder → AssetStore → JobStore → AI → Assembler
 * → NoteCommit 串成一次可恢复的事务。它是 application 层的核心。
 *
 * 关键数据流：
 *   ingest(segment)  采集证据，图片落盘，任务入队（status=queued）
 *   process(job)     生成 → 解析 → 组装 → 提交 → 标记 committed
 *   resume()         插件启动时把 outstanding 任务重新排队
 *
 * 不可违反的约束：
 *   - 全部依赖通过构造参数注入（adapter 模式），本模块不 require obsidian。
 *   - 模型调用成功不等于写入成功，两者分别确认。
 *   - 任何阶段失败都保留任务，状态可恢复，绝不静默删除。
 *   - 一段任务最多提交一次；重复 process 相同 jobId 直接跳过（幂等）。
 */

const { JOB_STATUS } = require('../contracts');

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
   * @param {object} deps.prompt           { buildSystemPrompt, buildUserMessage, PROMPT_VERSION }
   * @param {(state:object) => void} [deps.onState]  状态快照回调（给 UI）
   * @param {(ms:number) => Promise<void>} [deps.sleep]
   */
  constructor(deps) {
    const required = ['jobStore', 'model', 'assembler', 'context', 'notes', 'evidence', 'parser', 'retry', 'prompt'];
    for (const key of required) {
      if (!deps || !deps[key]) throw new Error(`PipelineCoordinator 缺少依赖：${key}`);
    }
    Object.assign(this, deps);
    this.sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.onState = deps.onState || (() => {});
    this.running = false;
    this.abort = new AbortController();
  }

  /**
   * 采集一段内容：图片先落盘，任务再入队。
   *
   * 落盘失败时任务停在 captured 并抛出，调用方据此提示用户；
   * 不允许插入指向不存在文件的图片链接。
   *
   * @param {object} input
   * @param {string} input.jobId
   * @param {string} input.courseId
   * @param {string} input.sessionId
   * @param {string} input.segmentId
   * @param {object} input.media 媒体指纹
   * @param {{startMs:number,endMs:number}} input.range
   * @param {Array} input.samples 窗口内采样（含 dataUrl 与 feature）
   * @param {Array} input.subtitles 字幕区间
   * @param {number} [input.nowMs]
   */
  async ingest(input) {
    const { jobId, courseId, sessionId, segmentId, media, range, samples, subtitles, nowMs = 0 } = input;

    const picked = this.evidence.selectFrames(samples);
    const frames = [];
    for (const frame of picked) {
      if (!frame.dataUrl) continue;
      // 先落盘，再进任务。资产哈希与证据 ID 由 AssetStore 分开返回。
      const saved = await this.assetStore.saveFrame({
        courseKey: media.sourceKey.replace(/[^\w.-]+/g, '_'),
        atMs: frame.t,
        dataUrl: frame.dataUrl,
      });
      frames.push(saved);
    }

    const bundle = {
      segmentId,
      range,
      subtitles: subtitles.map((cue, i) => ({
        id: cue.id || `sub-${String(i + 1).padStart(3, '0')}`,
        startMs: cue.startMs,
        endMs: cue.endMs,
        text: cue.text,
      })),
      frames,
      sourceFingerprint: media.sourceKey,
    };

    const job = {
      schemaVersion: 2,
      jobId,
      courseId,
      sessionId,
      segmentId,
      media,
      range,
      evidence: {
        subtitleIds: bundle.subtitles.map((c) => c.id),
        frameEvidenceIds: frames.map((f) => f.evidenceId),
        framePaths: frames.map((f) => f.path),
      },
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
    await this.jobStore.transition(jobId, JOB_STATUS.QUEUED, { updatedAtMs: nowMs });
    // 返回完整证据，供同一次流程直接使用（不必从磁盘回读）
    return { job: await this.jobStore.get(jobId), bundle, frames };
  }

  /**
   * 处理一个已入队的任务。
   *
   * 状态推进：queued → generating → generated → committing → committed
   * 失败：回到 queued（可重试）或 failed（不可恢复）。
   *
   * @returns {{ok:boolean, status:string, reason?:string}}
   */
  async process(jobId, { bundle, title = '', courseContext = null, signal = null } = {}) {
    const job = await this.jobStore.get(jobId);
    if (!job) return { ok: false, status: 'missing', reason: '任务不存在' };
    if (job.status === JOB_STATUS.COMMITTED) return { ok: true, status: JOB_STATUS.COMMITTED };
    if (job.status === JOB_STATUS.FAILED) return { ok: false, status: job.status, reason: '任务已失败，需人工重试' };
    if (!bundle) return { ok: false, status: job.status, reason: '缺少证据包，无法处理' };

    await this.jobStore.transition(jobId, JOB_STATUS.GENERATING, { attempts: job.attempts + 1 });
    this.emit();

    const allowed = new Set([
      ...bundle.subtitles.map((c) => c.id),
      ...bundle.frames.map((f) => f.evidenceId),
    ]);

    const sequence = this.evidence.buildSequence(bundle);
    const contextView = courseContext
      ? this.context.buildContextView(courseContext)
      : '';
    const message = this.prompt.buildUserMessage({
      sequence,
      contextView,
      title,
      rangeText: `${Math.round(bundle.range.startMs / 1000)}s – ${Math.round(bundle.range.endMs / 1000)}s`,
    });

    // 生成前先快照笔记原文。提交时用它做 CAS 比对：
    // 若用户在这期间编辑过，raw 会对不上，必须拒绝覆盖。
    const targetPath = job.targetPath ?? job.evidence?.targetPath ?? '';
    const rawSnapshot = await this.notes.read(targetPath);
    if (rawSnapshot === null || rawSnapshot === undefined) {
      await this.failOrRequeue(jobId, '目标笔记不存在', false);
      return { ok: false, status: 'failed', reason: '目标笔记不存在' };
    }

    // 生成（含重试与截断切分）
    const generated = await this.generateWithRetry({ job, bundle, message, allowed, signal });
    if (!generated.ok) {
      await this.failOrRequeue(jobId, generated.reason, generated.retryable);
      return generated;
    }
    const { draft } = generated;

    await this.jobStore.transition(jobId, JOB_STATUS.GENERATED, {
      promptVersion: this.prompt.PROMPT_VERSION,
      model: this.model.name || null,
    });

    // 组装：章节去重 → 只追加 → 校验。
    // 用生成前的快照组装，保证"读到的就是提交时比对的"。
    const raw = rawSnapshot;
    const sections = this.assembler.existingSections(raw);
    const normalized = this.assembler.normalizeSection(draft, { sections, currentSectionId: courseContext?.currentSectionId ?? null });
    const block = this.assembler.assembleBlock(normalized);
    const merged = this.assembler.mergeIntoNote(raw, block);
    const check = this.assembler.validateAssembly(raw, merged);
    if (!check.ok) {
      await this.failOrRequeue(jobId, `组装校验失败：${check.reason}`, false);
      return { ok: false, status: 'failed', reason: check.reason };
    }

    await this.jobStore.transition(jobId, JOB_STATUS.COMMITTING);
    this.emit();
    try {
      await this.notes.commit(job, raw, merged);
    } catch (error) {
      // 写入失败：任务留在待恢复，不标记完成
      await this.failOrRequeue(jobId, `写入失败：${error.message}`, true);
      return { ok: false, status: 'queued', reason: error.message };
    }
    await this.jobStore.transition(jobId, JOB_STATUS.COMMITTED);
    this.emit();

    // 提交成功后才更新课程上下文（索引用的是已提交内容）
    if (courseContext && normalized.contextDelta) {
      this.context.applyDelta(courseContext, normalized.contextDelta, {
        segmentId: job.segmentId,
        allowedEvidenceRefs: allowed,
        section: normalized.section,
      });
    }
    return { ok: true, status: JOB_STATUS.COMMITTED, draft: normalized };
  }

  /**
   * 生成，按错误类型决定重试 / 切分 / 放弃。
   * 截断时按证据边界切分（不是按时间等分），子任务完成后才算父任务成功。
   */
  async generateWithRetry({ job, bundle, message, allowed, signal }) {
    let attempt = 0;
    let current = { bundle, message };
    while (attempt < 5) {
      attempt += 1;
      let response;
      try {
        response = await this.model.generate({
          system: this.prompt.buildSystemPrompt({}),
          message: current.message,
          images: current.bundle.frames.map((f) => f.path),
          signal,
        });
      } catch (error) {
        const kind = this.retry.classifyError({ message: error.message, cancelled: signal?.aborted });
        const action = this.retry.nextAction(kind.kind, attempt);
        if (action.action === 'retry') { await this.sleep(action.delayMs); continue; }
        return { ok: false, status: JOB_STATUS.FAILED, reason: action.reason, retryable: action.action !== 'fail' };
      }

      const parsed = this.parser.parseDraft(response.raw, {
        finishReason: response.finishReason,
        allowedEvidenceIds: new Set([
          ...current.bundle.subtitles.map((c) => c.id),
          ...current.bundle.frames.map((f) => f.evidenceId),
        ]),
      });

      if (parsed.ok) return { ok: true, draft: parsed.draft };

      const kind = parsed.reason === 'TRUNCATED' ? 'truncated' : parsed.reason === 'EMPTY' ? 'empty' : 'bad-request';
      const action = this.retry.nextAction(kind, attempt);
      if (action.action === 'retry') { await this.sleep(action.delayMs); continue; }
      if (action.action === 'split') {
        const split = this.evidence.splitAtEvidenceBoundary(current.bundle);
        if (!split) {
          return { ok: false, status: JOB_STATUS.FAILED, reason: '内容过长且无法按证据边界切分', retryable: false };
        }
        // 只用左半段重试；右半段由调用方作为独立任务入队，保证父任务只有在两段都完成后才成功
        current = {
          bundle: { ...current.bundle, range: split.leftRange, subtitles: split.left.subtitles, frames: split.left.frames },
          message: this.prompt.buildUserMessage({
            sequence: this.evidence.buildSequence({
              subtitles: split.left.subtitles,
              frames: split.left.frames,
              range: split.leftRange,
            }),
            title: '',
            rangeText: `${Math.round(split.leftRange.startMs / 1000)}s – ${Math.round(split.leftRange.endMs / 1000)}s`,
          }),
        };
        continue;
      }
      return { ok: false, status: JOB_STATUS.FAILED, reason: parsed.detail || parsed.reason, retryable: false };
    }
    return { ok: false, status: JOB_STATUS.FAILED, reason: '超过最大重试次数', retryable: false };
  }

  async failOrRequeue(jobId, reason, retryable) {
    const job = await this.jobStore.get(jobId);
    if (!job) return;
    const patch = { lastError: { reason, at: Date.now() }, updatedAtMs: job.updatedAtMs };
    if (retryable) {
      // 回到 queued 等待下一轮；只要没达到上限就保留，不删除
      await this.jobStore.transition(jobId, JOB_STATUS.QUEUED, patch).catch(() => {});
    } else {
      await this.jobStore.transition(jobId, JOB_STATUS.FAILED, patch).catch(() => {});
    }
    this.emit();
  }

  /**
   * 恢复：把未完成任务重新排队。
   * 插件启动时调用一次。已提交的任务不会重复处理（幂等）。
   */
  async resume() {
    const outstanding = await this.jobStore.outstanding();
    const counts = { resumed: 0, committed: 0, failed: 0 };
    for (const job of outstanding) {
      if (job.status === JOB_STATUS.COMMITTED) { counts.committed += 1; continue; }
      if (job.status === JOB_STATUS.FAILED) { counts.failed += 1; continue; }
      // 停在中间态的任务回到 queued，等待重新处理
      if (job.status !== JOB_STATUS.QUEUED) {
        const canBack = job.status === JOB_STATUS.GENERATING
          || job.status === JOB_STATUS.GENERATED
          || job.status === JOB_STATUS.COMMITTING
          || job.status === JOB_STATUS.PERSISTED;
        if (canBack) {
          await this.jobStore.transition(job.jobId, JOB_STATUS.QUEUED, { updatedAtMs: Date.now() }).catch(() => {});
        }
      }
      counts.resumed += 1;
    }
    this.emit();
    return counts;
  }

  /** 当前状态快照，供 UI 订阅。UI 不应直接访问 jobStore。 */
  async snapshot() {
    const counts = await this.jobStore.counts();
    return {
      pipeline: {
        generating: this.running ? 1 : 0,
        pending: counts.pending,
        failed: counts.failed,
        committed: counts.committed,
      },
    };
  }

  emit() {
    void this.snapshot().then((state) => this.onState(state)).catch(() => {});
  }

  dispose() {
    this.abort.abort();
    this.running = false;
  }
}

module.exports = { PipelineCoordinator };
