'use strict';

/**
 * @role Adapt one note's timeline and jobs for the pure completion policy.
 * @invariant Count only matching target paths; do not mutate jobs or notes.
 * @status BLOCKED remains pending; CANCELLED is terminal but is not committed.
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

function summarizeJobsForTarget(jobs, targetPath) {
  const path = String(targetPath || '').trim();
  const summary = { total: 0, pending: 0, failed: 0, committed: 0, cancelled: 0, blocked: 0 };
  if (!path || !Array.isArray(jobs)) return summary;

  for (const job of jobs) {
    if (targetOf(job) !== path) continue;
    summary.total += 1;
    if (!TERMINAL.has(job.status)) summary.pending += 1;
    if (job.status === JOB_STATUS.FAILED) summary.failed += 1;
    if (job.status === JOB_STATUS.COMMITTED) summary.committed += 1;
    if (job.status === JOB_STATUS.CANCELLED) summary.cancelled += 1;
    if (job.status === JOB_STATUS.BLOCKED) summary.blocked += 1;
  }
  return summary;
}

/**
 * @role Evaluate one target note from its timeline and scoped jobs.
 * @output Completion result and exact job counts; manual bypasses natural end only.
 */
function evaluateFileCompletion({ targetPath, timeline = null, jobs = [], manual = false } = {}) {
  const jobSummary = summarizeJobsForTarget(jobs, targetPath);
  const { pending, failed, committed, cancelled, blocked, total } = jobSummary;
  const snapshot = timeline && typeof timeline === 'object' ? timeline : {};

  const result = evaluateCompletion({
    durationMs: Number.isFinite(snapshot.durationMs) ? snapshot.durationMs : 0,
    watchedRanges: Array.isArray(snapshot.watched) ? snapshot.watched : [],
    naturallyEnded: snapshot.naturallyEnded === true,
    pendingJobs: pending,
    failedJobs: failed,
    totalJobs: total,
  });
  result.startedAtMs = Number.isFinite(snapshot.startedWallClockMs) ? snapshot.startedWallClockMs : null;

  // Cancellation is terminal, but any cancelled segment keeps note status pending.
  if (result.noteStatus === NOTE_STATUS.COMPLETE && (committed === 0 || cancelled > 0)) {
    result.noteStatus = NOTE_STATUS.PENDING;
    result.courseCompleted = false;
  }

  // Manual confirmation bypasses natural end only; coverage and job gates remain.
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
    jobs: jobSummary,
  };
}

/** User-facing reason a course is blocked from completing; empty string once it is complete. */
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
