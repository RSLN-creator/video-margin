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
 * 单段允许被"忽略"的未覆盖毫秒上限。
 *
 * 为什么单独加这一条，而不是只靠 0.90 的重叠率：
 * 重叠率是**归一化**的（intersection / min(duration)），它会把"绝对新增量"藏起来。
 * 对一个 30 秒窗口来说，重叠率 0.90 意味着整整 3 秒的内容可以被判成"已覆盖"而丢掉。
 * 实测重播抖动最大 2382ms（见 docs/p2-replay-measurement.md），
 * 所以 3 秒的新增内容与抖动处在同一量级，只看比例无法区分"抖了一下"和"多了三秒"。
 *
 * 取值 2500ms 的依据：
 *   - 覆盖实测最大抖动 2382ms（P95 = 2299ms），留 ~120ms 余量即可覆盖真实重播；
 *   - 低于 3000ms，使"回拖 3 秒而多讲 3 秒"这种情况落入 partial，
 *     走增量写作而不是被判定为已覆盖。
 *
 * 这条不能替代重叠率：两者是"比例像不像同一段"和"到底少写多少内容"两个不同维度，
 * 任何一条不满足都退回 partial，宁可多生成一次也不丢内容。
 */
const MAX_UNCOVERED_MS = 2500;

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
 * 新片段里**没有被任何已提交记录覆盖**的毫秒数。
 *
 * 按并集计算：两段已提交记录若首尾相接，它们之间不该算成缺口。
 * 这是与 overlapRatio 并列的第二个判据——比例告诉你"像不像同一段"，
 * 这个告诉你"到底有多少内容是新的"。
 */
function uncoveredRanges(range, records = []) {
  const start = Number(range?.startMs);
  const end = Number(range?.endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];

  const spans = records
    .map((r) => [Number(r?.startMs), Number(r?.endMs)])
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .map(([s, e]) => [Math.max(s, start), Math.min(e, end)])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  // 合并并集，避免重复/嵌套/首尾相接的历史记录制造虚假缺口。
  const merged = [];
  for (const [from, to] of spans) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }

  const gaps = [];
  let cursor = start;
  for (const [from, to] of merged) {
    if (from > cursor) gaps.push({ startMs: cursor, endMs: from });
    cursor = Math.max(cursor, to);
  }
  if (cursor < end) gaps.push({ startMs: cursor, endMs: end });
  return gaps.filter((gap) => gap.endMs > gap.startMs);
}

/** 返回新片段中未被任何已提交记录覆盖的毫秒数。 */
function uncoveredMs(range, records = []) {
  return uncoveredRanges(range, records)
    .reduce((sum, gap) => sum + gap.endMs - gap.startMs, 0);
}

/**
 * 查询新片段是否已被覆盖。
 *
 * @param {object} args
 * @param {object} args.segment    { media, targetPath, range }
 * @param {Array}  args.records    已提交的覆盖记录 [{ key, startMs, endMs, jobId, committedAtMs }]
 * @param {number} [args.threshold]
 * @param {number} [args.maxUncoveredMs]
 * @returns {{status:'new'|'covered'|'partial', best:object|null, ratio:number, reason:string, uncoveredMs:number}}
 */
function findCovering({ segment, records = [], threshold = DEFAULT_THRESHOLD, maxUncoveredMs = MAX_UNCOVERED_MS }) {
  const range = segment?.range;
  if (!range || !Number.isFinite(range.startMs) || !Number.isFinite(range.endMs)) {
    return { status: 'new', best: null, ratio: 0, reason: '片段缺少有效时间范围', uncoveredMs: 0, uncoveredRanges: [] };
  }
  let key;
  try {
    key = coverageKey(segment);
  } catch (e) {
    // 缺身份就不判重：宁可重复一次，也不能把不同课程错判成同一段
    return { status: 'new', best: null, ratio: 0, reason: e.message, uncoveredMs: 0, uncoveredRanges: [] };
  }

  // 同一键下的全部记录，参与"未覆盖量"的并集计算
  const sameKey = records.filter((rec) => rec && rec.key === key);
  const uncovered = uncoveredRanges(range, sameKey);
  const gap = uncovered.reduce((sum, span) => sum + span.endMs - span.startMs, 0);

  let best = null;
  let bestRatio = 0;
  for (const rec of sameKey) {
    const recRange = { startMs: Number(rec.startMs), endMs: Number(rec.endMs) };
    if (!Number.isFinite(recRange.startMs) || !Number.isFinite(recRange.endMs)) continue;
    const ratio = overlapRatio(range, recRange);
    // 仅当两段完全不相交时，才把首尾相邻视作正常连续播放。
    // 有实际交集的记录仍必须参与并集覆盖判定（例如两条相邻记录合起来覆盖全段）。
    if (ratio === 0 && isAdjacent(range, recRange)) continue;
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = rec;
    }
  }

  if (!best) {
    return { status: 'new', best: null, ratio: 0, reason: '没有同课程同笔记的已提交记录', uncoveredMs: gap, uncoveredRanges: uncovered };
  }
  // 两个条件同时满足才算"这一遍不用写"：
  //   1. 比例上像同一段（ratio >= threshold）
  //   2. 实际没有可写的新内容（gap <= maxUncoveredMs）
  // 只有 1 成立时仍然有内容会丢，必须退回 partial 走增量写作。
  // 多条已提交记录的区间并集可能完整覆盖查询，但单条记录都达不到比例阈值。
  // gap===0 是更强的事实证明：没有任何新时间片，不应误判成 partial。
  if (gap === 0 || (bestRatio >= threshold && gap <= maxUncoveredMs)) {
    return {
      status: 'covered',
      best,
      ratio: bestRatio,
      reason: gap === 0
        ? `已提交记录的区间并集完整覆盖本段（${sameKey.length} 条记录）`
        : `与已提交片段重叠 ${(bestRatio * 100).toFixed(1)}%，未覆盖 ${gap}ms`,
      uncoveredMs: gap,
      uncoveredRanges: uncovered,
    };
  }
  if (bestRatio > 0 || gap > 0) {
    const why = bestRatio >= threshold
      ? `重叠 ${(bestRatio * 100).toFixed(1)}% 但仍有 ${gap}ms 未覆盖内容`
      : `部分重叠 ${(bestRatio * 100).toFixed(1)}%`;
    return { status: 'partial', best, ratio: bestRatio, reason: `${why}，保留新增内容`, uncoveredMs: gap, uncoveredRanges: uncovered };
  }
  return { status: 'new', best: null, ratio: 0, reason: '无重叠', uncoveredMs: 0, uncoveredRanges: uncovered };
}

/**
 * Still-active tasks are not committed coverage, but they must prevent a second
 * capture/generation for the same interval while the first task is in flight.
 * BLOCKED / FAILED / CANCELLED are deliberately excluded so they remain visible
 * and recoverable instead of being mistaken for successfully handled content.
 */
const IN_FLIGHT_JOB_STATUSES = Object.freeze([
  'captured',
  'persisted',
  'queued',
  'generating',
  'generated',
  'committing',
]);

function isInFlightJobStatus(status) {
  return IN_FLIGHT_JOB_STATUSES.includes(status);
}

/**
 * Find an overlapping task that is still being processed.
 *
 * The returned decision uses the same conservative overlap + uncovered-time
 * thresholds as committed coverage. A partial overlap remains partial and must
 * not discard new lesson content.
 */
function findInFlightCovering({
  segment,
  jobs = [],
  threshold = DEFAULT_THRESHOLD,
  maxUncoveredMs = MAX_UNCOVERED_MS,
}) {
  let key;
  try {
    key = coverageKey(segment);
  } catch (error) {
    return {
      status: 'new',
      best: null,
      ratio: 0,
      reason: error.message,
      uncoveredMs: 0,
    };
  }

  const sourceKey = String(segment?.media?.sourceKey || '');
  const targetPath = String(segment?.targetPath || '');
  if (!sourceKey || !targetPath) {
    return {
      status: 'new',
      best: null,
      ratio: 0,
      reason: '缺少媒体身份或目标笔记，不能匹配处理中任务',
      uncoveredMs: 0,
    };
  }

  const records = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => isInFlightJobStatus(job?.status)
      && job?.media?.sourceKey === sourceKey
      && job?.targetPath === targetPath)
    .map((job) => ({
      key,
      startMs: job?.range?.startMs,
      endMs: job?.range?.endMs,
      jobId: job?.jobId,
      status: job?.status,
      job,
    }));

  const decision = findCovering({ segment, records, threshold, maxUncoveredMs });
  return {
    ...decision,
    best: decision.best
      ? { ...decision.best, job: decision.best.job }
      : null,
  };
}

/**
 * 把一次提交写入覆盖记录（纯函数，返回新数组）。
 *
 * 只在**提交成功之后**调用。失败、BLOCKED、未提交一律不写——
 * 否则那一段会被误判为已覆盖，用户永久丢掉内容。
 */
function appendCoverage(records = [], { media, targetPath, range, jobId, parentJobId = null, committedAtMs = 0 }) {
  const key = coverageKey({ media, targetPath });
  const startMs = Number(range?.startMs);
  const endMs = Number(range?.endMs);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error('覆盖记录的时间范围非法');
  }
  // 同一媒体 + 目标笔记键下的同一 jobId 只记一次。
  // jobId 本身表示媒体区间，不含目标路径；同一片段写入另一篇笔记时
  // 必须能为新 coverageKey 单独认账。
  if (records.some((record) => record.key === key && record.jobId === jobId)) {
    return records.slice();
  }
  return records.concat([{ key, startMs, endMs, jobId, ...(parentJobId ? { parentJobId } : {}), committedAtMs }]).sort((a, b) => a.startMs - b.startMs);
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
  MAX_UNCOVERED_MS,
  overlapRatio,
  uncoveredMs,
  uncoveredRanges,
  isAdjacent,
  coverageKey,
  findCovering,
  IN_FLIGHT_JOB_STATUSES,
  isInFlightJobStatus,
  findInFlightCovering,
  appendCoverage,
  coveredRanges,
};
