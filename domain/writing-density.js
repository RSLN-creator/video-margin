'use strict';

/**
 * @role 写作密度口径：只测量，不判定好坏、不阻塞提交。
 * @flow job + draft → {durationMs, evidenceChars, draftChars, charsPerMinute, evidenceRatio}
 * @invariant evidenceChars 只数本段字幕/ASR 文本，不把上下文、标题、图片图注算成证据；
 *   evidenceChars=0 时 ratio 为 null，绝不返回 Infinity/NaN。
 * @boundary 纯模块：不依赖 Obsidian、DOM、网络；阈值留给后续真实分布决定。
 */

function charCount(value) {
  return typeof value === 'string' ? value.length : 0;
}

function evidenceTextStats(job) {
  const bundle = job?.evidence?.bundle ?? {};
  const subtitles = Array.isArray(bundle.subtitles) ? bundle.subtitles : [];
  const transcripts = Array.isArray(bundle.transcripts) ? bundle.transcripts : [];
  const subtitleChars = subtitles.reduce((sum, cue) => sum + charCount(cue?.text), 0);
  const transcriptChars = transcripts.reduce((sum, item) => sum + charCount(item?.text), 0);
  return { subtitleChars, transcriptChars, evidenceChars: subtitleChars + transcriptChars };
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * @role 计算一次提交的密度快照。
 * @input draft 传模型原始草稿（job.draft），不要传插过图的正文；图片/图注不是写作密度。
 * @output 所有比值在分母为 0 时为 null；durationMs 至少为 0。
 */
function metricsForCommit({ job, draft } = {}) {
  const range = job?.range ?? {};
  const startMs = Number(range.startMs);
  const endMs = Number(range.endMs);
  const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
    ? endMs - startMs
    : 0;
  const body = String(draft?.markdown ?? job?.draft?.markdown ?? '');
  const draftChars = charCount(body);
  const textStats = evidenceTextStats(job);
  return {
    schemaVersion: 1,
    measuredAtMs: Date.now(),
    durationMs,
    draftChars,
    subtitleChars: textStats.subtitleChars,
    transcriptChars: textStats.transcriptChars,
    evidenceChars: textStats.evidenceChars,
    charsPerMinute: durationMs > 0 ? round(draftChars / (durationMs / 60000), 1) : null,
    evidenceRatio: textStats.evidenceChars > 0 ? round(draftChars / textStats.evidenceChars, 2) : null,
    sectionAction: draft?.section?.action ?? null,
    contextStrategy: job?.contextStrategy ?? null,
    promptVersion: job?.promptVersion ?? null,
  };
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

/**
 * @role 给报告工具用的描述统计；只统计有草稿的记录。
 * @output median/p90 按 draftChars、charsPerMinute、evidenceRatio 分别计算；空集返回 null。
 */
function summarizeMetrics(metrics = []) {
  const rows = (Array.isArray(metrics) ? metrics : []).filter((item) => item && item.draftChars > 0);
  const pick = (key) => rows
    .map((item) => item[key])
    .filter((value) => typeof value === 'number' && Number.isFinite(value))
    .sort((a, b) => a - b);
  const stat = (key) => {
    const values = pick(key);
    return { median: quantile(values, 0.5), p90: quantile(values, 0.9), max: values.length ? values[values.length - 1] : null };
  };
  return {
    count: rows.length,
    draftChars: stat('draftChars'),
    charsPerMinute: stat('charsPerMinute'),
    evidenceRatio: stat('evidenceRatio'),
    withEvidence: rows.filter((item) => item.evidenceChars > 0).length,
  };
}

module.exports = {
  charCount,
  evidenceTextStats,
  metricsForCommit,
  summarizeMetrics,
};
