'use strict';

/**
 * Pure presentation rules for the course-flow UI. The toolbar, quick panel and
 * failure cards read these helpers so status words and next actions stay
 * identical everywhere and never leak queue jargon.
 */

const RECORD_INTERVAL_PRESETS = Object.freeze([15, 30, 45, 60, 90, 120]);
const RECORD_INTERVAL_DEFAULT = 45;

const SHORT_LABELS = Object.freeze({
  idle: '未开启',
  preparing: '准备中',
  following: '跟随中',
  stopped: '未开启',
  finalizing: '整理中',
  finalized: '已保存',
  error: '整理未完成',
  pending_confirm: '待确认',
  pending_update: '待更新',
});

function normalizeRecordInterval(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return RECORD_INTERVAL_DEFAULT;
  let best = RECORD_INTERVAL_PRESETS[0];
  for (const preset of RECORD_INTERVAL_PRESETS) {
    if (Math.abs(preset - numeric) < Math.abs(best - numeric)) best = preset;
  }
  return best;
}

function nextRecordInterval(value) {
  const current = normalizeRecordInterval(value);
  const index = RECORD_INTERVAL_PRESETS.indexOf(current);
  return RECORD_INTERVAL_PRESETS[(index + 1) % RECORD_INTERVAL_PRESETS.length];
}

function shortStatusLabel({ phase = 'idle', budgetDegraded = false } = {}) {
  if (phase === 'following' && budgetDegraded) return '仅存证';
  return SHORT_LABELS[phase] || '未开启';
}

function statusClickable({ phase = 'idle', budgetDegraded = false } = {}) {
  return ['error', 'pending_confirm', 'pending_update'].includes(phase) || (phase === 'following' && Boolean(budgetDegraded));
}

function formatMoney(value, currency = 'CNY') {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '';
  const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency} `;
  return `${symbol}${numeric.toFixed(2)}`;
}

/**
 * Compact preflight copy for the confirmation card. Returns structured lines
 * so the view can style amounts without parsing prose.
 */
function preflightView(preflight) {
  const estimate = preflight?.estimate || {};
  const currency = estimate.currency || 'CNY';
  const low = formatMoney(estimate.low, currency);
  const high = formatMoney(estimate.high, currency);
  const lines = [];
  if (estimate.outline) lines.push({ key: 'outline', label: '建图', range: `${formatMoney(estimate.outline.low, currency)}–${formatMoney(estimate.outline.high, currency)}` });
  if (estimate.checkpoint) lines.push({ key: 'checkpoint', label: '随堂记录', range: `${formatMoney(estimate.checkpoint.low, currency)}–${formatMoney(estimate.checkpoint.high, currency)}` });
  if (estimate.finalize) lines.push({ key: 'finalize', label: '最终成稿', range: `${formatMoney(estimate.finalize.low, currency)}–${formatMoney(estimate.finalize.high, currency)}` });
  return {
    title: `预计本课 ${low}–${high}`,
    capText: `默认本课上限 ${high}`,
    lines,
    primaryAction: '开始跟随',
    cancelAction: '取消',
    note: '只有点“开始跟随”后才会调用模型；达到上限后保留证据与草稿。',
  };
}

/** One visible cause plus one primary action; never internal queue counters. */
function failureView(lastError) {
  if (!lastError) return null;
  const reason = String(lastError.reason || '');
  if (reason === 'budget' || lastError.stage === 'budget') {
    return {
      title: '已达本课预算上限',
      detail: '证据和草稿已保留。',
      primaryAction: '调整预算',
      secondaryAction: '稍后',
      target: 'ai-budget',
    };
  }
  if (lastError.stage === 'target-deleted') {
    return {
      title: '课程笔记已删除',
      detail: '已停止整理，证据和草稿保留。',
      primaryAction: '知道了',
      secondaryAction: '',
      target: '',
    };
  }
  if (lastError.stage === 'checkpoint' || lastError.stage === 'finalize' || lastError.stage === 'prepare') {
    const failedPoints = Array.isArray(lastError.failed) ? lastError.failed.filter((item) => item?.reason !== 'budget').length : 0;
    return {
      title: failedPoints ? `${failedPoints} 个知识点未完成` : '整理未完成',
      detail: failedPoints ? '网络或模型暂时中断，已保留草稿。' : '已保留草稿与证据，可以继续整理。',
      primaryAction: '继续整理',
      secondaryAction: '稍后',
      target: 'retry',
    };
  }
  return {
    title: '整理未完成',
    detail: '已保留草稿与证据，可以继续整理。',
    primaryAction: '继续整理',
    secondaryAction: '稍后',
    target: 'retry',
  };
}

function manualActionForStatus({ phase = 'idle', hasUserBlocks = false } = {}) {
  if (phase === 'following' || phase === 'stopped') return { key: 'finalize-now', label: '现在成稿', confirm: '将结束跟随并整理已记录内容。' };
  if (phase === 'finalizing') return { key: 'cancel-finalize', label: '取消整理', confirm: '' };
  if (phase === 'finalized' || phase === 'pending_update' || phase === 'pending_confirm') {
    return { key: 'refinalize', label: phase === 'pending_update' ? '更新成稿…' : '重新整理…', confirm: hasUserBlocks ? '部分内容由你修改，将先询问如何保留。' : '重新整理会调用模型并更新变更的知识点。' };
  }
  return { key: 'finalize', label: '整理本课', confirm: '' };
}

module.exports = {
  RECORD_INTERVAL_PRESETS, RECORD_INTERVAL_DEFAULT, SHORT_LABELS,
  normalizeRecordInterval, nextRecordInterval, shortStatusLabel, statusClickable,
  formatMoney, preflightView, failureView, manualActionForStatus,
};
