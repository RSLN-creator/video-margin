'use strict';

/**
 * 课程完成判定：把「观看时间轴 + 任务账本」变成可写入 frontmatter 的结论。
 *
 * 这个模块是什么：`domain/completion-policy` 是纯规则，本模块负责把
 * FollowSession 的时间轴快照与 JobStore 的任务按目标笔记筛出来，喂给规则。
 * 它不读 Obsidian、不写文件；写 frontmatter 留在宿主层，便于单测。
 *
 * 不可违反的约束：
 *   - 只统计**目标笔记相同**的任务；别的课程的 pending 不能阻止本课完成。
 *   - blocked 不算完成（需要人处理），failed 明确失败，cancelled 不算失败。
 *   - 手动确认只能绕过“必须自然播完”，不能绕过覆盖率、pending/failed。
 */

const { JOB_STATUS, WATCH_STATUS, NOTE_STATUS } = require('../contracts');
const { evaluateCompletion } = require('../domain/completion-policy');

const TERMINAL = new Set([
  JOB_STATUS.COMMITTED,
  JOB_STATUS.FAILED,
  JOB_STATUS.CANCELLED,
]);

function targetOf(job) {
  return job?.targetPath ?? job?.evidence?.targetPath ?? null;
}

function jobsForTarget(jobs, targetPath) {
  const path = String(targetPath || '').trim();
  if (!path) return [];
  return (Array.isArray(jobs) ? jobs : []).filter((job) => targetOf(job) === path);
}

/**
 * @param {object} input
 * @param {string} input.targetPath
 * @param {{durationMs?:number, watched?:Array, naturallyEnded?:boolean}|null} [input.timeline]
 * @param {Array<object>} [input.jobs]
 * @param {boolean} [input.manual] 用户手动确认：只放宽 naturallyEnded
 * @returns {object} evaluateCompletion 的结果 + jobs 统计 + manual 标记
 */
function evaluateFileCompletion({ targetPath, timeline = null, jobs = [], manual = false } = {}) {
  const scoped = jobsForTarget(jobs, targetPath);
  const pending = scoped.filter((job) => !TERMINAL.has(job.status)).length;
  const failed = scoped.filter((job) => job.status === JOB_STATUS.FAILED).length;
  const committed = scoped.filter((job) => job.status === JOB_STATUS.COMMITTED).length;
  const cancelled = scoped.filter((job) => job.status === JOB_STATUS.CANCELLED).length;
  const blocked = scoped.filter((job) => job.status === JOB_STATUS.BLOCKED).length;
  const snapshot = timeline && typeof timeline === 'object' ? timeline : {};

  const result = evaluateCompletion({
    durationMs: Number.isFinite(snapshot.durationMs) ? snapshot.durationMs : 0,
    watchedRanges: Array.isArray(snapshot.watched) ? snapshot.watched : [],
    naturallyEnded: snapshot.naturallyEnded === true,
    pendingJobs: pending,
    failedJobs: failed,
    totalJobs: scoped.length,
  });
  result.startedAtMs = Number.isFinite(snapshot.startedWallClockMs) ? snapshot.startedWallClockMs : null;

  // cancelled 是终态但不是“写完”：全是取消时不能算笔记完成；
  // 有取消段时课程也不应标完成，否则用户会以为整节都落笔了。
  if (result.noteStatus === NOTE_STATUS.COMPLETE && (committed === 0 || cancelled > 0)) {
    result.noteStatus = NOTE_STATUS.PENDING;
    result.courseCompleted = false;
  }

  // 手动确认：覆盖率达到主内容门槛、笔记已全部提交时，允许不等自然播完。
  const watchOk = result.watchStatus === WATCH_STATUS.COMPLETE
    || result.watchStatus === WATCH_STATUS.MAIN_CONTENT;
  if (manual && !result.courseCompleted && watchOk && result.noteStatus === NOTE_STATUS.COMPLETE) {
    result.courseCompleted = true;
    result.manual = true;
  }

  return {
    ...result,
    targetPath,
    manual: result.manual === true,
    jobs: { total: scoped.length, pending, failed, committed, cancelled, blocked },
  };
}

/** 给用户看的阻塞原因；完成时返回空串。 */
function completionBlockedReason(result) {
  if (!result || result.courseCompleted) return '';
  const parts = [];
  if (result.watchStatus === WATCH_STATUS.UNKNOWN) parts.push('还没有可用的视频时长/观看记录');
  else if (result.watchStatus === WATCH_STATUS.PARTIAL) parts.push(`观看覆盖率只有 ${result.coveragePercent}%`);
  else if (result.watchStatus === WATCH_STATUS.MAIN_CONTENT) parts.push('已覆盖主要内容，但视频没有自然播完');
  if (result.jobs?.pending > 0) parts.push(`还有 ${result.jobs.pending} 段笔记未处理`);
  if (result.jobs?.failed > 0) parts.push(`${result.jobs.failed} 段笔记失败`);
  if (result.jobs?.blocked > 0) parts.push(`${result.jobs.blocked} 段需人工处理`);
  if (result.jobs?.cancelled > 0) parts.push(`${result.jobs.cancelled} 段已取消`);
  if (result.jobs?.total === 0) parts.push('本课还没有已记录的知识片段');
  return parts.join('；') || '完成条件尚未满足';
}

module.exports = { evaluateFileCompletion, jobsForTarget, completionBlockedReason, targetOf };
