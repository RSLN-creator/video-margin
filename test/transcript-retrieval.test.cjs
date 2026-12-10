'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  isHistoricalEntry,
  pageOrdinal,
  tokenize,
  retrieveRelevantTranscriptEvidence,
} = require('../domain/transcript-retrieval');
const { buildUserMessage } = require('../ai/prompts/follow-note');

function row({
  sourceKey = 'bilibili:BV1xx411c7mD#p1',
  pageId = 'p1',
  startMs = 1_000,
  endMs = 2_000,
  text = '共射极放大电路的电压增益',
  evidenceType = 'subtitle',
  source = 'subtitle',
  provider = 'bilibili',
  videoId = 'BV1xx411c7mD',
} = {}) {
  return {
    id: [sourceKey, startMs, endMs, evidenceType, source].join(':'),
    courseId: 'bilibili:BV1xx411c7mD',
    targetPath: '课程/模拟电子技术.md',
    sourceKey,
    provider,
    videoId,
    pageId,
    evidenceType,
    source,
    startMs,
    endMs,
    text,
    jobId: 'job-history',
    sessionId: 'session-history',
    segmentId: 'segment-history',
    capturedAtMs: 1_700_000_000_000,
  };
}

const currentMedia = {
  provider: 'bilibili',
  sourceKey: 'bilibili:BV1xx411c7mD#p2',
  videoId: 'BV1xx411c7mD',
  pageId: 'p2',
};

const currentRange = { startMs: 15_000, endMs: 25_000 };
const currentBundle = {
  subtitles: [{ text: '共射放大电路电压增益如何计算' }],
  transcripts: [{ text: '中频段电压增益与负载电阻有关' }],
};

test('page identity parses explicit P ordinals only', () => {
  assert.equal(pageOrdinal('p12'), 12);
  assert.equal(pageOrdinal('3'), 3);
  assert.equal(pageOrdinal('episode-3'), null);
  assert.equal(pageOrdinal(null), null);
});

test('history filtering admits earlier parts and earlier times, but excludes current/future evidence', () => {
  assert.equal(isHistoricalEntry(row({ pageId: 'p1', sourceKey: 'bilibili:BV1xx411c7mD#p1' }), currentMedia, currentRange), true);
  assert.equal(isHistoricalEntry(row({ pageId: 'p2', sourceKey: 'bilibili:BV1xx411c7mD#p2', endMs: 14_999 }), currentMedia, currentRange), true);
  assert.equal(isHistoricalEntry(row({ pageId: 'p2', sourceKey: 'bilibili:BV1xx411c7mD#p2', endMs: 15_000 }), currentMedia, currentRange), true, '字幕恰好在新增区间起点结束时属于历史');
  assert.equal(isHistoricalEntry(row({ pageId: 'p2', sourceKey: 'bilibili:BV1xx411c7mD#p2', startMs: 15_000, endMs: 16_000 }), currentMedia, currentRange), false, '与当前区间重叠的字幕不是历史');
  assert.equal(isHistoricalEntry(row({ pageId: 'p3', sourceKey: 'bilibili:BV1xx411c7mD#p3' }), currentMedia, currentRange), false);
  assert.equal(isHistoricalEntry(row({ pageId: 'p1', videoId: 'BVOTHER12345' }), currentMedia, currentRange), false);
  const pageUnknownMedia = { ...currentMedia, pageId: null, sourceKey: 'bilibili:BV1xx411c7mD' };
  assert.equal(isHistoricalEntry(row({
    pageId: null,
    sourceKey: 'bilibili:BV1xx411c7mD',
    endMs: 14_000,
  }), pageUnknownMedia, currentRange), true);
  assert.equal(isHistoricalEntry(row({
    pageId: null,
    sourceKey: 'bilibili:BV1xx411c7mD',
    startMs: 14_000,
    endMs: 16_000,
  }), pageUnknownMedia, currentRange), false, '缺少分P身份时也不得把跨当前窗口字幕当历史');
});

test('retrieval ranks topic-relevant history and does not leak future parts or current-segment facts', () => {
  const entries = [
    row({
      pageId: 'p1',
      sourceKey: 'bilibili:BV1xx411c7mD#p1',
      startMs: 7_000,
      endMs: 9_000,
      text: '共射极放大电路的中频电压增益由负载电阻和集电极电阻决定',
    }),
    row({
      pageId: 'p1',
      sourceKey: 'bilibili:BV1xx411c7mD#p1',
      startMs: 10_000,
      endMs: 12_000,
      text: '滤波电容的容抗随频率变化',
    }),
    row({
      pageId: 'p2',
      sourceKey: 'bilibili:BV1xx411c7mD#p2',
      startMs: 8_000,
      endMs: 9_000,
      text: '共射放大电路电压增益还受发射极旁路条件影响',
    }),
    row({
      pageId: 'p2',
      sourceKey: 'bilibili:BV1xx411c7mD#p2',
      startMs: 16_000,
      endMs: 18_000,
      text: '共射极放大电路电压增益的后续推导',
    }),
    row({
      pageId: 'p3',
      sourceKey: 'bilibili:BV1xx411c7mD#p3',
      text: '共射极放大电路电压增益',
    }),
  ];

  const result = retrieveRelevantTranscriptEvidence({
    entries,
    media: currentMedia,
    range: currentRange,
    bundle: currentBundle,
    contextText: '当前章节：放大电路；已讲概念：电压增益',
  });

  assert.equal(result.candidates, 3, '只统计时间上早于当前片段的候选');
  assert.equal(result.selected, 2, '主题无关历史与未来证据不能被选中');
  assert.match(result.text, /P1 00:07–00:09/);
  assert.match(result.text, /P2 00:08–00:09/);
  assert.doesNotMatch(result.text, /滤波电容/);
  assert.doesNotMatch(result.text, /后续推导/);
});

test('identical subtitle and ASR rows are merged with both source labels', () => {
  const entries = [
    row({
      pageId: 'p1',
      sourceKey: 'bilibili:BV1xx411c7mD#p1',
      startMs: 7_000,
      endMs: 9_000,
      text: '共射放大电路电压增益与负载有关',
      evidenceType: 'subtitle',
      source: 'subtitle',
    }),
    row({
      pageId: 'p1',
      sourceKey: 'bilibili:BV1xx411c7mD#p1',
      startMs: 7_000,
      endMs: 9_000,
      text: '共射放大电路电压增益与负载有关',
      evidenceType: 'transcript',
      source: 'whisper',
    }),
  ];
  const result = retrieveRelevantTranscriptEvidence({
    entries,
    media: currentMedia,
    range: currentRange,
    bundle: currentBundle,
  });
  assert.equal(result.candidates, 1);
  assert.equal(result.selected, 1);
  assert.match(result.text, /字幕\+ASR:whisper/);
  assert.deepEqual(result.selectedEvidence[0].entryIds, entries.map((entry) => entry.id));
  assert.deepEqual(result.selectedEntryIds, entries.map((entry) => entry.id));
});

test('partial replay retrieval uses uncovered ranges and keeps previously covered gaps as history', () => {
  const media = {
    provider: 'bilibili',
    sourceKey: 'bilibili:BV1xx411c7mD#p2',
    videoId: 'BV1xx411c7mD',
    pageId: 'p2',
  };
  const entries = [
    row({ pageId: 'p2', sourceKey: media.sourceKey, startMs: 10_000, endMs: 20_000 }),
    row({ pageId: 'p2', sourceKey: media.sourceKey, startMs: 55_000, endMs: 60_000 }),
    row({ pageId: 'p2', sourceKey: media.sourceKey, startMs: 42_000, endMs: 48_000 }),
    row({ pageId: 'p2', sourceKey: media.sourceKey, startMs: 85_000, endMs: 88_000 }),
    row({ pageId: 'p2', sourceKey: media.sourceKey, startMs: 91_000, endMs: 95_000 }),
  ];
  const result = retrieveRelevantTranscriptEvidence({
    entries,
    media,
    range: { startMs: 20_000, endMs: 100_000 },
    currentRanges: [
      { startMs: 40_000, endMs: 50_000 },
      { startMs: 80_000, endMs: 90_000 },
    ],
    bundle: currentBundle,
  });

  assert.equal(result.candidates, 2);
  assert.equal(result.selected, 2);
  assert.match(result.text, /P2 00:10–00:20/);
  assert.match(result.text, /P2 00:55–01:00/);
  assert.doesNotMatch(result.text, /00:42–00:48|01:25–01:28|01:31–01:35/);
});

test('local media history is isolated by exact source key and playback time', () => {
  const media = {
    provider: 'vault',
    sourceKey: 'vault:课程/第一章.mp4',
    videoId: null,
    pageId: null,
  };
  const range = { startMs: 20_000, endMs: 30_000 };
  const entries = [
    row({
      provider: 'vault',
      videoId: null,
      pageId: null,
      sourceKey: 'vault:课程/第一章.mp4',
      startMs: 5_000,
      endMs: 8_000,
      text: '共射放大电路电压增益',
    }),
    row({
      provider: 'vault',
      videoId: null,
      pageId: null,
      sourceKey: 'vault:课程/第二章.mp4',
      startMs: 5_000,
      endMs: 8_000,
      text: '共射放大电路电压增益',
    }),
    row({
      provider: 'vault',
      videoId: null,
      pageId: null,
      sourceKey: 'vault:课程/第一章.mp4',
      startMs: 25_000,
      endMs: 28_000,
      text: '共射放大电路电压增益',
    }),
  ];
  const result = retrieveRelevantTranscriptEvidence({
    entries,
    media,
    range,
    bundle: { subtitles: [{ text: '共射放大电路电压增益' }] },
  });
  assert.equal(result.candidates, 1);
  assert.equal(result.selected, 1);
  assert.match(result.text, /\[00:05–00:08\]/);
});

test('retrieval enforces result and character budgets and returns empty without a query', () => {
  const entries = Array.from({ length: 12 }, (_, index) => row({
    pageId: 'p1',
    sourceKey: 'bilibili:BV1xx411c7mD#p1',
    startMs: index * 1_000,
    endMs: index * 1_000 + 500,
    text: '共射放大电路电压增益与负载电阻和集电极电阻有关，课堂中重复讨论这项关系',
  }));
  const bounded = retrieveRelevantTranscriptEvidence({
    entries,
    media: currentMedia,
    range: currentRange,
    bundle: currentBundle,
    maxResults: 1,
    maxChars: 90,
  });
  assert.equal(bounded.selected, 1);
  assert.ok(bounded.usedChars <= 90);

  const empty = retrieveRelevantTranscriptEvidence({
    entries,
    media: currentMedia,
    range: currentRange,
    bundle: { subtitles: [], transcripts: [] },
    contextText: '',
  });
  assert.deepEqual(empty, {
    text: '',
    candidates: 0,
    selected: 0,
    usedChars: 0,
    queryTerms: 0,
    selectedEntryIds: [],
    selectedEvidence: [],
  });
});

test('prompt keeps historical evidence separate and before direct evidence', () => {
  const message = buildUserMessage({
    sequence: 'CURRENT_DIRECT_EVIDENCE',
    contextView: 'COMPACT_COURSE_INDEX',
    historicalEvidence: 'HISTORICAL_P1_AT_00:42',
    courseNoteContext: '',
  });
  const historicalIndex = message.indexOf('HISTORICAL_P1_AT_00:42');
  const directIndex = message.indexOf('CURRENT_DIRECT_EVIDENCE');
  assert.ok(historicalIndex >= 0);
  assert.ok(directIndex > historicalIndex);
  assert.match(message, /不是本段新事实/);
  assert.match(message, /必须由下一节的直接证据支持/);
  assert.doesNotMatch(message, /当前目标笔记的完整已有内容/);
});

test('BM25 corpus statistics preserve reference scores and ranking after scan fusion', () => {
  const entries = [
    row({ pageId: 'p1', sourceKey: 'bilibili:BV1xx411c7mD#p1', startMs: 1_000, endMs: 2_000, text: '共射极放大电路的中频电压增益由负载电阻和集电极电阻决定' }),
    row({ pageId: 'p1', sourceKey: 'bilibili:BV1xx411c7mD#p1', startMs: 3_000, endMs: 4_000, text: '共射放大电路的电压增益与发射极旁路电容有关' }),
    row({ pageId: 'p1', sourceKey: 'bilibili:BV1xx411c7mD#p1', startMs: 5_000, endMs: 6_000, text: '滤波电容的容抗随频率变化' }),
    row({ pageId: 'p1', sourceKey: 'bilibili:BV1xx411c7mD#p1', startMs: 7_000, endMs: 8_000, text: '共射极放大电路的输入电阻和输出电阻' }),
  ];
  const currentText = currentBundle.subtitles.map((item) => item.text).join('\\n')
    + '\\n' + currentBundle.transcripts.map((item) => item.text).join('\\n');
  const contextText = '当前章节：放大电路；已讲概念：电压增益';
  const weights = new Map();
  for (const term of tokenize(currentText.slice(0, 5000))) weights.set(term, Math.min(3, (weights.get(term) || 0) + 2));
  for (const term of tokenize(contextText.slice(0, 1800))) weights.set(term, Math.min(3, (weights.get(term) || 0) + 0.35));

  // Independent reference: the former document build → DF scan → average-length scan → score sequence.
  const docs = entries.map((entry) => {
    const tokens = tokenize(entry.text);
    const frequencies = new Map();
    for (const token of tokens) frequencies.set(token, (frequencies.get(token) || 0) + 1);
    return { entry, tokens, frequencies, length: tokens.length };
  });
  const documentFrequency = new Map();
  for (const doc of docs) {
    for (const term of doc.frequencies.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
    }
  }
  const averageLength = docs.length ? docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length : 0;
  const expected = docs.map((doc) => {
    let score = 0;
    for (const [term, queryWeight] of weights) {
      const tf = doc.frequencies.get(term) || 0;
      if (!tf) continue;
      const df = documentFrequency.get(term) || 0;
      const idf = Math.log(1 + ((docs.length - df + 0.5) / (df + 0.5)));
      const denominator = tf + 1.2 * (1 - 0.75 + 0.75 * (averageLength ? doc.length / averageLength : 0));
      score += queryWeight * idf * ((tf * 2.2) / denominator);
    }
    return { entryId: doc.entry.id, score };
  }).filter((item) => item.score > 0).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aPage = pageOrdinal(entries.find((entry) => entry.id === a.entryId)?.pageId) ?? 0;
    const bPage = pageOrdinal(entries.find((entry) => entry.id === b.entryId)?.pageId) ?? 0;
    if (aPage !== bPage) return bPage - aPage;
    const aEnd = entries.find((entry) => entry.id === a.entryId)?.endMs || 0;
    const bEnd = entries.find((entry) => entry.id === b.entryId)?.endMs || 0;
    return bEnd - aEnd;
  });

  const actual = retrieveRelevantTranscriptEvidence({
    entries, media: currentMedia, range: currentRange, bundle: currentBundle, contextText,
    maxResults: 20, maxChars: 8000,
  });
  assert.deepEqual(actual.selectedEvidence.map((item) => ({ entryId: item.entryIds[0], score: item.score })), expected);
});
