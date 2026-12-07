'use strict';

/**
 * 学习会话状态：UI 的唯一状态出口。
 *
 * 这个模块是什么：把采集、管道、笔记、课程的分散状态汇总成一个只读快照，
 * 通过订阅通知 UI。UI 不直接访问 JobStore / FollowSession / CourseContext。
 *
 * 关键数据流：各服务调用 update(patch) → 合并 → 通知订阅者 → UI 重绘。
 *
 * 不可违反的约束：
 *   - 采集状态与生成状态必须分开维护，不能共用一个"正在记录"。
 *   - 快照是深拷贝，订阅者改它不会污染内部状态。
 *   - 通知节流；高频更新不会每帧重建 DOM。
 */

const { WATCH_STATUS, NOTE_STATUS, LEARNING_STATUS } = require('../contracts');

function emptyState() {
  return {
    sessionId: null,
    media: { playing: false, positionMs: 0, durationMs: 0, sourceKey: null },
    follow: { status: 'idle' },   // idle | active | paused | error
    pipeline: { generating: 0, pending: 0, failed: 0, committed: 0 },
    note: { status: 'idle', latestTimestampMs: null, path: null },  // idle | updating | saved | error
    course: {
      watchStatus: WATCH_STATUS.UNKNOWN,
      noteStatus: NOTE_STATUS.PENDING,
      learningStatus: LEARNING_STATUS.NOT_REVIEWED,
      coveragePercent: 0,
    },
    updatedAtMs: 0,
  };
}

class StudySessionState {
  constructor({ throttleMs = 120, onListenerError = null } = {}) {
    this.state = emptyState();
    this.listeners = new Set();
    this.throttleMs = throttleMs;
    this.timer = null;
    this.pending = false;
    /** 单个订阅者抛异常不能中断其他订阅者，但必须被记录下来，不能静默吞掉。 */
    this.onListenerError = typeof onListenerError === 'function' ? onListenerError : null;
    this.listenerErrors = [];
  }

  /** 浅合并到对应分组。分组不存在即失败，不做自动创建。 */
  update(patch) {
    if (!patch || typeof patch !== 'object') return this.snapshot();
    for (const [group, value] of Object.entries(patch)) {
      if (group === 'sessionId') { this.state.sessionId = value; continue; }
      if (!this.state[group] || typeof this.state[group] !== 'object') {
        throw new Error(`未知的状态分组：${group}`);
      }
      if (!value || typeof value !== 'object') throw new Error(`状态分组 ${group} 必须是对象`);
      Object.assign(this.state[group], value);
    }
    this.state.updatedAtMs = Date.now();
    this.schedule();
    return this.snapshot();
  }

  /** 整体替换（会话切换时用），分组结构必须完整。 */
  replace(next) {
    const template = emptyState();
    for (const key of Object.keys(template)) {
      if (!(key in next)) throw new Error(`状态快照缺少分组：${key}`);
    }
    this.state = { ...template, ...next, updatedAtMs: Date.now() };
    this.schedule();
    return this.snapshot();
  }

  /** 深拷贝；订阅者改它不影响内部。 */
  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new Error('订阅者必须是函数');
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  schedule() {
    if (this.timer || this.pending) {
      this.pending = true;
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pending = false;
      this.flush();
    }, this.throttleMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  flush() {
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch (error) {
        // 单个订阅者异常不影响其他订阅者，但要留痕（UI 已卸载时最常出现）
        this.listenerErrors.push(error);
        if (this.listenerErrors.length > 20) this.listenerErrors.shift();
        if (this.onListenerError) this.onListenerError(error);
      }
    }
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
  }
}

/** 派生给工具栏的一行文案。避免 UI 自己拼判断。 */
function statusLabel(state) {
  const { follow, pipeline, note } = state;
  if (follow.status === 'error') return '需要处理';
  if (follow.status === 'idle') return '未开启';
  if (note.status === 'error') return '写入失败';
  if (pipeline.failed > 0) return `${pipeline.failed} 段失败`;
  if (pipeline.generating > 0) return `生成中${pipeline.pending ? ` · 待处理 ${pipeline.pending}` : ''}`;
  if (pipeline.pending > 0) return `待处理 ${pipeline.pending} 段`;
  if (follow.status === 'paused') return '已暂停';
  return '跟随中';
}

module.exports = { StudySessionState, statusLabel, emptyState };
