'use strict';

/**
 * Retry policy: classify HTTP and network errors into explicit next actions.
 *
 * This module contains the pure functions classifyError() and nextAction(); it does not issue requests.
 *
 * Data flow: error or response -> classifyError -> nextAction -> JobQueue decides whether to
 * back off, split the work, or stop.
 *
 * Invariants:
 * - Stop immediately on 401/402; never retry indefinitely and consume quota.
 * - Respect Retry-After for 429; add jitter to 5xx backoff.
 * - Bound both retry count and total wait time. Exhaustion marks the job FAILED and preserves it; do not delete it.
 * - Do not split truncated output at the temporal midpoint. Return SPLIT_BY_EVIDENCE and let the caller choose an evidence boundary.
 *
 * Responsibility boundary: this module answers only which action should happen next; it does not
 * determine the job's final state. When transient network, timeout, 5xx, or 429 errors exhaust automatic retries,
 * the caller (pipeline-coordinator) marks the job BLOCKED rather than FAILED,
 * because the lesson evidence is intact and only connectivity is unavailable. Marking it terminal would prevent recovery after the network returns.
 */

const { ERROR_KIND } = require('../contracts');

const DEFAULT_POLICY = Object.freeze({
  maxAttempts: 4,
  baseDelayMs: 800,
  maxDelayMs: 30_000,
  jitterRatio: 0.25,
});

/**
 * @param {object} input
 * @param {number} [input.httpStatus]
 * @param {string} [input.code] Network error code (for example, ECONNRESET or ETIMEDOUT).
 * @param {boolean} [input.timeout] Whether the request timed out.
 * @param {string} [input.message] Original error message, used only for classification and not for additional inference.
 * @param {number} [input.retryAfterMs]
 * @param {string} [input.finishReason]
 * @param {boolean} [input.empty] Whether the response body is empty.
 * @param {boolean} [input.cancelled] Whether the user cancelled the operation.
 */
function classifyError(input = {}) {
  if (input.cancelled) return { kind: ERROR_KIND.CANCELLED };
  if (input.finishReason === 'length') return { kind: ERROR_KIND.TRUNCATED };
  if (input.empty) return { kind: ERROR_KIND.EMPTY };
  if (input.timeout) return { kind: ERROR_KIND.TIMEOUT, retryAfterMs: input.retryAfterMs };

  const status = Number(input.httpStatus);
  if (Number.isInteger(status)) {
    if (status === 401 || status === 403) return { kind: ERROR_KIND.AUTH };
    if (status === 402) return { kind: ERROR_KIND.BALANCE };
    if (status === 400) return { kind: ERROR_KIND.BAD_REQUEST };
    if (status === 408) return { kind: ERROR_KIND.TIMEOUT };
    if (status === 429) return { kind: ERROR_KIND.RATE_LIMIT, retryAfterMs: input.retryAfterMs };
    if (status >= 500) return { kind: ERROR_KIND.SERVER };
    return { kind: ERROR_KIND.BAD_REQUEST };
  }

  const code = String(input.code || '').toUpperCase();
  if (code === 'ETIMEDOUT' || code === 'ECONNABORTED') return { kind: ERROR_KIND.TIMEOUT };
  if (code) return { kind: ERROR_KIND.NETWORK };

  if (/failed to fetch|networkerror|network error|load failed/i.test(String(input.message || ''))) {
    return { kind: ERROR_KIND.NETWORK };
  }
  return { kind: ERROR_KIND.BAD_REQUEST };
}

/**
 * Decide which action should happen next.
 * @returns {{action:'retry'|'split'|'fail'|'stop', delayMs?:number, reason:string}}
 */
function nextAction(kind, attempt, policy = {}) {
  const p = { ...DEFAULT_POLICY, ...policy };

  if (kind === ERROR_KIND.CANCELLED) return { action: 'stop', reason: '用户取消' };
  if (kind === ERROR_KIND.AUTH) return { action: 'fail', reason: '密钥无效或权限不足' };
  if (kind === ERROR_KIND.BALANCE) return { action: 'fail', reason: '账户余额或计费问题' };
  if (kind === ERROR_KIND.BAD_REQUEST) return { action: 'fail', reason: '请求参数被拒绝' };
  if (kind === ERROR_KIND.EMPTY) {
    return attempt < p.maxAttempts
      ? { action: 'retry', delayMs: p.baseDelayMs, reason: '空响应，有限重试' }
      : { action: 'fail', reason: '连续空响应' };
  }
  if (kind === ERROR_KIND.TRUNCATED) {
    // Do not split at the temporal midpoint; the caller chooses a subtitle, page-change, or topic boundary.
    return attempt < p.maxAttempts
      ? { action: 'split', reason: '输出截断，按证据边界切分' }
      : { action: 'fail', reason: '切分后仍无法完成' };
  }
  if (attempt >= p.maxAttempts) {
    return { action: 'fail', reason: `重试 ${attempt} 次仍失败` };
  }

  const base = kind === ERROR_KIND.RATE_LIMIT
    ? Math.max(p.baseDelayMs, 2000)
    : kind === ERROR_KIND.SERVER
      ? p.baseDelayMs * 2
      : p.baseDelayMs;
  const exp = Math.min(p.maxDelayMs, base * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.round(exp * p.jitterRatio * (Math.random() * 2 - 1));
  return { action: 'retry', delayMs: Math.max(0, exp + jitter), reason: `${kind}` };
}

/** Read the Retry-After header in either delta-seconds or HTTP-date form. */
function parseRetryAfter(value, nowMs = Date.now()) {
  if (value == null || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(String(value));
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return null;
}

module.exports = { DEFAULT_POLICY, classifyError, nextAction, parseRetryAfter };
