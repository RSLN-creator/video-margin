'use strict';

/**
 * Checkpoint rollup orchestration.
 *
 * This service owns the decision, model request, validation and commit order.
 * The host supplies filesystem-backed callbacks, but cannot bypass the rollup
 * safety rules or write a plan that references unknown or protected content.
 */

const { JOB_STATUS } = require('../contracts');
const noteRollup = require('../note/note-rollup');

class NoteRollupService {
  constructor({
    jobStore,
    model,
    outlineCache = null,
    getFile,
    readNote,
    commitNote,
    saveSettings,
    isInactive = () => false,
    now = () => Date.now(),
  }) {
    if (!jobStore) throw new Error('NoteRollupService 缺少依赖：jobStore');
    if (!model || typeof model.generate !== 'function') {
      throw new Error('NoteRollupService 需要 model.generate');
    }
    for (const [name, value] of Object.entries({
      getFile, readNote, commitNote, saveSettings,
    })) {
      if (typeof value !== 'function') {
        throw new Error(`NoteRollupService 依赖必须是函数：${name}`);
      }
    }
    this.jobStore = jobStore;
    this.model = model;
    this.outlineCache = outlineCache;
    this.getFile = getFile;
    this.readNote = readNote;
    this.commitNote = commitNote;
    this.saveSettings = saveSettings;
    this.isInactive = isInactive;
    this.now = now;
    this.running = new Set();
  }

  async setState(settings, targetPath, state) {
    settings.noteRollupState ||= {};
    settings.noteRollupState[targetPath] = state;
    await this.saveSettings(settings);
  }

  /**
   * Run a checkpoint only when due. A first activation records a baseline and
   * never rewrites an existing note.
   */
  async maybeRun({ record, settings, signal = null } = {}) {
    if (signal?.aborted || this.isInactive() || !record?.targetPath || !settings) return null;
    const targetPath = record.targetPath;
    if (this.running.has(targetPath)) return null;

    const every = Math.max(1, Number(settings.autoRollupEverySegments) || 6);
    const jobs = (await this.jobStore.all())
      .filter((job) => job.status === JOB_STATUS.COMMITTED && job.targetPath === targetPath)
      .sort((a, b) => a.updatedAtMs - b.updatedAtMs);
    if (!jobs.length) return null;

    settings.noteRollupState ||= {};
    let state = settings.noteRollupState[targetPath];
    if (!state) {
      state = {
        lastRollupAtMs: jobs.at(-1).updatedAtMs || this.now(),
        lastResult: 'baseline',
        reason: '首次启用检查点整理，只记录当前基线',
      };
      await this.setState(settings, targetPath, state);
      return { applied: false, reason: state.reason };
    }

    const recent = jobs.filter((job) => (job.updatedAtMs || 0) > (state.lastRollupAtMs || 0));
    const sectionStarted = record.draft?.section?.action === 'start';
    const minimumForSection = Math.max(1, Number(settings.minSegmentsBeforeSectionRollup) || 3);
    const due = recent.length >= every
      || (settings.autoRollupAtSection === true && sectionStarted && recent.length >= minimumForSection);
    if (!due) return null;

    const file = this.getFile(targetPath);
    if (!file) return null;
    this.running.add(targetPath);
    try {
      const raw = await this.readNote(file);
      const index = noteRollup.indexParagraphs(raw, { heading: settings.noteHeading || '## 随堂笔记' });
      if (!index || index.paragraphs.length < 2) return null;

      const managedTexts = [];
      for (const job of jobs) {
        const draft = job.draft || {};
        if (draft.markdown) managedTexts.push(String(draft.markdown));
        if (draft.section?.title) managedTexts.push(`### ${draft.section.title}`);
        for (const frame of job.evidence?.bundle?.frames || []) {
          if (frame.path) managedTexts.push(`![[${frame.path}]]`);
        }
      }

      const ownership = noteRollup.classifyParagraphOwnership(index, managedTexts);
      if (ownership.protectedIds.length) {
        state = {
          ...state,
          lastAttemptAtMs: this.now(),
          lastResult: 'deferred-managed-content',
          reason: `检测到 ${ownership.protectedIds.length} 个手写或来源不明段落，未自动整理`,
        };
        await this.setState(settings, targetPath, state);
        return { applied: false, reason: state.reason };
      }

      const courseKey = String(record.courseId || '').split('#')[0];
      const coursePlan = this.outlineCache?.get?.(courseKey) || '';
      const message = noteRollup.buildRollupMessage(index, { coursePlan });
      if (!message) return null;
      const generated = await this.model.generate({
        system: '你是学习笔记的结构编辑。只能重排已有段落，不能改写或生成正文。只输出 JSON。',
        message,
        images: [],
        signal,
        maxTokensCap: 4000,
        disableThinking: true,
      });
      if (signal?.aborted || this.isInactive()) return null;

      const parsed = noteRollup.parseRollupPlan(generated?.raw);
      const validated = noteRollup.validateRollupPlan(parsed, index.paragraphs);
      if (!validated.ok) {
        state = {
          ...state,
          lastAttemptAtMs: this.now(),
          lastResult: 'rejected',
          reason: validated.reason,
        };
        await this.setState(settings, targetPath, state);
        return { applied: false, reason: validated.reason };
      }

      const next = noteRollup.applyRollupPlan(index, validated);
      if (next === raw) return { applied: false, reason: '整理结果未改变正文' };
      await this.commitNote(file, raw, next, signal);

      state = {
        lastRollupAtMs: record.updatedAtMs || this.now(),
        lastAttemptAtMs: this.now(),
        lastResult: 'applied',
        reason: validated.reason || '已按检查点整理整篇',
        segments: recent.length,
      };
      await this.setState(settings, targetPath, state);
      return { applied: true, reason: state.reason };
    } catch (error) {
      state = {
        ...(state || {}),
        lastAttemptAtMs: this.now(),
        lastResult: 'failed',
        reason: String(error?.message || error).slice(0, 240),
      };
      await this.setState(settings, targetPath, state).catch(() => null);
      throw error;
    } finally {
      this.running.delete(targetPath);
    }
  }
}

module.exports = { NoteRollupService };
