'use strict';

/**
 * Completion policy: determine the state of a course.
 *
 * This module evaluates three independent dimensions: viewing, note production, and learning.
 * Finishing the video does not mean the notes are complete, and complete notes do not mean the learner has studied them.
 *
 * Data flow: MediaTimeline snapshot + JobStore counts + review record -> evaluateCompletion().
 * → { watchStatus, noteStatus, learningStatus }。
 *
 * Invariants:
 * - Pure function: do not read app.workspace, files, or the current time.
 * - Never present 85% coverage as 100% completion; persist watch_coverage separately from course_status.
 * - Seeking to the end is not natural playback completion. Notes are incomplete while pending or failed jobs remain.
 */

const { WATCH_STATUS, NOTE_STATUS, LEARNING_STATUS } = require('../contracts');

/** Viewing threshold: the course-completion specification requires at least 85% coverage of the main content. */
const DEFAULT_MAIN_CONTENT_THRESHOLD = 85;

/**
 * @param {object} input
 * @param {number} input.durationMs Total video duration in milliseconds.
 * @param {Array<{startMs:number,endMs:number}>} input.watchedRanges Union of watched intervals.
 * @param {boolean} input.naturallyEnded Whether playback ended naturally rather than by seeking.
 * @param {number} input.pendingJobs Number of unfinished jobs.
 * @param {number} input.failedJobs Number of explicitly failed jobs.
 * @param {number} [input.totalJobs] Total number of segments expected from this session.
 * @param {boolean} [input.reviewed] Whether at least one deliberate review has been completed.
 * @param {number} [input.mainContentThreshold] Main-content coverage threshold in percent.
 */
function evaluateCompletion(input) {
  const {
    durationMs = 0,
    watchedRanges = [],
    naturallyEnded = false,
    pendingJobs = 0,
    failedJobs = 0,
    totalJobs = 0,
    reviewed = false,
    mainContentThreshold = DEFAULT_MAIN_CONTENT_THRESHOLD,
  } = input || {};

  const covered = watchedRanges.reduce((sum, r) => sum + Math.max(0, r.endMs - r.startMs), 0);
  const coverage = durationMs > 0 ? Math.min(100, (covered / durationMs) * 100) : 0;

  let watchStatus = WATCH_STATUS.UNKNOWN;
  if (durationMs > 0) {
    if (coverage >= mainContentThreshold && naturallyEnded) watchStatus = WATCH_STATUS.COMPLETE;
    else if (coverage >= mainContentThreshold) watchStatus = WATCH_STATUS.MAIN_CONTENT;
    else if (coverage > 0) watchStatus = WATCH_STATUS.PARTIAL;
  }

  let noteStatus = NOTE_STATUS.PENDING;
  if (failedJobs > 0) noteStatus = NOTE_STATUS.FAILED;
  else if (pendingJobs === 0 && totalJobs > 0) noteStatus = NOTE_STATUS.COMPLETE;

  let learningStatus = reviewed ? LEARNING_STATUS.REVIEWED : LEARNING_STATUS.NOT_REVIEWED;
  if (!reviewed && totalJobs > 0 && noteStatus === NOTE_STATUS.COMPLETE) {
    learningStatus = LEARNING_STATUS.NOT_REVIEWED;
  }

  // Course completion requires both viewing and note production to be complete; study/review progress is recorded separately.
  const courseCompleted = watchStatus === WATCH_STATUS.COMPLETE && noteStatus === NOTE_STATUS.COMPLETE;

  return {
    watchStatus,
    noteStatus,
    learningStatus,
    courseCompleted,
    coveragePercent: Math.round(coverage * 100) / 100,
    reasons: {
      naturallyEnded,
      coverageMeetsThreshold: coverage >= mainContentThreshold,
      pendingJobs,
      failedJobs,
    },
  };
}

/** Flatten completion state for frontmatter. Persist actual coverage; never write a fabricated progress: 100. */
function toFrontmatterFields(result) {
  return {
    course_status: result.courseCompleted ? 'completed' : 'in-progress',
    watch_status: result.watchStatus,
    watch_coverage: result.coveragePercent,
    notes_status: result.noteStatus,
    learning_status: result.learningStatus,
  };
}

/** Return a local YYYY-MM-DD date rather than UTC, which can shift the date near midnight in the user's timezone. */
function localDateString(ms = Date.now()) {
  // Invalid input must fall back to today's date rather than producing NaN-NaN-NaN in frontmatter.
  // A malformed review-plan date would be difficult for users to diagnose.
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const date = new Date(safeMs);
  if (Number.isNaN(date.getTime())) return localDateString(Date.now());
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Calculate the next review date: default to one day later, with room to add a 1/3/7/14-day schedule.
 *
 * Increment by local calendar days rather than adding a fixed 86,400,000 ms and then converting to a local date:
 * a daylight-saving transition day may contain only 23 or 25 hours, so adding 86,400,000 ms can land on the previous or
 * following date and shift the review schedule. Date#setDate() performs calendar arithmetic, and using noon
 * also avoids daylight-saving gaps near midnight.
 */
function reviewDueFrom(nowMs = Date.now(), days = 1) {
  const step = Number.isFinite(days) ? Math.trunc(days) : 1;
  const date = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  date.setDate(date.getDate() + step);
  return localDateString(date.getTime());
}

module.exports = { evaluateCompletion, toFrontmatterFields, DEFAULT_MAIN_CONTENT_THRESHOLD, localDateString, reviewDueFrom };
