'use strict';

/**
 * 完成策略：判断一门课处于什么状态。
 *
 * 这个模块是什么：三个独立维度的状态判定——观看、笔记、学习。
 * 视频看完不等于笔记生成完，笔记生成完也不等于学过。
 *
 * 关键数据流：MediaTimeline 快照 + JobStore 计数 + 复习记录 → evaluateCompletion
 * → { watchStatus, noteStatus, learningStatus }。
 *
 * 不可违反的约束：
 *   - 纯函数，不读 app.workspace，不读文件，不读时间。
 *   - 不把 85% 覆盖率伪装成 100% 完成；watch_coverage 与 course_status 分开写。
 *   - 拖进度条到结尾不等于自然结束；pending/failed 未清零不算笔记完成。
 */

const { WATCH_STATUS, NOTE_STATUS, LEARNING_STATUS } = require('../contracts');

/**
 * 观看状态阈值。规格 #105 要求 ≥85%；当前没有独立设置入口，
 * 因此不写“可由设置覆盖”的暗示，也不偷偷抬高到 90%。
 */
const DEFAULT_MAIN_CONTENT_THRESHOLD = 85;

/**
 * @param {object} input
 * @param {number} input.durationMs 视频总时长
 * @param {Array<{startMs:number,endMs:number}>} input.watchedRanges 已观看区间并集
 * @param {boolean} input.naturallyEnded 是否自然播放结束（非拖动）
 * @param {number} input.pendingJobs 未完成的任务数
 * @param {number} input.failedJobs 明确失败的任务数
 * @param {number} [input.totalJobs] 本会话应产生的片段总数
 * @param {boolean} [input.reviewed] 是否完成过一次主动复习
 * @param {number} [input.mainContentThreshold] 主内容阈值百分比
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

  // 课程级状态：观看与笔记都完成才算课程完成；学习复习单独记录。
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

/** 写入 frontmatter 的扁平视图。不写 progress:100，只写真实覆盖率。 */
function toFrontmatterFields(result) {
  return {
    course_status: result.courseCompleted ? 'completed' : 'in-progress',
    watch_status: result.watchStatus,
    watch_coverage: result.coveragePercent,
    notes_status: result.noteStatus,
    learning_status: result.learningStatus,
  };
}

/** 本地日期 YYYY-MM-DD；不用 UTC，避免中国时区在晚上写成前一天。 */
function localDateString(ms = Date.now()) {
  // 非法时间必须落到"今天"，不能写出 NaN-NaN-NaN：这个字符串会进 frontmatter
  // 的复习计划字段，写成 NaN 之后用户查不出是哪一步错的。
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const date = new Date(safeMs);
  if (Number.isNaN(date.getTime())) return localDateString(Date.now());
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 下次复习日期：默认一天后，后续可扩展成 1/3/7/14 天阶梯。
 *
 * 必须按**本地日历日**递增，不能用固定 86_400_000ms 加天数再转本地日期：
 * 跨夏令时切换日一天只有 23 或 25 小时，"now + 86400000" 会落到前一天或
 * 后一天，于是复习计划错一天。Date#setDate() 走的是日历运算，正午时刻
 * 也避开 00:00 附近的 DST 缺口。
 */
function reviewDueFrom(nowMs = Date.now(), days = 1) {
  const step = Number.isFinite(days) ? Math.trunc(days) : 1;
  const date = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  date.setDate(date.getDate() + step);
  return localDateString(date.getTime());
}

module.exports = {
  evaluateCompletion,
  toFrontmatterFields,
  localDateString,
  reviewDueFrom,
  DEFAULT_MAIN_CONTENT_THRESHOLD,
};
