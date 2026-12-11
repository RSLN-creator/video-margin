'use strict';

/**
 * @role 把 BLOCKED / FAILED 任务映射成人工可操作行，并提供唯一的人工恢复动作。
 * @flow jobs → buildRecoveryView(rows) → Modal → applyRecoveryAction(requeue | bindTarget → drain)
 * @invariant 只处理 blocked/failed；committed/cancelled 及其他状态一律不可操作。
 *   自动 scheduler 永不调用本模块；恢复必须由用户显式触发。
 * @boundary 纯模块：不依赖 Obsidian、DOM、网络。
 */

const { JOB_STATUS, BLOCK_REASON } = require('../contracts');

const RECOVERABLE = new Set([JOB_STATUS.BLOCKED, JOB_STATUS.FAILED]);

const BLOCK_LABELS = Object.freeze({
  [BLOCK_REASON.TRUNCATED]: '输出被截断，需缩短单段或调整输出设置后重排',
  [BLOCK_REASON.EVIDENCE_MISSING]: '证据与磁盘不一致，需先核对任务证据',
  [BLOCK_REASON.NOTE_CONFLICT]: '笔记在生成期间被改动，需确认后重排',
  [BLOCK_REASON.AUTH]: '鉴权失败，需先修好 API Key',
  [BLOCK_REASON.TARGET_MISSING]: '缺少目标笔记，先绑定笔记',
  [BLOCK_REASON.DRAFT_INVALID]: '草稿未通过校验，需重排重新生成',
  [BLOCK_REASON.RETRY_EXHAUSTED]: '自动重试已耗尽，确认网络或配置后重排',
  [BLOCK_REASON.TRANSCRIPT_ARCHIVE]: '字幕/ASR 档案写入失败，需检查存储后重排',
});

function shortText(value, max = 88) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** 媒体时间（整数毫秒）→ mm:ss / h:mm:ss；缺失返回空串，不猜时间。 */
function formatRange(range) {
  const start = Number(range?.startMs);
  const end = Number(range?.endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
  // 跨小时时两端都带小时，避免出现「00:00–1:02:03」这种同一区间两种精度。
  const withHours = start >= 3600000 || end >= 3600000;
  const clock = (ms) => {
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return withHours ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
  };
  return `${clock(start)}–${clock(end)}`;
}

function recoveryReason(job) {
  if (job?.blockReason === BLOCK_REASON.TARGET_MISSING) return '缺少目标笔记，先绑定笔记';
  if (!job?.targetPath) {
    return job?.status === JOB_STATUS.FAILED
      ? '失败任务缺少目标笔记，需重新采集或恢复'
      : '缺少目标笔记，先绑定笔记';
  }
  if (job.blockReason) return BLOCK_LABELS[job.blockReason] || shortText(job.blockReason);
  const error = job.lastError;
  const text = typeof error === 'string' ? error : error?.reason || error?.message;
  return shortText(text || '未记录原因');
}

function recoveryAction(job) {
  if (!job || !RECOVERABLE.has(job.status)) return 'none';
  if (job.blockReason === BLOCK_REASON.TARGET_MISSING) return 'bind-target';
  // FAILED 早于绑定时没有 targetPath；bindTarget 不支持 failed，不能把用户引到死路。
  if (!job.targetPath) return job.status === JOB_STATUS.BLOCKED ? 'bind-target' : 'none';
  return 'requeue';
}

/**
 * @role 生成按“先阻塞、后失败；同状态最近更新优先”排序的可操作行。
 * @input jobs 任意任务数组；limit 只限制渲染行数，不截断 total/blocked/failed 计数。
 * @output rows 中的 action 只有 requeue / bind-target / none。
 */
function buildRecoveryView(jobs, { limit = 20 } = {}) {
  const all = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job && RECOVERABLE.has(job.status))
    .map((job) => {
      const targetPath = String(job.targetPath || '');
      return {
        jobId: String(job.jobId || ''),
        status: job.status,
        statusLabel: job.status === JOB_STATUS.BLOCKED ? '阻塞' : '失败',
        rangeText: formatRange(job.range || job.evidence?.bundle?.range),
        targetPath,
        targetLabel: targetPath ? shortText(targetPath.split('/').pop() || targetPath, 48) : '（未绑定笔记）',
        reason: recoveryReason(job),
        attempts: Number.isInteger(job.attempts) ? job.attempts : 0,
        updatedAtMs: Number(job.updatedAtMs) || 0,
        action: recoveryAction(job),
      };
    })
    .sort((a, b) => {
      const rank = (row) => (row.status === JOB_STATUS.BLOCKED ? 0 : 1);
      return rank(a) - rank(b) || b.updatedAtMs - a.updatedAtMs || a.jobId.localeCompare(b.jobId);
    });

  const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 20;
  return {
    rows: all.slice(0, max),
    total: all.length,
    blocked: all.filter((row) => row.status === JOB_STATUS.BLOCKED).length,
    failed: all.filter((row) => row.status === JOB_STATUS.FAILED).length,
    hidden: Math.max(0, all.length - max),
  };
}

/**
 * @role 执行一次显式恢复；成功恢复后才排空队列。
 * @invariant 不自动重试；requeue/bindTarget 返回 ok:false 时不调用 drain。
 * @failure 返回 ok:false 与原 reason；needsTarget 原样透出，由 UI 引导绑定。
 */
async function applyRecoveryAction(row, { requeue, bindTarget, drain } = {}) {
  if (!row || row.action === 'none') {
    return { ok: false, action: row?.action || 'none', reason: '该任务不可操作' };
  }
  if (row.action === 'requeue') {
    if (typeof requeue !== 'function') return { ok: false, action: 'requeue', reason: '恢复入口未装配' };
    const result = await requeue(row.jobId);
    if (!result?.ok) {
      return {
        ok: false,
        action: 'requeue',
        reason: result?.reason || '重新排队失败',
        needsTarget: result?.needsTarget === true,
      };
    }
    if (typeof drain === 'function') await drain();
    return { ok: true, action: 'requeue', status: result.status };
  }
  if (row.action === 'bind-target') {
    if (!row.targetPath) return { ok: false, action: 'bind-target', reason: '需要先选择目标笔记' };
    if (typeof bindTarget !== 'function') return { ok: false, action: 'bind-target', reason: '绑定入口未装配' };
    const result = await bindTarget(row.jobId, row.targetPath);
    if (!result?.ok) {
      return { ok: false, action: 'bind-target', reason: result?.reason || '绑定目标失败' };
    }
    if (typeof drain === 'function') await drain();
    return { ok: true, action: 'bind-target', status: result.status };
  }
  return { ok: false, action: row.action, reason: '未知恢复动作' };
}

module.exports = {
  BLOCK_LABELS,
  RECOVERABLE,
  shortText,
  formatRange,
  recoveryReason,
  recoveryAction,
  buildRecoveryView,
  applyRecoveryAction,
};
