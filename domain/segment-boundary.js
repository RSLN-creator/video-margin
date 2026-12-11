'use strict';

/**
 * @role 只读检查真实分段边界：切点是否落在字幕句中，还是落在句间空隙/句边。
 * @flow job ranges + evidence subtitles → boundaryEvidence → 报告；不修改任何分段。
 * @invariant 只对“前后都有字幕”的边界下判断；缺一侧数据标 no-data，不猜。
 * @boundary 纯模块：不依赖 Obsidian、DOM、网络；不是语义切段实现。
 */

function cueKey(cue) {
  if (cue?.id) return String(cue.id);
  return `${cue?.startMs}-${cue?.endMs}-${String(cue?.text || '')}`;
}

/** 去重、过滤非法区间、按开始时间排序；不改变字幕文本。 */
function normalizeCues(cues) {
  const map = new Map();
  for (const cue of Array.isArray(cues) ? cues : []) {
    const startMs = Number(cue?.startMs);
    const endMs = Number(cue?.endMs);
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs < startMs) continue;
    const key = cueKey(cue);
    if (!map.has(key)) map.set(key, { ...cue, startMs, endMs });
  }
  return [...map.values()].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

function nearestBoundary(boundaryMs, values, toleranceMs) {
  const best = (Array.isArray(values) ? values : [])
    .filter((value) => Number.isSafeInteger(value))
    .map((value) => ({ atMs: value, deltaMs: Math.abs(value - boundaryMs) }))
    .sort((a, b) => a.deltaMs - b.deltaMs || a.atMs - b.atMs)[0];
  if (!best || best.deltaMs > toleranceMs) return { suggestedMs: null, deltaMs: best?.deltaMs ?? null };
  return { suggestedMs: best.atMs, deltaMs: best.deltaMs };
}

/**
 * @role 判断一个切点的证据形态。
 * @input cues 该课程/笔记的全部已知字幕；boundaryMs 实际分段切点。
 * @output verdict：cut-cue（切在字幕句中）/ gap（句间空隙）/ cue-edge（正好句边）/
 *   no-data（切点一侧没有字幕，不能判断）。
 */
function boundaryEvidence({ cues = [], boundaryMs, toleranceMs = 3000 } = {}) {
  const list = normalizeCues(cues);
  const boundary = Number(boundaryMs);
  if (!Number.isSafeInteger(boundary) || boundary < 0) {
    throw new Error('boundaryMs 必须是非负安全整数');
  }
  const before = list.filter((cue) => cue.endMs <= boundary).sort((a, b) => b.endMs - a.endMs)[0] || null;
  const after = list.filter((cue) => cue.startMs >= boundary).sort((a, b) => a.startMs - b.startMs)[0] || null;
  const straddling = list.filter((cue) => cue.startMs < boundary && cue.endMs > boundary);
  const gapMs = before && after ? after.startMs - before.endMs : null;

  // 切在字幕句中时，before/after 都可能为空；候选切点必须包含这条字幕自身的两端。
  if (straddling.length) {
    const candidates = [
      before?.endMs,
      after?.startMs,
      ...straddling.flatMap((cue) => [cue.startMs, cue.endMs]),
    ];
    return {
      boundaryMs: boundary,
      verdict: 'cut-cue',
      gapMs,
      cutCueIds: straddling.slice(0, 3).map((cue) => cueKey(cue)),
      ...nearestBoundary(boundary, candidates, toleranceMs),
    };
  }
  if (!before || !after) {
    return { boundaryMs: boundary, verdict: 'no-data', gapMs, cutCueIds: [], suggestedMs: null, deltaMs: null };
  }
  if (before.endMs === boundary && after.startMs === boundary) {
    return { boundaryMs: boundary, verdict: 'cue-edge', gapMs, cutCueIds: [], suggestedMs: boundary, deltaMs: 0 };
  }
  return { boundaryMs: boundary, verdict: 'gap', gapMs, cutCueIds: [], suggestedMs: boundary, deltaMs: 0 };
}

function summarize(rows, extra = {}) {
  const count = (verdict) => rows.filter((row) => row.verdict === verdict).length;
  return {
    ...extra,
    boundaries: rows.length,
    cutCue: count('cut-cue'),
    cueEdge: count('cue-edge'),
    gap: count('gap'),
    noData: count('no-data'),
  };
}

/**
 * @role 把 committed 任务的实际范围边界与合并后的字幕对齐。
 * @invariant 只处理同一 targetPath 的 committed 任务；重叠任务（下一段开始早于上一段结束）
 *   不当作真实切点，计入 overlaps。
 */
function analyzeJobBoundaries({ jobs = [], targetPath = '', toleranceMs = 3000 } = {}) {
  const ordered = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job?.status === 'committed' && (!targetPath || job.targetPath === targetPath))
    .filter((job) => Number.isSafeInteger(job.range?.startMs) && Number.isSafeInteger(job.range?.endMs))
    .sort((a, b) => a.range.startMs - b.range.startMs || a.range.endMs - b.range.endMs);
  const cues = normalizeCues(ordered.flatMap((job) => job.evidence?.bundle?.subtitles || []));
  const rows = [];
  let overlaps = 0;
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const next = ordered[i];
    const boundaryMs = prev.range.endMs;
    // 任何重叠都不是真实采集切点；只放过 next.start >= prev.end 的连续边界。
    if (next.range.startMs < boundaryMs) {
      overlaps += 1;
      continue;
    }
    rows.push({
      ...boundaryEvidence({ cues, boundaryMs, toleranceMs }),
      coverageGapMs: next.range.startMs - boundaryMs,
      fromRange: prev.range,
      toRange: next.range,
    });
  }
  return { rows, summary: summarize(rows, { jobs: ordered.length, cues: cues.length, overlaps }) };
}

/** 固定间隔模式：分析 start + k*segmentMs 的切点（用于对照实际任务边界）。 */
function analyzeFixedBoundaries({ cues = [], startMs = 0, endMs, segmentMs = 45000, toleranceMs = 3000 } = {}) {
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || !Number.isSafeInteger(segmentMs) || segmentMs <= 0) {
    throw new Error('fixed boundary 需要合法的 startMs/endMs/segmentMs');
  }
  const list = normalizeCues(cues);
  const rows = [];
  for (let boundary = startMs + segmentMs; boundary < endMs; boundary += segmentMs) {
    rows.push(boundaryEvidence({ cues: list, boundaryMs: boundary, toleranceMs }));
  }
  return { rows, summary: summarize(rows, { jobs: null, cues: list.length, overlaps: 0 }) };
}

module.exports = {
  normalizeCues,
  boundaryEvidence,
  analyzeJobBoundaries,
  analyzeFixedBoundaries,
};
