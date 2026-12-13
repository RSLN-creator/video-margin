#!/usr/bin/env node
'use strict';

/*
 * Read-only writing-density report: read job-store.json and, for each real committed segment, list
 * duration / evidence chars / draft chars / chars per minute / draft-to-evidence ratio.
 *
 * It is not a quality gate and does not modify the ledger; thresholds must wait for the real distribution.
 * Usage: node tools/writing-density-report.cjs <job-store.json> [--json]
 */

const fs = require('node:fs');
const { metricsForCommit, summarizeMetrics } = require('../domain/writing-density');

function clock(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function loadJobs(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(parsed)) return parsed;
  if (parsed && parsed.jobs && typeof parsed.jobs === 'object') return Object.values(parsed.jobs);
  throw new Error('job-store 既不是数组，也没有 jobs 对象');
}

function buildReport(jobs, { targetPath = null } = {}) {
  const rows = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job && job.status === 'committed')
    .filter((job) => !targetPath || job.targetPath === targetPath)
    .map((job) => {
      const metrics = job.writingMetrics || metricsForCommit({ job, draft: job.draft });
      const range = job.range || {};
      return {
        jobId: job.jobId,
        range: `${clock(range.startMs)}–${clock(range.endMs)}`,
        startMs: Number(range.startMs) || 0,
        action: metrics.sectionAction || 'unknown',
        durationMs: metrics.durationMs,
        evidenceChars: metrics.evidenceChars,
        draftChars: metrics.draftChars,
        charsPerMinute: metrics.charsPerMinute,
        evidenceRatio: metrics.evidenceRatio,
        promptVersion: metrics.promptVersion || job.promptVersion || '—',
      };
    })
    .filter((row) => row.draftChars > 0)
    .sort((a, b) => a.startMs - b.startMs);

  const byPrompt = {};
  for (const row of rows) {
    if (!byPrompt[row.promptVersion]) byPrompt[row.promptVersion] = [];
    byPrompt[row.promptVersion].push(row);
  }
  return {
    rows,
    summary: summarizeMetrics(rows),
    byPrompt: Object.fromEntries(Object.entries(byPrompt).map(([version, items]) => [version, summarizeMetrics(items)])),
  };
}

function renderMarkdown(report) {
  const lines = [
    '# 写作密度只读报告',
    '',
    '只统计 committed 且草稿非空的片段；草稿字符取模型原始正文（不含插入图片/图注）。',
    '',
    `- 样本：${report.summary.count}`,
    `- 草稿字符中位数 / P90 / 最大：${report.summary.draftChars.median ?? '—'} / ${report.summary.draftChars.p90 ?? '—'} / ${report.summary.draftChars.max ?? '—'}`,
    `- 字每分中位数 / P90：${report.summary.charsPerMinute.median ?? '—'} / ${report.summary.charsPerMinute.p90 ?? '—'}`,
    `- 草稿÷证据中位数 / P90：${report.summary.evidenceRatio.median ?? '—'} / ${report.summary.evidenceRatio.p90 ?? '—'}`,
    '',
    '| 时间 | action | 时长 s | 证据字符 | 草稿字符 | 字/分 | 草稿÷证据 | prompt |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const row of report.rows) {
    lines.push(`| ${row.range} | ${row.action} | ${(row.durationMs / 1000).toFixed(1)} | ${row.evidenceChars} | ${row.draftChars} | ${row.charsPerMinute ?? '—'} | ${row.evidenceRatio ?? '—'} | ${row.promptVersion} |`);
  }
  lines.push('', '## 按 prompt 版本', '');
  for (const [version, summary] of Object.entries(report.byPrompt)) {
    lines.push(`- ${version}：n=${summary.count}，草稿中位数 ${summary.draftChars.median ?? '—'}，字每分中位数 ${summary.charsPerMinute.median ?? '—'}`);
  }
  lines.push('', '> 只读报告；不构成质量结论，也不自动阻塞任何提交。');
  return `${lines.join('\n')}\n`;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const targetIndex = args.indexOf('--target');
  const targetPath = targetIndex >= 0 ? args[targetIndex + 1] : null;
  const file = args.find((arg, index) => !arg.startsWith('--') && (targetIndex < 0 || index !== targetIndex + 1));
  if (!file) {
    console.error('用法：node tools/writing-density-report.cjs <job-store.json> [--target <targetPath>] [--json]');
    process.exit(2);
  }
  const report = buildReport(loadJobs(file), { targetPath });
  process.stdout.write(args.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report));
}

module.exports = { clock, loadJobs, buildReport, renderMarkdown };
