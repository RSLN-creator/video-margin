'use strict';

/**
 * 重试策略：把 HTTP/网络错误分类成明确动作。
 *
 * 这个模块是什么：纯函数 classifyError + nextAction，不发起请求。
 *
 * 关键数据流：异常或响应 → classifyError → nextAction → JobQueue 决定
 * 退避、切分、或终止。
 *
 * 不可违反的约束：
 *   - 401/402 立即停止，绝不无限重试消耗额度。
 *   - 429 尊重 Retry-After；5xx 带随机抖动。
 *   - 每次重试有次数与总等待上限；超过即 FAILED 并保留，不删除。
 *   - 截断不按时间二分——返回 SPLIT_BY_EVIDENCE，切点由调用方按证据边界选。
 *
 * 与调用方的分工（重要）：本模块只回答"下一步做什么动作"，
 * 不决定任务最终状态。网络/超时/5xx/429 这类"环境暂时不可用"耗尽自动重试后，
 * 调用方（pipeline-coordinator）会把任务置为 BLOCKED 而不是 FAILED——
 * 课堂内容没坏，只是连不上，判成终态会让网络恢复后也无人继续。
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
 * @param {string} [input.code] 网络层错误码（如 ECONNRESET、ETIMEDOUT）
 * @param {boolean} [input.timeout] 是否超时
 * @param {string} [input.message] 原始错误消息（仅用于识别，不参与分支外的推断）
 * @param {number} [input.retryAfterMs]
 * @param {string} [input.finishReason]
 * @param {boolean} [input.empty] 是否空响应
 * @param {boolean} [input.cancelled] 是否用户取消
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
 * 决定下一步动作。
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
    // 不按时间二分；由调用方按字幕/换页/主题边界切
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

/** 读取 Retry-After 头，支持秒数与日期两种格式。 */
function parseRetryAfter(value, nowMs = Date.now()) {
  if (value == null || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(String(value));
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return null;
}

module.exports = { DEFAULT_POLICY, classifyError, nextAction, parseRetryAfter };
