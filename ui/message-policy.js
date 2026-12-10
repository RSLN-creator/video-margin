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

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

function requireWithinLimit(value, limit, label) {
  const normalized = normalizeText(value);
  if (characterCount(normalized) > limit) {
    throw new RangeError(label + ' exceeds ' + limit + ' characters');
  }
  return normalized;
}

function compactErrorDetail(error, limit = COPY_LIMITS.errorDetail) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const characters = Array.from(normalizeText(message || '未知错误'));
  if (characters.length <= limit) return characters.join('');
  return characters.slice(0, Math.max(0, limit - 1)).join('') + '…';
}

function formatErrorNotice(action, error, nextStep = '') {
  const subject = requireWithinLimit(action || '操作', COPY_LIMITS.action, 'error action');
  const step = nextStep ? requireWithinLimit(nextStep, 14, 'error next step') : '';
  const prefix = subject + '失败：';
  const suffix = step ? '；' + step : '';
  const reasonLimit = Math.max(1, COPY_LIMITS.notice - characterCount(prefix) - characterCount(suffix));
  return prefix + compactErrorDetail(error, reasonLimit) + suffix;
}

module.exports = { COPY_LIMITS, characterCount, normalizeText, requireWithinLimit, compactErrorDetail, formatErrorNotice };
