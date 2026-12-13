'use strict';

/**
 * Segment-boundary evidence: classify the cut shape only; never modify segmentation.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  normalizeCues,
  boundaryEvidence,
  analyzeJobBoundaries,
  analyzeFixedBoundaries,
} = require('../domain/segment-boundary');
const { buildReport, renderMarkdown } = require('../tools/segment-boundary-report.cjs');

function cue(id, startMs, endMs) {
  return { id, startMs, endMs, text: id };
}

test('切在字幕句中：cut-cue，建议切到最近的句边', () => {
  const cues = [cue('a', 0, 8000), cue('b', 9000, 12000), cue('c', 13000, 15000)];
  const result = boundaryEvidence({ cues, boundaryMs: 10000 });
  assert.equal(result.verdict, 'cut-cue');
  assert.deepEqual(result.cutCueIds, ['b']);
  assert.equal(result.suggestedMs, 9000);
  assert.equal(result.deltaMs, 1000);
});

test('只有一条被切断字幕时也能判断，不因缺前后帧退化成 no-data', () => {
  const result = boundaryEvidence({ cues: [cue('only', 9000, 12000)], boundaryMs: 10000 });
  assert.equal(result.verdict, 'cut-cue');
  assert.equal(result.suggestedMs, 9000);
});

test('句间空隙 / 句边 / 缺一侧数据', () => {
  assert.equal(boundaryEvidence({ cues: [cue('a', 0, 8000), cue('b', 12000, 15000)], boundaryMs: 10000 }).verdict, 'gap');
  assert.equal(boundaryEvidence({ cues: [cue('a', 0, 8000), cue('b', 8000, 12000)], boundaryMs: 8000 }).verdict, 'cue-edge');
  assert.equal(boundaryEvidence({ cues: [cue('a', 0, 8000)], boundaryMs: 10000 }).verdict, 'no-data');
});

test('字幕去重/排序，非法区间被忽略', () => {
  const list = normalizeCues([
    cue('b', 100, 200),
    cue('a', 0, 50),
    cue('b', 100, 200),
    { id: 'bad', startMs: 10, endMs: 5 },
    { id: 'nan', startMs: NaN, endMs: 10 },
  ]);
  assert.deepEqual(list.map((item) => item.id), ['a', 'b']);
});

test('真实 job 边界：重叠任务跳过，只分析连续切点', () => {
  const jobs = [
    { status: 'committed', targetPath: 'A.md', range: { startMs: 0, endMs: 10000 }, evidence: { bundle: { subtitles: [cue('a', 0, 8000), cue('b', 9000, 12000)] } } },
    { status: 'committed', targetPath: 'A.md', range: { startMs: 9000, endMs: 15000 }, evidence: { bundle: { subtitles: [cue('b', 9000, 12000)] } } },
    { status: 'committed', targetPath: 'A.md', range: { startMs: 15000, endMs: 25000 }, evidence: { bundle: { subtitles: [cue('c', 12000, 16000)] } } },
  ];
  const result = analyzeJobBoundaries({ jobs, targetPath: 'A.md' });
  assert.equal(result.summary.jobs, 3);
  assert.equal(result.summary.overlaps, 1);
  assert.equal(result.summary.boundaries, 1);
  assert.equal(result.rows[0].boundaryMs, 15000);
  assert.equal(result.rows[0].verdict, 'cut-cue');
});

test('固定 45 秒模式只作为对照，不声称是实际切点', () => {
  const result = analyzeFixedBoundaries({
    cues: [cue('a', 0, 8000), cue('b', 12000, 15000)],
    startMs: 0,
    endMs: 60000,
    segmentMs: 45000,
  });
  assert.equal(result.summary.boundaries, 1);
  assert.equal(result.rows[0].boundaryMs, 45000);
  assert.equal(result.rows[0].verdict, 'no-data');
});

test('报告按目标笔记过滤，并明确只读限制', () => {
  const jobs = [
    { status: 'committed', targetPath: 'A.md', range: { startMs: 0, endMs: 10000 }, evidence: { bundle: { subtitles: [] } } },
    { status: 'committed', targetPath: 'A.md', range: { startMs: 10000, endMs: 20000 }, evidence: { bundle: { subtitles: [] } } },
    { status: 'committed', targetPath: 'B.md', range: { startMs: 0, endMs: 10000 }, evidence: { bundle: { subtitles: [] } } },
  ];
  const report = buildReport(jobs, { targetPath: 'A.md' });
  assert.equal(report.summary.jobs, 2);
  assert.match(renderMarkdown(report), /cut-cue=0 不能推出全量字幕无切断/);
});
