'use strict';

const { randomInt, randomUUID } = require('node:crypto');

const REVIEW_DIMENSIONS = Object.freeze([
  Object.freeze({ key: 'factualAccuracy', label: '事实准确性' }),
  Object.freeze({ key: 'evidenceTraceability', label: '证据/时间戳可追溯性' }),
  Object.freeze({ key: 'goalCompletion', label: '用户目标完成度' }),
  Object.freeze({ key: 'languageCompliance', label: '输出语言与术语符合度' }),
  Object.freeze({ key: 'coverage', label: '内容覆盖率与完整性' }),
  Object.freeze({ key: 'teachingOrDecisionValue', label: '教学/决策价值' }),
  Object.freeze({ key: 'structureReadability', label: '结构与可读性' }),
  Object.freeze({ key: 'redundancyControl', label: '冗余控制与信息密度' }),
  Object.freeze({ key: 'uncertaintyHandling', label: '不确定性与冲突处理' }),
  Object.freeze({ key: 'researchQuality', label: '外部研究与来源质量（不适用时填 null）' }),
]);

function requireString(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少 ${field}`);
  return value.trim();
}

function normalizeReviewers(reviewers) {
  if (!Array.isArray(reviewers)) throw new Error('reviewers 必须是数组');
  const rawValues = reviewers.map((value) => requireString(value, 'reviewer id'));
  const values = [...new Set(rawValues)];
  if (values.length !== rawValues.length) throw new Error('reviewer id 不得重复');
  if (values.length < 2) throw new Error('盲评至少需要两位独立评审者');
  for (const value of values) {
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(value)) {
      throw new Error(`reviewer id 只能包含字母、数字、下划线和连字符：${value}`);
    }
  }
  return values;
}

function emptyScores() {
  return Object.fromEntries(REVIEW_DIMENSIONS.map((dimension) => [dimension.key, null]));
}

function createBlindReviewPackets(pairedResults, {
  reviewerIds = ['reviewer-1', 'reviewer-2'],
  chooseCandidateFirst = () => randomInt(0, 2) === 1,
  createId = randomUUID,
  generatedAt = new Date().toISOString(),
} = {}) {
  if (!Array.isArray(pairedResults) || pairedResults.length === 0) {
    throw new Error('pairedResults 不能为空');
  }
  const reviewers = normalizeReviewers(reviewerIds);
  const seenPairKeys = new Set();

  for (const pair of pairedResults) {
    const sampleKey = requireString(pair?.sampleKey, 'sampleKey');
    const runIndex = Number(pair?.runIndex);
    if (!Number.isInteger(runIndex) || runIndex < 1) throw new Error(`样本 ${sampleKey} 的 runIndex 无效`);
    if (!pair.baseline || !pair.candidate) throw new Error(`样本 ${sampleKey} 缺少 baseline/candidate 之一`);
    const key = `${sampleKey}::${runIndex}`;
    if (seenPairKeys.has(key)) throw new Error(`重复的配对样本：${key}`);
    seenPairKeys.add(key);
  }

  const privateKey = [];
  const usedPairIds = new Set();
  const packets = reviewers.map((reviewerId) => {
    const pairs = pairedResults.map((pair) => {
      const candidateFirst = Boolean(chooseCandidateFirst({ reviewerId, sampleKey: pair.sampleKey, runIndex: pair.runIndex }));
      const pairId = requireString(createId(), 'pairId');
      const idKey = `${reviewerId}::${pairId}`;
      if (usedPairIds.has(idKey)) throw new Error(`重复的盲评 pairId：${idKey}`);
      usedPairIds.add(idKey);
      const first = candidateFirst ? pair.candidate : pair.baseline;
      const second = candidateFirst ? pair.baseline : pair.candidate;
      privateKey.push({
        reviewerId,
        pairId,
        sampleKey: pair.sampleKey,
        runIndex: pair.runIndex,
        A: candidateFirst ? 'candidate' : 'baseline',
        B: candidateFirst ? 'baseline' : 'candidate',
        baselineVersion: pair.baseline.promptVersion ?? null,
        candidateVersion: pair.candidate.promptVersion ?? null,
      });
      const sample = pair.sample ?? {};
      const sourceEvidence = {
        taskInstruction: sample.taskInstruction ?? '',
        sourceLanguage: sample.sourceLanguage ?? null,
        range: sample.range ?? null,
        subtitles: (sample.subtitles ?? []).map((cue) => ({
          id: cue.id ?? null,
          startMs: cue.startMs ?? null,
          endMs: cue.endMs ?? null,
          text: cue.text ?? '',
        })),
        contextView: sample.contextView ?? '',
        speechGap: sample.speechGap ?? '',
        frames: (sample.frames ?? []).map((frame) => ({
          evidenceId: frame.evidenceId ?? null,
          atMs: frame.atMs ?? null,
          note: frame.note ?? null,
        })),
        limitations: (sample.frames ?? []).length
          ? ['该评测运行器没有向模型发送 frame 像素；frame 项仅作为时间标记，不能用于评估视觉识别能力。']
          : [],
      };
      return {
        pairId,
        task: {
          title: sample.title ?? '',
          categories: Array.isArray(sample.categories) ? sample.categories : [],
          provenance: sample.provenance ?? 'unspecified',
          sourceLanguage: sample.sourceLanguage ?? null,
          transcriptLanguage: sample.transcriptLanguage ?? null,
          outputLanguage: sample.outputLanguage ?? 'zh-CN',
          taskInstruction: sample.taskInstruction ?? '',
          goal: sample.goal ?? 'follow-note',
        },
        sourceEvidence,
        A: {
          status: first.status ?? 'unknown',
          markdown: typeof first.markdown === 'string' ? first.markdown : null,
          failure: first.status === 'ok' ? null : (first.reason ?? first.code ?? 'generation failed'),
        },
        B: {
          status: second.status ?? 'unknown',
          markdown: typeof second.markdown === 'string' ? second.markdown : null,
          failure: second.status === 'ok' ? null : (second.reason ?? second.code ?? 'generation failed'),
        },
        review: {
          scores: { A: emptyScores(), B: emptyScores() },
          preference: null,
          criticalErrors: [],
          rationale: '',
          reviewerNotes: '',
        },
      };
    });
    return {
      schemaVersion: 1,
      reviewerId,
      generatedAt,
      instructions: [
        '每位评审者独立完成，不得在提交前与其他评审者讨论，也不要猜测 A/B 哪一个是新版。',
        '先分别为 A、B 的每个维度打 1–5 分；5 表示优秀，1 表示严重不合格；researchQuality 不适用时填 null。',
        '再选择 A、B、tie 或 insufficient-evidence。评分依据任务指令和源证据，不按长度、自信程度或格式美观加分。',
        '把伪造事实、无证据断言、错误语言、虚构来源、错误归属、破坏性覆盖等问题写入 criticalErrors，并注明 A 或 B。',
        '完成后保存本文件；不要打开或分享单独生成的 blind-key / raw 报告。',
      ],
      dimensions: REVIEW_DIMENSIONS,
      pairs,
    };
  });
  return { packets, privateKey };
}

function validateReviewSubmission(packet) {
  const errors = [];
  if (!packet || packet.schemaVersion !== 1 || !Array.isArray(packet.pairs)) {
    return { valid: false, errors: ['无效的盲评包 schema'] };
  }
  if (!packet.reviewerId) errors.push('缺少 reviewerId');
  const seenPairIds = new Set();
  for (const pair of packet.pairs) {
    const id = pair?.pairId || '<unknown pair>';
    if (!pair?.pairId) errors.push('盲评 pair 缺少 pairId');
    if (seenPairIds.has(pair?.pairId)) errors.push(`重复的 pairId：${id}`);
    seenPairIds.add(pair?.pairId);
    const review = pair?.review ?? {};
    const scores = review.scores ?? {};
    for (const version of ['A', 'B']) {
      for (const dimension of REVIEW_DIMENSIONS) {
        const value = scores[version]?.[dimension.key];
        if (value === null && dimension.key === 'researchQuality') continue;
        if (!Number.isInteger(value) || value < 1 || value > 5) {
          errors.push(`${id}: ${version}.${dimension.key} 必须是 1–5 分`);
        }
      }
    }
    if (!['A', 'B', 'tie', 'insufficient-evidence'].includes(review.preference)) {
      errors.push(`${id}: preference 必须选择 A、B、tie 或 insufficient-evidence`);
    }
    if (!Array.isArray(review.criticalErrors)) {
      errors.push(`${id}: criticalErrors 必须是数组`);
    }
    if (typeof review.rationale !== 'string') {
      errors.push(`${id}: rationale 必须是字符串`);
    }
  }
  return { valid: errors.length === 0, errors };
}

function unblindReviewSubmissions(packets, keyDocument) {
  if (!Array.isArray(packets) || packets.length < 2) throw new Error('至少需要两份独立评审提交');
  const mappings = keyDocument?.mappings;
  if (!Array.isArray(mappings) || mappings.length === 0) throw new Error('缺少 blind-key mappings');

  const reviewers = new Set();
  const byPair = new Map();
  let expectedPairKeys = null;
  const scoreTotals = {
    baseline: Object.fromEntries(REVIEW_DIMENSIONS.map((d) => [d.key, { sum: 0, count: 0 }])),
    candidate: Object.fromEntries(REVIEW_DIMENSIONS.map((d) => [d.key, { sum: 0, count: 0 }])),
  };
  const preferenceCounts = { baseline: 0, candidate: 0, tie: 0, 'insufficient-evidence': 0 };
  const criticalErrors = [];

  for (const packet of packets) {
    const validation = validateReviewSubmission(packet);
    if (!validation.valid) {
      throw new Error(`评审提交 ${packet?.reviewerId ?? '<unknown>'} 未通过校验：${validation.errors.join('; ')}`);
    }
    if (reviewers.has(packet.reviewerId)) throw new Error(`重复评审者：${packet.reviewerId}`);
    reviewers.add(packet.reviewerId);
    const reviewerPairKeys = [];

    for (const pair of packet.pairs) {
      const matchingMappings = mappings.filter((item) => item.reviewerId === packet.reviewerId && item.pairId === pair.pairId);
      if (matchingMappings.length !== 1) throw new Error(`盲化映射缺失或重复：${packet.reviewerId}/${pair.pairId}`);
      const mapping = matchingMappings[0];
      if (!['baseline', 'candidate'].includes(mapping.A)
          || !['baseline', 'candidate'].includes(mapping.B)
          || mapping.A === mapping.B) {
        throw new Error(`盲化映射 A/B 无效：${packet.reviewerId}/${pair.pairId}`);
      }
      const rowKey = `${mapping.sampleKey}::${mapping.runIndex}`;
      reviewerPairKeys.push(rowKey);
      let row = byPair.get(rowKey);
      if (!row) {
        row = {
          sampleKey: mapping.sampleKey,
          runIndex: mapping.runIndex,
          baselineVersion: mapping.baselineVersion,
          candidateVersion: mapping.candidateVersion,
          reviewers: [],
        };
        byPair.set(rowKey, row);
      }
      if (row.reviewers.some((item) => item.reviewerId === packet.reviewerId)) {
        throw new Error(`评审者重复提交配对：${packet.reviewerId}/${rowKey}`);
      }

      for (const blindSide of ['A', 'B']) {
        const variant = mapping[blindSide];
        for (const dimension of REVIEW_DIMENSIONS) {
          const value = pair.review.scores[blindSide][dimension.key];
          if (value === null) continue;
          scoreTotals[variant][dimension.key].sum += value;
          scoreTotals[variant][dimension.key].count += 1;
        }
      }
      const preference = pair.review.preference === 'A'
        ? mapping.A
        : pair.review.preference === 'B'
          ? mapping.B
          : pair.review.preference;
      preferenceCounts[preference] += 1;
      for (const error of pair.review.criticalErrors) {
        const side = typeof error === 'object' && error ? error.side : null;
        criticalErrors.push({
          reviewerId: packet.reviewerId,
          sampleKey: mapping.sampleKey,
          runIndex: mapping.runIndex,
          variant: side === 'A' || side === 'B' ? mapping[side] : 'unspecified',
          error,
        });
      }
      row.reviewers.push({
        reviewerId: packet.reviewerId,
        preference,
        scores: {
          baseline: Object.fromEntries(REVIEW_DIMENSIONS.map((d) => [
            d.key,
            pair.review.scores[mapping.A === 'baseline' ? 'A' : 'B'][d.key],
          ])),
          candidate: Object.fromEntries(REVIEW_DIMENSIONS.map((d) => [
            d.key,
            pair.review.scores[mapping.A === 'candidate' ? 'A' : 'B'][d.key],
          ])),
        },
        rationale: pair.review.rationale,
        reviewerNotes: pair.review.reviewerNotes,
      });
    }

    const sortedKeys = reviewerPairKeys.sort();
    if (expectedPairKeys === null) expectedPairKeys = sortedKeys;
    else if (JSON.stringify(sortedKeys) !== JSON.stringify(expectedPairKeys)) {
      throw new Error(`评审者 ${packet.reviewerId} 的样本集合与其他评审者不一致`);
    }
  }

  const rows = [...byPair.values()].sort((a, b) => (
    a.sampleKey.localeCompare(b.sampleKey) || a.runIndex - b.runIndex
  ));
  for (const row of rows) {
    const preferences = row.reviewers.map((review) => review.preference);
    const possiblePairs = (preferences.length * (preferences.length - 1)) / 2;
    let agreements = 0;
    for (let i = 0; i < preferences.length; i += 1) {
      for (let j = i + 1; j < preferences.length; j += 1) {
        if (preferences[i] === preferences[j]) agreements += 1;
      }
    }
    row.interRater = {
      reviewerCount: preferences.length,
      unanimous: preferences.length > 1 && preferences.every((value) => value === preferences[0]),
      pairwisePreferenceAgreement: possiblePairs ? agreements / possiblePairs : null,
    };
  }

  const byVariant = Object.fromEntries(['baseline', 'candidate'].map((variant) => [
    variant,
    Object.fromEntries(REVIEW_DIMENSIONS.map((dimension) => {
      const value = scoreTotals[variant][dimension.key];
      return [dimension.key, {
        count: value.count,
        mean: value.count ? Math.round((value.sum / value.count) * 100) / 100 : null,
      }];
    })),
  ]));
  const possibleReviewerPairs = rows.reduce((sum, row) => (
    sum + (row.reviewers.length * (row.reviewers.length - 1)) / 2
  ), 0);
  const matchingReviewerPairs = rows.reduce((sum, row) => (
    sum + (row.interRater.pairwisePreferenceAgreement ?? 0)
      * (row.reviewers.length * (row.reviewers.length - 1)) / 2
  ), 0);

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    reviewerCount: reviewers.size,
    pairCount: rows.length,
    byVariant,
    preferenceCounts,
    interRater: {
      comparableReviewerPairs: possibleReviewerPairs,
      matchingPreferences: matchingReviewerPairs,
      pairwisePreferenceAgreement: possibleReviewerPairs
        ? Math.round((matchingReviewerPairs / possibleReviewerPairs) * 1000) / 1000
        : null,
      note: '这是偏好选择的一致率，不是 Cohen kappa，也不代表评分维度的一致性。',
    },
    criticalErrors,
    rows,
    limitations: [
      '该报告只汇总人工提交的评分；它不证明评审者具有专业资格。',
      '两位评审者的分歧必须保留并进一步仲裁；不要只以多数投票决定事实真伪。',
      '样本规模较小时，均值和一致率只作描述统计，不作显著性结论。',
    ],
  };
}

module.exports = {
  REVIEW_DIMENSIONS,
  createBlindReviewPackets,
  validateReviewSubmission,
  unblindReviewSubmissions,
};
