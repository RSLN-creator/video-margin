'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  buildCandidatePools,
  calculateRankingMetrics,
  evaluateDataset,
  mergeCandidatePools,
  validateDataset,
} = require('../domain/transcript-retrieval-evaluation');
const {
  assertDistinctInputAndOutput,
  buildCandidatePoolFile,
  evaluateFile,
  main,
  parseArgs,
  writeReport,
} = require('../tools/transcript-retrieval-evaluator.cjs');

function entry({
  id,
  courseId = 'course-a',
  targetPath = 'notes/course-a.md',
  provider = 'bilibili',
  videoId = 'BV1xx411c7mD',
  pageId = 'p1',
  sourceKey = 'bilibili:BV1xx411c7mD#p1',
  startMs,
  endMs,
  text,
}) {
  return {
    id, courseId, targetPath, provider, videoId, pageId, sourceKey,
    evidenceType: 'subtitle', source: 'subtitle', startMs, endMs, text,
  };
}

function fixture() {
  const entries = [
    entry({ id: 'relevant-a', startMs: 1_000, endMs: 2_000, text: '共射放大电路的电压增益由负载电阻决定' }),
    entry({ id: 'relevant-b', startMs: 3_000, endMs: 4_000, text: '共射放大器中频电压放大倍数与集电极负载有关' }),
    entry({ id: 'irrelevant', startMs: 5_000, endMs: 6_000, text: '滤波电容容抗随频率变化' }),
    entry({
      id: 'current-overlap', pageId: 'p2', sourceKey: 'bilibili:BV1xx411c7mD#p2',
      startMs: 9_500, endMs: 10_500, text: '共射放大电路电压增益的当前讲解',
    }),
    entry({
      id: 'future', pageId: 'p2', sourceKey: 'bilibili:BV1xx411c7mD#p2',
      startMs: 20_000, endMs: 21_000, text: '共射放大电路增益的未来推导',
    }),
    entry({
      id: 'foreign-course',
      courseId: 'course-b',
      targetPath: 'notes/course-b.md',
      sourceKey: 'bilibili:BV2yy411c7mD#p1',
      videoId: 'BV2yy411c7mD',
      startMs: 1_000,
      endMs: 2_000,
      text: '共射放大电路电压增益',
    }),
  ];
  return {
    schemaVersion: 1,
    datasetId: 'synthetic-cross-part-retrieval',
    provenance: 'constructed',
    corpusCoverage: 'complete',
    judgementCoverage: 'exhaustive',
    k: 2,
    maxChars: 500,
    annotation: { method: 'expert', rubricVersion: 'v1', adjudicated: true },
    cases: [{
      id: 'p2-query-1',
      courseId: 'course-a',
      targetPath: 'notes/course-a.md',
      media: {
        provider: 'bilibili',
        sourceKey: 'bilibili:BV1xx411c7mD#p2',
        videoId: 'BV1xx411c7mD',
        pageId: 'p2',
      },
      range: { startMs: 10_000, endMs: 15_000 },
      bundle: { subtitles: [{ text: '共射放大电路电压增益如何计算' }], transcripts: [] },
      contextText: '当前章节：放大电路',
      entries,
      judgements: [
        { entryId: 'relevant-a', relevance: 3, rationale: 'Directly explains the gain and its determining factors.' },
        { entryId: 'relevant-b', relevance: 2, rationale: 'Same concept expressed with different terminology.' },
        { entryId: 'irrelevant', relevance: 0, rationale: 'This row discusses filter capacitor impedance.' },
      ],
      noRelevantJudgedInPool: false,
    }],
  };
}

test('ranking metrics use fixed-K precision and graded DCG/nDCG correctly', () => {
  const perfect = calculateRankingMetrics([3, 2], [3, 2, 0], 2);
  assert.deepEqual(perfect, {
    precisionAtK: 1,
    recallAtKJudgedPool: 1,
    mrrAtK: 1,
    ndcgAtKJudgedPool: 1,
    relevantCount: 2,
    relevantRetrievedAtK: 2,
  });

  const reversed = calculateRankingMetrics([0, 3], [3, 2, 0], 2);
  assert.equal(reversed.precisionAtK, 0.5);
  assert.equal(reversed.recallAtKJudgedPool, 0.5);
  assert.equal(reversed.mrrAtK, 0.5);
  assert.ok(reversed.ndcgAtKJudgedPool < 1);
});

test('current incremental ranges must be valid, ordered, non-overlapping and inside the outer range', () => {
  const invalidType = fixture();
  invalidType.cases[0].currentRanges = '40-50';
  assert.throws(() => validateDataset(invalidType), /currentRanges must be an array/);

  const outside = fixture();
  outside.cases[0].currentRanges = [{ startMs: 9_000, endMs: 11_000 }];
  assert.throws(() => validateDataset(outside), /must be contained in range/);

  const overlap = fixture();
  overlap.cases[0].currentRanges = [
    { startMs: 10_000, endMs: 12_000 },
    { startMs: 11_000, endMs: 13_000 },
  ];
  assert.throws(() => validateDataset(overlap), /sorted and non-overlapping/);

  const unsorted = fixture();
  unsorted.cases[0].currentRanges = [
    { startMs: 13_000, endMs: 14_000 },
    { startMs: 10_000, endMs: 12_000 },
  ];
  assert.throws(() => validateDataset(unsorted), /sorted and non-overlapping/);
});

test('dataset validation enforces the persistent archive evidence source contract', () => {
  const missingSource = fixture();
  delete missingSource.cases[0].entries[0].source;
  assert.throws(() => validateDataset(missingSource), /source must be a non-empty string/);
  const invalidType = fixture();
  invalidType.cases[0].entries[0].evidenceType = 'unknown';
  assert.throws(() => validateDataset(invalidType), /evidenceType must be subtitle or transcript/);
});

test('relevant judgements require an explicit information-need rationale', () => {
  const dataset = fixture();
  delete dataset.cases[0].judgements[0].rationale;
  assert.throws(() => validateDataset(dataset), /rationale must be a non-empty string/);
});

test('committed synthetic dataset example conforms to the evaluator contract', () => {
  const examplePath = path.join(__dirname, '..', 'docs', 'transcript-retrieval-golden-set.example.json');
  const example = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
  assert.equal(validateDataset(example), example);
});

test('exhaustive judgement coverage requires every historical candidate to be labelled', () => {
  const dataset = fixture();
  assert.equal(validateDataset(dataset), dataset);
  dataset.cases[0].judgements.pop();
  assert.throws(() => validateDataset(dataset), /judge every in-scope historical candidate exactly once for exhaustive coverage/);
});

test('pooled judgements preserve the complete BM25 corpus and require every selected historical top-K result to be judged', () => {
  const dataset = fixture();
  dataset.judgementCoverage = 'pooled';
  dataset.cases[0].judgements = dataset.cases[0].judgements.filter((item) => item.entryId !== 'irrelevant');
  const report = evaluateDataset(dataset);
  const item = report.cases[0];
  assert.equal(item.candidateAudit.scopedRows, 5);
  assert.equal(item.candidateAudit.historicalRows, 3);
  assert.equal(item.candidateAudit.historicalJudgedRows, 2);
  assert.equal(item.candidateAudit.historicalUnjudgedRows, 1);
  assert.equal(item.evaluationScope, 'judged-pool');
  assert.equal(item.metrics.precisionAtK, 1);
  assert.equal(item.metrics.recallAtK, null);
  assert.equal(item.metrics.recallAtKJudgedPool, 1);
  assert.equal(item.metrics.mrrAtK, 1);
  assert.equal(item.metrics.ndcgAtK, null);
  assert.equal(item.metrics.ndcgAtKJudgedPool, 1);
  assert.equal(report.dataset.judgementCoverage, 'pooled');
  assert.equal(report.protocol.exactRecallAndNdcgAvailable, false);

  const unjudgedTopK = structuredClone(dataset);
  unjudgedTopK.cases[0].judgements = unjudgedTopK.cases[0].judgements
    .filter((item) => item.entryId !== 'relevant-a');
  assert.throws(() => evaluateDataset(unjudgedTopK), /selected unjudged historical evidence in top-K/);
});

test('pooled judgements cannot split duplicate subtitle and ASR evidence rows', () => {
  const dataset = fixture();
  dataset.judgementCoverage = 'pooled';
  const original = dataset.cases[0].entries.find((item) => item.id === 'relevant-a');
  dataset.cases[0].entries.push({
    ...original,
    id: 'relevant-a-asr-copy',
    evidenceType: 'transcript',
    source: 'whisper',
  });
  assert.throws(() => validateDataset(dataset), /judge duplicate subtitle\/ASR rows as one evidence group/);
});

test('real-course Gold Sets require per-item dual ratings and adjudicated disagreements', () => {
  const dataset = fixture();
  dataset.provenance = 'real-course';
  dataset.annotation = {
    method: 'human', annotatorCount: 2, annotatorIds: ['reviewer-a', 'reviewer-b'],
    adjudicated: true, rubricVersion: 'v1',
  };
  for (const judgement of dataset.cases[0].judgements) {
    judgement.ratings = [
      { annotatorId: 'reviewer-a', relevance: judgement.relevance },
      { annotatorId: 'reviewer-b', relevance: judgement.relevance },
    ];
    if (judgement.relevance > 0) judgement.rationale = 'Adjudicated relevance rationale.';
  }
  dataset.cases[0].judgements[0].ratings[1].relevance = 2;
  dataset.cases[0].judgements[0].adjudicationNote = 'Reviewer disagreement resolved against the rubric.';
  assert.equal(validateDataset(dataset), dataset);
  const report = evaluateDataset(dataset);
  assert.deepEqual(report.dataset.annotation, {
    method: 'human', annotatorCount: 2, adjudicated: true, rubricVersion: 'v1',
  });

  const missingRating = structuredClone(dataset);
  missingRating.cases[0].judgements[0].ratings.pop();
  assert.throws(() => validateDataset(missingRating), /one independent rating per annotator/);

  const missingAdjudication = structuredClone(dataset);
  delete missingAdjudication.cases[0].judgements[0].adjudicationNote;
  assert.throws(() => validateDataset(missingAdjudication), /adjudicationNote must be a non-empty string/);

  const missingDatasetAdjudication = structuredClone(dataset);
  missingDatasetAdjudication.provenance = 'real-media';
  missingDatasetAdjudication.annotation.adjudicated = false;
  assert.throws(() => validateDataset(missingDatasetAdjudication), /annotation.adjudicated=true/);

  const unexplainedOverride = structuredClone(dataset);
  unexplainedOverride.cases[0].judgements[0].ratings = [
    { annotatorId: 'reviewer-a', relevance: 2 },
    { annotatorId: 'reviewer-b', relevance: 2 },
  ];
  delete unexplainedOverride.cases[0].judgements[0].adjudicationNote;
  assert.throws(() => validateDataset(unexplainedOverride), /adjudicationNote must be a non-empty string/);

  const invalidMetadata = structuredClone(dataset);
  invalidMetadata.annotation.annotatorIds = ['reviewer-a', 'reviewer-a'];
  assert.throws(() => validateDataset(invalidMetadata), /unique annotatorIds list/);
});

test('sampled retrieval corpora never claim full-course Recall or nDCG', () => {
  const dataset = fixture();
  dataset.corpusCoverage = 'sampled';
  const report = evaluateDataset(dataset);
  const item = report.cases[0];
  assert.equal(item.evaluationScope, 'judged-pool');
  assert.equal(item.metrics.recallAtK, null);
  assert.equal(item.metrics.ndcgAtK, null);
  assert.equal(item.metrics.recallAtKJudgedPool, 1);
  assert.equal(item.metrics.ndcgAtKJudgedPool, 1);
});

test('evaluation excludes future/current and foreign course/note rows before retrieval', () => {
  const report = evaluateDataset(fixture(), { datasetText: '{"fixture":true}' });
  const item = report.cases[0];
  assert.equal(item.candidateAudit.excludedOutOfScopeRows, 1);
  assert.equal(item.candidateAudit.futureRows, 1);
  assert.equal(item.candidateAudit.currentOverlapRows, 1);
  assert.equal(item.candidateAudit.selectedFutureGroupCount, 0);
  assert.equal(item.candidateAudit.selectedCurrentOverlapGroupCount, 0);
  assert.equal(item.candidateAudit.selectedOutOfScopeGroupCount, 0);
  assert.equal(item.candidateAudit.selectedUnknownGroupCount, 0);
  assert.equal(item.retrieval.selectedEntryIds.includes('foreign-course'), false);
  assert.equal(item.metrics.precisionAtK, 1);
  assert.equal(item.metrics.recallAtK, 1);
  assert.equal(item.metrics.mrrAtK, 1);
  assert.equal(item.metrics.ndcgAtK, 1);
  assert.ok(item.retrieval.selectedEntryIds.includes('relevant-a'));
  assert.ok(item.retrieval.selectedEntryIds.includes('relevant-b'));
  assert.equal(item.retrieval.selectedEntryIds.includes('irrelevant'), false);
  assert.equal(report.dataset.sha256.length, 64);
  assert.equal(report.protocol.noModelCalls, true);
  assert.equal(Object.hasOwn(item, 'courseId'), false);
  assert.equal(Object.hasOwn(item, 'targetPath'), false);
  assert.equal(Object.hasOwn(report.dataset.annotation, 'annotatorIds'), false);
});

test('partial replay judges historical evidence in gaps but excludes overlapping ranges', () => {
  const entries = [
    entry({ id: 'gap-relevant', pageId: 'p2', sourceKey: 'bilibili:BV1xx411c7mD#p2', startMs: 55_000, endMs: 60_000, text: '共射放大器电压增益由负载决定' }),
    entry({ id: 'current-overlap', pageId: 'p2', sourceKey: 'bilibili:BV1xx411c7mD#p2', startMs: 45_000, endMs: 46_000, text: '共射放大器电压增益当前片段' }),
    entry({ id: 'future', pageId: 'p2', sourceKey: 'bilibili:BV1xx411c7mD#p2', startMs: 92_000, endMs: 94_000, text: '共射放大器电压增益后续讲解' }),
  ];
  const dataset = {
    schemaVersion: 1,
    datasetId: 'partial-replay-gaps',
    provenance: 'constructed',
    corpusCoverage: 'complete',
    judgementCoverage: 'exhaustive',
    k: 1,
    annotation: { method: 'expert', rubricVersion: 'v1', adjudicated: true },
    cases: [{
      id: 'partial-query',
      courseId: 'course-a',
      targetPath: 'notes/course-a.md',
      media: { provider: 'bilibili', sourceKey: 'bilibili:BV1xx411c7mD#p2', videoId: 'BV1xx411c7mD', pageId: 'p2' },
      range: { startMs: 20_000, endMs: 100_000 },
      currentRanges: [{ startMs: 40_000, endMs: 50_000 }, { startMs: 80_000, endMs: 90_000 }],
      bundle: { subtitles: [{ text: '共射放大器电压增益如何计算' }] },
      entries,
      judgements: [{ entryId: 'gap-relevant', relevance: 3, rationale: 'The gap segment explains the same gain relation needed by the current query.' }],
      noRelevantJudgedInPool: false,
    }],
  };
  const item = evaluateDataset(dataset).cases[0];
  assert.deepEqual(item.retrieval.selectedEntryIds, ['gap-relevant']);
  assert.equal(item.candidateAudit.historicalRows, 1);
  assert.equal(item.candidateAudit.currentOverlapRows, 1);
  assert.equal(item.candidateAudit.futureRows, 1);
  assert.equal(item.metrics.recallAtK, 1);
});

test('no-relevant pools report undefined recall/nDCG but a zero reciprocal rank', () => {
  const report = calculateRankingMetrics([0, 0], [0, 0, 0], 2);
  assert.equal(report.precisionAtK, 0);
  assert.equal(report.recallAtKJudgedPool, null);
  assert.equal(report.mrrAtK, 0);
  assert.equal(report.ndcgAtKJudgedPool, null);
});

test('macro Recall/nDCG exclude queries with no judged relevant evidence', () => {
  const dataset = fixture();
  const noRelevant = structuredClone(dataset.cases[0]);
  noRelevant.id = 'no-relevant-query';
  noRelevant.noRelevantJudgedInPool = true;
  noRelevant.judgements.forEach((judgement) => {
    judgement.relevance = 0;
    delete judgement.rationale;
  });
  dataset.cases.push(noRelevant);
  const report = evaluateDataset(dataset);
  assert.equal(report.summary.meanPrecisionAtK, 0.5);
  assert.equal(report.summary.meanRecallAtK, 1);
  assert.equal(report.summary.meanNdcgAtK, 1);
  assert.equal(report.summary.meanMrrAtK, 0.5);
  assert.equal(report.summary.noRelevantJudgedPoolCaseCount, 1);
});

test('pool-only mode exports ranked evidence without relevance labels or quality metrics', () => {
  const dataset = fixture();
  delete dataset.annotation;
  delete dataset.cases[0].judgements;
  delete dataset.cases[0].noRelevantJudgedInPool;
  const report = buildCandidatePools(dataset, {
    datasetText: JSON.stringify(dataset),
    implementation: {
      commitSha: 'a'.repeat(40),
      workingTreeDirty: false,
      retrievalSourceSha256: 'a'.repeat(64),
      evaluatorSourceSha256: 'c'.repeat(64),
    },
  });
  assert.equal(report.mode, 'transcript-retrieval-candidate-pool');
  assert.equal(report.protocol.noQualityMetrics, true);
  assert.equal(report.protocol.noModelCalls, true);
  assert.equal(Object.hasOwn(report, 'summary'), true);
  assert.equal(Object.hasOwn(report.summary, 'meanPrecisionAtK'), false);
  assert.deepEqual(report.cases[0].candidates.map((item) => item.rank), [1, 2]);
  assert.ok(report.cases[0].candidates.every((item) => item.rows.every((row) => row.text)));
  assert.equal(report.cases[0].candidates.flatMap((item) => item.entryIds).includes('foreign-course'), false);
  assert.ok(report.cases[0].candidates.flatMap((item) => item.entryIds).every((id) => (
    ['relevant-a', 'relevant-b'].includes(id)
  )));
});

test('candidate pool merge unions baseline and candidate top-K and preserves per-ranker positions', () => {
  const dataset = fixture();
  const datasetText = JSON.stringify(dataset);
  const reportA = buildCandidatePools(dataset, {
    datasetText,
    implementation: {
      commitSha: 'a'.repeat(40),
      workingTreeDirty: false,
      retrievalSourceSha256: 'a'.repeat(64),
      evaluatorSourceSha256: 'c'.repeat(64),
    },
  });
  const reportB = structuredClone(reportA);
  reportB.implementation = {
    commitSha: 'b'.repeat(40),
    workingTreeDirty: false,
    retrievalSourceSha256: 'b'.repeat(64),
    evaluatorSourceSha256: 'c'.repeat(64),
  };
  const irrelevant = dataset.cases[0].entries.find((item) => item.id === 'irrelevant');
  const relevantB = dataset.cases[0].entries.find((item) => item.id === 'relevant-b');
  reportB.cases[0].candidates = [
    {
      rank: 1,
      score: 0.95,
      entryIds: ['relevant-b'],
      rows: [{
        id: relevantB.id,
        sourceKey: relevantB.sourceKey,
        provider: relevantB.provider,
        videoId: relevantB.videoId,
        pageId: relevantB.pageId,
        evidenceType: relevantB.evidenceType,
        source: relevantB.source,
        startMs: relevantB.startMs,
        endMs: relevantB.endMs,
        text: relevantB.text,
      }],
    },
    {
      rank: 2,
      score: 0.7,
      entryIds: ['irrelevant'],
      rows: [{
        id: irrelevant.id,
        sourceKey: irrelevant.sourceKey,
        provider: irrelevant.provider,
        videoId: irrelevant.videoId,
        pageId: irrelevant.pageId,
        evidenceType: irrelevant.evidenceType,
        source: irrelevant.source,
        startMs: irrelevant.startMs,
        endMs: irrelevant.endMs,
        text: irrelevant.text,
      }],
    },
  ];
  const merged = mergeCandidatePools([reportA, reportB]);
  assert.equal(merged.mode, 'transcript-retrieval-relevance-pool');
  assert.equal(merged.summary.implementationCount, 2);
  assert.equal(merged.dataset.provenance, dataset.provenance);
  assert.equal(merged.dataset.judgementCoverage, dataset.judgementCoverage);
  assert.equal(merged.summary.candidateGroupCount, 3);
  const shared = merged.cases[0].candidates.find((item) => item.entryIds.includes('relevant-b'));
  assert.equal(shared.rankedBy.length, 2);
  assert.deepEqual(shared.rankedBy.map((item) => item.rank), [2, 1]);
  assert.ok(merged.cases[0].candidates.some((item) => item.entryIds.includes('irrelevant')));
  assert.equal(merged.protocol.noQualityMetrics, true);

  const mismatchedDataset = structuredClone(reportB);
  mismatchedDataset.dataset.sha256 = 'd'.repeat(64);
  assert.throws(() => mergeCandidatePools([reportA, mismatchedDataset]), /same dataset/);
  const sameAlgorithm = structuredClone(reportB);
  sameAlgorithm.implementation.retrievalSourceSha256 = 'a'.repeat(64);
  assert.throws(() => mergeCandidatePools([reportA, sameAlgorithm]), /distinct retrieval implementations/);
});

test('CLI validates paths, emits reproducible reports and protects private output files', () => {
  assert.deepEqual(parseArgs(['--dataset', './private.json']), {
    dataset: './private.json', out: null, force: false, poolOnly: false, mergePools: [],
  });
  assert.deepEqual(parseArgs(['--dataset', './private.json', '--out', './report.json', '--force']), {
    dataset: './private.json', out: './report.json', force: true, poolOnly: false, mergePools: [],
  });
  assert.deepEqual(parseArgs(['--dataset', './private.json', '--pool-only', '--out', './pool.json']), {
    dataset: './private.json', out: './pool.json', force: false, poolOnly: true, mergePools: [],
  });
  assert.deepEqual(parseArgs(['--merge-pools', './base.json', './candidate.json', '--out', './merged.json']), {
    dataset: null, out: './merged.json', force: false, poolOnly: false,
    mergePools: ['./base.json', './candidate.json'],
  });
  assert.throws(() => parseArgs([]), /Usage:/);
  assert.throws(() => parseArgs(['--dataset', './private.json', '--force']), /requires --out/);
  assert.throws(() => parseArgs(['--dataset', './private.json', '--unknown']), /Unknown/);
  assert.throws(() => parseArgs(['--dataset', './private.json', '--pool-only']), /requires --out/);
  assert.throws(() => parseArgs(['--merge-pools', './one.json', '--out', './merged.json']), /at least two/);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-transcript-eval-'));
  try {
    const datasetPath = path.join(directory, 'dataset.json');
    const outputPath = path.join(directory, 'report.json');
    fs.writeFileSync(datasetPath, JSON.stringify(fixture()), 'utf8');
    const report = evaluateFile(datasetPath);
    const stdoutReport = { value: '', write(value) { this.value += value; } };
    const stdoutResult = main(['--dataset', datasetPath], { stdout: stdoutReport });
    assert.equal(stdoutResult.dataset.sha256, report.dataset.sha256);
    assert.equal(JSON.parse(stdoutReport.value).dataset.sha256, report.dataset.sha256);
    assert.equal(report.dataset.sha256.length, 64);
    assert.match(report.implementation.retrievalSourceSha256, /^[a-f0-9]{64}$/);
    assert.match(report.implementation.evaluatorSourceSha256, /^[a-f0-9]{64}$/);
    writeReport(outputPath, report);
    const written = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    assert.equal(written.dataset.sha256, report.dataset.sha256);
    assert.throws(() => writeReport(outputPath, report), /EEXIST/);
    assert.throws(() => require('../tools/transcript-retrieval-evaluator.cjs').main(
      ['--dataset', datasetPath, '--out', datasetPath, '--force'], { stdout: { write() {} } }
    ), /must not overwrite/);

    const poolDataset = fixture();
    delete poolDataset.annotation;
    delete poolDataset.cases[0].judgements;
    delete poolDataset.cases[0].noRelevantJudgedInPool;
    const poolDatasetPath = path.join(directory, 'pool-dataset.json');
    const poolOutputPath = path.join(directory, 'pool-output.json');
    fs.writeFileSync(poolDatasetPath, JSON.stringify(poolDataset), 'utf8');
    const poolStdout = { value: '', write(value) { this.value += value; } };
    const poolReport = main([
      '--dataset', poolDatasetPath, '--pool-only', '--out', poolOutputPath,
    ], { stdout: poolStdout });
    assert.equal(poolReport.mode, 'transcript-retrieval-candidate-pool');
    assert.match(poolStdout.value, /candidate pool written/);
    assert.equal(JSON.parse(fs.readFileSync(poolOutputPath, 'utf8')).mode, poolReport.mode);

    const basePoolPath = path.join(directory, 'base-pool.json');
    const candidatePoolPath = path.join(directory, 'candidate-pool.json');
    writeReport(basePoolPath, poolReport);
    const candidatePool = structuredClone(poolReport);
    candidatePool.implementation.retrievalSourceSha256 = 'b'.repeat(64);
    writeReport(candidatePoolPath, candidatePool);
    const mergedPoolPath = path.join(directory, 'merged-pool.json');
    const mergeStdout = { value: '', write(value) { this.value += value; } };
    const mergedReport = main([
      '--merge-pools', basePoolPath, candidatePoolPath, '--out', mergedPoolPath,
    ], { stdout: mergeStdout });
    assert.equal(mergedReport.mode, 'transcript-retrieval-relevance-pool');
    assert.match(mergeStdout.value, /relevance pool written/);
    assert.equal(JSON.parse(fs.readFileSync(mergedPoolPath, 'utf8')).mode, mergedReport.mode);
    assert.doesNotThrow(() => assertDistinctInputAndOutput(
      datasetPath, path.join(directory, 'new-output-folder', 'report.json')
    ));
    const hardLinkPath = path.join(directory, 'dataset-hardlink.json');
    fs.linkSync(datasetPath, hardLinkPath);
    assert.throws(() => assertDistinctInputAndOutput(datasetPath, hardLinkPath), /must not alias/);
    writeReport(outputPath, { replaced: true }, { force: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(outputPath, 'utf8')), { replaced: true });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(outputPath).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});