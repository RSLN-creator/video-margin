'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  REVIEW_DIMENSIONS,
  createBlindReviewPackets,
  validateReviewSubmission,
  unblindReviewSubmissions,
} = require('../ai/evaluation-pairing');
const { buildEvidenceMessages } = require('../ai/golden-set-runner');
const { loadPromptModule, parseArgs } = require('../tools/golden-set-paired-live.cjs');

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
    outputLanguage: 'en',
    subtitles: [{ id: 'sub-1', startMs: 0, endMs: 1000, text: 'A field is defined here.' }],
    range: { startMs: 0, endMs: 1000 },
  }, { promptLib, customPrompt: 'Keep the explanation concise.' });

  assert.equal(built.promptVersion, 'test-1');
  assert.equal(built.outputLanguage, 'en');
  assert.equal(built.system, 'system:test-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].outputLanguage, 'en');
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


test('paired CLI defaults to frozen 3.5.1 baseline and current 3.6.0 candidate', () => {
  const args = parseArgs([]);
  assert.equal(args.baselineModule, 'ai/prompts/follow-note-baseline-3.5.1.js');
  assert.equal(args.candidateModule, 'ai/prompts/follow-note.js');
  assert.equal(args.runs, 1);
  assert.equal(args.limit, 2, '默认仅运行两个构造样本，防止意外高额 API 调用');
  assert.equal(args.confirmDeepSeekSend, false);
  assert.deepEqual(args.reviewers, ['reviewer-1', 'reviewer-2']);

  const baseline = loadPromptModule(args.baselineModule);
  const candidate = loadPromptModule(args.candidateModule);
  assert.equal(baseline.promptLib.PROMPT_VERSION, '3.5.1');
  assert.equal(candidate.promptLib.PROMPT_VERSION, '3.6.0');
  assert.notEqual(baseline.resolved, candidate.resolved);
});

test('paired CLI rejects unsafe review configuration before making API calls', () => {
  assert.throws(() => parseArgs(['--runs', '0']), /1–10/);
  assert.throws(() => parseArgs(['--limit', 'not-a-number']), /非负整数/);
  assert.throws(() => parseArgs(['--reviewers', 'only_one']), /至少需要两个/);
  assert.throws(() => parseArgs(['--reviewers', 'same,same']), /不同的评审者/);
  assert.equal(parseArgs(['--confirm-deepseek-send']).confirmDeepSeekSend, true);
});
