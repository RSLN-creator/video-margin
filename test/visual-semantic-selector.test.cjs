'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateBox, addSafetyMargin, normalizeRegions, selectSemanticRegions,
} = require('../ai/visual-semantic-selector');

const valid = {
  uncertain: false,
  regions: [{
    bbox: [0.1, 0.2, 0.4, 0.3],
    confidence: 0.91,
    role: 'question-with-circuit',
    requiredContent: ['题干', '完整电路', '电源标注'],
    reason: '题干与电路属于同一题',
  }],
};

test('bbox uses normalized original-image coordinates and rejects unsafe values', () => {
  assert.equal(validateBox([0.1, 0.2, 0.4, 0.3]).ok, true);
  for (const bad of [
    [0, 0, 0, 0.2], [-0.1, 0, 0.2, 0.2], [0.9, 0.2, 0.2, 0.2],
    [0, 0, NaN, 0.2], [0, 0, Infinity, 0.2], [0, 0, 0.0001, 0.0001],
    [0, 0, 0.99, 0.99],
  ]) assert.equal(validateBox(bad).ok, false, JSON.stringify(bad));
  assert.equal(validateBox([0.1, 0.2, 0.4]).ok, false);
});

test('safety margin expands but clamps the box to image bounds', () => {
  assert.deepEqual(addSafetyMargin([0, 0.1, 0.2, 0.3], 0.05), [0, 0.05, 0.25, 0.4]);
});

test('normalizer rejects uncertain, malformed, low-confidence and semantically empty results', () => {
  assert.equal(normalizeRegions({ uncertain: true, reason: 'two adjacent problems' }).ok, false);
  assert.equal(normalizeRegions({ regions: [{ ...valid.regions[0], confidence: 0.2 }] }).ok, false);
  assert.equal(normalizeRegions({ regions: [{ ...valid.regions[0], requiredContent: [] }] }).ok, false);
  assert.equal(normalizeRegions({ regions: [{ ...valid.regions[0], bbox: [0, 0, 2, 2] }] }).ok, false);
});

test('semantic selection is bounded and verifies every region against the original frame', async () => {
  const stages = [];
  const result = await selectSemanticRegions({
    image: 'data:image/png;base64,AAAA',
    target: '分析题目中的电流源等效电路',
    subtitles: ['00:01:12 老师正在讲电流源'],
    callVision: async ({ stage }) => {
      stages.push(stage);
      return stage === 'semantic-select' ? valid : { complete: true, confidence: 0.9, reason: '题干与图形完整' };
    },
    maxCalls: 3,
  });
  assert.equal(result.status, 'selected');
  assert.equal(result.regions.length, 1);
  assert.deepEqual(stages, ['semantic-select', 'original-frame-completeness-check']);
  assert.equal(result.calls, 2);
  assert.ok(result.regions[0].bbox[0] < valid.regions[0].bbox[0]);
});

test('multiple complementary regions are retained and each is verified', async () => {
  const response = {
    regions: [valid.regions[0], {
      ...valid.regions[0], bbox: [0.55, 0.2, 0.3, 0.25],
      role: 'separate-waveform', requiredContent: ['波形', '坐标轴'],
    }],
  };
  let checks = 0;
  const result = await selectSemanticRegions({
    image: 'data:image/png;base64,AAAA',
    target: '电路与输出波形是互补证据',
    callVision: async ({ stage }) => {
      if (stage === 'semantic-select') return response;
      checks += 1;
      return { complete: true, confidence: 0.88 };
    },
  });
  assert.equal(result.status, 'selected');
  assert.equal(result.regions.length, 2);
  assert.equal(checks, 2);
});

test('failed completeness check falls back to the geometry result instead of cropping', async () => {
  const geometry = [{ bbox: [0.05, 0.05, 0.8, 0.8], source: 'geometry' }];
  const result = await selectSemanticRegions({
    image: 'data:image/png;base64,AAAA',
    target: '题干与图形',
    fallbackRegions: geometry,
    callVision: async ({ stage }) => stage === 'semantic-select'
      ? valid
      : { complete: false, confidence: 0.95, missing: ['电路下方电源标注'], reason: '标注被裁掉' },
  });
  assert.equal(result.status, 'fallback');
  assert.deepEqual(result.regions, geometry);
  assert.match(result.reason, /标注被裁掉/);
});

test('request budget exhaustion, provider errors and abort all preserve fallback', async () => {
  const geometry = [{ id: 'safe-geometry' }];
  const selectedTwo = { regions: [valid.regions[0], {
    ...valid.regions[0], bbox: [0.55, 0.2, 0.3, 0.25], role: 'second', requiredContent: ['second'],
  }] };
  const limited = await selectSemanticRegions({
    image: 'data:image/png;base64,AAAA', target: 'two regions', fallbackRegions: geometry,
    maxCalls: 2,
    callVision: async ({ stage }) => stage === 'semantic-select' ? selectedTwo : { complete: true, confidence: 0.9 },
  });
  assert.equal(limited.status, 'fallback');
  assert.deepEqual(limited.regions, geometry);
  assert.equal(limited.calls, 2);
  const failed = await selectSemanticRegions({
    image: 'data:image/png;base64,AAAA', target: 'x', fallbackRegions: geometry,
    callVision: async () => { throw new Error('network down'); },
  });
  assert.equal(failed.status, 'fallback');
  assert.deepEqual(failed.regions, geometry);
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await selectSemanticRegions({
    image: 'data:image/png;base64,AAAA', target: 'x', fallbackRegions: geometry,
    signal: aborted.signal, callVision: async () => { throw new Error('must not run'); },
  });
  assert.equal(cancelled.status, 'fallback');
  assert.equal(cancelled.calls, 0);
});

test('malformed model output never becomes a crop instruction', async () => {
  const geometry = [{ id: 'keep-frame' }];
  const result = await selectSemanticRegions({
    image: 'data:image/png;base64,AAAA', target: 'x', fallbackRegions: geometry,
    callVision: async () => 'Here is a bbox: [0,0,1,1]',
  });
  assert.equal(result.status, 'fallback');
  assert.deepEqual(result.regions, geometry);
});
