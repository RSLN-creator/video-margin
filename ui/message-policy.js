'use strict';

const COPY_LIMITS = Object.freeze({
  action: 8,
  section: 12,
  helper: 32,
  accessible: 80,
  notice: 56,
  errorDetail: 32,
});

function characterCount(value) {
  return Array.from(String(value ?? '')).length;
}

function compactText(value, limit) {
  const normalized = String(value ?? '').replace(/\\s+/gu, ' ').trim();
  const characters = Array.from(normalized);
  if (characters.length <= limit) return normalized;
  return characters.slice(0, Math.max(0, limit - 1)).join('') + '…';
}

function compactErrorDetail(error, limit = COPY_LIMITS.errorDetail) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return compactText(message || '未知错误', limit);
}

function formatErrorNotice(action, error, nextStep = '') {
  const subject = compactText(action || '操作', COPY_LIMITS.action);
  const prefix = subject + '失败：';
  const step = compactText(nextStep, 14);
  const suffix = step ? '；' + step : '';
  const reasonLimit = Math.max(1, COPY_LIMITS.notice - characterCount(prefix) - characterCount(suffix));
  return prefix + compactErrorDetail(error, reasonLimit) + suffix;
}

module.exports = { COPY_LIMITS, characterCount, compactText, compactErrorDetail, formatErrorNotice };
