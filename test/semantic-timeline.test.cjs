'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { buildSemanticTimelineEntries } = require('../domain/semantic-timeline');
const { playbackTarget, formatMediaTime } = require('../domain/semantic-timeline-links');

function job(overrides = {}) {
  return {
    jobId: 'job-segment-12',
    courseId: 'bilibili:BV1xx411c7mD',
    targetPath: '课程/模拟电子技术.md',
    sessionId: 'session-p2',
    segmentId: 'segment-12',
    createdAtMs: 1_700_000_000_000,
    contextSectionPath: ['第三章 放大电路', '共射极放大电路'],
    media: {
      provider: 'bilibili',
      sourceKey: 'bilibili:BV1xx411c7mD#p2',
      videoId: 'BV1xx411c7mD',
      pageId: 'p2',
      durationMs: 600_000,
    },
    evidence: {
      bundle: {
        subtitles: [
          {
            id: 'sub-001-10000',
            startMs: 10_000,
            endMs: 11_000,
            sourceStartMs: 9_500,
            sourceEndMs: 11_500,
            text: '共射极电路的电压增益',
          },
        ],
        transcripts: [
          { id: 'asr-11500-14500', startMs: 11_500, endMs: 14_500, text: '负载电阻影响电压增益' },
        ],
        frames: [
          { evidenceId: 'evidence-frame-13000', atMs: 13_000, sourceTimes: [12_800, 13_000] },
        ],
      },
    },
    ...overrides,
  };
}

function draft(contextDelta, section = { action: 'continue', sectionId: 'sec-amplifier' }) {
  return { section, contextDelta };
}

test('builds semantic entries only from exact direct-evidence references and original source times', () => {
  const result = buildSemanticTimelineEntries({
    job: job(),
    draft: draft({
      concepts: [{
        name: '共射极放大电路',
        definitionSummary: '通过晶体管实现电压放大',
        evidenceRefs: ['sub-001-10000', 'asr-11500-14500'],
      }],
      formulas: [{
        expression: 'Au = -β(RC || RL) / rbe',
        evidenceRefs: ['evidence-frame-13000'],
      }],
      examples: [{
        questionSummary: '求放大电路电压增益',
        evidenceRefs: ['asr-11500-14500'],
      }],
    }),
    recordedAtMs: 1_700_000_000_500,
  });

  assert.equal(result.rejected, 0);
  assert.equal(result.entries.length, 3);
  const concept = result.entries.find((entry) => entry.kind === 'concept');
  assert.equal(concept.courseId, 'bilibili:BV1xx411c7mD');
  assert.equal(concept.targetPath, '课程/模拟电子技术.md');
  assert.equal(concept.pageId, 'p2');
  assert.deepEqual(concept.sectionPath, ['第三章 放大电路', '共射极放大电路']);
  assert.equal(concept.startMs, 9_500, '字幕应采用原始 cue 时间，而不是当前采集窗口裁剪时间');
  assert.equal(concept.endMs, 14_500);
  assert.deepEqual(concept.anchors.map((anchor) => anchor.evidenceType), ['subtitle', 'transcript']);

  const formula = result.entries.find((entry) => entry.kind === 'formula');
  assert.equal(formula.startMs, 12_800);
  assert.equal(formula.endMs, 13_000);
  assert.equal(formula.anchors.length, 2, '同一帧的多个真实 sourceTimes 应保留');

  const example = result.entries.find((entry) => entry.kind === 'example');
  assert.equal(example.label, '求放大电路电压增益');
  assert.equal(example.anchors[0].startMs, 11_500);
});

test('does not trust model-supplied timestamps or fabricate rows without evidence', () => {
  const result = buildSemanticTimelineEntries({
    job: job(),
    draft: draft({
      concepts: [
        { name: '没有引用的概念', startMs: 1, endMs: 999_999, evidenceRefs: [] },
        { name: '伪造时间的概念', startMs: 400_000, endMs: 500_000, evidenceRefs: ['not-in-bundle'] },
        { name: '有效概念', startMs: 500_000, endMs: 590_000, evidenceRefs: ['sub-001-10000'] },
      ],
    }),
  });
  assert.equal(result.rejected, 2);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].startMs, 9_500);
  assert.equal(result.entries[0].endMs, 11_500);
});

test('uses the new section title for start actions and normalizes unsafe display text', () => {
  const result = buildSemanticTimelineEntries({
    job: job({ contextSectionPath: ['旧章节'] }),
    draft: draft({
      concepts: [{
        name: '  新章节\n<script>alert(1)</script>  ',
        evidenceRefs: ['sub-001-10000'],
      }],
    }, { action: 'start', sectionId: 'sec-new', title: '电压放大' }),
  });
  assert.equal(result.entries[0].sectionPath.join('/'), '电压放大');
  assert.doesNotMatch(result.entries[0].label, /[\r\n]/);
});

test('returns no rows when identity or direct evidence bundle is missing', () => {
  assert.deepEqual(buildSemanticTimelineEntries({ job: job({ media: null }), draft: draft({ concepts: [] }) }).entries, []);
  assert.deepEqual(buildSemanticTimelineEntries({ job: job({ evidence: null }), draft: draft({ concepts: [] }) }).entries, []);
});


test('builds exact Bilibili part-time and local-file playback targets, refusing ambiguous identity', () => {
  const b = playbackTarget({
    provider: 'bilibili',
    videoId: 'BV1xx411c7mD',
    pageId: 'p3',
    sourceKey: 'bilibili:BV1xx411c7mD#p3',
    startMs: 0,
  }, { startMs: 125_900 });
  assert.equal(b.kind, 'bilibili');
  const url = new URL(b.url);
  assert.equal(url.hostname, 'www.bilibili.com');
  assert.equal(url.pathname, '/video/BV1xx411c7mD/');
  assert.equal(url.searchParams.get('p'), '3');
  assert.equal(url.searchParams.get('t'), '125.9', 'Bilibili 秒级参数应保留小数，不应把证据锚点向前截断');

  assert.equal(playbackTarget({
    provider: 'bilibili',
    videoId: 'BV1xx411c7mD',
    pageId: null,
    sourceKey: 'bilibili:BV1xx411c7mD',
    startMs: 1000,
  }, { startMs: 1000 }), null, '缺少P身份时不得承诺精确跳转');

  const local = playbackTarget({
    provider: 'vault',
    sourceKey: 'vault:课程/第一章.mp4',
    startMs: 1000,
  }, { startMs: 65_500 });
  assert.deepEqual(local, {
    kind: 'file',
    path: '课程/第一章.mp4',
    position: 65.5,
    startMs: 65_500,
  });

  assert.equal(playbackTarget({
    provider: 'vault',
    sourceKey: 'vault:../../秘密.mp4',
    startMs: 1000,
  }, { startMs: 1000 }), null);
  assert.equal(formatMediaTime(3_661_000), '1:01:01');
  assert.equal(formatMediaTime(65_900), '01:05');
});
