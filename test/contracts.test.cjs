'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const C = require('../contracts');

test('媒体时间必须是整数毫秒，浮点秒被拒绝', () => {
  assert.equal(C.requireMediaMs(120000, 'x'), 120000);
  assert.throws(() => C.requireMediaMs(120.5, 'x'), /非负整数毫秒/);
  assert.throws(() => C.requireMediaMs(-1, 'x'), /非负整数毫秒/);
  assert.throws(() => C.requireMediaMs('120000', 'x'), /非负整数毫秒/);
});

test('区间结束早于开始时拒绝', () => {
  assert.throws(() => C.requireRange({ startMs: 5000, endMs: 1000 }), /不得早于/);
  assert.deepEqual(C.requireRange({ startMs: 1000, endMs: 5000 }), { startMs: 1000, endMs: 5000 });
});

test('segmentId 由 sourceKey 与时间范围稳定推导，不一致即拒绝', () => {
  const seg = C.createSegment({ sourceKey: 'bilibili:BV1xx#p3', sessionId: 's1', startMs: 0, endMs: 45000 });
  assert.equal(seg.segmentId, 'seg:bilibili:BV1xx#p3:0-45000');
  assert.doesNotThrow(() => C.validateSegment(seg));
  assert.throws(
    () => C.validateSegment({ ...seg, segmentId: 'seg:other:0-45000' }),
    /必须与 sourceKey 和时间范围一致/,
  );
});

test('状态机拒绝非法迁移', () => {
  assert.equal(C.canTransition('queued', 'generating').ok, true);
  assert.equal(C.canTransition('committed', 'generating').ok, false);
  assert.equal(C.canTransition('committed', 'queued').ok, false);
  assert.equal(C.canTransition('unknown', 'queued').ok, false);
  assert.throws(() => C.assertTransition('committed', 'queued'), /不允许/);
});

test('捕获阶段不可直接跳到生成完成', () => {
  assert.equal(C.canTransition('captured', 'generated').ok, false);
  assert.equal(C.canTransition('captured', 'persisted').ok, true);
});

test('证据包按时间排序，字幕与截图共享同一时间轴但不要求一一对应', () => {
  const bundle = C.createEvidenceBundle({
    segmentId: 'seg:a:0-45000',
    range: { startMs: 0, endMs: 45000 },
    sourceFingerprint: 'bilibili:BV1xx#p3',
    subtitles: [
      { id: 'sub-002', startMs: 8000, endMs: 12000, text: '第二句' },
      { id: 'sub-001', startMs: 0, endMs: 8000, text: '第一句' },
    ],
    frames: [
      { evidenceId: 'evidence-frame-30000', assetId: 'sha256-bb', atMs: 30000, path: 'a/b.png', sha256: 'bbb' },
      { evidenceId: 'evidence-frame-0', assetId: 'sha256-aa', atMs: 0, path: 'a/a.png', sha256: 'aaa' },
    ],
  });
  assert.deepEqual(bundle.subtitles.map((c) => c.id), ['sub-001', 'sub-002']);
  assert.deepEqual(bundle.frames.map((f) => f.evidenceId), ['evidence-frame-0', 'evidence-frame-30000']);
  assert.equal(bundle.subtitles.length, 2);
  assert.equal(bundle.frames.length, 2);
});

test('同一画面的两个时间点是两个证据事件，但共用一个资产', () => {
  const bundle = C.createEvidenceBundle({
    segmentId: 'seg:a:0-45000',
    range: { startMs: 0, endMs: 45000 },
    sourceFingerprint: 'x',
    frames: [
      { evidenceId: 'evidence-frame-120000', assetId: 'sha256-abcdef', atMs: 120000, path: 'p.png', sha256: 'abcdef' },
      { evidenceId: 'evidence-frame-180000', assetId: 'sha256-abcdef', atMs: 180000, path: 'p.png', sha256: 'abcdef' },
    ],
  });
  assert.equal(bundle.frames[0].path, bundle.frames[1].path, '文件复用');
  assert.notEqual(bundle.frames[0].evidenceId, bundle.frames[1].evidenceId, '证据事件独立');
});

test('证据 ID 集合包含字幕与截图的证据 ID', () => {
  const bundle = C.createEvidenceBundle({
    segmentId: 'seg:a:0-1000',
    range: { startMs: 0, endMs: 1000 },
    sourceFingerprint: 'vault:x.mp4',
    subtitles: [{ id: 'sub-001', startMs: 0, endMs: 1000, text: 'x' }],
    frames: [{ evidenceId: 'evidence-frame-500', assetId: 'sha256-h', atMs: 500, path: 'p.png', sha256: 'h' }],
  });
  assert.deepEqual([...C.evidenceIds(bundle)].sort(), ['evidence-frame-500', 'sub-001']);
});

test('草稿缺少证据引用即拒绝——无证据的正文不允许落笔', () => {
  assert.throws(() => C.validateNoteDraft({
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '正文',
    evidenceRefs: [],
  }), /evidenceRefs 必须是非空数组/);
});

test('草稿引用不存在的证据即拒绝', () => {
  const allowed = new Set(['sub-001']);
  assert.throws(() => C.validateNoteDraft({
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '正文',
    evidenceRefs: ['sub-999'],
  }, { allowedEvidenceIds: allowed }), /References to nonexistent evidence./);

  assert.doesNotThrow(() => C.validateNoteDraft({
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '正文',
    evidenceRefs: ['sub-001'],
  }, { allowedEvidenceIds: allowed }));
});

test('start 章节必须带标题，continue 不需要', () => {
  assert.throws(() => C.validateNoteDraft({
    section: { action: 'start', sectionId: 'sec-2' },
    markdown: '正文',
    evidenceRefs: ['sub-001'],
  }), /section.title/);

  assert.doesNotThrow(() => C.validateNoteDraft({
    section: { action: 'continue', sectionId: 'sec-2' },
    markdown: '正文',
    evidenceRefs: ['sub-001'],
  }));
});

/* ------------------------------------------------------------------ */
/* `uncertainClaims`: upgrade from array-only checks to per-item object validation (F-01) */
/* ------------------------------------------------------------------ */

const claimDraft = (uncertainClaims) => ({
  section: { action: 'continue', sectionId: 'sec-1' },
  markdown: '正文',
  evidenceRefs: ['sub-001'],
  uncertainClaims,
});

test('待核实项合法对象通过，id 可省略', () => {
  assert.doesNotThrow(() => C.validateNoteDraft(claimDraft([{
    claim: '板书只写到 dφ，未见到 dz',
    evidenceRefs: ['sub-001'],
    reason: '画面下沿被截断',
    impact: '该积分式是否含 dz 影响通量结果',
    verificationHint: '回看 00:42 板书',
  }]), { allowedEvidenceIds: new Set(['sub-001']) }));

  // `id` is optional; its presence or absence must not block a legitimate verification item.
  assert.doesNotThrow(() => C.validateNoteDraft(claimDraft([
    { claim: '未听清老师说的边界条件', evidenceRefs: [] },
  ])));
});

test('待核实项缺少 claim 即拒绝——说不出"哪里不确定"的条目没有核对价值', () => {
  assert.throws(() => C.validateNoteDraft(claimDraft([{ evidenceRefs: [] }])), /claim 必须是非空字符串/);
  assert.throws(() => C.validateNoteDraft(claimDraft([{ claim: '   ', evidenceRefs: [] }])), /claim/);
  // Reject legacy plain-string items explicitly instead of silently accepting them as objects with no fields.
  assert.throws(() => C.validateNoteDraft(claimDraft(['一句话的待核实'])), /必须是对象/);
});

test('待核实项的 evidenceRefs 必须是数组且走证据白名单', () => {
  const allowed = new Set(['sub-001']);
  // Missing fields.
  assert.throws(() => C.validateNoteDraft(claimDraft([{ claim: 'x' }]), { allowedEvidenceIds: allowed }), /必须是数组/);
  // Incorrect types.
  assert.throws(
    () => C.validateNoteDraft(claimDraft([{ claim: 'x', evidenceRefs: 'sub-001' }]), { allowedEvidenceIds: allowed }),
    /必须是数组/,
  );
  // References to nonexistent evidence.
  assert.throws(
    () => C.validateNoteDraft(claimDraft([{ claim: 'x', evidenceRefs: ['sub-999'] }]), { allowedEvidenceIds: allowed }),
    /引用了不存在的证据/,
  );
  // An empty array is valid: a negative finding (the symbol does not occur in the evidence) has no evidence ID to cite.
  assert.doesNotThrow(
    () => C.validateNoteDraft(claimDraft([{ claim: '证据中未见 dz', evidenceRefs: [] }]), { allowedEvidenceIds: allowed }),
  );
});

test('待核实项的其余字段可选，但给了就不能是空串', () => {
  assert.throws(
    () => C.validateNoteDraft(claimDraft([{ claim: 'x', evidenceRefs: [], reason: '' }])),
    /reason 必须是非空字符串/,
  );
  assert.throws(
    () => C.validateNoteDraft(claimDraft([{ claim: 'x', evidenceRefs: [], verificationHint: 42 }])),
    /verificationHint/,
  );
});

test('待核实项带未知字段时不拒绝（与草稿其余字段的处理一致）', () => {
  assert.doesNotThrow(() => C.validateNoteDraft(claimDraft([{
    claim: 'x',
    evidenceRefs: [],
    severity: 'high',
  }])));
});

test('媒体指纹校验 provider 与净源身份', () => {
  const fp = C.createMediaFingerprint({ provider: 'bilibili', sourceKey: 'bilibili:BV1xx#p3', videoId: 'BV1xx', pageId: 'p3', durationMs: 3600000 });
  assert.doesNotThrow(() => C.validateMediaFingerprint(fp));
  assert.throws(() => C.validateMediaFingerprint({ ...fp, provider: 'youtube' }), /media.provider/);
  assert.throws(() => C.validateMediaFingerprint({ ...fp, durationMs: 100.5 }), /整数毫秒/);
});

test('EvidenceBundle validates exact incremental ranges and disjoint audio segments', () => {
  const base = {
    segmentId: 'seg:incremental:0-90000',
    range: { startMs: 0, endMs: 90000 },
    subtitles: [],
    frames: [],
    transcripts: [],
    sourceFingerprint: 'bilibili:BV1xx#p3',
  };
  const bundle = C.createEvidenceBundle({
    ...base,
    incrementalRanges: [
      { startMs: 0, endMs: 15000 },
      { startMs: 30000, endMs: 45000 },
    ],
    audioSegments: [
      { audioPath: 'audio-0-15000.wav', range: { startMs: 0, endMs: 15000 } },
      { audioPath: 'audio-30000-45000.wav', range: { startMs: 30000, endMs: 45000 } },
    ],
  });
  assert.doesNotThrow(() => C.validateEvidenceBundle(bundle));
  assert.deepEqual(bundle.incrementalRanges, [
    { startMs: 0, endMs: 15000 },
    { startMs: 30000, endMs: 45000 },
  ]);
  assert.throws(() => C.createEvidenceBundle({
    ...base,
    incrementalRanges: [
      { startMs: 0, endMs: 20000 },
      { startMs: 15000, endMs: 30000 },
    ],
  }), /不得重叠/);
  assert.throws(() => C.createEvidenceBundle({
    ...base,
    audioSegments: [{ audioPath: '', range: { startMs: 0, endMs: 1000 } }],
  }), /audioPath 必须是非空字符串/);
  assert.throws(() => C.createEvidenceBundle({
    ...base,
    audioSegments: [{ audioPath: 'bad.wav', range: { startMs: 1000, endMs: 1000 } }],
  }), /必须具有正时长/);
  assert.throws(() => C.createEvidenceBundle({
    ...base,
    audioSegments: [{ audioPath: 'outside.wav', range: { startMs: 80000, endMs: 95000 } }],
  }), /必须位于原始片段范围内/);
  assert.throws(() => C.validateEvidenceBundle({
    ...bundle,
    incrementalRanges: [{ startMs: 80000, endMs: 95000 }],
  }), /必须位于原始片段范围内/);
  assert.throws(() => C.validateEvidenceBundle({
    ...bundle,
    audioSegments: [
      { audioPath: 'late.wav', range: { startMs: 30000, endMs: 45000 } },
      { audioPath: 'early.wav', range: { startMs: 0, endMs: 15000 } },
    ],
  }), /必须按时间排序/);
});

test('incremental ranges may not escape the original segment range', () => {
  const base = {
    segmentId: 'seg:incremental:0-90000',
    range: { startMs: 10000, endMs: 90000 },
    subtitles: [],
    frames: [],
    transcripts: [],
    sourceFingerprint: 'bilibili:BV1xx#p3',
  };
  assert.throws(() => C.createEvidenceBundle({
    ...base,
    incrementalRanges: [{ startMs: 0, endMs: 20000 }],
  }), /必须位于原始片段范围内/);

  const job = {
    ...bareJob({ targetPath: '课程/x.md' }),
    coverageRanges: [{ startMs: 0, endMs: 50000 }],
  };
  assert.throws(() => C.validateJob(job), /必须位于原始片段范围内/);
});

test('Job 持久化的 coverageRanges 必须为排序、不重叠的整数毫秒区间', () => {
  const job = {
    ...bareJob({ targetPath: '课程/x.md' }),
    coverageRanges: [
      { startMs: 0, endMs: 1000 },
      { startMs: 2000, endMs: 3000 },
    ],
  };
  assert.doesNotThrow(() => C.validateJob(job));
  assert.throws(() => C.validateJob({
    ...job,
    coverageRanges: [
      { startMs: 0, endMs: 2500 },
      { startMs: 2000, endMs: 3000 },
    ],
  }), /不得重叠/);
});

test('coverageRecordedAtMs is optional legacy metadata but must be a media-millisecond integer', () => {
  const job = bareJob({
    targetPath: '课程/x.md',
    status: C.JOB_STATUS.COMMITTED,
    coverageRecordedAtMs: 123456,
  });
  assert.doesNotThrow(() => C.validateJob(job));
  assert.throws(() => C.validateJob({ ...job, coverageRecordedAtMs: 12.5 }), /整数毫秒/);
  assert.throws(() => C.validateJob({ ...job, coverageRecordedAtMs: -1 }), /非负整数毫秒/);
});

test('writingMetrics 只接受非负计数与有限比值', () => {
  const job = bareJob({ targetPath: '课程/x.md' });
  const metrics = {
    schemaVersion: 1,
    measuredAtMs: 123456,
    durationMs: 15000,
    draftChars: 300,
    subtitleChars: 80,
    transcriptChars: 20,
    evidenceChars: 100,
    charsPerMinute: 1200,
    evidenceRatio: 3,
  };
  assert.doesNotThrow(() => C.validateJob({ ...job, writingMetrics: metrics }));
  assert.throws(() => C.validateJob({
    ...job,
    writingMetrics: { ...metrics, draftChars: -1 },
  }), /draftChars/);
  assert.throws(() => C.validateJob({
    ...job,
    writingMetrics: { ...metrics, evidenceRatio: Infinity },
  }), /evidenceRatio/);
});

test('schemaVersion 不匹配即拒绝，不做兼容猜测', () => {
  const course = C.createCourse({
    courseId: 'c1',
    media: C.createMediaFingerprint({ provider: 'vault', sourceKey: 'vault:a.mp4', durationMs: 1000 }),
  });
  assert.doesNotThrow(() => C.validateCourse(course));
  assert.throws(() => C.validateCourse({ ...course, schemaVersion: 1 }), /schemaVersion/);
});

/* ------------------------------------------------------------------ */
/* Whether `targetPath` is required depends on the job state, not the input payload */
/* ------------------------------------------------------------------ */

const jobMedia = C.createMediaFingerprint({ provider: 'bilibili', sourceKey: 'bilibili:BV1#p1', durationMs: 3600000 });

function bareJob(overrides = {}) {
  return C.createJob({
    jobId: 'j1',
    courseId: 'c1',
    sessionId: 's1',
    segmentId: 'seg:bilibili:BV1#p1:0-45000',
    media: jobMedia,
    range: { startMs: 0, endMs: 45000 },
    evidence: {},
    nowMs: 0,
    ...overrides,
  });
}

test('采集阶段允许暂存：captured 与 persisted 可以没有目标路径', () => {
  const job = bareJob();
  assert.equal(job.targetPath, null);
  assert.doesNotThrow(() => C.validateJob(job), 'captured 无路径是合法的"已采集未绑定"');
  assert.doesNotThrow(() => C.validateJob({ ...job, status: C.JOB_STATUS.PERSISTED }));
});

test('进入队列即必须有目标路径，不能写空路径', () => {
  const job = bareJob();
  // The boundary is between `persisted` and `queued`: entering the queue means the job is expected to be written eventually.
  assert.throws(
    () => C.validateJob({ ...job, status: C.JOB_STATUS.QUEUED }),
    /targetPath 必须是非空字符串/,
  );
  // An empty string differs from an omitted value; it cannot distinguish "not bound" from "incorrectly bound".
  assert.throws(
    () => C.validateJob({ ...job, status: C.JOB_STATUS.CAPTURED, targetPath: '   ' }),
    /targetPath/,
  );
});

test('每个需要落笔的状态都强制目标路径，停靠态不强制', () => {
  const job = bareJob();
  for (const status of C.TARGET_REQUIRED_STATUSES) {
    assert.throws(() => C.validateJob({ ...job, status }), /targetPath/, `${status} 必须要求目标路径`);
    assert.doesNotThrow(() => C.validateJob({ ...job, status, targetPath: '课程/x.md' }));
  }
  for (const status of [C.JOB_STATUS.CAPTURED, C.JOB_STATUS.PERSISTED, C.JOB_STATUS.FAILED, C.JOB_STATUS.CANCELLED]) {
    assert.doesNotThrow(() => C.validateJob({ ...job, status }), `${status} 不强制目标路径`);
  }
  // `blocked` is also a non-writing state and does not require the path, but it has its own requirement: the reason for blocking must be recorded.
  assert.doesNotThrow(() => C.validateJob({ ...job, status: C.JOB_STATUS.BLOCKED, blockReason: C.BLOCK_REASON.TRUNCATED }));
});


test('visualRequests 校验来源类型、单段数量与证据白名单', () => {
  const base = {
    section: { action: 'continue', sectionId: 'sec-visual' },
    markdown: '本段说明介质结构。',
    evidenceRefs: ['sub-001'],
  };
  const allowed = new Set(['sub-001', 'evidence-frame-120000']);
  assert.doesNotThrow(() => C.validateNoteDraft({
    ...base,
    visualRequests: [{
      kind: 'external',
      relatedTopic: '介质极化',
      sourceEvidenceRefs: ['sub-001'],
      alt: '介质结构图',
    }],
  }, { allowedEvidenceIds: allowed }));

  assert.throws(() => C.validateNoteDraft({
    ...base,
    visualRequests: [{ kind: 'web-search', relatedTopic: '介质极化' }],
  }, { allowedEvidenceIds: allowed }), /kind 必须是 video_crop 或 external/);

  assert.throws(() => C.validateNoteDraft({
    ...base,
    visualRequests: [{ kind: 'video_crop', sourceEvidenceRefs: ['unknown-frame'] }],
  }, { allowedEvidenceIds: allowed }), /引用了不存在的证据/);

  assert.doesNotThrow(() => C.validateNoteDraft({
    ...base,
    visualRequests: [
      { kind: 'video_crop', problemId: 'ex-1', sourceEvidenceRefs: ['evidence-frame-120000'] },
      { kind: 'video_crop', problemId: 'ex-2', sourceEvidenceRefs: ['sub-001'], sourceInterval: { startMs: 0, endMs: 1000 } },
      { kind: 'video_crop', problemId: 'ex-3', sourceInterval: { startMs: 1000, endMs: 2000 } },
    ],
  }, { allowedEvidenceIds: allowed }), '一题一图最多允许 3 条请求');

  assert.throws(() => C.validateNoteDraft({
    ...base,
    visualRequests: [{ kind: 'video_crop', sourceInterval: { startMs: 1000, endMs: 0 } }],
  }, { allowedEvidenceIds: allowed }), /endMs/);

  assert.throws(() => C.validateNoteDraft({
    ...base,
    visualRequests: [{ kind: 'video_crop', problemId: '', sourceEvidenceRefs: ['sub-001'] }],
  }, { allowedEvidenceIds: allowed }), /problemId/);

  assert.throws(() => C.validateNoteDraft({
    ...base,
    visualRequests: Array.from({ length: 4 }, (_, i) => ({ kind: 'video_crop', problemId: `ex-${i}` })),
  }, { allowedEvidenceIds: allowed }), /最多只能请求三张图/);

  assert.throws(() => C.validateNoteDraft({
    ...base,
    visualRequests: 'external',
  }, { allowedEvidenceIds: allowed }), /visualRequests 必须是数组/);
});
