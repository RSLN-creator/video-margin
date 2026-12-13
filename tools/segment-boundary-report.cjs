#!/usr/bin/env node
'use strict';

/*
 * Read-only segment-boundary evidence: use the real job range plus subtitles to classify a cut as mid-sentence, on a sentence edge, or in the gap between sentences.
 *
 * Important limit: job.evidence.bundle.subtitles may already be clipped to the segment range, so
 * cut-cue=0 does not prove the full subtitles have no cut. That takes the complete subtitle archive.
 *
 * Usage: node tools/segment-boundary-report.cjs <job-store.json>
 *       [--target <targetPath>] [--fixed] [--segment-ms 45000] [--json]
 */

const fs = require('node:fs');
const {
  normalizeCues,
  analyzeJobBoundaries,
  analyzeFixedBoundaries,
} = require('../domain/segment-boundary');

function clock(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function loadJobs(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(parsed)) return parsed;
  if (parsed && parsed.jobs && typeof parsed.jobs === 'object') return Object.values(parsed.jobs);
  throw new Error('job-store 既不是数组，也没有 jobs 对象');
}

function buildReport(jobs, {
  targetPath = '',
  mode = 'job',
  segmentMs = 45000,
  toleranceMs = 3000,
} = {}) {
  const selected = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job?.status === 'committed' && (!targetPath || job.targetPath === targetPath));
  const cues = normalizeCues(selected.flatMap((job) => job.evidence?.bundle?.subtitles || []));

  let analysis;
  if (mode === 'fixed') {
    const starts = selected.map((job) => job.range?.startMs).filter(Number.isSafeInteger);
    const ends = selected.map((job) => job.range?.endMs).filter(Number.isSafeInteger);
    analysis = analyzeFixedBoundaries({
      cues,
      startMs: starts.length ? Math.min(...starts) : 0,
      endMs: ends.length ? Math.max(...ends) : 0,
      segmentMs,
      toleranceMs,
    });
    analysis.summary.jobs = selected.length;
  } else {
    analysis = analyzeJobBoundaries({ jobs: selected, targetPath, toleranceMs });
  }
  return { targetPath, mode, segmentMs, toleranceMs, cues: cues.length, ...analysis };
}

function renderMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# 分段边界只读证据',
    '',
    `- 目标：${report.targetPath || '（全部 committed）'}`,
    `- 模式：${report.mode === 'fixed' ? `固定 ${report.segmentMs}ms` : '真实 job 边界'}`,
    `- 任务：${s.jobs} · 唯一字幕：${report.cues} · 边界：${s.boundaries}`,
    `- cut-cue：${s.cutCue} · cue-edge：${s.cueEdge} · gap：${s.gap} · no-data：${s.noData} · 重叠任务跳过：${s.overlaps}`,
    '',
    '| 切点 | 形态 | 间隙 ms | 被切字幕 | 建议切点 | 偏差 ms |',
    '| --- | --- | ---: | --- | --- | ---: |',
  ];
  for (const row of report.rows) {
    lines.push(`| ${clock(row.boundaryMs)} | ${row.verdict} | ${row.gapMs ?? '—'} | ${row.cutCueIds.join('、') || '—'} | ${row.suggestedMs === null ? '—' : clock(row.suggestedMs)} | ${row.deltaMs ?? '—'} |`);
  }
  lines.push(
    '',
    '> 只读证据，不修改分段。job bundle 的字幕可能已按范围裁剪；cut-cue=0 不能推出全量字幕无切断。',
  );
  return `${lines.join('\n')}\n`;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const targetIndex = args.indexOf('--target');
  const segmentIndex = args.indexOf('--segment-ms');
  const targetPath = targetIndex >= 0 ? args[targetIndex + 1] : '';
  const segmentMs = segmentIndex >= 0 ? Number(args[segmentIndex + 1]) : 45000;
  const file = args.find((arg, index) => !arg.startsWith('--')
    && (targetIndex < 0 || index !== targetIndex + 1)
    && (segmentIndex < 0 || index !== segmentIndex + 1));
  if (!file) {
    console.error('用法：node tools/segment-boundary-report.cjs <job-store.json> [--target <path>] [--fixed] [--segment-ms 45000] [--json]');
    process.exit(2);
  }
  const report = buildReport(loadJobs(file), {
    targetPath,
    mode: args.includes('--fixed') ? 'fixed' : 'job',
    segmentMs,
  });
  process.stdout.write(args.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report));
}

module.exports = { clock, loadJobs, buildReport, renderMarkdown };
