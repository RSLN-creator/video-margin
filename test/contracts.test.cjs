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
  }, { allowedEvidenceIds: allowed }), /引用了不存在的证据/);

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

test('媒体指纹校验 provider 与净源身份', () => {
  const fp = C.createMediaFingerprint({ provider: 'bilibili', sourceKey: 'bilibili:BV1xx#p3', videoId: 'BV1xx', pageId: 'p3', durationMs: 3600000 });
  assert.doesNotThrow(() => C.validateMediaFingerprint(fp));
  assert.throws(() => C.validateMediaFingerprint({ ...fp, provider: 'youtube' }), /media.provider/);
  assert.throws(() => C.validateMediaFingerprint({ ...fp, durationMs: 100.5 }), /整数毫秒/);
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
/* targetPath 的必填性由状态决定，不由入参决定                          */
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
  // 分界线在 persisted 与 queued 之间：排队意味着迟早要落笔
  assert.throws(
    () => C.validateJob({ ...job, status: C.JOB_STATUS.QUEUED }),
    /targetPath 必须是非空字符串/,
  );
  // 空字符串与不填不同：它无法区分"未绑定"和"绑定错"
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
  // blocked 是停靠态同样不强制，但它另有必填项：必须能解释为什么卡住
  assert.doesNotThrow(() => C.validateJob({ ...job, status: C.JOB_STATUS.BLOCKED, blockReason: C.BLOCK_REASON.TRUNCATED }));
});
