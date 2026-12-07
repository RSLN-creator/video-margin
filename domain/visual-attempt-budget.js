'use strict';

/**
 * 配图尝试上限：同一个知识点最多试几次取图，超了就转为简洁文字讲解。
 *
 * 这是产品要求，不是技术限制。用户的原意：
 *   "如果一个地方适合示意图但是没法有，你就可以上限比如说 n 次就不尝试插图，
 *    而是简洁描述转为文字讲解这段"
 *
 * 为什么需要它：
 *   取图可能是"搜索免费但慢 / 下载可能失效 / 许可可能不明"的长链路。
 *   对一个知识点反复重试，会同时浪费配额、时间与用户注意力，
 *   而收益趋近于零——如果三次都拿不到，第四次大概率也拿不到。
 *
 * 不可违反的约束：
 *   - **必须真的放弃**，不能"再试一次"式地无限重试。超限后返回明确信号，
 *     由上层把正文转为文字讲解而不是留一个空洞。
 *   - 计数按**知识点**（topicKey）而不是按任务：同一知识点在多个片段里被讲到时，
 *     应当共用同一份配额，否则换一段就重新开始，等于没有上限。
 *   - 计数只在**真的尝试过**时增加。字典查不到、许可未配置这类"没试"的情况不该消耗配额——
 *     否则用户配好密钥后才发现配额已经被空转耗光。
 *   - 不持久化到磁盘：这是会话级熔断器，重启后重置是合理行为
 *     （重启往往意味着用户又愿意等了）。持久化反而会让"昨天试过了"
 *     阻止今天再试，那不是用户想要的。
 *   - 不 require obsidian，不读 DOM，可离线穷举测试。
 */

/** 默认上限。3 次覆盖"换一个检索词 / 换一页 / 换一条候选"的常见组合。 */
const DEFAULT_MAX_ATTEMPTS = 3;

/** 尝试结果分类。只有前两类消耗配额。 */
const ATTEMPT_OUTCOME = Object.freeze({
  /** 真的发出了搜索/下载请求 */
  TRIED: 'tried',
  /** 真的产出了可用资产 */
  SUCCEEDED: 'succeeded',
  /** 未尝试：能力未配置、需求不成立、已取消 */
  SKIPPED: 'skipped',
});

class VisualAttemptBudget {
  /**
   * @param {object} [options]
   * @param {number} [options.maxAttempts] 每个知识点允许的尝试次数
   * @param {number} [options.maxTopics] 最多记多少个知识点（防无界增长）
   */
  constructor({ maxAttempts = DEFAULT_MAX_ATTEMPTS, maxTopics = 200 } = {}) {
    const limit = Math.trunc(Number(maxAttempts));
    this.maxAttempts = Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_MAX_ATTEMPTS;
    this.maxTopics = Number.isFinite(maxTopics) && maxTopics > 0 ? Math.trunc(maxTopics) : 200;
    /** topicKey → { attempts, succeeded, lastReason } */
    this.topics = new Map();
  }

  /** 取（或建）某知识点的计数。超 maxTopics 时淘汰最早的，避免无界增长。 */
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
   * 还能不能试。
   *
   * 已经成功过的知识点直接返回 false：图已经有了，不该再取第二张。
   * 这不是"配额用完"，是"没必要"——两种原因必须能区分，否则 UI 会给错提示。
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
   * 记账。
   *
   * @param {string} topicKey
   * @param {object} result
   * @param {string} result.outcome ATTEMPT_OUTCOME 之一
   * @param {string} [result.reason] 失败原因，用于转文字讲解时说明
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
    // SKIPPED 不消耗配额：没真试过就不该算数
    this.topics.set(key, item);
    return this.canAttempt(key);
  }

  /** 该知识点是否已放弃（配额尽且未成功）。上层据此转文字讲解。 */
  shouldFallbackToText(topicKey) {
    const status = this.canAttempt(topicKey);
    return status.exhausted;
  }

  /** 快照，供 UI 显示"这个知识点试了 3 次，已转为文字讲解"。 */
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

  /** 释放内存（dispose 时调用）。 */
  clear() {
    this.topics.clear();
  }
}

/**
 * 给"放弃配图"的正文生成简洁文字讲解提示。
 *
 * 为什么不只是删掉图片需求：用户明确要求"转为文字讲解这段"。
 * 留白会让读者以为漏看；写一大段道歉则是噪音。
 * 这里给的是一句可读的说明 + 建议的补充方向，让读者知道该自己脑补什么。
 *
 * @param {object} input
 * @param {string} input.topic 知识点名
 * @param {string} [input.reason] 最后一次失败原因
 * @param {number} [input.attempts]
 */
function buildTextFallbackNote({ topic = '', reason = '', attempts = 0 } = {}) {
  const name = String(topic || '').trim() || '此处示意';
  const why = String(reason || '').trim();
  const tried = Number.isFinite(attempts) && attempts > 0 ? `已尝试 ${attempts} 次` : '未能取得';
  const suffix = why ? `（${why}）` : '';
  // 一句话说清三件事：这里本来要图、为什么没有、读者该怎么读
  return `> **${name}**：${tried}取图未果${suffix}。以下以文字说明该示意内容，请结合正文与视频回看理解。`;
}

module.exports = {
  DEFAULT_MAX_ATTEMPTS,
  ATTEMPT_OUTCOME,
  VisualAttemptBudget,
  buildTextFallbackNote,
};
