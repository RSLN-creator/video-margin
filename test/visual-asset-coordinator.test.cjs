'use strict';

/**
 * Tests for the visual-asset coordinator.
 *
 * Failures at this layer can be silent: returning an asset that points to a missing file, treating quota exhaustion as
 * "this image is not useful", or persisting another image after cancellation. The user sees a note with a broken image reference
 * while the ledger appears healthy. These tests therefore assert exactly what is returned on failure,
 * rather than merely asserting that an exception was thrown.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { VisualAssetCoordinator, FAILURE_CODE, COORDINATOR_VERSION } = require('../application/visual-asset-coordinator');
const { AssetStore, sniffImageMime } = require('../infrastructure/asset-store');
const { PLANNER_VERSION, planCandidates, fullFrameCandidate, contentFrameCandidate } = require('../ai/visual-region-planner');
const completeness = require('../ai/visual-completeness');
const { VISUAL_SOURCE, VISUAL_KIND, validateVisualRegion, createCropCandidate, createVisualRegion, cropCandidateId } = require('../contracts');

/* ------------------------------------------------------------------ */
/* Mocks and stubs                                                        */
/* ------------------------------------------------------------------ */

/** Valid 1x1 transparent PNG bytes recognized by sniffImageMime. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
/** Valid JPEG signature bytes (FF D8 FF E0 ...). */
const JPEG_HEAD = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
  Buffer.alloc(32, 0),
]);
const GIF_HEAD = Buffer.from('GIF89a' + '\u0000'.repeat(20), 'latin1');
const NOT_AN_IMAGE = Buffer.from('<html>404 not found</html>');

function memoryStore({ quota = 512 * 1024 * 1024, used = 0, writeError = null } = {}) {
  const files = new Map();
  const dirs = new Set();
  let usedExtra = used;
  const store = new AssetStore({
    exists: async (p) => dirs.has(p) || files.has(p),
    mkdir: async (p) => { dirs.add(p); },
    writeBinary: async (p, buffer) => {
      if (writeError) throw writeError;
      files.set(p, buffer);
      usedExtra += buffer.length;
    },
    readBinary: async (p) => files.get(p) ?? null,
    usedBytes: async () => usedExtra,
    baseDir: 'Video Notes/_assets',
    quotaBytes: quota,
  });
  return { store, files, dirs };
}

/** Test cropper that encodes the candidate rectangle into returned bytes so tests can verify which region was cropped. */
function fakeCropper({ mime = 'image/png', bytes = PNG_1X1, fail = null, onCall = null } = {}) {
  return {
    calls: [],
    async crop({ buffer, rect, mime: inputMime }) {
      if (onCall) onCall({ buffer, rect, inputMime });
      if (fail) throw fail;
      this.calls.push({ rect });
      return { buffer: Buffer.concat([bytes, Buffer.from(JSON.stringify(rect))]), mime };
    },
  };
}

function makeCandidate(region = { x: 0.1, y: 0.2, w: 0.4, h: 0.2 }, atMs = 1000) {
  const visualRegion = createVisualRegion({
    frameEvidenceId: 'evidence-frame-1000',
    atMs,
    ...region,
    frameWidth: 1920,
    frameHeight: 1080,
  });
  return createCropCandidate({
    id: cropCandidateId('evidence-frame-1000', visualRegion),
    kind: VISUAL_KIND.QUESTION,
    region: visualRegion,
    score: 0.9,
    reasons: ['测试候选'],
  });
}

function makeCoordinator({
  storeOpts = {}, cropperOpts = {}, onState = null, onError = null,
  semanticSelector = null,
  planner = { planCandidates, fullFrameCandidate, PLANNER_VERSION },
  completeness: completenessOverride = completeness,
} = {}) {
  const { store, files, dirs } = memoryStore(storeOpts);
  const cropper = fakeCropper(cropperOpts);
  const stateCalls = [];
  const errors = [];
  const coordinator = new VisualAssetCoordinator({
    assetStore: store,
    planner,
    completeness: completenessOverride,
    cropper,
    semanticSelector,
    onState: (state) => { stateCalls.push(state); if (onState) onState(state); },
    onError: (error) => { errors.push(error); if (onError) onError(error); },
  });
  return { coordinator, cropper, store, files, dirs, stateCalls, errors };
}

/* ------------------------------------------------------------------ */
/* Successful persistence                                                  */
/* ------------------------------------------------------------------ */

test('成功落盘：返回可引用的 video_crop 资产，字段齐全', async () => {
  const { coordinator, files } = makeCoordinator();
  const candidate = makeCandidate();
  const result = await coordinator.materialize({
    courseKey: 'BV1xx',
    frameBuffer: PNG_1X1,
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    candidates: [candidate],
  });

  assert.equal(result.ok, true);
  assert.equal(result.assets.length, 1);
  const asset = result.assets[0];
  assert.equal(asset.source, VISUAL_SOURCE.VIDEO_CROP);
  assert.equal(asset.source, 'video_crop');
  assert.equal(asset.visualId, candidate.id);
  assert.equal(asset.evidenceId, 'evidence-frame-1000');
  assert.equal(asset.atMs, 1000);
  assert.match(asset.path, /^Video Notes\/_assets\/BV1xx\/sha256-[0-9a-f]{16}\.png$/);
  assert.equal(asset.sha256.length, 64);
  assert.ok(asset.bytes > 0);
  assert.ok(files.has(asset.path), '文件必须真的在盘上');
});

test('成功落盘：资产带 region 与 provenance，可追溯到原始帧与算法版本', async () => {
  const { coordinator } = makeCoordinator();
  const candidate = makeCandidate();
  const result = await coordinator.materialize({
    courseKey: 'c',
    frameBuffer: PNG_1X1,
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    candidates: [candidate],
  });
  const asset = result.assets[0];
  validateVisualRegion(asset.region);
  assert.equal(asset.region.frameEvidenceId, 'evidence-frame-1000');
  assert.equal(asset.region.atMs, 1000);
  assert.equal(asset.provenance.algorithm, PLANNER_VERSION);
  assert.equal(asset.provenance.coordinator, COORDINATOR_VERSION);
  assert.equal(asset.provenance.candidateId, candidate.id);
  assert.equal(asset.provenance.fallback, undefined, '精准裁图不能被误标成整帧回退');
  assert.deepEqual(asset.provenance.crop, { x: 192, y: 216, width: 768, height: 216 });
});

test('整帧回退状态写入资产 provenance，保留规划原因', async () => {
  const { coordinator } = makeCoordinator();
  const result = await coordinator.materialize({
    courseKey: 'c',
    frameBuffer: PNG_1X1,
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    candidates: [makeCandidate()],
    fallback: 'full-frame',
    fallbackReasons: ['完整性判定未通过', '缺少关键板书边界'],
  });
  const asset = result.assets[0];
  assert.equal(asset.provenance.fallback, 'full-frame');
  assert.deepEqual(asset.provenance.fallbackReasons, ['完整性判定未通过', '缺少关键板书边界']);
});

test('未知回退类型不写入整帧标记', async () => {
  const { coordinator } = makeCoordinator();
  const result = await coordinator.materialize({
    courseKey: 'c',
    frameBuffer: PNG_1X1,
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    candidates: [makeCandidate()],
    fallback: 'unknown',
  });
  assert.equal(result.assets[0].provenance.fallback, undefined);
});

test('成功落盘：裁剪矩形由 regionToPixels 统一换算（不在协调层另算一遍）', async () => {
  const { coordinator, cropper } = makeCoordinator();
  await coordinator.materialize({
    courseKey: 'c',
    frameBuffer: PNG_1X1,
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    candidates: [makeCandidate({ x: 0.5, y: 0.5, w: 0.25, h: 0.25 })],
  });
  const { regionToPixels } = require('../contracts');
  const expected = regionToPixels(makeCandidate({ x: 0.5, y: 0.5, w: 0.25, h: 0.25 }).region, 1920, 1080);
  assert.deepEqual(cropper.calls[0].rect, expected);
});

test('成功落盘：帧字节从 AssetStore 按路径读回（调用方不必自己读文件）', async () => {
  const { coordinator, store, files } = makeCoordinator();
  const framePath = 'Video Notes/_assets/c/frame.png';
  await store.saveFrame({ courseKey: 'c', atMs: 1000, dataUrl: `data:image/png;base64,${PNG_1X1.toString('base64')}` });
  files.set(framePath, PNG_1X1);

  const result = await coordinator.materialize({
    courseKey: 'c',
    framePath,
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    candidates: [makeCandidate()],
  });
  assert.equal(result.ok, true);
});

test('成功落盘：多种候选各自落盘，资产数量与候选数一致', async () => {
  const { coordinator } = makeCoordinator();
  const candidates = [
    makeCandidate({ x: 0.05, y: 0.1, w: 0.3, h: 0.15 }),
    makeCandidate({ x: 0.4, y: 0.1, w: 0.3, h: 0.15 }),
    makeCandidate({ x: 0.05, y: 0.5, w: 0.3, h: 0.15 }),
  ];
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates,
  });
  assert.equal(result.ok, true);
  assert.equal(result.assets.length, 3);
  assert.deepEqual(result.assets.map((a) => a.visualId), candidates.map((c) => c.id));
});

/* ------------------------------------------------------------------ */
/* Cropper failures                                                        */
/* ------------------------------------------------------------------ */

test('裁剪器抛错：如实返回 CROP_FAILED，不产生资产也不留文件', async () => {
  const { coordinator, files } = makeCoordinator({ cropperOpts: { fail: new Error('canvas 上下文丢失') } });
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.CROP_FAILED);
  assert.match(result.reason, /canvas 上下文丢失/);
  assert.deepEqual(result.assets, []);
  assert.equal(files.size, 0, '裁剪失败不能留下半成品文件');
});

test('裁剪器返回非 Buffer：返回 CROP_INVALID，不进 AssetStore', async () => {
  const { coordinator, files } = makeCoordinator();
  coordinator.cropper = { crop: async () => ({ buffer: 'not-a-buffer', mime: 'image/png' }) };
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.CROP_INVALID);
  assert.equal(files.size, 0);
});

test('裁剪器返回空字节：返回 CROP_INVALID，不落盘空文件', async () => {
  const { coordinator, files } = makeCoordinator();
  coordinator.cropper = { crop: async () => ({ buffer: Buffer.alloc(0), mime: 'image/png' }) };
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.CROP_INVALID);
  assert.match(result.reason, /字节为空/);
  assert.equal(files.size, 0);
});

/* ------------------------------------------------------------------ */
/* Invalid image formats                                                   */
/* ------------------------------------------------------------------ */

test('非法图片格式：裁剪器返回 HTML 时按魔数拒绝，不落盘', async () => {
  const { coordinator, files } = makeCoordinator({ cropperOpts: { bytes: NOT_AN_IMAGE } });
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.INVALID_IMAGE);
  assert.match(result.reason, /魔数|位图/);
  assert.equal(files.size, 0);
});

test('格式嗅探优先于裁剪器自报的 mime（PNG 字节不能存成 .jpg）', async () => {
  const { coordinator } = makeCoordinator({ cropperOpts: { mime: 'image/jpeg', bytes: PNG_1X1 } });
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, true);
  // The cropper declares JPEG but returns PNG bytes; the persisted extension must follow the detected PNG format.
  assert.match(result.assets[0].path, /\.png$/);
  assert.equal(result.assets[0].provenance.frameMime, 'image/png');
});

test('GIF 能被嗅探但不支持落盘：报 UNSUPPORTED_FORMAT 而不是"文件损坏"', async () => {
  const { coordinator, files } = makeCoordinator({ cropperOpts: { mime: 'image/gif', bytes: GIF_HEAD } });
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.UNSUPPORTED_FORMAT);
  assert.match(result.reason, /image\/gif/);
  assert.equal(files.size, 0);
});

test('JPEG 裁剪结果正常落盘为 .jpg', async () => {
  const { coordinator } = makeCoordinator({ cropperOpts: { bytes: JPEG_HEAD } });
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: JPEG_HEAD, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, true);
  assert.match(result.assets[0].path, /\.jpg$/);
  assert.equal(sniffImageMime(JPEG_HEAD), 'image/jpeg');
});

/* ------------------------------------------------------------------ */
/* Quota                                                                   */
/* ------------------------------------------------------------------ */

test('配额超限：返回 QUOTA_EXCEEDED，不谎报成功', async () => {
  const { coordinator } = makeCoordinator({ storeOpts: { quota: 10 } });
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.QUOTA_EXCEEDED);
  assert.match(result.reason, /上限/);
  assert.deepEqual(result.assets, []);
});

test('配额超限：部分候选成功后超限，如实分开报告可用资产与失败', async () => {
  // The quota is sufficient for only the first image: the first save succeeds and subsequent candidates exceed the quota.
  const { coordinator } = makeCoordinator({ storeOpts: { quota: PNG_1X1.length * 2 + 20 } });
  const candidates = [
    makeCandidate({ x: 0.05, y: 0.1, w: 0.3, h: 0.15 }),
    makeCandidate({ x: 0.4, y: 0.1, w: 0.3, h: 0.15 }),
    makeCandidate({ x: 0.05, y: 0.5, w: 0.3, h: 0.15 }),
  ];
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates,
  });
  assert.equal(result.ok, false);
  assert.ok(result.assets.length >= 1, '已成功的资产必须如实返回');
  assert.ok(result.failures.length >= 1);
  assert.ok(result.failures.some((f) => f.code === FAILURE_CODE.QUOTA_EXCEEDED));
});

test('落盘抛非配额错误：返回 SAVE_FAILED 并保留原因', async () => {
  const { coordinator } = makeCoordinator({ storeOpts: { writeError: new Error('EACCES 无写权限') } });
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.SAVE_FAILED);
  assert.match(result.reason, /EACCES/);
});

/* ------------------------------------------------------------------ */
/* Frame extraction failures                                               */
/* ------------------------------------------------------------------ */

test('读不到原始帧：返回 FRAME_UNREADABLE，不去裁剪', async () => {
  const { coordinator, cropper } = makeCoordinator();
  const result = await coordinator.materialize({
    courseKey: 'c', framePath: 'missing.png', frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.FRAME_UNREADABLE);
  assert.equal(cropper.calls.length, 0);
});

test('既没帧字节也没帧路径：返回 FRAME_UNREADABLE', async () => {
  const { coordinator } = makeCoordinator();
  const result = await coordinator.materialize({
    courseKey: 'c', frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.FRAME_UNREADABLE);
});

test('缺必填参数：返回 INVALID_INPUT 而不是继续执行', async () => {
  const { coordinator } = makeCoordinator();
  for (const patch of [
    { courseKey: '', frameEvidenceId: 'e', atMs: 1000 },
    { courseKey: 'c', frameEvidenceId: '', atMs: 1000 },
    { courseKey: 'c', frameEvidenceId: 'e', atMs: -1 },
    { courseKey: 'c', frameEvidenceId: 'e', atMs: 1000.5 },
  ]) {
    const result = await coordinator.materialize({ ...patch, frameBuffer: PNG_1X1, candidates: [makeCandidate()] });
    assert.equal(result.ok, false);
    assert.equal(result.code, FAILURE_CODE.INVALID_INPUT);
  }
});

test('空候选列表：ok 且 skipped，不算失败', async () => {
  const { coordinator } = makeCoordinator();
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.assets, []);
  assert.equal(result.skipped, true);
});

/* ------------------------------------------------------------------ */
/* Cancellation                                                            */
/* ------------------------------------------------------------------ */

test('取消：signal 已中止时立即返回 CANCELLED，不裁剪不落盘', async () => {
  const { coordinator, cropper, files } = makeCoordinator();
  const controller = new AbortController();
  controller.abort();
  const result = await coordinator.materialize({
    courseKey: 'c',
    frameBuffer: PNG_1X1,
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    candidates: [makeCandidate()],
    signal: controller.signal,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.CANCELLED);
  assert.equal(cropper.calls.length, 0);
  assert.equal(files.size, 0);
});

test('取消：中途取消时返回已落盘资产，不删也不谎报全部成功', async () => {
  const controller = new AbortController();
  const { coordinator } = makeCoordinator();
  let count = 0;
  coordinator.cropper = {
    async crop() {
      count += 1;
      // Cancel before the second crop begins: the first asset is already persisted, but the second candidate must not proceed.
      if (count === 2) controller.abort();
      return { buffer: Buffer.concat([PNG_1X1, Buffer.from(String(count))]), mime: 'image/png' };
    },
  };
  const candidates = [
    makeCandidate({ x: 0.05, y: 0.1, w: 0.3, h: 0.15 }),
    makeCandidate({ x: 0.4, y: 0.1, w: 0.3, h: 0.15 }),
    makeCandidate({ x: 0.05, y: 0.5, w: 0.3, h: 0.15 }),
  ];
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates, signal: controller.signal,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.CANCELLED);
  assert.equal(result.assets.length, 1, '已真正落盘的那张必须如实上报');
  assert.equal(count, 2, '取消后不该继续裁剪第三张');
});

test('取消：裁剪器抛 AbortError 时报告 CANCELLED 而非裁剪失败', async () => {
  const { coordinator } = makeCoordinator();
  const abortError = new Error('aborted');
  abortError.name = 'AbortError';
  coordinator.cropper = { crop: async () => { throw abortError; } };
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, FAILURE_CODE.CANCELLED);
});

/* ------------------------------------------------------------------ */
/* Idempotency                                                             */
/* ------------------------------------------------------------------ */

test('幂等：同一候选重复调用只产生一份文件与一条资产', async () => {
  const { coordinator, files } = makeCoordinator();
  const candidate = makeCandidate();
  const first = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [candidate],
  });
  const second = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [candidate],
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.assets[0].visualId, first.assets[0].visualId);
  assert.equal(second.assets[0].path, first.assets[0].path);
  assert.equal(files.size, 1, '重复调用不该产生第二个文件');
});

test('幂等：同一批里重复出现的候选只处理一次', async () => {
  const { coordinator } = makeCoordinator();
  const candidate = makeCandidate();
  const result = await coordinator.materialize({
    courseKey: 'c',
    frameBuffer: PNG_1X1,
    frameEvidenceId: 'evidence-frame-1000',
    atMs: 1000,
    candidates: [candidate, candidate, candidate],
  });
  assert.equal(result.ok, true);
  assert.equal(result.assets.length, 1, '结果数组不得重复 append');
});

test('幂等：内容相同但 visualId 不同时各自保留身份、复用同一文件', async () => {
  const { coordinator, files } = makeCoordinator();
  // The cropper returns identical bytes for two different regions, as can happen when both regions contain blank space.
  coordinator.cropper = { crop: async () => ({ buffer: PNG_1X1, mime: 'image/png' }) };
  const a = makeCandidate({ x: 0.05, y: 0.1, w: 0.3, h: 0.15 });
  const b = makeCandidate({ x: 0.4, y: 0.1, w: 0.3, h: 0.15 });
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [a, b],
  });
  assert.equal(result.ok, true);
  assert.equal(result.assets.length, 2, '两个候选是两条不同资产');
  assert.notEqual(result.assets[0].visualId, result.assets[1].visualId);
  assert.equal(result.assets[0].path, result.assets[1].path, '内容相同按哈希复用同一文件');
  assert.equal(files.size, 1);
});

test('幂等：不同课程各自独立，不复用别的课程的路径', async () => {
  const { coordinator } = makeCoordinator();
  const candidate = makeCandidate();
  const a = await coordinator.materialize({
    courseKey: 'course-a', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [candidate],
  });
  const b = await coordinator.materialize({
    courseKey: 'course-b', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [candidate],
  });
  assert.ok(a.assets[0].path.includes('/course-a/'));
  assert.ok(b.assets[0].path.includes('/course-b/'));
});

/* ------------------------------------------------------------------ */
/* Status callbacks and failure records                                    */
/* ------------------------------------------------------------------ */

test('状态回调：报告裁剪与完成阶段', async () => {
  const { coordinator, stateCalls } = makeCoordinator();
  await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.ok(stateCalls.some((s) => s.phase === 'crop'));
  assert.ok(stateCalls.some((s) => s.phase === 'done' && s.assets === 1 && s.failures === 0));
});

test('状态回调抛错不中断落盘，但必须留痕（不能空 catch）', async () => {
  const { coordinator, files, errors } = makeCoordinator({
    onState: () => { throw new Error('订阅者坏了'); },
  });
  const result = await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(result.ok, true, '订阅者出错不能丢失已落盘的资产');
  assert.equal(files.size, 1);
  assert.ok(errors.some((e) => /订阅者坏了/.test(e.message)));
});

test('失败留痕：非致命失败进入 failures 列表并回调 onError', async () => {
  const { coordinator, errors } = makeCoordinator({ cropperOpts: { bytes: NOT_AN_IMAGE } });
  await coordinator.materialize({
    courseKey: 'c', frameBuffer: PNG_1X1, frameEvidenceId: 'evidence-frame-1000', atMs: 1000, candidates: [makeCandidate()],
  });
  assert.equal(coordinator.failures.length, 1);
  assert.equal(coordinator.failures[0].code, FAILURE_CODE.INVALID_IMAGE);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, FAILURE_CODE.INVALID_IMAGE);
});

/* ------------------------------------------------------------------ */
/* Plan candidates from the task and evidence package                      */
/* ------------------------------------------------------------------ */

test('plan：按帧分组产出候选，并把不可用候选记进 rejected', async () => {
  const { coordinator } = makeCoordinator();
  const bundle = {
    frames: [{ evidenceId: 'evidence-frame-1000', atMs: 1000, path: 'a.png', sha256: 'x' }],
  };
  const layouts = {
    'evidence-frame-1000': {
      // Pixel coordinates must be accompanied by frame dimensions; the planner must not guess the frame size.
      frameWidth: 1280,
      frameHeight: 720,
      coordSpace: 'pixel',
      contentBox: { x: 0, y: 40, w: 1280, h: 600 },
      textBlocks: [
        { bbox: { x: 100, y: 100, w: 500, h: 30 }, text: '1、求电流' },
        { bbox: { x: 100, y: 140, w: 500, h: 30 }, text: '已知 R1=10' },
      ],
      figureBlocks: [{ bbox: { x: 700, y: 100, w: 400, h: 300 }, kind: VISUAL_KIND.CIRCUIT, textDensity: 0.01 }],
      exclusions: [{ bbox: { x: 0, y: 640, w: 1280, h: 80 }, kind: 'player-ui' }],
    },
  };
  const result = await coordinator.plan({}, bundle, { layouts });
  assert.equal(result.ok, true);
  assert.equal(result.frames.length, 1);
  const frame = result.frames[0];
  assert.equal(frame.frameEvidenceId, 'evidence-frame-1000');
  assert.equal(frame.atMs, 1000);
  assert.ok(frame.candidates.length > 0);
  assert.ok(Array.isArray(frame.rejected));
  assert.equal(frame.fallback, null);
});

test('plan：完整性判定全拒时回退整帧，并通过 planner 构造（不自己造区域）', async () => {
  const { coordinator } = makeCoordinator();
  const bundle = { frames: [{ evidenceId: 'e1', atMs: 5000, path: 'a.png', sha256: 'x' }] };
  const layouts = {
    e1: {
      frameWidth: 320,
      frameHeight: 180,
      textBlocks: [{ bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 }, text: '1、题' }],
    },
  };
  // A low-resolution 320x180 frame with no supporting evidence must cause all candidates to be rejected.
  const result = await coordinator.plan({}, bundle, { layouts });
  const frame = result.frames[0];
  assert.equal(frame.fallback, 'full-frame');
  assert.equal(frame.candidates.length, 1);
  const full = frame.candidates[0];
  assert.deepEqual(
    { x: full.region.x, y: full.region.y, w: full.region.w, h: full.region.h },
    { x: 0, y: 0, w: 1, h: 1 },
  );
  assert.equal(full.score, 0);
  assert.ok(frame.reasons.length > 0, '回退必须写明原因');
});

test('plan：PPT 例题即使有局部候选通过，也强制使用整页内容带保留完整题目', async () => {
  const planner = { planCandidates: () => [makeCandidate()], fullFrameCandidate, contentFrameCandidate, PLANNER_VERSION };
  const acceptAll = {
    decide(candidates) {
      return {
        accepted: candidates.map((candidate) => ({ candidate, score: candidate.score, violations: [], reasons: [], skipped: [] })),
        rejected: [], needsReview: [], fallback: null, reasons: ['局部候选已接受'],
      };
    },
  };
  const { coordinator } = makeCoordinator({ planner, completeness: acceptAll });
  const bundle = { frames: [{ evidenceId: 'e1', atMs: 5000, path: 'a.png', sha256: 'x' }] };
  const layouts = {
    e1: {
      frameWidth: 1280, frameHeight: 720,
      contentBox: { x: 0.03, y: 0.12, w: 0.94, h: 0.72 },
      textBlocks: [{ bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 }, text: '例题' }],
    },
  };
  const normal = await coordinator.plan({}, bundle, { layouts });
  assert.equal(normal.frames[0].fallback, null);
  const ppt = await coordinator.plan({}, bundle, { layouts, preferCompleteFrame: true });
  const frame = ppt.frames[0];
  assert.equal(frame.fallback, 'content-band');
  assert.match(frame.reasons.join('；'), /PPT 例题/);
  assert.ok(frame.candidates[0].region.w >= 0.9, '必须覆盖整页宽度而不是只截一条公式');
});

test('plan：语义候选通过完整性闸门后被采纳，并记录调用与 token 用量', async () => {
  const calls = [];
  const planner = {
    planCandidates: () => [makeCandidate()],
    fullFrameCandidate,
    PLANNER_VERSION: 'geometry-test/1',
  };
  const acceptAll = {
    decide(candidates) {
      return {
        accepted: candidates.map((candidate) => ({ candidate, score: candidate.score, violations: [], reasons: [], skipped: [] })),
        rejected: [],
        needsReview: [],
        fallback: null,
        reasons: [],
      };
    },
  };
  const { coordinator } = makeCoordinator({
    planner,
    completeness: acceptAll,
    semanticSelector: async (input) => {
      calls.push(input);
      return {
        status: 'selected',
        calls: 2,
        regions: [{
          bbox: [0.2, 0.2, 0.25, 0.15],
          confidence: 0.96,
          role: 'equation',
          requiredContent: ['公式左侧与右侧'],
          reason: '完整公式区域',
        }],
        usage: { promptTokens: 700, completionTokens: 80, totalTokens: 780 },
      };
    },
  });
  const id = 'evidence-frame-1000';
  const result = await coordinator.plan({}, {
    frames: [{ evidenceId: id, atMs: 1000, path: 'frame.png', bytes: PNG_1X1 }],
  }, {
    semanticEnabled: true,
    semanticTarget: '电流源等效电路中的公式',
    semanticSubtitles: [{ startMs: 900, endMs: 1100, text: '由基尔霍夫定律可得公式' }],
    layouts: { [id]: { frameWidth: 1920, frameHeight: 1080 } },
    evidence: { [id]: { frameWidth: 1920, frameHeight: 1080 } },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].frameMime, 'image/png');
  assert.equal(calls[0].target, '电流源等效电路中的公式');
  assert.equal(calls[0].subtitles.length, 1);
  assert.equal(result.frames[0].selectionMethod, 'semantic');
  assert.equal(result.frames[0].candidates[0].kind, VISUAL_KIND.EQUATION);
  assert.match(result.frames[0].candidates[0].reasons[0], /^semantic-selector:/);
  assert.equal(result.frames[0].semanticTrace.status, 'selected');
  assert.equal(result.semanticSummary.totalCalls, 2);
  assert.deepEqual(result.semanticSummary.usage, {
    promptTokens: 700, completionTokens: 80, totalTokens: 780,
  });
});

test('plan：语义区域未通过完整性检查时完整保留几何基线', async () => {
  const geometry = makeCandidate();
  const planner = {
    planCandidates: () => [geometry],
    fullFrameCandidate,
    PLANNER_VERSION: 'geometry-test/1',
  };
  const checked = {
    decide(candidates) {
      if (candidates[0]?.reasons?.some((reason) => String(reason).startsWith('semantic-selector:'))) {
        return {
          accepted: [],
          rejected: [{ candidate: candidates[0], score: 0, violations: [{ id: 'truncated-text' }], reasons: [] }],
          needsReview: [],
          fallback: 'full-frame',
          reasons: ['语义候选没有通过完整性检查'],
        };
      }
      return {
        accepted: candidates.map((candidate) => ({ candidate, score: candidate.score, violations: [], reasons: [], skipped: [] })),
        rejected: [],
        needsReview: [],
        fallback: null,
        reasons: [],
      };
    },
  };
  const { coordinator } = makeCoordinator({
    planner,
    completeness: checked,
    semanticSelector: async () => ({
      status: 'selected',
      calls: 2,
      regions: [{
        bbox: [0.2, 0.2, 0.25, 0.15], confidence: 0.96,
        role: 'question', requiredContent: ['题干'], reason: '模型结果',
      }],
    }),
  });
  const id = 'evidence-frame-1000';
  const result = await coordinator.plan({}, {
    frames: [{ evidenceId: id, atMs: 1000, bytes: PNG_1X1 }],
  }, {
    semanticEnabled: true,
    semanticTarget: '题目',
    layouts: { [id]: { frameWidth: 1920, frameHeight: 1080 } },
    evidence: { [id]: { frameWidth: 1920, frameHeight: 1080 } },
  });

  assert.equal(result.frames[0].selectionMethod, 'geometry');
  assert.equal(result.frames[0].candidates[0].id, geometry.id);
  assert.equal(result.frames[0].semanticTrace.status, 'rejected-by-completeness');
});

test('plan：未启用语义模式时不触发模型，即使已注入 selector', async () => {
  let calls = 0;
  const { coordinator } = makeCoordinator({
    semanticSelector: async () => { calls += 1; return { status: 'selected', calls: 2, regions: [] }; },
  });
  const id = 'evidence-frame-1000';
  const result = await coordinator.plan({}, {
    frames: [{ evidenceId: id, atMs: 1000, path: 'frame.png', bytes: PNG_1X1 }],
  }, {
    semanticTarget: '公式',
    layouts: { [id]: { frameWidth: 1920, frameHeight: 1080, textBlocks: [{ bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.1 }, text: '公式' }] } },
  });
  assert.equal(calls, 0);
  assert.equal(result.frames[0].selectionMethod, 'geometry');
  assert.equal(result.frames[0].semanticTrace.status, 'disabled');
});

test('plan：语义模型调用预算是整项任务共享上限', async () => {
  let calls = 0;
  const planner = {
    planCandidates: ({ frameEvidenceId, atMs }) => [makeCandidate({ x: 0.1, y: 0.2, w: 0.4, h: 0.2 }, atMs)],
    fullFrameCandidate,
    PLANNER_VERSION: 'geometry-test/1',
  };
  const acceptAll = {
    decide(candidates) {
      return {
        accepted: candidates.map((candidate) => ({ candidate, score: candidate.score, violations: [], reasons: [], skipped: [] })),
        rejected: [], needsReview: [], fallback: null, reasons: [],
      };
    },
  };
  const { coordinator } = makeCoordinator({
    planner,
    completeness: acceptAll,
    semanticSelector: async () => {
      calls += 1;
      return { status: 'fallback', calls: 3, reason: 'test fallback' };
    },
  });
  const frames = [1000, 2000, 3000].map((atMs) => ({
    evidenceId: `evidence-frame-${atMs}`, atMs, bytes: PNG_1X1,
  }));
  const layouts = Object.fromEntries(frames.map((frame) => [frame.evidenceId, { frameWidth: 1920, frameHeight: 1080 }]));
  const result = await coordinator.plan({}, { frames }, {
    semanticEnabled: true,
    semanticTarget: '课程公式',
    maxSemanticCalls: 3,
    layouts,
  });
  assert.equal(calls, 1, '预算不足以完成第二帧所需的至少两次选择/验证调用');
  assert.equal(result.semanticSummary.totalCalls, 3);
  assert.equal(result.frames[1].semanticTrace.status, 'budget-exhausted');
});

test('plan：缺版面线索的帧被记进 skipped，不伪造"这一帧没有内容"', async () => {
  const { coordinator } = makeCoordinator();
  const bundle = {
    frames: [
      { evidenceId: 'e1', atMs: 1000, path: 'a.png', sha256: 'x' },
      { evidenceId: 'e2', atMs: 2000, path: 'b.png', sha256: 'y' },
    ],
  };
  const result = await coordinator.plan({}, bundle, {
    layouts: { e1: { textBlocks: [{ bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.1 }, text: '题' }] } },
  });
  assert.equal(result.frames.length, 1);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].frameEvidenceId, 'e2');
  assert.match(result.skipped[0].reason, /版面线索/);
});

test('plan：证据包没有截图时返回空规划而不报错', async () => {
  const { coordinator } = makeCoordinator();
  const result = await coordinator.plan({}, { frames: [] }, {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.frames, []);
  assert.match(result.reasons.join(''), /没有截图/);
});

test('plan：某帧版面线索非法时只跳过该帧，其余帧照常规划', async () => {
  const { coordinator } = makeCoordinator();
  const bundle = {
    frames: [
      { evidenceId: 'bad', atMs: 1000, path: 'a.png', sha256: 'x' },
      { evidenceId: 'good', atMs: 2000, path: 'b.png', sha256: 'y' },
    ],
  };
  const result = await coordinator.plan({}, bundle, {
    layouts: {
      bad: { textBlocks: [{ bbox: { x: 1.5, y: 0.1, w: 0.4, h: 0.1 }, text: '越界框' }] },
      good: { textBlocks: [{ bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.1 }, text: '正常题' }] },
    },
  });
  assert.equal(result.frames.length, 1);
  assert.equal(result.frames[0].frameEvidenceId, 'good');
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].frameEvidenceId, 'bad');
  assert.match(result.skipped[0].reason, /越界/);
});

test('plan：低置信候选被标记待复核而不是静默当成高置信', async () => {
  const { coordinator } = makeCoordinator();
  const bundle = { frames: [{ evidenceId: 'e1', atMs: 1000, path: 'a.png', sha256: 'x' }] };
  const result = await coordinator.plan({}, bundle, {
    layouts: { e1: { textBlocks: [{ bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.1 }, text: '一道题' }] } },
    evidence: { e1: { frameWidth: 1280, frameHeight: 720 } }, // size only; the rest of the evidence is missing
  });
  const frame = result.frames[0];
  assert.ok(frame.needsReview.length >= 1, '缺证据时应收但不高置信');
});

/* ------------------------------------------------------------------ */
/* Construction validation                                                 */
/* ------------------------------------------------------------------ */

test('构造：缺依赖立即报错，不留下半装配实例', () => {
  for (const key of ['assetStore', 'planner', 'completeness', 'cropper']) {
    const deps = {
      assetStore: {}, planner: {}, completeness: {}, cropper: {},
    };
    delete deps[key];
    assert.throws(() => new VisualAssetCoordinator(deps), new RegExp(`缺少依赖：${key}`));
  }
});
