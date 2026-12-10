'use strict';
const fs = require('node:fs');
const path = require('node:path');

const STRATEGIES = Object.freeze([
  'geometry', 'semantic-one-shot', 'grid-refine', 'geometry-semantic-hybrid',
]);
const FIGURE_ROLES = new Set(['figure', 'diagram', 'chart', 'graph', 'circuit', 'table']);
const DEFAULT_IOU_THRESHOLD = 0.5;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function validateBox(box, label) {
  assert(Array.isArray(box) && box.length === 4, label + ' bbox must be [x,y,w,h]');
  const [x, y, w, h] = box;
  assert([x, y, w, h].every(Number.isFinite), label + ' bbox values must be finite');
  assert(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1,
    label + ' bbox must be normalized within the original frame');
}

function validateManifest(input, options = {}) {
  const minCases = Number.isSafeInteger(options.minCases) ? options.minCases : 20;
  const minPairs = Number.isSafeInteger(options.minQuestionFigurePairs)
    ? options.minQuestionFigurePairs : 5;
  assert(input && input.schemaVersion === 1, 'manifest schemaVersion must be 1');
  assert(Array.isArray(input.cases), 'manifest cases must be an array');
  assert(input.cases.length >= minCases, 'Golden Set requires at least ' + minCases + ' real frame cases');

  const ids = new Set();
  let pairs = 0;
  for (const [index, item] of input.cases.entries()) {
    const label = 'cases[' + index + ']';
    assert(item && typeof item.id === 'string' && item.id.trim(), label + '.id is required');
    assert(!ids.has(item.id), 'duplicate case id: ' + item.id);
    ids.add(item.id);
    assert(typeof item.framePath === 'string' && item.framePath.trim(), label + '.framePath is required');
    const normalized = item.framePath.replace(/\\/g, '/');
    assert(!normalized.startsWith('/') && !/^[a-z]:/i.test(normalized)
      && !normalized.split('/').includes('..'),
    label + '.framePath must be a vault-relative path without traversal');
    assert(/\.(png|jpe?g|webp)$/i.test(normalized), label + '.framePath must be PNG/JPEG/WebP');
    assert(Number.isSafeInteger(item.atMs) && item.atMs >= 0, label + '.atMs must be non-negative');
    assert(typeof item.category === 'string' && item.category.trim(), label + '.category is required');
    assert(typeof item.target === 'string' && item.target.trim(), label + '.target is required');
    assert(Array.isArray(item.expectedRegions) && item.expectedRegions.length > 0,
      label + '.expectedRegions must not be empty');

    const roles = new Set();
    for (const [regionIndex, region] of item.expectedRegions.entries()) {
      const regionLabel = label + '.expectedRegions[' + regionIndex + ']';
      assert(region && typeof region.role === 'string' && region.role.trim(),
        regionLabel + '.role is required');
      validateBox(region.bbox, regionLabel);
      roles.add(region.role.toLowerCase());
      if (region.requiredContent !== undefined) {
        assert(Array.isArray(region.requiredContent)
          && region.requiredContent.every((value) => typeof value === 'string'),
        regionLabel + '.requiredContent must be strings');
      }
    }
    if (item.category === 'question-figure') {
      assert(roles.has('question') && [...roles].some((role) => FIGURE_ROLES.has(role)),
        label + ' question-figure cases must label both question and figure regions');
      pairs += 1;
    }
  }
  assert(pairs >= minPairs, 'Golden Set requires at least ' + minPairs + ' question+figure pairs; found ' + pairs);
  return { caseCount: input.cases.length, questionFigurePairs: pairs };
}

function validateResults(input, manifest) {
  assert(input && input.schemaVersion === 1, 'results schemaVersion must be 1');
  assert(Array.isArray(input.runs), 'results runs must be an array');
  const caseIds = new Set(manifest.cases.map((item) => item.id));
  const seen = new Set();
  for (const [index, run] of input.runs.entries()) {
    const label = 'runs[' + index + ']';
    assert(run && caseIds.has(run.caseId), label + ' references an unknown caseId');
    assert(STRATEGIES.includes(run.strategy), label + '.strategy must be one of: ' + STRATEGIES.join(', '));
    assert(['completed', 'failed', 'not-implemented'].includes(run.status),
      label + '.status must be completed, failed, or not-implemented');
    const key = run.caseId + '::' + run.strategy;
    assert(!seen.has(key), 'duplicate result for ' + key);
    seen.add(key);
    const predicted = run.predictedRegions === undefined ? [] : run.predictedRegions;
    assert(Array.isArray(predicted), label + '.predictedRegions must be an array');
    for (const [regionIndex, region] of predicted.entries()) {
      assert(region && typeof region.role === 'string' && region.role.trim(),
        label + '.predictedRegions[' + regionIndex + '].role is required');
      validateBox(region.bbox, label + '.predictedRegions[' + regionIndex + ']');
    }
    if (run.calls !== undefined) assert(Number.isSafeInteger(run.calls) && run.calls >= 0,
      label + '.calls must be a non-negative integer');
    if (run.elapsedMs !== undefined) assert(Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0,
      label + '.elapsedMs must be non-negative');
    if (run.usage !== undefined) {
      assert(run.usage && typeof run.usage === 'object' && !Array.isArray(run.usage),
        label + '.usage must be an object');
      for (const keyName of ['promptTokens', 'completionTokens', 'totalTokens', 'imageTokens']) {
        if (run.usage[keyName] !== undefined) assert(Number.isFinite(run.usage[keyName]) && run.usage[keyName] >= 0,
          label + '.usage.' + keyName + ' must be non-negative');
      }
    }
    if (run.cost !== undefined) {
      assert(run.cost && typeof run.cost === 'object' && !Array.isArray(run.cost),
        label + '.cost must be an object');
      assert(Number.isFinite(run.cost.amount) && run.cost.amount >= 0,
        label + '.cost.amount must be non-negative');
      assert(typeof run.cost.currency === 'string' && /^[A-Z]{3}$/.test(run.cost.currency),
        label + '.cost.currency must be a three-letter ISO code');
      assert(typeof run.cost.source === 'string' && run.cost.source.trim(),
        label + '.cost.source must identify the price source');
      if (run.cost.estimated !== undefined) assert(typeof run.cost.estimated === 'boolean',
        label + '.cost.estimated must be boolean');
    }
    if (run.humanReview !== undefined) {
      assert(run.humanReview && typeof run.humanReview === 'object' && !Array.isArray(run.humanReview),
        label + '.humanReview must be an object');
      for (const field of ['complete', 'criticalContentClipped', 'adjacentContentIncluded',
        'semanticOwnershipCorrect', 'readable']) {
        if (run.humanReview[field] !== undefined) assert(typeof run.humanReview[field] === 'boolean',
          label + '.humanReview.' + field + ' must be boolean');
      }
    }
  }
  return { runCount: input.runs.length, strategies: [...new Set(input.runs.map((run) => run.strategy))] };
}

function intersectionOverUnion(a, b) {
  const width = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]));
  const height = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
  const intersection = width * height;
  const union = a[2] * a[3] + b[2] * b[3] - intersection;
  return union > 0 ? intersection / union : 0;
}

function matchRegions(expected, predicted, threshold = DEFAULT_IOU_THRESHOLD) {
  const pairs = [];
  expected.forEach((target, expectedIndex) => predicted.forEach((candidate, predictedIndex) => {
    const iou = intersectionOverUnion(target.bbox, candidate.bbox);
    if (iou >= threshold) pairs.push({ expectedIndex, predictedIndex, iou });
  }));
  pairs.sort((a, b) => b.iou - a.iou);
  const usedExpected = new Set();
  const usedPredicted = new Set();
  const matches = [];
  for (const pair of pairs) {
    if (usedExpected.has(pair.expectedIndex) || usedPredicted.has(pair.predictedIndex)) continue;
    usedExpected.add(pair.expectedIndex);
    usedPredicted.add(pair.predictedIndex);
    matches.push(pair);
  }
  const roleCorrect = matches.filter((pair) => (
    expected[pair.expectedIndex].role.toLowerCase()
      === predicted[pair.predictedIndex].role.toLowerCase()
  )).length;
  return {
    matches,
    matched: matches.length,
    roleCorrect,
    meanIoU: matches.length ? matches.reduce((sum, pair) => sum + pair.iou, 0) / matches.length : 0,
  };
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1))];
}
function round(value, digits = 4) { const factor = 10 ** digits; return Math.round(value * factor) / factor; }

function summarizeStrategy(cases, runs, strategy, threshold) {
  const byCase = new Map(runs.map((run) => [run.caseId, run]));
  let expectedCount = 0, predictedCount = 0, matchedCount = 0, roleCorrectCount = 0;
  let matchedIoUSum = 0, fallbackCount = 0, failedCount = 0, notImplementedCount = 0, completedCount = 0;
  let calls = 0;
  const areas = [], latencies = [];
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, imageTokens: 0 };
  const costs = new Map();
  const human = {
    reviewedCases: 0, complete: 0, criticalContentClipped: 0,
    adjacentContentIncluded: 0, semanticOwnershipCorrect: 0, readable: 0,
  };
  for (const item of cases) {
    const run = byCase.get(item.id);
    expectedCount += item.expectedRegions.length;
    if (!run) continue;
    if (run.status === 'not-implemented') { notImplementedCount += 1; continue; }
    if (run.status === 'failed') { failedCount += 1; continue; }
    completedCount += 1;
    const predicted = run.predictedRegions || [];
    predictedCount += predicted.length;
    const matching = matchRegions(item.expectedRegions, predicted, threshold);
    matchedCount += matching.matched;
    roleCorrectCount += matching.roleCorrect;
    matchedIoUSum += matching.meanIoU * matching.matched;
    for (const region of predicted) areas.push(region.bbox[2] * region.bbox[3]);
    if (run.fallback === true || (typeof run.fallback === 'string' && run.fallback)) fallbackCount += 1;
    calls += run.calls || 0;
    for (const key of Object.keys(usage)) usage[key] += run.usage?.[key] || 0;
    if (run.cost) {
      const bucket = costs.get(run.cost.currency) || { amount: 0, actualRuns: 0, estimatedRuns: 0, sources: [] };
      bucket.amount += run.cost.amount;
      if (run.cost.estimated === true) bucket.estimatedRuns += 1;
      else bucket.actualRuns += 1;
      if (!bucket.sources.includes(run.cost.source)) bucket.sources.push(run.cost.source);
      costs.set(run.cost.currency, bucket);
    }
    if (Number.isFinite(run.elapsedMs)) latencies.push(run.elapsedMs);
    if (run.humanReview) {
      human.reviewedCases += 1;
      for (const field of ['complete', 'criticalContentClipped', 'adjacentContentIncluded',
        'semanticOwnershipCorrect', 'readable']) {
        if (run.humanReview[field] === true) human[field] += 1;
      }
    }
  }
  const totalCases = cases.length;
  const totalRuns = runs.length;
  return {
    strategy,
    status: completedCount + failedCount > 0 ? 'evaluated' : 'not-evaluated',
    totalCases,
    completedCases: completedCount,
    failedCases: failedCount,
    notImplementedCases: notImplementedCount,
    missingCases: totalCases - totalRuns,
    expectedRegions: expectedCount,
    predictedRegions: predictedCount,
    matchedRegions: matchedCount,
    precision: predictedCount ? round(matchedCount / predictedCount) : 0,
    recall: expectedCount ? round(matchedCount / expectedCount) : 0,
    meanIoU: matchedCount ? round(matchedIoUSum / matchedCount) : 0,
    roleAccuracy: matchedCount ? round(roleCorrectCount / matchedCount) : 0,
    meanPredictedAreaRatio: areas.length ? round(areas.reduce((sum, value) => sum + value, 0) / areas.length) : null,
    fallbackRate: completedCount ? round(fallbackCount / completedCount) : null,
    calls,
    usage,
    costByCurrency: [...costs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, value]) => ({
      currency, amount: round(value.amount, 6), actualRuns: value.actualRuns,
      estimatedRuns: value.estimatedRuns, sources: value.sources,
    })),
    latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
    humanReview: human,
  };
}

function evaluate(manifest, results, options = {}) {
  const manifestInfo = validateManifest(manifest, options);
  const resultsInfo = validateResults(results, manifest);
  const threshold = Number.isFinite(options.iouThreshold) ? options.iouThreshold : DEFAULT_IOU_THRESHOLD;
  assert(threshold > 0 && threshold <= 1, 'iouThreshold must be in (0, 1]');
  return {
    schemaVersion: 1,
    manifest: manifestInfo,
    results: resultsInfo,
    iouThreshold: threshold,
    strategies: STRATEGIES.map((strategy) => summarizeStrategy(
      manifest.cases, results.runs.filter((run) => run.strategy === strategy), strategy, threshold,
    )),
    limitations: [
      'IoU and role matching do not prove that symbols, labels, wires, or required text are visually complete.',
      'HumanReview fields must be filled by blinded reviewers; unreviewed cases remain unreviewed.',
      'Missing strategy runs are reported as missing/not-evaluated, never as successful.',
      'Real image/model latency and provider usage must come from the live probe, not estimates.',
    ],
  };
}

function runCli(argv) {
  const manifestIndex = argv.indexOf('--manifest');
  const resultsIndex = argv.indexOf('--results');
  const outputIndex = argv.indexOf('--out');
  if (manifestIndex < 0 || !argv[manifestIndex + 1] || resultsIndex < 0 || !argv[resultsIndex + 1]) {
    throw new Error('Usage: node tools/visual-golden-set-evaluator.cjs --manifest <manifest.json> --results <results.json> [--out <report.json>]');
  }
  const manifest = JSON.parse(fs.readFileSync(path.resolve(argv[manifestIndex + 1]), 'utf8'));
  const results = JSON.parse(fs.readFileSync(path.resolve(argv[resultsIndex + 1]), 'utf8'));
  const output = JSON.stringify(evaluate(manifest, results), null, 2) + '\n';
  if (outputIndex >= 0 && argv[outputIndex + 1]) {
    fs.writeFileSync(path.resolve(argv[outputIndex + 1]), output);
  } else {
    process.stdout.write(output);
  }
}
if (require.main === module) {
  try { runCli(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(String(error && error.message ? error.message : error) + '\n');
    process.exitCode = 1;
  }
}
module.exports = { STRATEGIES, DEFAULT_IOU_THRESHOLD, validateBox, validateManifest,
  validateResults, intersectionOverUnion, matchRegions, summarizeStrategy, evaluate, runCli };
