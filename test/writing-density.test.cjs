'use strict';

/**
 * Writing-density metric: measure only, never judge quality; return null when the denominator is 0.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { metricsForCommit, summarizeMetrics } = require('../domain/writing-density');
const { buildReport, renderMarkdown, clock } = require('../tools/writing-density-report.cjs');

function job(overrides = {}) {
  return {
    jobId: 'job:1',
    status: 'committed',
    promptVersion: '3.8.1',
    targetPath: 'Video Notes/A.md',
    range: { startMs: 0, endMs: 60000 },
    evidence: {
      bundle: {
        subtitles: [{ text: 'abcde' }, { text: 'fghij' }],
        transcripts: [{ text: 'klmno' }],
      },
    },
    draft: { markdown: 'x'.repeat(300), section: { action: 'continue' } },
    ...overrides,
  };
}

test('证据只数字幕/ASR，草稿密度按 60 秒归一', () => {
  const m = metricsForCommit({ job: job(), draft: job().draft });
  assert.equal(m.durationMs, 60000);
  assert.equal(m.subtitleChars, 10);
  assert.equal(m.transcriptChars, 5);
  assert.equal(m.evidenceChars, 15);
  assert.equal(m.draftChars, 300);
  assert.equal(m.charsPerMinute, 300);
  assert.equal(m.evidenceRatio, 20);
  assert.equal(m.sectionAction, 'continue');
  assert.equal(m.promptVersion, '3.8.1');
});

test('无文本证据时 ratio 为 null，不产生 Infinity/NaN', () => {
  const m = metricsForCommit({
    job: job({ evidence: { bundle: { subtitles: [], transcripts: [] } } }),
    draft: { markdown: '笔记正文' },
  });
  assert.equal(m.evidenceChars, 0);
  assert.equal(m.evidenceRatio, null);
  assert.equal(Number.isFinite(m.charsPerMinute), true);
});

test('零时长时 charsPerMinute 为 null，不除零', () => {
  const m = metricsForCommit({ job: job({ range: { startMs: 1000, endMs: 1000 } }), draft: { markdown: '正文' } });
  assert.equal(m.durationMs, 0);
  assert.equal(m.charsPerMinute, null);
});

test('不传 draft 时回落到 job.draft', () => {
  const m = metricsForCommit({ job: job() });
  assert.equal(m.draftChars, 300);
});

test('描述统计按草稿字符/字每分/证据比分别取中位数与 P90', () => {
  const summary = summarizeMetrics([
    { draftChars: 100, charsPerMinute: 10, evidenceRatio: 1, evidenceChars: 10 },
    { draftChars: 200, charsPerMinute: 20, evidenceRatio: 2, evidenceChars: 10 },
    { draftChars: 300, charsPerMinute: 30, evidenceRatio: 3, evidenceChars: 10 },
    { draftChars: 400, charsPerMinute: 40, evidenceRatio: 4, evidenceChars: 10 },
    { draftChars: 500, charsPerMinute: 50, evidenceRatio: 5, evidenceChars: 10 },
  ]);
  assert.equal(summary.count, 5);
  assert.equal(summary.draftChars.median, 300);
  assert.equal(summary.draftChars.p90, 500);
  assert.equal(summary.charsPerMinute.median, 30);
  assert.equal(summary.evidenceRatio.p90, 5);
  assert.equal(summary.withEvidence, 5);
});

test('报告只收 committed、按视频顺序排列，且可按目标笔记过滤', () => {
  const jobs = [
    job({ jobId: 'late', range: { startMs: 2000, endMs: 62000 } }),
    job({ jobId: 'early', range: { startMs: 0, endMs: 60000 } }),
    job({ jobId: 'other', targetPath: 'Video Notes/B.md' }),
    job({ jobId: 'blocked', status: 'blocked' }),
  ];
  const report = buildReport(jobs, { targetPath: 'Video Notes/A.md' });
  assert.deepEqual(report.rows.map((row) => row.jobId), ['early', 'late']);
  assert.equal(report.summary.count, 2);
  const markdown = renderMarkdown(report);
  assert.match(markdown, /写作密度只读报告/);
  assert.match(markdown, /只读报告；不构成质量结论/);
  assert.equal(clock(65000), '01:05');
});
