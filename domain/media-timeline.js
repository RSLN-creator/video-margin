'use strict';

/**
 * 媒体时间轴：把播放采样、字幕区间、截图时刻统一到同一套整数毫秒。
 *
 * 这个模块是什么：跳播检测、有效观看区间合并、覆盖率计算。
 *
 * 关键数据流：播放采样 (mediaMs, playing, seeking) → markWatched → 区间并集
 * → coverage。跳播不产生观看时间；倍速播放按媒体时间计，不按墙上时钟。
 *
 * 不可违反的约束：
 *   - 只处理整数毫秒，不接收浮点秒、不读取 Date.now()。
 *   - 覆盖率是区间并集，不是首尾差——拖进度条不能刷覆盖率。
 *   - 本模块不依赖 Obsidian、DOM、网络。
 */

const { requireMediaMs } = require('../contracts');

/** 把 [a,b] 并入已排序且互不重叠的区间列表，返回新区间列表。 */
function mergeRange(ranges, startMs, endMs) {
  requireMediaMs(startMs, 'startMs');
  requireMediaMs(endMs, 'endMs');
  if (endMs <= startMs) return ranges.slice();
  const all = [...ranges, { startMs, endMs }].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out = [];
  for (const range of all) {
    const tail = out[out.length - 1];
    if (tail && range.startMs <= tail.endMs) {
      tail.endMs = Math.max(tail.endMs, range.endMs);
    } else {
      out.push({ startMs: range.startMs, endMs: range.endMs });
    }
  }
  return out;
}

/** 区间并集的总长度。 */
function totalMs(ranges) {
  return ranges.reduce((sum, r) => sum + Math.max(0, r.endMs - r.startMs), 0);
}

/**
 * 覆盖率百分比。
 * durationMs 为 0（尚未读到元数据）时返回 0，不返回 Infinity 或 NaN。
 */
function coveragePercent(ranges, durationMs) {
  if (!Number.isInteger(durationMs) || durationMs <= 0) return 0;
  const covered = totalMs(ranges);
  return Math.min(100, Math.round((covered / durationMs) * 10000) / 100);
}

/**
 * 播放采样状态机。区分三种采样：
 *   - 正常推进：把 [上一采样, 本次] 记为已观看；
 *   - 跳播（seeking 或时间跳变）：切断，不记录跨越的那一段；
 *   - 暂停：不推进，也不记观看。
 *
 * 跳变判定沿用现有 tolerance 语义：媒体时间前进超过 elapsed×rate+容差即视为跳播。
 */
class MediaTimeline {
  constructor({ durationMs = 0, toleranceMs = 1250, settleMs = 2000 } = {}) {
    this.durationMs = Number.isInteger(durationMs) && durationMs > 0 ? durationMs : 0;
    this.toleranceMs = toleranceMs;
    this.settleMs = settleMs;
    this.watched = [];
    this.lastSample = null;
    this.fingerprint = null;
    this.naturallyEnded = false;
    this.startedWallClockMs = null;
    this.seekPending = false;
    this.continuousAfterSeekMs = 0;
    this.onFingerprintChange = null;
  }

  /**
   * 媒体源变化（切分 P、换视频）。必须清空已观看区间，
   * 否则两门课的覆盖率会混在一起。
   */
  setFingerprint(sourceKey) {
    if (this.fingerprint === sourceKey) return false;
    this.fingerprint = sourceKey;
    this.watched = [];
    this.lastSample = null;
    this.naturallyEnded = false;
    this.startedWallClockMs = null;
    this.seekPending = false;
    this.continuousAfterSeekMs = 0;
    if (typeof this.onFingerprintChange === 'function') this.onFingerprintChange(sourceKey);
    return true;
  }

  /**
   * 推入一次采样。
   * @param {{tMs:number, playing:boolean, seeking?:boolean, ended?:boolean, rate?:number, wallClockMs?:number}} sample
   * @returns {{seeked:boolean, watched:boolean, ended:boolean}}
   */
  push(sample) {
    requireMediaMs(sample?.tMs, 'tMs');
    const tMs = Math.min(this.durationMs || sample.tMs, sample.tMs);
    const prev = this.lastSample;
    const rate = Number.isFinite(sample.rate) && sample.rate > 0 ? sample.rate : 1;
    const elapsedMs = prev && Number.isFinite(sample.wallClockMs) && Number.isFinite(prev.wallClockMs)
      ? sample.wallClockMs - prev.wallClockMs
      : null;

    let seeked = false;
    if (sample.seeking) {
      seeked = true;
    } else if (prev) {
      const forward = tMs - prev.tMs;
      const budget = elapsedMs === null ? null : elapsedMs * rate + this.toleranceMs;
      if (forward < -1 || (budget !== null && forward > budget)) seeked = true;
    }

    if (seeked) {
      this.seekPending = true;
      this.continuousAfterSeekMs = 0;
      this.lastSample = { tMs, wallClockMs: sample.wallClockMs };
      return { seeked: true, watched: false, ended: false };
    }

    let watched = false;
    const deltaMs = prev ? Math.max(0, tMs - prev.tMs) : 0;
    if (sample.playing && this.startedWallClockMs == null && Number.isFinite(sample.wallClockMs)) {
      this.startedWallClockMs = sample.wallClockMs;
    }
    // HTMLMediaElement 播放到结尾时 ended=true 且 playing=false。
    // 最后一次正常播放采样到 ended 帧之间仍是实际播放区间，不能漏算；
    // 但 seekPending 时的 ended 帧不能把拖动跨越区间伪装成观看。
    const endedAfterContinuousPlayback = sample.ended && !this.seekPending;
    if (prev && (sample.playing || endedAfterContinuousPlayback) && !prev.seeking && deltaMs > 0) {
      this.watched = mergeRange(this.watched, prev.tMs, tMs);
      watched = true;
    }
    // 跳播后必须连续播放足够久，才认为播放位置已经可信；
    // 否则"拖到结尾"会被误判成自然结束。
    if (this.seekPending) {
      this.continuousAfterSeekMs = (this.continuousAfterSeekMs || 0) + (watched ? deltaMs : 0);
      if (this.continuousAfterSeekMs >= this.settleMs) this.seekPending = false;
    }
    this.lastSample = { tMs, wallClockMs: sample.wallClockMs, seeking: Boolean(sample.seeking) };

    // 只有连续推进到结尾才算自然结束；跳播后立刻 ended 不算。
    if (sample.ended && !seeked && !this.seekPending) this.naturallyEnded = true;
    return { seeked: false, watched, ended: Boolean(sample.ended) };
  }

  /** 当前覆盖百分比。 */
  coverage() {
    return coveragePercent(this.watched, this.durationMs || this.lastSample?.tMs || 0);
  }

  snapshot() {
    return {
      durationMs: this.durationMs,
      watched: this.watched.map((r) => ({ startMs: r.startMs, endMs: r.endMs })),
      naturallyEnded: this.naturallyEnded,
      fingerprint: this.fingerprint,
      startedWallClockMs: this.startedWallClockMs,
    };
  }

  restore(state) {
    if (!state || typeof state !== 'object') return;
    if (Number.isInteger(state.durationMs) && state.durationMs >= 0) this.durationMs = state.durationMs;
    this.watched = Array.isArray(state.watched)
      ? state.watched
        .filter((r) => Number.isInteger(r?.startMs) && Number.isInteger(r?.endMs) && r.endMs >= r.startMs)
        .map((r) => ({ startMs: r.startMs, endMs: r.endMs }))
        .sort((a, b) => a.startMs - b.startMs)
      : [];
    this.naturallyEnded = Boolean(state.naturallyEnded);
    this.fingerprint = typeof state.fingerprint === 'string' ? state.fingerprint : null;
    this.startedWallClockMs = Number.isFinite(state.startedWallClockMs) ? state.startedWallClockMs : null;
    this.lastSample = null;
  }
}

module.exports = { MediaTimeline, mergeRange, totalMs, coveragePercent };
