'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { STRATEGIES, validateManifest, validateResults, intersectionOverUnion, matchRegions, evaluate, runCli } =
  require('../tools/visual-golden-set-evaluator.cjs');

function makeManifest() {
  return {
    schemaVersion: 1,
    cases: Array.from({ length: 20 }, (_, index) => {
      const pair = index < 5;
      return {
        id: 'frame-' + index,
        framePath: 'Video Notes/_assets/frame-' + index + '.png',
        atMs: index * 1000,
        category: pair ? 'question-figure' : 'equation',
        target: pair ? '题目与配图' : '课程公式',
        expectedRegions: pair ? [
          { role: 'question', bbox: [0.1, 0.1, 0.4, 0.3], requiredContent: ['题干'] },
          { role: 'diagram', bbox: [0.55, 0.1, 0.35, 0.5], requiredContent: ['图中箭头'] },
        ] : [{ role: 'equation', bbox: [0.15, 0.2, 0.6, 0.25], requiredContent: ['公式上下标'] }],
      };
    }),
  };
}

test('Golden Set requires 20 real frames and five labelled question+figure pairs', () => {
  const manifest = makeManifest();
  assert.deepEqual(validateManifest(manifest), { caseCount: 20, questionFigurePairs: 5 });
  assert.throws(() => validateManifest({ ...manifest, cases: manifest.cases.slice(0, 19) }), /at least 20/);
  const missingFigure = structuredClone(manifest);
  missingFigure.cases[0].expectedRegions = [{ role: 'question', bbox: [0.1, 0.1, 0.4, 0.3] }];
  assert.throws(() => validateManifest(missingFigure), /both question and figure/);
});

test('manifest rejects absolute paths, traversal, duplicate ids and invalid boxes', () => {
  const absolute = makeManifest();
  absolute.cases[0].framePath = 'D:/private/frame.png';
  assert.throws(() => validateManifest(absolute), /vault-relative/);
  const traversal = makeManifest();
  traversal.cases[0].framePath = 'Video Notes/../../frame.png';
  assert.throws(() => validateManifest(traversal), /vault-relative/);
  const duplicate = makeManifest();
  duplicate.cases[1].id = duplicate.cases[0].id;
  assert.throws(() => validateManifest(duplicate), /duplicate case id/);
  const invalidBox = makeManifest();
  invalidBox.cases[0].expectedRegions[0].bbox = [0.8, 0.1, 0.3, 0.2];
  assert.throws(() => validateManifest(invalidBox), /normalized within/);
});

test('IoU matching is deterministic and one-to-one for multiple regions', () => {
  assert.equal(intersectionOverUnion([0, 0, 1, 1], [0.5, 0.5, 0.5, 0.5]), 0.25);
  const expected = [
    { role: 'question', bbox: [0, 0, 0.5, 0.5] },
    { role: 'diagram', bbox: [0.5, 0, 0.5, 0.5] },
  ];
  const predicted = [
    { role: 'question', bbox: [0, 0, 0.5, 0.5] },
    { role: 'question', bbox: [0.02, 0.02, 0.46, 0.46] },
    { role: 'diagram', bbox: [0.5, 0, 0.5, 0.5] },
  ];
  const result = matchRegions(expected, predicted, 0.5);
  assert.equal(result.matched, 2);
  assert.equal(result.roleCorrect, 2);
  assert.equal(result.meanIoU, 1);
});

test('results reject duplicate rows and unsupported strategies or invalid usage', () => {
  const manifest = makeManifest();
  const row = { caseId: 'frame-0', strategy: 'geometry', status: 'completed', predictedRegions: [] };
  assert.throws(() => validateResults({ schemaVersion: 1, runs: [row, row] }, manifest), /duplicate result/);
  assert.throws(() => validateResults({ schemaVersion: 1, runs: [{ ...row, strategy: 'imaginary' }] }, manifest),
    /strategy must be one of/);
  assert.throws(() => validateResults({ schemaVersion: 1, runs: [{ ...row, usage: { totalTokens: -1 } }] }, manifest),
    /must be non-negative/);
});

test('report aggregates metrics and keeps missing strategies explicit', () => {
  const manifest = makeManifest();
  const runs = manifest.cases.map((item) => ({
    caseId: item.id,
    strategy: 'geometry',
    status: 'completed',
    predictedRegions: item.expectedRegions.map((region) => ({ role: region.role, bbox: [...region.bbox] })),
    calls: 0,
    elapsedMs: 10 + item.atMs / 1000,
    fallback: item.id === 'frame-0' ? 'full-frame' : null,
    humanReview: {
      complete: true, criticalContentClipped: false, adjacentContentIncluded: false,
      semanticOwnershipCorrect: true, readable: true,
    },
  }));
  runs.push({
    caseId: 'frame-0', strategy: 'semantic-one-shot', status: 'completed',
    predictedRegions: [{ role: 'question', bbox: [0.1, 0.1, 0.4, 0.3] }],
    calls: 2, usage: { promptTokens: 300, completionTokens: 40, totalTokens: 340 },
    cost: { amount: 0.003, currency: 'USD', source: 'provider price snapshot 2026-12-10', estimated: true },
    elapsedMs: 900,
  });
  runs.push({ caseId: 'frame-0', strategy: 'grid-refine', status: 'not-implemented' });
  const report = evaluate(manifest, { schemaVersion: 1, runs });
  const get = (strategy) => report.strategies.find((item) => item.strategy === strategy);
  assert.equal(get('geometry').precision, 1);
  assert.equal(get('geometry').recall, 1);
  assert.equal(get('geometry').meanIoU, 1);
  assert.equal(get('geometry').fallbackRate, 0.05);
  assert.equal(get('geometry').humanReview.complete, 20);
  assert.equal(get('semantic-one-shot').missingCases, 19);
  assert.equal(get('semantic-one-shot').usage.totalTokens, 340);
  assert.deepEqual(get('semantic-one-shot').costByCurrency, [{
    currency: 'USD', amount: 0.003, actualRuns: 0, estimatedRuns: 1,
    sources: ['provider price snapshot 2026-12-10'],
  }]);
  assert.equal(get('grid-refine').status, 'not-evaluated');
  assert.equal(get('grid-refine').notImplementedCases, 1);
  assert.equal(get('grid-refine').missingCases, 19);
  assert.equal(get('geometry-semantic-hybrid').status, 'not-evaluated');
  assert.equal(get('geometry-semantic-hybrid').missingCases, 20);
  assert.deepEqual(report.strategies.map((item) => item.strategy), STRATEGIES);
});

test('results reject null usage and null human-review objects rather than crashing later', () => {
  const manifest = makeManifest();
  const row = { caseId: 'frame-0', strategy: 'geometry', status: 'completed' };
  assert.throws(() => validateResults({ schemaVersion: 1, runs: [{ ...row, usage: null }] }, manifest),
    /usage must be an object/);
  assert.throws(() => validateResults({ schemaVersion: 1, runs: [{ ...row, humanReview: null }] }, manifest),
    /humanReview must be an object/);
});

test('costs preserve currency and distinguish provider actual from estimates', () => {
  const manifest = makeManifest();
  const runs = [
    { caseId: 'frame-0', strategy: 'geometry', status: 'completed',
      cost: { amount: 0.01, currency: 'USD', source: 'invoice usage', estimated: false } },
    { caseId: 'frame-1', strategy: 'geometry', status: 'completed',
      cost: { amount: 0.02, currency: 'USD', source: 'catalog price', estimated: true } },
    { caseId: 'frame-2', strategy: 'geometry', status: 'completed',
      cost: { amount: 2, currency: 'CNY', source: 'provider ledger', estimated: false } },
  ];
  const result = evaluate(manifest, { schemaVersion: 1, runs });
  assert.deepEqual(result.strategies[0].costByCurrency, [
    { currency: 'CNY', amount: 2, actualRuns: 1, estimatedRuns: 0, sources: ['provider ledger'] },
    { currency: 'USD', amount: 0.03, actualRuns: 1, estimatedRuns: 1, sources: ['invoice usage', 'catalog price'] },
  ]);
});

test('CLI writes valid JSON with a real trailing newline', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-visual-eval-'));
  try {
    const manifestPath = path.join(directory, 'manifest.json');
    const resultsPath = path.join(directory, 'results.json');
    const outputPath = path.join(directory, 'report.json');
    fs.writeFileSync(manifestPath, JSON.stringify(makeManifest()));
    fs.writeFileSync(resultsPath, JSON.stringify({ schemaVersion: 1, runs: [] }));
    runCli(['--manifest', manifestPath, '--results', resultsPath, '--out', outputPath]);
    const output = fs.readFileSync(outputPath, 'utf8');
    assert.ok(output.endsWith('\n'), 'report must end with an actual newline');
    assert.equal(JSON.parse(output).schemaVersion, 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('cost aggregation keeps sub-cent precision', () => {
  const manifest = makeManifest();
  const result = evaluate(manifest, { schemaVersion: 1, runs: [{
    caseId: 'frame-0',
    strategy: 'geometry',
    status: 'completed',
    cost: { amount: 0.00001, currency: 'USD', source: 'provider rate card', estimated: true },
  }] });
  assert.equal(result.strategies[0].costByCurrency[0].amount, 0.00001);
});
