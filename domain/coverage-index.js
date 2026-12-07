'use strict';

/**
 * 课程覆盖索引：判断"这段视频的这个时间范围，是不是已经记过了"。
 *
 * 这个模块是什么：**纯判定逻辑**。不读盘、不发请求、不碰 Obsidian。
 * 它只回答一个问题：给定一个新片段和一组已提交的覆盖记录，
 * 这段内容属于「已覆盖」「部分重叠」还是「全新」。
 *
 * 关键数据流：
 *   已提交任务 commit 成功后 → 写入 coverage 记录（courseId + targetPath + range）
 *   新片段 ingest 时        → findCovering() 查重叠 → 决定 skip / merge / create
 *
 * 不可违反的约束：
 *   - 任务幂等与课程覆盖去重是两件事：
 *       幂等 = 同一个 jobId 重放不重复写（由 jobStore 的 jobId 命中保证）
 *       覆盖 = 不同 session 采到同一段课程不重复追加（由本模块保证）
 *   - 只认「已提交」的记录。失败 / BLOCKED / 未提交的任务绝不能提前算作已覆盖，
 *     否则用户会永久丢掉那一段。
 *   - 媒体身份与目标笔记都必须相同才可能判重；不同分P、不同笔记永不判重。
 *   - 相邻但不同的片段不能判重（接缝处两段本身重叠率为 0，靠这个自然分开）。
 *   - 不改写原始时间：覆盖记录只存原始毫秒，匹配容差只用于判定，不写回。
 */

/**
 * 判定阈值。
 *
 * 依据 `docs/p2-replay-measurement.md` 的实测：
 *   - 同一逻辑位置跨轮重叠率 95.75%–100%，均值 98.14%
 *   - 跨轮起点偏差 P95 = 2299ms，最大 2382ms
 *
 * 取 0.90 而不是把阈值钉在实测最大值上：
 * 实测抖动主要来自起播相位，换机器或换负载就可能超；
 * 0.90 低于实测最小值 0.9575，留出余量，同时远高于任意"相邻但不同"片段的重叠率（0）。
 */
const DEFAULT_THRESHOLD = 0.9;

/** 相邻段判定：两段之间间隔小于这个值，视为连续而非重复。 */
const ADJACENT_GAP_MS = 1000;

/**
 * 两段的重叠率。
 *
 * 用 `intersection / min(durationA, durationB)` 而不是并集：
 * 短片段完全落在长片段内时，这正是"被覆盖"的语义，并集算法会低估。
 */
function overlapRatio(a, b) {
  if (!a || !b) return 0;
  const startA = Number(a.startMs);
  const endA = Number(a.endMs);
  const startB = Number(b.startMs);
  const endB = Number(b.endMs);
  if (![startA, endA, startB, endB].every(Number.isFinite)) return 0;
  const durA = endA - startA;
  const durB = endB - startB;
  if (durA <= 0 || durB <= 0) return 0;
  const inter = Math.max(0, Math.min(endA, endB) - Math.max(startA, startB));
  return inter / Math.min(durA, durB);
}

/** 两段是否相邻（同一轮播放里的连续片段）。 */
function isAdjacent(a, b) {
  if (!a || !b) return false;
  const gap1 = Math.abs(Number(b.startMs) - Number(a.endMs));
  const gap2 = Math.abs(Number(a.startMs) - Number(b.endMs));
  return gap1 <= ADJACENT_GAP_MS || gap2 <= ADJACENT_GAP_MS;
}

/** 覆盖记录的稳定键：媒体身份 + 目标笔记。两者都相同才可能互相覆盖。 */
function coverageKey({ media, targetPath }) {
  const sourceKey = String(media?.sourceKey || '');
  const path = String(targetPath || '');
  if (!sourceKey) throw new Error('覆盖记录缺少 media.sourceKey');
  if (!path) throw new Error('覆盖记录缺少 targetPath');
  return `${sourceKey}::${path}`;
}

/**
 * 查询新片段是否已被覆盖。
 *
 * @param {object} args
 * @param {object} args.segment    { media, targetPath, range }
 * @param {Array}  args.records    已提交的覆盖记录 [{ key, startMs, endMs, jobId, committedAtMs }]
 * @param {number} [args.threshold]
 * @returns {{status:'new'|'covered'|'partial', best:object|null, ratio:number, reason:string}}
 */
function findCovering({ segment, records = [], threshold = DEFAULT_THRESHOLD }) {
  const range = segment?.range;
  if (!range || !Number.isFinite(range.startMs) || !Number.isFinite(range.endMs)) {
    return { status: 'new', best: null, ratio: 0, reason: '片段缺少有效时间范围' };
  }
  let key;
  try {
    key = coverageKey(segment);
  } catch (e) {
    // 缺身份就不判重：宁可重复一次，也不能把不同课程错判成同一段
    return { status: 'new', best: null, ratio: 0, reason: e.message };
  }

  let best = null;
  let bestRatio = 0;
  for (const rec of records) {
    if (!rec || rec.key !== key) continue;
    const recRange = { startMs: Number(rec.startMs), endMs: Number(rec.endMs) };
    if (!Number.isFinite(recRange.startMs) || !Number.isFinite(recRange.endMs)) continue;
    // 相邻段是连续播放的正常切分，不是重复
    if (isAdjacent(range, recRange)) continue;
    const ratio = overlapRatio(range, recRange);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = rec;
    }
  }

  if (!best) {
    return { status: 'new', best: null, ratio: 0, reason: '没有同课程同笔记的已提交记录' };
  }
  if (bestRatio >= threshold) {
    return { status: 'covered', best, ratio: bestRatio, reason: `与已提交片段重叠 ${(bestRatio * 100).toFixed(1)}%` };
  }
  if (bestRatio > 0) {
    return { status: 'partial', best, ratio: bestRatio, reason: `部分重叠 ${(bestRatio * 100).toFixed(1)}%，保留新增内容` };
  }
  return { status: 'new', best: null, ratio: 0, reason: '无重叠' };
}

/**
 * 把一次提交写入覆盖记录（纯函数，返回新数组）。
 *
 * 只在**提交成功之后**调用。失败、BLOCKED、未提交一律不写——
 * 否则那一段会被误判为已覆盖，用户永久丢掉内容。
 */
function appendCoverage(records = [], { media, targetPath, range, jobId, committedAtMs = 0 }) {
  const key = coverageKey({ media, targetPath });
  const startMs = Number(range?.startMs);
  const endMs = Number(range?.endMs);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error('覆盖记录的时间范围非法');
  }
  // 同一 jobId 只记一次：提交恢复路径可能重复调用
  if (records.some((r) => r.jobId === jobId)) return records.slice();
  return records.concat([{ key, startMs, endMs, jobId, committedAtMs }]).sort((a, b) => a.startMs - b.startMs);
}

/** 覆盖记录里该键的全部区间，供 UI/诊断展示。 */
function coveredRanges(records = [], { media, targetPath }) {
  let key;
  try { key = coverageKey({ media, targetPath }); } catch (e) { return []; }
  return records.filter((r) => r.key === key).map((r) => ({ startMs: r.startMs, endMs: r.endMs, jobId: r.jobId }));
}

module.exports = {
  DEFAULT_THRESHOLD,
  ADJACENT_GAP_MS,
  overlapRatio,
  isAdjacent,
  coverageKey,
  findCovering,
  appendCoverage,
  coveredRanges,
};
