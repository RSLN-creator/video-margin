'use strict';

const crypto = require('node:crypto');
const {
  isHistoricalEntry,
  pageOrdinal,
  retrieveRelevantTranscriptEvidence,
} = require('./transcript-retrieval');

const DATASET_SCHEMA_VERSION = 1;
const EVALUATOR_VERSION = '1.0.0';
const ALLOWED_PROVENANCE = new Set(['real-course', 'real-media', 'constructed']);

function fail(message) {
  throw new Error('transcript retrieval dataset: ' + message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim()) fail(label + ' must be a non-empty string');
}

function validRange(value) {
  return isRecord(value)
    && Number.isSafeInteger(value.startMs)
    && Number.isSafeInteger(value.endMs)
    && value.startMs >= 0
    && value.endMs > value.startMs;
}

function normalizedText(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function evidenceKey(entry) {
  return [
    entry.sourceKey,
    entry.startMs,
    entry.endMs,
    normalizedText(entry.text),
  ].join('\u0000');
}

function rangesFor(testCase) {
  return Array.isArray(testCase.currentRanges) && testCase.currentRanges.length
    ? testCase.currentRanges
    : [testCase.range];
}

function historicalEntriesFor(testCase, scopedEntries) {
  const ranges = rangesFor(testCase);
  const latestStart = ranges.reduce((maximum, range) => Math.max(maximum, range.startMs), 0);
  return scopedEntries.filter((entry) => isHistoricalEntry(
    entry,
    testCase.media,
    { ...testCase.range, startMs: latestStart },
    ranges
  ));
}

function sameMedia(entry, media) {
  if (entry.provider !== media.provider) return false;
  if (media.provider === 'bilibili') return Boolean(media.videoId) && entry.videoId === media.videoId;
  return entry.sourceKey === media.sourceKey;
}

function isFutureEntry(entry, media, currentRanges) {
  if (!sameMedia(entry, media)) return false;
  if (media.provider === 'bilibili') {
    const currentPage = pageOrdinal(media.pageId);
    const entryPage = pageOrdinal(entry.pageId);
    if (currentPage !== null && entryPage !== null) {
      if (entryPage > currentPage) return true;
      if (entryPage < currentPage) return false;
    } else if (entry.sourceKey !== media.sourceKey) {
      return false;
    }
  }
  const latestEnd = currentRanges.reduce((maximum, range) => Math.max(maximum, range.endMs), 0);
  return entry.startMs >= latestEnd;
}

function isCurrentOverlap(entry, media, currentRanges) {
  if (!sameMedia(entry, media)) return false;
  if (media.provider === 'bilibili') {
    const currentPage = pageOrdinal(media.pageId);
    const entryPage = pageOrdinal(entry.pageId);
    if (currentPage !== null && entryPage !== null && currentPage !== entryPage) return false;
    if ((currentPage === null || entryPage === null) && entry.sourceKey !== media.sourceKey) return false;
  }
  return currentRanges.some((range) => entry.startMs < range.endMs && entry.endMs > range.startMs);
}

function validateEntry(entry, label) {
  if (!isRecord(entry)) fail(label + ' must be an object');
  for (const field of ['id', 'courseId', 'targetPath', 'sourceKey', 'provider', 'evidenceType', 'source', 'text']) {
    nonEmptyString(entry[field], label + '.' + field);
  }
  if (!['subtitle', 'transcript'].includes(entry.evidenceType)) {
    fail(label + '.evidenceType must be subtitle or transcript');
  }
  if (!Number.isSafeInteger(entry.startMs) || entry.startMs < 0
    || !Number.isSafeInteger(entry.endMs) || entry.endMs <= entry.startMs) {
    fail(label + ' has an invalid media interval');
  }
  if (entry.provider === 'bilibili') {
    nonEmptyString(entry.videoId, label + '.videoId');
    if (entry.pageId !== null && entry.pageId !== undefined && typeof entry.pageId !== 'string') {
      fail(label + '.pageId must be a string when present');
    }
  }
}

function validateDataset(dataset, { poolOnly = false } = {}) {
  if (!isRecord(dataset)) fail('root must be an object');
  if (dataset.schemaVersion !== DATASET_SCHEMA_VERSION) {
    fail('schemaVersion must be ' + DATASET_SCHEMA_VERSION);
  }
  nonEmptyString(dataset.datasetId, 'datasetId');
  if (!ALLOWED_PROVENANCE.has(dataset.provenance)) {
    fail('provenance must be real-course, real-media, or constructed');
  }
  if (!['complete', 'sampled'].includes(dataset.corpusCoverage)) {
    fail('corpusCoverage must be complete or sampled');
  }
  if (!['exhaustive', 'pooled'].includes(dataset.judgementCoverage)) {
    fail('judgementCoverage must be exhaustive or pooled');
  }
  if (!Number.isInteger(dataset.k) || dataset.k < 1 || dataset.k > 20) {
    fail('k must be an integer from 1 to 20');
  }
  const maxChars = dataset.maxChars === undefined ? 1800 : dataset.maxChars;
  if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > 8000) {
    fail('maxChars must be an integer from 1 to 8000');
  }

  const annotation = dataset.annotation;
  if (!poolOnly) {
    if (!isRecord(annotation)) fail('annotation metadata is required');
    nonEmptyString(annotation.method, 'annotation.method');
    nonEmptyString(annotation.rubricVersion, 'annotation.rubricVersion');
    if (typeof annotation.adjudicated !== 'boolean') fail('annotation.adjudicated must be boolean');
    if (annotation.method === 'human') {
      if (!Number.isInteger(annotation.annotatorCount) || annotation.annotatorCount < 1) {
        fail('human annotation requires annotatorCount >= 1');
      }
      if (!Array.isArray(annotation.annotatorIds)
        || annotation.annotatorIds.length !== annotation.annotatorCount
        || annotation.annotatorIds.some((id) => typeof id !== 'string' || !id.trim())
        || new Set(annotation.annotatorIds).size !== annotation.annotatorIds.length) {
        fail('human annotation requires a unique annotatorIds list matching annotatorCount');
      }
    }
    if (dataset.provenance === 'real-course'
      && (annotation.method !== 'human' || annotation.annotatorCount < 2 || !annotation.adjudicated)) {
      fail('real-course Gold Sets require >=2 human annotators and adjudicated judgements');
    }
  }

  if (!Array.isArray(dataset.cases) || dataset.cases.length === 0) {
    fail('cases must be a non-empty array');
  }
  const caseIds = new Set();
  for (const [caseIndex, testCase] of dataset.cases.entries()) {
    const label = 'cases[' + caseIndex + ']';
    if (!isRecord(testCase)) fail(label + ' must be an object');
    nonEmptyString(testCase.id, label + '.id');
    if (caseIds.has(testCase.id)) fail('duplicate case id: ' + testCase.id);
    caseIds.add(testCase.id);
    nonEmptyString(testCase.courseId, label + '.courseId');
    nonEmptyString(testCase.targetPath, label + '.targetPath');
    if (!isRecord(testCase.media)) fail(label + '.media must be an object');
    nonEmptyString(testCase.media.provider, label + '.media.provider');
    nonEmptyString(testCase.media.sourceKey, label + '.media.sourceKey');
    if (testCase.media.provider === 'bilibili') {
      nonEmptyString(testCase.media.videoId, label + '.media.videoId');
    }
    if (!validRange(testCase.range)) fail(label + '.range is invalid');
    if (testCase.currentRanges !== undefined && testCase.currentRanges !== null
      && !Array.isArray(testCase.currentRanges)) {
      fail(label + '.currentRanges must be an array when provided');
    }
    const ranges = rangesFor(testCase);
    if (!ranges.length || ranges.some((range) => !validRange(range))) {
      fail(label + '.currentRanges contains an invalid interval');
    }
    let previousRangeEnd = testCase.range.startMs;
    for (const [rangeIndex, range] of ranges.entries()) {
      if (range.startMs < testCase.range.startMs || range.endMs > testCase.range.endMs) {
        fail(label + '.currentRanges[' + rangeIndex + '] must be contained in range');
      }
      if (range.startMs < previousRangeEnd) {
        fail(label + '.currentRanges must be sorted and non-overlapping');
      }
      previousRangeEnd = range.endMs;
    }
    if (testCase.contextText !== undefined && typeof testCase.contextText !== 'string') {
      fail(label + '.contextText must be a string');
    }
    if (!isRecord(testCase.bundle)) fail(label + '.bundle must be an object');
    for (const field of ['subtitles', 'transcripts']) {
      if (testCase.bundle[field] !== undefined && !Array.isArray(testCase.bundle[field])) {
        fail(label + '.bundle.' + field + ' must be an array');
      }
      for (const [rowIndex, row] of (testCase.bundle[field] ?? []).entries()) {
        if (!isRecord(row) || typeof row.text !== 'string' || !row.text.trim()) {
          fail(label + '.bundle.' + field + '[' + rowIndex + '].text is required');
        }
      }
    }
    if (!Array.isArray(testCase.entries) || testCase.entries.length === 0) {
      fail(label + '.entries must be a non-empty archive candidate pool');
    }
    const entryIds = new Set();
    for (const [entryIndex, entry] of testCase.entries.entries()) {
      validateEntry(entry, label + '.entries[' + entryIndex + ']');
      if (entryIds.has(entry.id)) fail(label + ' contains duplicate entry id: ' + entry.id);
      entryIds.add(entry.id);
    }

    // Candidate-pool generation validates the retrieval input but intentionally
    // skips relevance labels; no quality metric is emitted in that mode.
    if (poolOnly) continue;

    const scoped = testCase.entries.filter((entry) => (
      entry.courseId === testCase.courseId && entry.targetPath === testCase.targetPath
    ));
    const historicalEntries = historicalEntriesFor(testCase, scoped);
    const historicalIds = new Set(historicalEntries.map((entry) => entry.id));
    if (!Array.isArray(testCase.judgements)) fail(label + '.judgements must be an array');
    const judgedIds = new Set();
    for (const [judgementIndex, judgement] of testCase.judgements.entries()) {
      if (!isRecord(judgement)) fail(label + '.judgements[' + judgementIndex + '] must be an object');
      nonEmptyString(judgement.entryId, label + '.judgements[' + judgementIndex + '].entryId');
      if (!historicalIds.has(judgement.entryId)) {
        fail(label + ' judgement references a non-historical or out-of-scope entry: ' + judgement.entryId);
      }
      if (judgedIds.has(judgement.entryId)) fail(label + ' has duplicate judgement: ' + judgement.entryId);
      if (!Number.isInteger(judgement.relevance) || judgement.relevance < 0 || judgement.relevance > 3) {
        fail(label + ' relevance grades must be integers from 0 to 3');
      }
      if (judgement.relevance > 0) nonEmptyString(judgement.rationale, label + '.rationale');
      if (annotation.method === 'human') {
        if (!Array.isArray(judgement.ratings) || judgement.ratings.length !== annotation.annotatorCount) {
          fail(label + ' judgement must contain one independent rating per annotator');
        }
        const ratingsById = new Map();
        for (const [ratingIndex, rating] of judgement.ratings.entries()) {
          if (!isRecord(rating)) fail(label + '.ratings[' + ratingIndex + '] must be an object');
          nonEmptyString(rating.annotatorId, label + '.ratings[' + ratingIndex + '].annotatorId');
          if (!annotation.annotatorIds.includes(rating.annotatorId) || ratingsById.has(rating.annotatorId)) {
            fail(label + ' ratings must match the declared annotators exactly once');
          }
          if (!Number.isInteger(rating.relevance) || rating.relevance < 0 || rating.relevance > 3) {
            fail(label + '.ratings relevance grades must be integers from 0 to 3');
          }
          ratingsById.set(rating.annotatorId, rating.relevance);
        }
        if (ratingsById.size !== annotation.annotatorIds.length) {
          fail(label + ' ratings must include every declared annotator');
        }
        const rawGrades = [...ratingsById.values()];
        const unanimousGrade = rawGrades[0];
        const needsAdjudication = new Set(rawGrades).size > 1
          || judgement.relevance !== unanimousGrade;
        if (needsAdjudication) {
          if (!annotation.adjudicated) {
            fail(label + ' requires annotation.adjudicated=true when ratings disagree or the final grade overrides unanimous ratings');
          }
          nonEmptyString(judgement.adjudicationNote, label + '.adjudicationNote');
        }
      }
      judgedIds.add(judgement.entryId);
    }
    if (dataset.judgementCoverage === 'exhaustive'
      && (judgedIds.size !== historicalIds.size
        || [...historicalIds].some((id) => !judgedIds.has(id)))) {
      fail(label + ' must judge every in-scope historical candidate exactly once for exhaustive coverage');
    }
    if (dataset.judgementCoverage === 'pooled' && historicalIds.size > 0 && judgedIds.size === 0) {
      fail(label + ' pooled coverage requires at least one judged historical candidate');
    }

    // A duplicate subtitle/ASR evidence group is one retrieval unit; judge all of
    // its archive rows or none so the group can never become partly "unknown".
    const duplicateGroups = new Map();
    for (const entry of historicalEntries) {
      const key = evidenceKey(entry);
      const ids = duplicateGroups.get(key) ?? [];
      ids.push(entry.id);
      duplicateGroups.set(key, ids);
    }
    for (const ids of duplicateGroups.values()) {
      const judgedCount = ids.filter((id) => judgedIds.has(id)).length;
      if (judgedCount !== 0 && judgedCount !== ids.length) {
        fail(label + ' must judge duplicate subtitle/ASR rows as one evidence group');
      }
    }

    const hasRelevant = testCase.judgements.some((judgement) => judgement.relevance > 0);
    if (typeof testCase.noRelevantJudgedInPool !== 'boolean'
      || testCase.noRelevantJudgedInPool === hasRelevant) {
      fail(label + '.noRelevantJudgedInPool does not match its relevance judgements');
    }
  }
  return dataset;
}

function buildGroups(entries, judgements = []) {
  const grades = new Map(judgements.map((item) => [item.entryId, item.relevance]));
  const groups = new Map();
  for (const entry of entries) {
    const key = evidenceKey(entry);
    let group = groups.get(key);
    if (!group) {
      group = { key, entryIds: [], relevance: 0 };
      groups.set(key, group);
    }
    group.entryIds.push(entry.id);
    group.relevance = Math.max(group.relevance, grades.get(entry.id) ?? 0);
  }
  return groups;
}

function dcg(grades, k) {
  return grades.slice(0, k).reduce((sum, grade, index) => (
    sum + ((Math.pow(2, grade) - 1) / Math.log2(index + 2))
  ), 0);
}

function calculateRankingMetrics(rankedRelevance, judgedRelevance, k) {
  const retrieved = rankedRelevance.slice(0, k);
  const relevantCount = judgedRelevance.filter((grade) => grade > 0).length;
  const hits = retrieved.filter((grade) => grade > 0).length;
  const firstRelevant = retrieved.findIndex((grade) => grade > 0);
  const idealDcg = dcg([...judgedRelevance].sort((a, b) => b - a), k);
  const actualDcg = dcg(retrieved, k);
  return {
    precisionAtK: hits / k,
    recallAtKJudgedPool: relevantCount ? hits / relevantCount : null,
    // MRR@K depends only on whether a relevant item appears in the judged top K.
    // A query with no relevant result in that window has reciprocal rank zero.
    mrrAtK: firstRelevant >= 0 ? 1 / (firstRelevant + 1) : 0,
    ndcgAtKJudgedPool: idealDcg > 0 ? actualDcg / idealDcg : null,
    relevantCount,
    relevantRetrievedAtK: hits,
  };
}

function roundMetric(value) {
  return value === null ? null : Number(value.toFixed(4));
}

function evaluateCase(testCase, dataset) {
  const scopedEntries = testCase.entries.filter((entry) => (
    entry.courseId === testCase.courseId && entry.targetPath === testCase.targetPath
  ));
  const ranges = rangesFor(testCase);
  const historical = historicalEntriesFor(testCase, scopedEntries);
  const historicalIds = new Set(historical.map((entry) => entry.id));
  const judgedIds = new Set(testCase.judgements.map((judgement) => judgement.entryId));
  const futureIds = new Set(scopedEntries
    .filter((entry) => isFutureEntry(entry, testCase.media, ranges))
    .map((entry) => entry.id));
  const overlapIds = new Set(scopedEntries
    .filter((entry) => isCurrentOverlap(entry, testCase.media, ranges))
    .map((entry) => entry.id));
  const outOfScopeIds = new Set(testCase.entries
    .filter((entry) => entry.courseId !== testCase.courseId || entry.targetPath !== testCase.targetPath)
    .map((entry) => entry.id));

  // Preserve the production candidate corpus for BM25 document-frequency and
  // length statistics. Judgement pooling must never shrink the retrieval corpus.
  const retrieval = retrieveRelevantTranscriptEvidence({
    entries: scopedEntries,
    media: testCase.media,
    range: testCase.range,
    currentRanges: testCase.currentRanges ?? null,
    bundle: testCase.bundle,
    contextText: testCase.contextText ?? '',
    maxResults: dataset.k,
    maxChars: dataset.maxChars ?? 1800,
  });

  const allHistoricalGroups = buildGroups(historical);
  const judgedHistorical = historical.filter((entry) => judgedIds.has(entry.id));
  const judgedGroups = buildGroups(judgedHistorical, testCase.judgements);
  const allGroups = buildGroups(scopedEntries);
  const judgedGroupById = new Map();
  const allGroupById = new Map();
  for (const group of judgedGroups.values()) {
    for (const id of group.entryIds) judgedGroupById.set(id, group);
  }
  for (const group of allGroups.values()) {
    for (const id of group.entryIds) allGroupById.set(id, group);
  }

  const selectedGroups = [];
  const selectedKeys = new Set();
  const unjudgedSelectedIds = new Set();
  let selectedFutureGroupCount = 0;
  let selectedOverlapGroupCount = 0;
  let selectedOutOfScopeGroupCount = 0;
  let selectedUnknownGroupCount = 0;
  for (const selected of retrieval.selectedEvidence ?? []) {
    const ids = selected.entryIds ?? [];
    const group = ids.map((id) => allGroupById.get(id)).find(Boolean);
    const historicalGroupIds = ids.filter((id) => historicalIds.has(id));
    const judgedHistoricalGroupIds = ids.filter((id) => judgedIds.has(id));
    if (historicalGroupIds.length
      && judgedHistoricalGroupIds.length !== historicalGroupIds.length) {
      for (const id of historicalGroupIds) {
        if (!judgedIds.has(id)) unjudgedSelectedIds.add(id);
      }
    }

    if (group && !selectedKeys.has(group.key)) {
      selectedKeys.add(group.key);
      const judgedGroup = ids.map((id) => judgedGroupById.get(id)).find(Boolean);
      selectedGroups.push({ ...group, relevance: judgedGroup?.relevance ?? 0 });
    } else if (!group) {
      selectedUnknownGroupCount += 1;
      selectedGroups.push({ key: 'unknown-' + selectedUnknownGroupCount, entryIds: ids, relevance: 0 });
    }
    if (ids.some((id) => futureIds.has(id))) selectedFutureGroupCount += 1;
    if (ids.some((id) => overlapIds.has(id))) selectedOverlapGroupCount += 1;
    if (ids.some((id) => outOfScopeIds.has(id))) selectedOutOfScopeGroupCount += 1;
  }

  if (unjudgedSelectedIds.size) {
    const ids = [...unjudgedSelectedIds].slice(0, 8).join(', ');
    throw new Error(
      'transcript retrieval evaluation case ' + testCase.id
      + ' selected unjudged historical evidence in top-K: ' + ids
      + '; add relevance judgements before reporting exact top-K metrics'
    );
  }

  const allJudgedGrades = [...judgedGroups.values()].map((group) => group.relevance);
  const rankedGrades = selectedGroups.map((group) => group.relevance);
  const baseMetrics = calculateRankingMetrics(rankedGrades, allJudgedGrades, dataset.k);
  const fullCorpusJudged = dataset.corpusCoverage === 'complete'
    && dataset.judgementCoverage === 'exhaustive';
  const metrics = {
    precisionAtK: baseMetrics.precisionAtK,
    recallAtK: fullCorpusJudged ? baseMetrics.recallAtKJudgedPool : null,
    recallAtKJudgedPool: baseMetrics.recallAtKJudgedPool,
    mrrAtK: baseMetrics.mrrAtK,
    ndcgAtK: fullCorpusJudged ? baseMetrics.ndcgAtKJudgedPool : null,
    ndcgAtKJudgedPool: baseMetrics.ndcgAtKJudgedPool,
    relevantCount: baseMetrics.relevantCount,
    relevantRetrievedAtK: baseMetrics.relevantRetrievedAtK,
  };
  const selectedGroupCount = selectedGroups.length;
  const denominator = Math.max(1, selectedGroupCount);
  const judgedHistoricalRows = judgedHistorical.length;
  const judgedHistoricalGroupCount = judgedGroups.size;

  return {
    id: testCase.id,
    noRelevantJudgedInPool: testCase.noRelevantJudgedInPool,
    evaluationScope: fullCorpusJudged ? 'full-corpus' : 'judged-pool',
    metrics: Object.fromEntries(Object.entries(metrics).map(([key, value]) => [
      key, typeof value === 'number' ? roundMetric(value) : value,
    ])),
    candidateAudit: {
      archiveRows: testCase.entries.length,
      scopedRows: scopedEntries.length,
      excludedOutOfScopeRows: outOfScopeIds.size,
      historicalRows: historical.length,
      historicalGroups: allHistoricalGroups.size,
      historicalJudgedRows: judgedHistoricalRows,
      historicalUnjudgedRows: historical.length - judgedHistoricalRows,
      historicalJudgedGroups: judgedHistoricalGroupCount,
      historicalUnjudgedGroups: allHistoricalGroups.size - judgedHistoricalGroupCount,
      futureRows: futureIds.size,
      currentOverlapRows: overlapIds.size,
      selectedGroups: selectedGroupCount,
      selectedFutureGroupCount,
      selectedCurrentOverlapGroupCount: selectedOverlapGroupCount,
      selectedOutOfScopeGroupCount,
      selectedUnknownGroupCount,
      selectedFutureGroupRate: roundMetric(selectedFutureGroupCount / denominator),
      selectedCurrentOverlapGroupRate: roundMetric(selectedOverlapGroupCount / denominator),
      selectedOutOfScopeGroupRate: roundMetric(selectedOutOfScopeGroupCount / denominator),
      selectedUnknownGroupRate: roundMetric(selectedUnknownGroupCount / denominator),
    },
    retrieval: {
      selected: retrieval.selected,
      usedChars: retrieval.usedChars,
      queryTerms: retrieval.queryTerms,
      selectedEntryIds: retrieval.selectedEntryIds ?? [],
    },
  };
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function evaluateDataset(dataset, { datasetText = null, implementation = null } = {}) {
  validateDataset(dataset);
  const cases = dataset.cases.map((testCase) => evaluateCase(testCase, dataset));
  const judgedCases = cases.filter((item) => item.metrics.recallAtKJudgedPool !== null);
  const fullCorpusCases = cases.filter((item) => item.evaluationScope === 'full-corpus');
  const fullCorpusRelevantCases = fullCorpusCases.filter((item) => item.metrics.recallAtK !== null);
  const metrics = cases.map((item) => item.metrics);
  const totalSelected = cases.reduce((sum, item) => sum + item.candidateAudit.selectedGroups, 0);
  const sumAudit = (field) => cases.reduce((sum, item) => sum + item.candidateAudit[field], 0);
  const futureGroups = sumAudit('selectedFutureGroupCount');
  const overlapGroups = sumAudit('selectedCurrentOverlapGroupCount');
  const foreignGroups = sumAudit('selectedOutOfScopeGroupCount');
  const unknownGroups = sumAudit('selectedUnknownGroupCount');
  const fullCoverage = dataset.corpusCoverage === 'complete'
    && dataset.judgementCoverage === 'exhaustive';
  return {
    evaluator: { name: 'video-margin-transcript-retrieval', version: EVALUATOR_VERSION },
    implementation: implementation ?? {
      commitSha: null,
      workingTreeDirty: null,
      retrievalSourceSha256: null,
      evaluatorSourceSha256: null,
    },
    dataset: {
      id: dataset.datasetId,
      provenance: dataset.provenance,
      corpusCoverage: dataset.corpusCoverage,
      judgementCoverage: dataset.judgementCoverage,
      provenance: dataset.provenance,
      schemaVersion: dataset.schemaVersion,
      sha256: datasetText === null ? null : crypto.createHash('sha256').update(datasetText, 'utf8').digest('hex'),
      annotation: {
        method: dataset.annotation.method,
        annotatorCount: dataset.annotation.annotatorCount ?? null,
        adjudicated: dataset.annotation.adjudicated,
        rubricVersion: dataset.annotation.rubricVersion,
      },
    },
    protocol: {
      k: dataset.k,
      maxChars: dataset.maxChars ?? 1800,
      relevanceScale: '0=irrelevant, 1=weak, 2=relevant, 3=highly relevant',
      duplicateGrouping: 'same sourceKey + media interval + normalized text; relevance=max grade',
      rankingCorpus: dataset.corpusCoverage,
      judgementCoverage: dataset.judgementCoverage,
      aggregation: 'macro average; no-relevant judged pools excluded from Recall/nDCG, included as zero in MRR@K and Precision@K',
      exactRecallAndNdcgAvailable: fullCoverage,
      topKRequiresJudgements: true,
      noModelCalls: true,
      metricScope: fullCoverage ? 'complete corpus' : 'judged pool',
    },
    summary: {
      caseCount: cases.length,
      noRelevantJudgedPoolCaseCount: cases.length - judgedCases.length,
      meanPrecisionAtK: roundMetric(mean(metrics.map((item) => item.precisionAtK))),
      meanRecallAtK: fullCoverage
        ? roundMetric(mean(fullCorpusRelevantCases.map((item) => item.metrics.recallAtK)))
        : null,
      meanRecallAtKJudgedPool: roundMetric(mean(judgedCases.map((item) => item.metrics.recallAtKJudgedPool))),
      meanMrrAtK: roundMetric(mean(metrics.map((item) => item.mrrAtK))),
      meanNdcgAtK: fullCoverage
        ? roundMetric(mean(fullCorpusRelevantCases.map((item) => item.metrics.ndcgAtK)))
        : null,
      meanNdcgAtKJudgedPool: roundMetric(mean(judgedCases.map((item) => item.metrics.ndcgAtKJudgedPool))),
      meanSelectedGroups: roundMetric(mean(cases.map((item) => item.candidateAudit.selectedGroups))),
      futureLeakageGroups: futureGroups,
      currentOverlapGroups: overlapGroups,
      outOfScopeSelectedGroups: foreignGroups,
      unknownSelectedGroups: unknownGroups,
      totalSelectedGroups: totalSelected,
      futureLeakageRate: roundMetric(futureGroups / Math.max(1, totalSelected)),
      currentOverlapRate: roundMetric(overlapGroups / Math.max(1, totalSelected)),
      outOfScopeRate: roundMetric(foreignGroups / Math.max(1, totalSelected)),
      unknownSelectionRate: roundMetric(unknownGroups / Math.max(1, totalSelected)),
      maxUsedChars: Math.max(0, ...cases.map((item) => item.retrieval.usedChars)),
      maxCharsBudget: dataset.maxChars ?? 1800,
    },
    cases,
  };
}


function buildCandidatePools(dataset, { datasetText = null, implementation = null } = {}) {
  validateDataset(dataset, { poolOnly: true });
  const cases = dataset.cases.map((testCase) => {
    const scopedEntries = testCase.entries.filter((entry) => (
      entry.courseId === testCase.courseId && entry.targetPath === testCase.targetPath
    ));
    const retrieval = retrieveRelevantTranscriptEvidence({
      entries: scopedEntries,
      media: testCase.media,
      range: testCase.range,
      currentRanges: testCase.currentRanges ?? null,
      bundle: testCase.bundle,
      contextText: testCase.contextText ?? '',
      maxResults: dataset.k,
      maxChars: dataset.maxChars ?? 1800,
    });
    const entriesById = new Map(scopedEntries.map((entry) => [entry.id, entry]));
    const candidates = (retrieval.selectedEvidence ?? []).map((selected, index) => {
      const rows = (selected.entryIds ?? []).map((id) => {
        const entry = entriesById.get(id);
        if (!entry) {
          throw new Error('candidate pool references an archive row outside the scoped corpus: ' + id);
        }
        return {
          id: entry.id,
          sourceKey: entry.sourceKey,
          provider: entry.provider,
          videoId: entry.videoId ?? null,
          pageId: entry.pageId ?? null,
          evidenceType: entry.evidenceType,
          source: entry.source,
          startMs: entry.startMs,
          endMs: entry.endMs,
          text: entry.text,
        };
      });
      return {
        rank: index + 1,
        score: selected.score,
        entryIds: (selected.entryIds ?? []).slice(),
        rows,
      };
    });
    return {
      id: testCase.id,
      selected: retrieval.selected,
      usedChars: retrieval.usedChars,
      candidates,
    };
  });
  return {
    mode: 'transcript-retrieval-candidate-pool',
    evaluator: { name: 'video-margin-transcript-retrieval', version: EVALUATOR_VERSION },
    implementation: implementation ?? {
      commitSha: null,
      workingTreeDirty: null,
      retrievalSourceSha256: null,
      evaluatorSourceSha256: null,
    },
    dataset: {
      id: dataset.datasetId,
      sha256: datasetText === null ? null : crypto.createHash('sha256').update(datasetText, 'utf8').digest('hex'),
      corpusCoverage: dataset.corpusCoverage,
      judgementCoverage: dataset.judgementCoverage,
      provenance: dataset.provenance,
      schemaVersion: dataset.schemaVersion,
    },
    protocol: {
      k: dataset.k,
      maxChars: dataset.maxChars ?? 1800,
      rankingCorpus: dataset.corpusCoverage,
      noModelCalls: true,
      noQualityMetrics: true,
      purpose: 'candidate-pool generation only; annotate before evaluation',
    },
    summary: {
      caseCount: cases.length,
      candidateGroupCount: cases.reduce((sum, item) => sum + item.candidates.length, 0),
      maxUsedChars: Math.max(0, ...cases.map((item) => item.usedChars)),
    },
    cases,
  };
}

function mergeCandidatePools(reports) {
  if (!Array.isArray(reports) || reports.length < 2) {
    throw new Error('merge candidate pools requires at least two reports');
  }
  const first = reports[0];
  if (!isRecord(first) || first.mode !== 'transcript-retrieval-candidate-pool') {
    throw new Error('input is not a transcript retrieval candidate-pool report');
  }
  const datasetHash = first.dataset?.sha256;
  if (typeof datasetHash !== 'string' || !/^[a-f0-9]{64}$/.test(datasetHash)) {
    throw new Error('candidate-pool reports require a dataset SHA-256');
  }
  const k = first.protocol?.k;
  const maxChars = first.protocol?.maxChars;
  if (!Number.isInteger(k) || !Number.isInteger(maxChars)) {
    throw new Error('candidate-pool report has invalid retrieval limits');
  }

  const implementationIds = new Set();
  let sharedEvaluatorHash = null;
  const caseIds = first.cases?.map((item) => item.id);
  if (!Array.isArray(caseIds) || !caseIds.length || caseIds.some((id) => typeof id !== 'string' || !id)) {
    throw new Error('candidate-pool report has no valid case list');
  }
  if (new Set(caseIds).size !== caseIds.length) {
    throw new Error('candidate-pool report contains duplicate case IDs');
  }

  const mergedCases = new Map(caseIds.map((id) => [id, new Map()]));
  const implementations = [];

  for (const report of reports) {
    if (!isRecord(report) || report.mode !== first.mode
      || report.evaluator?.name !== first.evaluator?.name
      || report.evaluator?.version !== first.evaluator?.version
      || report.dataset?.sha256 !== datasetHash
      || report.dataset?.id !== first.dataset?.id
      || report.dataset?.corpusCoverage !== first.dataset?.corpusCoverage
      || report.dataset?.judgementCoverage !== first.dataset?.judgementCoverage
      || report.dataset?.provenance !== first.dataset?.provenance
      || report.protocol?.k !== k
      || report.protocol?.maxChars !== maxChars) {
      throw new Error('candidate-pool reports must use the same dataset, evaluator and retrieval limits');
    }
    const sourceHash = report.implementation?.retrievalSourceSha256;
    const evaluatorHash = report.implementation?.evaluatorSourceSha256;
    if (typeof sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(sourceHash)
      || typeof evaluatorHash !== 'string' || !/^[a-f0-9]{64}$/.test(evaluatorHash)) {
      throw new Error('each pool report must include valid retrieval and evaluator source SHA-256 values');
    }
    if (sharedEvaluatorHash !== null && evaluatorHash !== sharedEvaluatorHash) {
      throw new Error('candidate-pool reports must use the same evaluator source');
    }
    sharedEvaluatorHash = evaluatorHash;
    if (implementationIds.has(sourceHash)) {
      throw new Error('candidate-pool reports must come from distinct retrieval implementations');
    }
    implementationIds.add(sourceHash);
    const implementationId = sourceHash.slice(0, 12);
    implementations.push({
      id: implementationId,
      commitSha: report.implementation.commitSha ?? null,
      retrievalSourceSha256: sourceHash,
    });
    if (!Array.isArray(report.cases) || report.cases.length !== caseIds.length
      || report.cases.some((item, index) => item.id !== caseIds[index])) {
      throw new Error('candidate-pool reports must contain the same case IDs in the same order');
    }

    for (const testCase of report.cases) {
      if (!Array.isArray(testCase.candidates)) {
        throw new Error('candidate-pool case candidates must be an array');
      }
      const caseGroups = mergedCases.get(testCase.id);
      const seenInReport = new Set();
      const seenRanks = new Set();
      let previousRank = 0;
      for (const candidate of testCase.candidates) {
        if (!isRecord(candidate) || !Number.isInteger(candidate.rank) || candidate.rank < 1 || candidate.rank > k
          || !Number.isFinite(candidate.score)
          || !Array.isArray(candidate.entryIds) || !candidate.entryIds.length
          || !Array.isArray(candidate.rows) || candidate.rows.length !== candidate.entryIds.length) {
          throw new Error('candidate-pool contains a malformed ranked evidence group');
        }
        const ids = candidate.entryIds.slice();
        if (ids.some((id) => typeof id !== 'string' || !id)
          || new Set(ids).size !== ids.length
          || candidate.rows.some((row, index) => !isRecord(row) || row.id !== ids[index]
            || typeof row.sourceKey !== 'string' || !row.sourceKey.trim()
            || typeof row.provider !== 'string' || !row.provider.trim()
            || !['subtitle', 'transcript'].includes(row.evidenceType)
            || typeof row.source !== 'string' || !row.source.trim()
            || !Number.isSafeInteger(row.startMs) || !Number.isSafeInteger(row.endMs)
            || row.startMs < 0 || row.endMs <= row.startMs
            || typeof row.text !== 'string' || !row.text.trim())) {
          throw new Error('candidate-pool evidence IDs and rows do not match');
        }
        const key = ids.slice().sort().join('\u0000');
        if (candidate.rank <= previousRank || seenRanks.has(candidate.rank)) {
          throw new Error('candidate-pool ranks must be unique and ordered');
        }
        previousRank = candidate.rank;
        seenRanks.add(candidate.rank);
        if (seenInReport.has(key)) throw new Error('candidate-pool report repeats an evidence group');
        seenInReport.add(key);
        const current = caseGroups.get(key);
        if (current) {
          if (JSON.stringify(current.rows) !== JSON.stringify(candidate.rows)) {
            throw new Error('the same archive evidence IDs have inconsistent row data across pool reports');
          }
          current.rankedBy.push({
            implementationId,
            rank: candidate.rank,
            score: candidate.score,
          });
        } else {
          caseGroups.set(key, {
            entryIds: ids,
            rows: candidate.rows,
            rankedBy: [{
              implementationId,
              rank: candidate.rank,
              score: candidate.score,
            }],
          });
        }
      }
    }
  }

  const cases = caseIds.map((id) => {
    const candidates = [...mergedCases.get(id).values()].sort((a, b) => {
      const aRank = Math.min(...a.rankedBy.map((item) => item.rank));
      const bRank = Math.min(...b.rankedBy.map((item) => item.rank));
      return aRank - bRank || a.entryIds.join('\u0000').localeCompare(b.entryIds.join('\u0000'));
    });
    return { id, candidates };
  });
  return {
    mode: 'transcript-retrieval-relevance-pool',
    dataset: {
      id: first.dataset.id,
      sha256: datasetHash,
      corpusCoverage: first.dataset.corpusCoverage,
      judgementCoverage: first.dataset.judgementCoverage,
      provenance: first.dataset.provenance,
      schemaVersion: first.dataset.schemaVersion,
    },
    protocol: {
      k,
      maxChars,
      noModelCalls: true,
      noQualityMetrics: true,
      mergePolicy: 'union of ranked evidence groups; duplicates retain each implementation rank',
      evaluatorSourceSha256: sharedEvaluatorHash,
    },
    implementations,
    summary: {
      implementationCount: implementations.length,
      caseCount: cases.length,
      candidateGroupCount: cases.reduce((sum, item) => sum + item.candidates.length, 0),
      uniqueArchiveEntryCount: new Set(cases.flatMap((item) => item.candidates.flatMap((candidate) => candidate.entryIds))).size,
    },
    cases,
  };
}

module.exports = {
  DATASET_SCHEMA_VERSION,
  EVALUATOR_VERSION,
  calculateRankingMetrics,
  buildCandidatePools,
  evaluateDataset,
  mergeCandidatePools,
  validateDataset,
};