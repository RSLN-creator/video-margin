'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  REVIEW_DIMENSIONS,
  createBlindReviewPackets,
  validateReviewSubmission,
  unblindReviewSubmissions,
} = require('../ai/evaluation-pairing');
const { buildEvidenceMessages } = require('../ai/golden-set-runner');
const {
  loadPromptModule,
  parseArgs,
  fetchOfficialModelMetadata,
  runPair,
  selectSamples,
  createPrivateRunDirectory,
  validateSamples,
} = require('../tools/golden-set-paired-live.cjs');

function makePromptLib(version, calls) {
  return {
    PROMPT_VERSION: version,
    DEFAULT_OUTPUT_LANGUAGE: 'zh-CN',
    buildSystemPrompt: () => `system:${version}`,
    buildUserMessage: (input) => {
      calls.push(input);
      return JSON.stringify({
        sequence: input.sequence,
        customPrompt: input.customPrompt,
        outputLanguage: input.outputLanguage,
      });
    },
    preferenceHash: (value) => `hash:${value}`,
  };
}

test('Golden runner accepts a prompt module and forwards explicit language to it', () => {
  const calls = [];
  const promptLib = makePromptLib('test-1', calls);
  const built = buildEvidenceMessages({
    key: 'sample-en',
    title: 'English lesson',
    courseNoteContext: 'Previously written note: electric field definitions.',
    outputLanguage: 'en',
    subtitles: [{ id: 'sub-1', startMs: 0, endMs: 1000, text: 'A field is defined here.' }],
    range: { startMs: 0, endMs: 1000 },
  }, { promptLib, customPrompt: 'Keep the explanation concise.' });

  assert.equal(built.promptVersion, 'test-1');
  assert.equal(built.outputLanguage, 'en');
  assert.equal(built.system, 'system:test-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].outputLanguage, 'en');
  assert.equal(calls[0].courseNoteContext, 'Previously written note: electric field definitions.');
  assert.equal(calls[0].customPrompt, 'Keep the explanation concise.');
  assert.match(built.message, /"outputLanguage":"en"/);
});

test('blind packets include the same source evidence but hide the actual version mapping', () => {
  let id = 0;
  const paired = [{
    sampleKey: 'lecture-english',
    runIndex: 1,
    sample: {
      title: 'Electromagnetism',
      mediaType: 'lecture',
      courseNoteContext: 'Existing course note with earlier definitions.',
      categories: ['electromagnetics'],
      provenance: 'real-course',
      sourceLanguage: 'en',
      outputLanguage: 'en',
      taskInstruction: 'Write the note in English.',
      subtitles: [{ id: 's-1', startMs: 1200, endMs: 2400, text: 'The electric field is conservative.' }],
    },
    baseline: { status: 'ok', promptVersion: '3.5.1', markdown: '旧版正文' },
    candidate: { status: 'ok', promptVersion: '3.6.0', markdown: '新版正文' },
  }];
  const { packets, privateKey } = createBlindReviewPackets(paired, {
    reviewerIds: ['reviewer_one', 'reviewer_two'],
    chooseCandidateFirst: ({ reviewerId }) => reviewerId === 'reviewer_one',
    createId: () => `blind-${++id}`,
    generatedAt: '2026-12-09T12:00:00.000Z',
  });

  assert.equal(packets.length, 2);
  assert.equal(packets[0].pairs[0].A.markdown, '新版正文');
  assert.equal(packets[0].pairs[0].B.markdown, '旧版正文');
  assert.equal(packets[1].pairs[0].A.markdown, '旧版正文');
  assert.equal(packets[1].pairs[0].B.markdown, '新版正文');
  assert.equal(packets[0].pairs[0].sourceEvidence.subtitles[0].text,
    'The electric field is conservative.');
  assert.equal(packets[0].pairs[0].task.outputLanguage, 'en');
  assert.equal(packets[0].pairs[0].task.mediaType, 'lecture');
  assert.equal(packets[0].pairs[0].sourceEvidence.courseNoteContext, 'Existing course note with earlier definitions.');
  assert.equal(packets[0].pairs[0].A.availability, 'available');

  const serialized = JSON.stringify(packets);
  assert.equal(serialized.includes('3.5.1'), false);
  assert.equal(serialized.includes('3.6.0'), false);
  assert.equal(serialized.includes('baseline'), false);
  assert.equal(serialized.includes('candidate'), false);
  assert.equal(serialized.includes('promptVersion'), false);
  assert.equal(privateKey.length, 2);
  assert.deepEqual(
    privateKey.map((entry) => [entry.reviewerId, entry.A, entry.B]),
    [
      ['reviewer_one', 'candidate', 'baseline'],
      ['reviewer_two', 'baseline', 'candidate'],
    ],
  );
});

test('review validation requires separate scores for A and B and a pairwise judgment', () => {
  const { packets } = createBlindReviewPackets([{
    sampleKey: 's1',
    runIndex: 1,
    sample: { provenance: 'constructed', subtitles: [] },
    baseline: { status: 'ok', markdown: 'A' },
    candidate: { status: 'ok', markdown: 'B' },
  }], {
    reviewerIds: ['one', 'two'],
    chooseCandidateFirst: () => false,
    createId: (() => { let i = 0; return () => `p-${++i}`; })(),
  });
  const packet = packets[0];
  assert.equal(validateReviewSubmission(packet).valid, false);

  for (const pair of packet.pairs) {
    for (const version of ['A', 'B']) {
      for (const dimension of REVIEW_DIMENSIONS) {
        pair.review.scores[version][dimension.key] = dimension.key === 'researchQuality' ? null : 4;
      }
    }
    pair.review.preference = 'A';
    pair.review.criticalErrors = [];
    pair.review.rationale = 'A has more complete evidence tracing.';
  }
  assert.deepEqual(validateReviewSubmission(packet), { valid: true, errors: [] });
});

test('blind review setup rejects a single reviewer, unsafe reviewer IDs, and duplicate pairs', () => {
  const pair = {
    sampleKey: 's1',
    runIndex: 1,
    baseline: { status: 'ok' },
    candidate: { status: 'ok' },
  };
  assert.throws(() => createBlindReviewPackets([pair], { reviewerIds: ['only-one'] }), /至少需要两位/);
  assert.throws(() => createBlindReviewPackets([pair], { reviewerIds: ['../../leak', 'reviewer-two'] }), /只能包含/);
  assert.throws(() => createBlindReviewPackets([pair, pair]), /重复的配对样本/);
});


test('unblinding maps independent A/B scores back to the correct prompt versions', () => {
  let id = 0;
  const { packets, privateKey } = createBlindReviewPackets([{
    sampleKey: 'real-en-lecture',
    runIndex: 1,
    sample: {
      title: 'English lecture',
      provenance: 'real-course',
      outputLanguage: 'en',
      subtitles: [{ id: 'c1', startMs: 100, endMs: 900, text: 'Evidence.' }],
    },
    baseline: { status: 'ok', promptVersion: '3.5.1', markdown: 'baseline note' },
    candidate: { status: 'ok', promptVersion: '3.6.0', markdown: 'candidate note' },
  }], {
    reviewerIds: ['reviewer_one', 'reviewer_two'],
    chooseCandidateFirst: ({ reviewerId }) => reviewerId === 'reviewer_one',
    createId: () => `unblind-${++id}`,
  });

  for (const packet of packets) {
    const pair = packet.pairs[0];
    const candidateSide = privateKey.find((entry) => entry.reviewerId === packet.reviewerId).A === 'candidate' ? 'A' : 'B';
    const baselineSide = candidateSide === 'A' ? 'B' : 'A';
    for (const dimension of REVIEW_DIMENSIONS) {
      pair.review.scores[candidateSide][dimension.key] = 5;
      pair.review.scores[baselineSide][dimension.key] = 2;
    }
    pair.review.preference = candidateSide;
    pair.review.criticalErrors = [{ side: baselineSide, type: 'unsupported-claim', description: '缺少证据' }];
    pair.review.rationale = 'candidate is better supported';
  }

  const report = unblindReviewSubmissions(packets, { mappings: privateKey });
  assert.equal(report.reviewerCount, 2);
  assert.equal(report.pairCount, 1);
  assert.equal(report.preferenceCounts.candidate, 2);
  assert.equal(report.preferenceCounts.baseline, 0);
  assert.equal(report.interRater.pairwisePreferenceAgreement, 1);
  assert.equal(report.byVariant.candidate.factualAccuracy.mean, 5);
  assert.equal(report.byVariant.baseline.factualAccuracy.mean, 2);
  assert.equal(report.scoreAgreement.candidate.factualAccuracy.exactAgreementRate, 1);
  assert.equal(report.scoreAgreement.baseline.factualAccuracy.meanAbsoluteDifference, 0);
  assert.equal(report.criticalErrors.length, 2);
  assert.ok(report.criticalErrors.every((item) => item.variant === 'baseline'));
});

test('unblinding refuses incomplete ratings and duplicate reviewer submissions', () => {
  const { packets, privateKey } = createBlindReviewPackets([{
    sampleKey: 's1',
    runIndex: 1,
    sample: { provenance: 'constructed' },
    baseline: { status: 'ok', markdown: 'A' },
    candidate: { status: 'ok', markdown: 'B' },
  }], {
    reviewerIds: ['one', 'two'],
    createId: (() => { let i = 0; return () => `reject-${++i}`; })(),
  });
  assert.throws(
    () => unblindReviewSubmissions(packets, { mappings: privateKey }),
    /未通过校验/,
  );
  const completed = JSON.parse(JSON.stringify(packets[0]));
  for (const pair of completed.pairs) {
    for (const side of ['A', 'B']) {
      for (const dimension of REVIEW_DIMENSIONS) {
        pair.review.scores[side][dimension.key] = dimension.key === 'researchQuality' ? null : 3;
      }
    }
    pair.review.preference = 'tie';
    pair.review.criticalErrors = [];
    pair.review.rationale = 'No meaningful difference.';
  }
  assert.throws(
    () => unblindReviewSubmissions([completed, completed], { mappings: privateKey }),
    /重复评审者/,
  );
});

/**
 * Shared omissions must fail.
 *
 * This is the core P1 regression: when only reviewer agreement is checked, two reviewers can both remove the same
 * pair and still pass, leaving one sample out of the report while making the experiment look complete. The expected set must come from
 * the blind key; any missing pair must fail.
 */
test('unblinding rejects a pair both reviewers dropped', () => {
  const pairs = [1, 2, 3].map((runIndex) => ({
    sampleKey: 's1',
    runIndex,
    sample: { provenance: 'constructed' },
    baseline: { status: 'ok', markdown: `A${runIndex}` },
    candidate: { status: 'ok', markdown: `B${runIndex}` },
  }));
  const { packets, privateKey } = createBlindReviewPackets(pairs, {
    reviewerIds: ['one', 'two'],
    createId: (() => { let i = 0; return () => `gap-${++i}`; })(),
  });
  assert.equal(packets[0].pairs.length, 3, '前置条件：评审包本来有 3 对');

  const fill = (packet, dropRowKey) => {
    const copy = JSON.parse(JSON.stringify(packet));
    for (const pair of copy.pairs) {
      for (const side of ['A', 'B']) {
        for (const dimension of REVIEW_DIMENSIONS) {
          pair.review.scores[side][dimension.key] = dimension.key === 'researchQuality' ? null : 3;
        }
      }
      pair.review.preference = 'tie';
      pair.review.criticalErrors = [];
      pair.review.rationale = 'No meaningful difference.';
    }
    if (!dropRowKey) return copy;
    // `pairId` is reviewer-specific, so identify a shared omission by `sampleKey::runIndex`.
    const droppedPairIds = privateKey
      .filter((entry) => entry.reviewerId === copy.reviewerId
        && `${entry.sampleKey}::${entry.runIndex}` === dropRowKey)
      .map((entry) => entry.pairId);
    assert.equal(droppedPairIds.length, 1, `前置条件：${copy.reviewerId} 在 ${dropRowKey} 上有唯一映射`);
    copy.pairs = copy.pairs.filter((pair) => !droppedPairIds.includes(pair.pairId));
    return copy;
  };

  // Both reviewers remove the same sample row, so their submitted sets still agree (although their `pairId` values differ).
  const droppedRowKey = `${privateKey[0].sampleKey}::${privateKey[0].runIndex}`;
  const [first, second] = packets.map((packet) => fill(packet, droppedRowKey));
  // Each reviewer has independent `pairId` values, which is the purpose of blinding. Therefore, compare matching sets by
  // sample row (`sampleKey::runIndex`), not by the literal `pairId`.
  const rowKeyByPairId = new Map(privateKey.map((entry) => [
    `${entry.reviewerId}|${entry.pairId}`,
    `${entry.sampleKey}::${entry.runIndex}`,
  ]));
  const rowKeysOf = (packet) => packet.pairs
    .map((pair) => rowKeyByPairId.get(`${packet.reviewerId}|${pair.pairId}`))
    .sort();
  assert.deepEqual(rowKeysOf(first), rowKeysOf(second), '前置条件：两人剩余样本行完全一致（旧实现会放行）');
  assert.equal(first.pairs.length, 2, '前置条件：每人只剩 2 对');
  assert.throws(
    () => unblindReviewSubmissions([first, second], { mappings: privateKey }),
    /未完整覆盖盲评配对|缺少/,
  );

  // If only one reviewer omits a sample, the submitted sets disagree and must also fail.
  assert.throws(
    () => unblindReviewSubmissions([fill(packets[0], droppedRowKey), fill(packets[1], null)], { mappings: privateKey }),
    /未完整覆盖盲评配对|缺少/,
  );

  // With no omissions, validation should pass and `pairCount` must equal the original number of pairs, not merely the number remaining.
  const complete = packets.map((packet) => fill(packet, null));
  const report = unblindReviewSubmissions(complete, { mappings: privateKey });
  assert.equal(report.pairCount, 3);
  assert.equal(report.reviewerCount, 2);
});

test('unblinding rejects duplicate or colliding blind-key mappings', () => {
  const pairs = [1, 2].map((runIndex) => ({
    sampleKey: 's1',
    runIndex,
    sample: { provenance: 'constructed' },
    baseline: { status: 'ok', markdown: `A${runIndex}` },
    candidate: { status: 'ok', markdown: `B${runIndex}` },
  }));
  const { packets, privateKey } = createBlindReviewPackets(pairs, {
    reviewerIds: ['one', 'two'],
    createId: (() => { let i = 0; return () => `dup-${++i}`; })(),
  });
  const complete = packets.map((packet) => {
    const copy = JSON.parse(JSON.stringify(packet));
    for (const pair of copy.pairs) {
      for (const side of ['A', 'B']) {
        for (const dimension of REVIEW_DIMENSIONS) {
          pair.review.scores[side][dimension.key] = dimension.key === 'researchQuality' ? null : 3;
        }
      }
      pair.review.preference = 'tie';
      pair.review.criticalErrors = [];
      pair.review.rationale = 'No meaningful difference.';
    }
    return copy;
  });

  const duplicatedPairId = privateKey.map((entry) => ({ ...entry }));
  duplicatedPairId[1].pairId = duplicatedPairId[0].pairId;
  assert.throws(
    () => unblindReviewSubmissions(complete, { mappings: duplicatedPairId }),
    /盲化映射重复/,
  );

  // Two `pairId` values point to the same row (`sampleKey::runIndex`), which would cause duplicate scoring during pair-by-pair comparison.
  const collidingRow = privateKey.map((entry) => ({ ...entry }));
  const sameReviewer = collidingRow.filter((entry) => entry.reviewerId === collidingRow[0].reviewerId);
  sameReviewer[1].sampleKey = sameReviewer[0].sampleKey;
  sameReviewer[1].runIndex = sameReviewer[0].runIndex;
  assert.throws(
    () => unblindReviewSubmissions(complete, { mappings: collidingRow }),
    /盲化映射指向同一配对/,
  );
});


test('paired CLI defaults to frozen baseline and the actual current production prompt', () => {
  const args = parseArgs([]);
  assert.equal(args.baselineModule, 'ai/prompts/follow-note-baseline-3.5.1.js');
  assert.equal(args.candidateModule, 'ai/prompts/follow-note.js');
  assert.equal(args.runs, 1);
  assert.equal(args.limit, null, '未指定 limit 时由样本来源决定安全默认值');
  assert.equal(args.confirmDeepSeekSend, false);
  assert.deepEqual(args.reviewers, ['reviewer-1', 'reviewer-2']);

  const baseline = loadPromptModule(args.baselineModule);
  const candidate = loadPromptModule(args.candidateModule);
  assert.equal(baseline.promptLib.PROMPT_VERSION, '3.5.1');
  assert.equal(candidate.promptLib.PROMPT_VERSION, require('../ai/prompts/follow-note').PROMPT_VERSION);
  assert.notEqual(candidate.promptLib.PROMPT_VERSION, baseline.promptLib.PROMPT_VERSION);
  assert.notEqual(baseline.resolved, candidate.resolved);
});

test('paired CLI rejects unsafe review configuration before making API calls', () => {
  assert.throws(() => parseArgs(['--runs', '0']), /1–10/);
  assert.throws(() => parseArgs(['--limit', 'not-a-number']), /非负整数/);
  assert.throws(() => parseArgs(['--runs']), /缺少参数值/);
  assert.throws(() => parseArgs(['--typo']), /未知参数/);
  assert.throws(() => parseArgs(['--reviewers', 'only_one']), /至少需要两个/);
  assert.throws(() => parseArgs(['--reviewers', 'same,same']), /不同的评审者/);
  assert.equal(parseArgs(['--confirm-deepseek-send']).confirmDeepSeekSend, true);
});


test('paired runner sends the same evidence and task instruction to both prompt versions in randomized order', async () => {
  const baselineCalls = [];
  const candidateCalls = [];
  const invokeCalls = [];
  const baseline = {
    promptLib: makePromptLib('3.5.1', baselineCalls),
    resolved: '/private/baseline-3.5.1.js',
  };
  const candidate = {
    promptLib: makePromptLib('3.6.0', candidateCalls),
    resolved: '/private/candidate-3.6.0.js',
  };
  const sample = {
    key: 'english-lecture-1',
    provenance: 'real-course',
    title: 'Electric fields',
    sourceLanguage: 'en',
    transcriptLanguage: 'en',
    outputLanguage: 'en',
    taskInstruction: 'Write a self-contained note in English.',
    subtitles: [{
      id: 'cue-1',
      startMs: 1000,
      endMs: 2000,
      text: 'The electric field is conservative.',
    }],
    frames: [{
      evidenceId: 'frame-1',
      atMs: 1500,
      path: '/not-loaded/frame.png',
      sha256: 'a'.repeat(64),
      note: 'A diagram is visible.',
    }],
    range: { startMs: 1000, endMs: 2000 },
  };

  const pair = await runPair({
    key: 'not-a-real-secret',
    model: 'pinned-model-name',
    sample,
    runIndex: 1,
    baseline,
    candidate,
    budget: { maxInputTokens: 20000, maxOutputTokens: 4000, inputPercent: 100, outputPercent: 100, providerOutputLimit: 4000, contextWindow: 24000, source: 'test' },
    chooseOrder: () => ['candidate', 'baseline'],
    invokeModel: async (request) => {
      invokeCalls.push(request);
      return {
        status: 'ok',
        markdown: '# Generated note',
        elapsedMs: 123,
        actualModel: 'pinned-model-name',
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      };
    },
  });

  assert.deepEqual(pair.executionOrder, ['candidate', 'baseline']);
  assert.equal(invokeCalls.length, 2);
  assert.equal(invokeCalls[0].system, 'system:3.6.0');
  assert.equal(invokeCalls[1].system, 'system:3.5.1');
  assert.ok(invokeCalls.every((call) => call.key === 'not-a-real-secret'));
  assert.ok(invokeCalls.every((call) => call.model === 'pinned-model-name'));
  assert.ok(invokeCalls.every((call) => call.allowedEvidenceIds.has('cue-1')));
  assert.ok(invokeCalls.every((call) => call.allowedEvidenceIds.has('frame-1')));
  assert.equal(baselineCalls.length, 1);
  assert.equal(candidateCalls.length, 1);
  assert.equal(baselineCalls[0].customPrompt, candidateCalls[0].customPrompt);
  assert.match(baselineCalls[0].customPrompt, /Write a self-contained note in English/);
  assert.equal(baselineCalls[0].sequence, candidateCalls[0].sequence);
  assert.notEqual(pair.baseline.requestHash, pair.candidate.requestHash);
  assert.equal(pair.evidenceHash.length, 64);
  assert.equal(pair.baseline.usage.total_tokens, 150);
  assert.equal(pair.candidate.actualModel, 'pinned-model-name');
  assert.equal(pair.sample.frames.length, 1);
  assert.equal(pair.sample.frames[0].evidenceId, 'frame-1');

  const { packets } = createBlindReviewPackets([pair], {
    reviewerIds: ['reviewer_one', 'reviewer_two'],
    createId: (() => { let i = 0; return () => `frame-pair-${++i}`; })(),
  });
  assert.equal(packets[0].pairs[0].sourceEvidence.frames[0].evidenceId, 'frame-1');
  assert.match(packets[0].pairs[0].sourceEvidence.limitations[0], /没有向模型发送 frame 像素/);
});

test('paired runner preserves a request failure as a failed side instead of dropping the pair', async () => {
  const baseline = { promptLib: makePromptLib('3.5.1', []), resolved: '/b.js' };
  const candidate = { promptLib: makePromptLib('3.6.0', []), resolved: '/c.js' };
  let calls = 0;
  const pair = await runPair({
    key: 'key',
    model: 'model',
    sample: {
      key: 'failure-sample',
      provenance: 'constructed',
      subtitles: [{ id: 'cue-1', startMs: 0, endMs: 100, text: 'Evidence' }],
      range: { startMs: 0, endMs: 100 },
    },
    runIndex: 1,
    baseline,
    candidate,
    budget: { maxInputTokens: 20000, maxOutputTokens: 4000, inputPercent: 100, outputPercent: 100, providerOutputLimit: 4000, contextWindow: 24000, source: 'test' },
    chooseOrder: () => ['baseline', 'candidate'],
    invokeModel: async () => {
      calls += 1;
      if (calls === 1) throw new Error('simulated network failure');
      return { status: 'ok', markdown: 'candidate' };
    },
  });
  assert.equal(pair.baseline.status, 'request-error');
  assert.match(pair.baseline.reason, /simulated network failure/);
  assert.equal(pair.candidate.status, 'ok');
  assert.equal(pair.runIndex, 1);
});


test('sample selection uses a safe 2-item smoke default but never truncates an explicit dataset', () => {
  const samples = Array.from({ length: 5 }, (_, index) => ({ key: `sample-${index}` }));
  const noOptions = parseArgs([]);
  assert.deepEqual(selectSamples(samples, noOptions), samples.slice(0, 2));

  const explicitDataset = parseArgs(['--samples', '/private/samples.json']);
  assert.deepEqual(selectSamples(samples, explicitDataset), samples);

  const explicitLimit = parseArgs(['--samples', '/private/samples.json', '--limit', '2']);
  assert.deepEqual(selectSamples(samples, explicitLimit), samples.slice(0, 2));

  const allSamples = parseArgs(['--limit', '0']);
  assert.deepEqual(selectSamples(samples, allSamples), samples);
});

test('custom sample validation rejects duplicate keys, malformed evidence, and unsupported languages', () => {
  const valid = {
    key: 'sample-1',
    provenance: 'real-course',
    outputLanguage: 'en',
    subtitles: [{ id: 'cue-1', startMs: 0, endMs: 1000, text: 'Evidence.' }],
  };
  assert.equal(validateSamples([valid]).length, 1);
  assert.throws(() => validateSamples([valid, { ...valid }]), /key 重复/);
  assert.throws(() => validateSamples([{ ...valid, outputLanguage: 'xx' }]), /outputLanguage/);
  assert.throws(() => validateSamples([{ ...valid, subtitles: [{ ...valid.subtitles[0], id: '' }] }]), /evidence id/);
  assert.throws(() => validateSamples([{ ...valid, subtitles: [] }]), /没有字幕或画面证据/);
});

test('each evaluation run gets an isolated directory without changing the supplied parent permissions', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-eval-parent-'));
  try {
    const parentModeBefore = process.platform === 'win32' ? null : (fs.statSync(parent).mode & 0o777);
    const first = createPrivateRunDirectory(parent, { timestamp: 'fixed', suffix: 'one' });
    const second = createPrivateRunDirectory(parent, { timestamp: 'fixed', suffix: 'two' });
    assert.notEqual(first, second);
    assert.equal(fs.existsSync(first), true);
    assert.equal(fs.existsSync(second), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(first).mode & 0o777, 0o700);
      assert.equal(fs.statSync(second).mode & 0o777, 0o700);
      assert.equal(fs.statSync(parent).mode & 0o777, parentModeBefore);
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});


test('paired runner blocks oversized prompt inputs without trimming evidence or calling the model', async () => {
  const baseline = { promptLib: makePromptLib('3.5.1', []), resolved: '/baseline.js', sha256: 'a'.repeat(64) };
  const candidate = { promptLib: makePromptLib('3.8.0', []), resolved: '/candidate.js', sha256: 'b'.repeat(64) };
  let calls = 0;
  const pair = await runPair({
    key: 'key',
    model: 'model',
    sample: {
      key: 'large-note',
      provenance: 'real-course',
      courseNoteContext: '历史笔记'.repeat(1000),
      subtitles: [{ id: 'cue-1', startMs: 0, endMs: 100, text: 'Current evidence' }],
      range: { startMs: 0, endMs: 100 },
    },
    runIndex: 1,
    baseline,
    candidate,
    budget: { maxInputTokens: 1, maxOutputTokens: 4000, inputPercent: 100, outputPercent: 100, providerOutputLimit: 4000, contextWindow: 4001, source: 'test' },
    invokeModel: async () => { calls += 1; return { status: 'ok', markdown: 'unexpected' }; },
    chooseOrder: () => ['baseline', 'candidate'],
  });
  assert.equal(calls, 0);
  assert.equal(pair.baseline.status, 'input-budget-exceeded');
  assert.equal(pair.candidate.status, 'input-budget-exceeded');
  assert.equal(pair.sample.courseNoteContext, '历史笔记'.repeat(1000));
});


test('paired CLI defaults to full official budget percentages and validates explicit slider values', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.inputBudgetPercent, 100);
  assert.equal(defaults.outputBudgetPercent, 100);
  assert.equal(defaults.timeoutMs, 90000);
  const reduced = parseArgs(['--input-budget-percent', '80', '--output-budget-percent', '90', '--timeout-ms', '45000']);
  assert.equal(reduced.inputBudgetPercent, 80);
  assert.equal(reduced.outputBudgetPercent, 90);
  assert.equal(reduced.timeoutMs, 45000);
  assert.throws(() => parseArgs(['--input-budget-percent', '5']), /10–100/);
  assert.throws(() => parseArgs(['--output-budget-percent', '101']), /10–100/);
});


test('paired evaluation fetches official model limits and fails closed when a model or limit is missing', async () => {
  const originalFetch = global.fetch;
  const payload = {
    object: 'list',
    data: [{
      id: 'deepseek-flash',
      name: 'DeepSeek Flash',
      context_window: 1048576,
      max_output_tokens: 393216,
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
    }],
  };
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
  try {
    const result = await fetchOfficialModelMetadata({ key: 'test-key', model: 'deepseek-flash' });
    assert.equal(calls[0].url, 'https://api.deepseek.com/models');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer test-key');
    assert.equal(result.metadata.contextWindow, 1048576);
    assert.equal(result.metadata.maxOutputTokens, 393216);
    await assert.rejects(
      fetchOfficialModelMetadata({ key: 'test-key', model: 'unknown-model' }),
      /未返回所选模型/,
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('paired evaluation refuses provider metadata without total context or output ceiling', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      object: 'list',
      data: [{ id: 'deepseek-flash', input_modalities: ['text'] }],
    }),
  });
  try {
    await assert.rejects(
      fetchOfficialModelMetadata({ key: 'test-key', model: 'deepseek-flash' }),
      /缺少可用 context_window\/max_output_tokens/,
    );
  } finally {
    global.fetch = originalFetch;
  }
});
