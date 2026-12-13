'use strict';

/**
 * Study-session state: the single state interface for the UI.
 *
 * This module consolidates capture, pipeline, note, and course state into a read-only snapshot
 * and notifies the UI through subscriptions. The UI does not access `JobStore`, `FollowSession`, or `CourseContext` directly.
 *
 * Data flow: services call `update(patch)` → state is merged → subscribers are notified → the UI rerenders.
 *
 * Non-negotiable constraints:
 *   - Capture state and generation state must be tracked separately; do not collapse them into one "recording" state.
 *   - Snapshots are deep copies; subscriber mutations must not affect internal state.
 *   - Notifications are throttled; high-frequency updates must not rebuild the DOM on every frame.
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
    /** An exception from one subscriber must not interrupt other subscribers, but it must be recorded rather than silently swallowed. */
    this.onListenerError = typeof onListenerError === 'function' ? onListenerError : null;
    this.listenerErrors = [];
  }

  /** Shallow-merge into the specified group. Fail if the group does not exist; do not create it automatically. */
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

  /** Replace the entire state (used when switching sessions); all required groups must be present. */
  replace(next) {
    const template = emptyState();
    for (const key of Object.keys(template)) {
      if (!(key in next)) throw new Error(`状态快照缺少分组：${key}`);
    }
    this.state = { ...template, ...next, updatedAtMs: Date.now() };
    this.schedule();
    return this.snapshot();
  }

  /** Return a deep copy; subscriber mutations do not affect internal state. */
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
        // An exception from one subscriber must not affect others, but it must be recorded (most commonly when the UI has already unloaded).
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

/** Derive a single-line status message for the toolbar so the UI does not duplicate status logic. */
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
