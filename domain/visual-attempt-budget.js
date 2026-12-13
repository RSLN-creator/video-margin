'use strict';

/**
 * Visual-attempt budget: limit image retrieval attempts per knowledge point and switch to a concise text explanation when exhausted.
 *
 * This is a product requirement, not a technical limitation. The user's intent was:
 *   "When a topic would benefit from a diagram but no suitable image is available, try at most n times and then stop requesting images
 *    and explain the topic concisely in text instead."
 *
 * Why this is needed:
 *   Image retrieval is a multi-stage process: search may be free but slow, downloads may fail, and licenses may be unclear.
 *   Repeated attempts for one topic waste quota, time, and user attention,
 *   while expected benefit approaches zero; if three attempts fail, a fourth is unlikely to succeed.
 *
 * Invariants:
 * - Stop for real; do not retry indefinitely. When the limit is reached, return an explicit signal
 *   so the caller can replace the missing image with a text explanation rather than leaving a gap.
 * - Count by knowledge point (topicKey), not by job. When the same topic appears in multiple segments,
 *   all segments share one budget; resetting the counter for each segment would make the limit ineffective.
 * - Increment the counter only when an attempt actually occurs. Missing dictionary entries or unconfigured license support are not attempts
 *   and must not consume the budget; otherwise users could configure credentials only to find that the budget was already exhausted.
 * - Do not persist this counter to disk. It is a session-level circuit breaker, so resetting it after restart is reasonable
 *   because restarting often means the user is willing to try again. Persistence would let yesterday's attempts
 *   prevent a new attempt today, which is not the intended behavior.
 * - Do not require Obsidian or read the DOM; the logic must support exhaustive offline tests.
 */

/** Default limit. Three attempts cover common variations: another query, another page, or another candidate. */
const DEFAULT_MAX_ATTEMPTS = 3;

/** Attempt outcomes. Only the first two outcomes consume budget. */
const ATTEMPT_OUTCOME = Object.freeze({
  /** A search or download request was actually sent. */
  TRIED: 'tried',
  /** A usable asset was actually produced. */
  SUCCEEDED: 'succeeded',
  /** No attempt occurred: capability not configured, no valid need, or cancellation. */
  SKIPPED: 'skipped',
});

class VisualAttemptBudget {
  /**
   * @param {object} [options]
   * @param {number} [options.maxAttempts] Maximum number of attempts allowed per knowledge point.
   * @param {number} [options.maxTopics] Maximum number of topics retained to prevent unbounded growth.
   */
  constructor({ maxAttempts = DEFAULT_MAX_ATTEMPTS, maxTopics = 200 } = {}) {
    const limit = Math.trunc(Number(maxAttempts));
    this.maxAttempts = Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_MAX_ATTEMPTS;
    this.maxTopics = Number.isFinite(maxTopics) && maxTopics > 0 ? Math.trunc(maxTopics) : 200;
    /** topicKey → { attempts, succeeded, lastReason } */
    this.topics = new Map();
  }

  /** Get or create a topic counter. Evict the oldest entry when maxTopics is exceeded to prevent unbounded growth. */
  entry(topicKey) {
    const key = String(topicKey || '').trim() || '(unnamed)';
    let item = this.topics.get(key);
    if (!item) {
      if (this.topics.size >= this.maxTopics) {
        const oldest = this.topics.keys().next().value;
        if (oldest !== undefined) this.topics.delete(oldest);
      }
      item = { attempts: 0, succeeded: false, lastReason: '' };
      this.topics.set(key, item);
    }
    return { key, item };
  }

  /**
   * Determine whether another attempt is allowed.
   *
   * Return false immediately for a topic that already succeeded; an image exists and a second one should not be fetched.
   * This means "not needed", not "budget exhausted". Keep the reasons distinct so the UI can show the correct message.
   *
   * @returns {{allowed:boolean, reason:string, attempts:number, remaining:number, exhausted:boolean}}
   */
  canAttempt(topicKey) {
    const { item } = this.entry(topicKey);
    const remaining = Math.max(0, this.maxAttempts - item.attempts);
    if (item.succeeded) {
      return {
        allowed: false, reason: 'already-succeeded', attempts: item.attempts, remaining, exhausted: false,
      };
    }
    if (remaining <= 0) {
      return {
        allowed: false, reason: 'exhausted', attempts: item.attempts, remaining: 0, exhausted: true,
      };
    }
    return { allowed: true, reason: '', attempts: item.attempts, remaining, exhausted: false };
  }

  /**
   * Record an attempt.
   *
   * @param {string} topicKey
   * @param {object} result
   * @param {string} result.outcome One of the ATTEMPT_OUTCOME values.
   * @param {string} [result.reason] Failure reason, used when explaining why the output switched to text.
   */
  record(topicKey, { outcome, reason = '' } = {}) {
    const { key, item } = this.entry(topicKey);
    if (outcome === ATTEMPT_OUTCOME.TRIED) {
      item.attempts += 1;
      item.lastReason = String(reason || '');
    } else if (outcome === ATTEMPT_OUTCOME.SUCCEEDED) {
      item.attempts += 1;
      item.succeeded = true;
      item.lastReason = '';
    }
    // SKIPPED does not consume budget because no attempt actually occurred.
    this.topics.set(key, item);
    return this.canAttempt(key);
  }

  /** Whether the topic has been abandoned because its budget is exhausted without success; the caller uses this to switch to text. */
  shouldFallbackToText(topicKey) {
    const status = this.canAttempt(topicKey);
    return status.exhausted;
  }

  /** Snapshot for the UI, such as showing that a topic reached three attempts and was switched to a text explanation. */
  snapshot() {
    return {
      maxAttempts: this.maxAttempts,
      topics: [...this.topics.entries()].map(([topicKey, item]) => ({
        topicKey,
        attempts: item.attempts,
        succeeded: item.succeeded,
        exhausted: !item.succeeded && item.attempts >= this.maxAttempts,
        lastReason: item.lastReason,
      })),
    };
  }

  /** Release in-memory state during dispose. */
  clear() {
    this.topics.clear();
  }
}

/**
 * Build a concise text-explanation hint for a note section where image retrieval was abandoned.
 *
 * Do not merely remove the image request: the user explicitly asked for the topic to be explained in text instead.
 * Leaving a blank space looks like missing content, while a long apology adds noise.
 * Return one readable explanation plus a suggested direction for elaboration, so readers know what the text should cover.
 *
 * @param {object} input
 * @param {string} input.topic Knowledge-point name.
 * @param {string} [input.reason] Reason for the final failed attempt.
 * @param {number} [input.attempts]
 */
function buildTextFallbackNote({ topic = '', reason = '', attempts = 0 } = {}) {
  const name = String(topic || '').trim() || '此处示意';
  const why = String(reason || '').trim();
  const tried = Number.isFinite(attempts) && attempts > 0 ? `已尝试 ${attempts} 次` : '未能取得';
  const suffix = why ? `（${why}）` : '';
  // State three things in one sentence: an image was originally requested, why none is available, and how the reader should interpret the section.
  return `> **${name}**：${tried}取图未果${suffix}。以下以文字说明该示意内容，请结合正文与视频回看理解。`;
}

module.exports = {
  DEFAULT_MAX_ATTEMPTS,
  ATTEMPT_OUTCOME,
  VisualAttemptBudget,
  buildTextFallbackNote,
};
