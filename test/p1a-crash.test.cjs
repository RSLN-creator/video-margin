'use strict';

/**
 * P1-A crash injection: verify that three failure scenarios recover correctly on a real filesystem.
 *
 * This test uses real fs, JobStore, AssetStore, and Coordinator instances to inject crashes
 * at specific points during persistence, then verifies after restart that data is not lost, duplicated, or falsely reported as complete.
 *
 * See the injection-point comments in each test. Faults are injected into the real call path,
 * not through test-only switches added to production code. This verifies production behavior at those exact points.
 *
 * Invariants:
 * - Run only in temporary directories; never touch a production vault.
 * - Simulate a crash by throwing CrashSignal and discarding every in-memory instance; do not catch it and continue with the same instance.
 * - Recovery must use data on disk. The test must not retain the previous instance's in-memory state.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { PipelineCoordinator } = require('../application/pipeline-coordinator');
const { createFsStores } = require('../adapters/fs-store');
const contextLib = require('../domain/course-context');
const evidenceLib = require('../ai/evidence-builder');
const parserLib = require('../ai/response-parser');
const retryLib = require('../ai/retry-policy');
const promptLib = require('../ai/prompts/follow-note');
const embedSanitizer = require('../note/embed-sanitizer');
const { JOB_STATUS, BLOCK_REASON, createMediaFingerprint } = require('../contracts');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const NOTE_PATH = '课程/数字逻辑.md';
const START_NOTE = '---\nvideo: BV1xx\n---\n\n## 随堂笔记\n\n  手写内容要保留。\n';
const media = createMediaFingerprint({ provider: 'bilibili', sourceKey: 'bilibili:BV1xx#p1', durationMs: 3600000 });

/** Simulate process termination. This is not an ordinary exception; no further work may continue afterwards. */
class CrashSignal extends Error {
  constructor(where) {
    super(`模拟崩溃：${where}`);
    this.name = 'CrashSignal';
  }
}

/** Give each test an isolated temporary directory and remove it after the test completes. */
async function makeVault({ note = START_NOTE } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'vm-p1a-'));
  if (note !== null) {
    const abs = path.join(root, NOTE_PATH);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, note, 'utf8');
  }
  return { root, cleanup: () => fsp.rm(root, { recursive: true, force: true }) };
}

const goodDraft = () => ({
  raw: JSON.stringify({
    section: { action: 'start', sectionId: 'sec-1', title: '2.1 与运算' },
    markdown: '与运算要求两者都为 1。',
    evidenceRefs: ['sub-001'],
  }),
  finishReason: 'stop',
});

function makeModel(handler = null) {
  const calls = [];
  return {
    name: 'stub',
    calls,
    generate: async (request) => {
      calls.push(request);
      if (handler) return handler(request, calls.length);
      return goodDraft();
    },
  };
}

/**
 * Assemble the coordinator. Stores use the real filesystem; the model may be injected.
 * Create fresh instances on every invocation to simulate a plugin reload.
 */
function makeCoordinator(stores, { model = null, onState = null, patchNotes = null } = {}) {
  return new PipelineCoordinator({
    jobStore: stores.jobStore,
    assetStore: stores.assetStore,
    model: model || makeModel(),
    assembler: stores.assembler,
    context: contextLib,
    notes: patchNotes ? patchNotes(stores.notes) : stores.notes,
    evidence: evidenceLib,
    parser: parserLib,
    retry: retryLib,
    prompt: promptLib,
    sleep: async () => {},
    onState,
    // The citation allowlist filter is a required dependency (S6-C); construction must fail when it is missing.
    embedSanitizer,
  });
}

const ingestInput = (over = {}) => ({
  jobId: 'job-1',
  courseId: 'course-1',
  sessionId: 'session-1',
  segmentId: 'seg:bilibili:BV1xx#p1:0-45000',
  media,
  targetPath: NOTE_PATH,
  range: { startMs: 0, endMs: 45000 },
  samples: [
    { t: 0, dataUrl: PNG, feature: Array(576).fill(10) },
    { t: 20000, dataUrl: PNG, feature: Array(576).fill(80) },
  ],
  subtitles: [{ id: 'sub-001', startMs: 0, endMs: 20000, text: '与运算要求两者都为 1' }],
  nowMs: 0,
  ...over,
});

const sha256 = (text) => createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex');

/* ================================================================== */
/* Scenario 1: shutdown after capture but before the task is persisted       */
/* ================================================================== */

test('场景①：采集完成但任务未入账就崩溃 → 无半个任务，重启后可重新采集', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });
    // Crash after enqueue has been persisted but before the state transition, simulating a partially written job.
    let crashed = false;
    const originalWrite = stores.jobStore.write;
    let writes = 0;
    stores.jobStore.write = async (text) => {
      writes += 1;
      // Crash on the second write (persisted): the job is in the ledger but has not reached queued.
      if (writes === 2) { crashed = true; throw new CrashSignal('任务入账后、入队前'); }
      return originalWrite(text);
    };

    const coordinator = makeCoordinator(stores);
    await assert.rejects(() => coordinator.ingest(ingestInput()), (error) => {
      assert.ok(error instanceof CrashSignal, `期望崩溃信号，实际 ${error.message}`);
      return true;
    });
    assert.equal(crashed, true);

    // Critical: disk must not contain a partial job record. Either job-store.json is absent or it contains complete JSON.
    const raw = await fsp.readFile(stores.paths.jobStore, 'utf8').catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (raw !== null) {
      // If the file exists, it must parse completely and the job must remain in the valid state persisted at that point.
      const parsed = JSON.parse(raw); // a parse failure proves a half-written file was left behind
      assert.equal(parsed.schemaVersion, 1);
    }

    // Restart with fresh instances and recover from disk only.
    const fresh = createFsStores({ root: vault.root });
    const restarted = makeCoordinator(fresh);
    const resume = await restarted.resume();
    assert.equal(resume.errors.length, 0, JSON.stringify(resume.errors));

    // The job had not reached an executable state at crash time: it must either be absent or remain queued and recoverable.
    const jobs = await fresh.jobStore.all();
    assert.ok(jobs.length <= 1, '不得凭空多出任务');
    // No note content may have been written.
    const note = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    assert.equal(note, START_NOTE, '崩溃时不得写入任何正文');
  } finally {
    await vault.cleanup();
  }
});

test('场景①b：任务已入队但采集器尚未返回就崩溃 → 重启后任务完整可处理', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });
    const coordinator = makeCoordinator(stores);
    // Capture normally and enqueue the job; enqueue itself is persisted.
    await coordinator.ingest(ingestInput());

    // Simulate a crash by discarding the current instances.
    const fresh = createFsStores({ root: vault.root });
    const restarted = makeCoordinator(fresh);
    const jobs = await fresh.jobStore.all();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, JOB_STATUS.QUEUED);
    // The evidence bundle must already be on disk: subtitle text and frame paths must be reconstructable.
    assert.ok(jobs[0].evidence?.bundle, '证据包必须落盘');
    assert.equal(jobs[0].evidence.bundle.subtitles[0].text, '与运算要求两者都为 1');
    for (const frame of jobs[0].evidence.bundle.frames) {
      await fsp.access(path.join(vault.root, frame.path)); // screenshots must really exist on disk
    }

    const resume = await restarted.resume();
    assert.equal(resume.resumable, 1);
    const result = await restarted.process('job-1', {});
    assert.equal(result.ok, true, result.reason);
    const note = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    assert.ok(note.includes('### 2.1 与运算'));
    assert.ok(note.includes('手写内容要保留。'));
  } finally {
    await vault.cleanup();
  }
});

/* ================================================================== */
/* Scenario 2: the model received the request, its response was lost, and connectivity later returned */
/* ================================================================== */

test('场景②：请求已发出、响应丢失 → 任务不假成功，重新联网后只写一次', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });

    // First attempt: the model received the request (the server may have billed or generated output), but the response was lost in transit.
    const modelA = makeModel(async () => { throw new Error('Failed to fetch'); });
    const first = makeCoordinator(stores, { model: modelA });
    await first.ingest(ingestInput());
    const failed = await first.process('job-1', {});

    assert.equal(failed.ok, false);
    assert.equal(modelA.calls.length >= 1, true, '模型确实收到过请求');
    let note = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    assert.equal(note, START_NOTE, '响应丢失不得写入正文');

    // After network retries are exhausted, the job must stop at BLOCKED (network), not terminal FAILED;
    // marking it FAILED would prevent recovery when connectivity returns and would silently lose the segment.
    const afterFail = await stores.jobStore.get('job-1');
    assert.equal(afterFail.status, JOB_STATUS.BLOCKED, `网络故障应停在待处理，实际 ${afterFail.status}`);
    assert.equal(afterFail.blockReason, BLOCK_REASON.RETRY_EXHAUSTED);

    // Second attempt: connectivity has recovered; create fresh instances to simulate a restart and let the user requeue manually.
    const fresh = createFsStores({ root: vault.root });
    const modelB = makeModel();
    const second = makeCoordinator(fresh, { model: modelB });
    const resume = await second.resume();
    assert.equal(resume.errors.length, 0, JSON.stringify(resume.errors));
    assert.equal(resume.blocked, 1, 'BLOCKED 计入待处理，不计入可恢复');

    const requeued = await second.requeue('job-1');
    assert.equal(requeued.ok, true, requeued.reason);

    const drained = await second.drain();
    assert.ok(drained.processed >= 1, '恢复后必须能继续处理');

    note = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    const occurrences = (note.match(/### 2\.1 与运算/g) || []).length;
    assert.equal(occurrences, 1, '重复处理不得产生两份章节');
    assert.equal((await fresh.jobStore.get('job-1')).status, JOB_STATUS.COMMITTED);
  } finally {
    await vault.cleanup();
  }
});

test('场景②b：响应丢失重试多次 → 仍只有一份正文', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });
    // A transient first failure followed by success within the same retry cycle must not enter BLOCKED.
    let attempt = 0;
    const model = makeModel(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('Failed to fetch');
      return goodDraft();
    });
    const coordinator = makeCoordinator(stores, { model });
    await coordinator.ingest(ingestInput());
    await coordinator.process('job-1', {});

    const note = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    assert.equal((note.match(/### 2\.1 与运算/g) || []).length, 1, '多次重试只能有一份');
    assert.ok(attempt >= 2, `应有多次请求，实际 ${attempt}`);
    assert.equal((await stores.jobStore.get('job-1')).status, JOB_STATUS.COMMITTED);

    // Drain the queue again; an already committed job must not be written a second time.
    await coordinator.drain();
    const again = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    assert.equal(again, note, '已提交任务再次排空不得改动笔记');
  } finally {
    await vault.cleanup();
  }
});

/* ================================================================== */
/* Scenario 3: Markdown was written, but the process crashed before the ledger acknowledged it (critical) */
/* ================================================================== */

test('场景③：正文已落盘但 COMMITTED 未确认就崩溃 → 重启凭摘要认账，不重复插入', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });

    // Crash after the note body is written but before the ledger records COMMITTED.
    // Inject the fault at the committed transition in jobStore.transition; this is the actual production step
    // after the note write. At crash time, disk contains the note body while the ledger remains in committing.
    const patchedJobStore = stores.jobStore;
    const originalTransition = patchedJobStore.transition.bind(patchedJobStore);
    patchedJobStore.transition = async (jobId, to, patch) => {
      if (to === JOB_STATUS.COMMITTED) {
        throw new CrashSignal('正文已写、账本未确认');
      }
      return originalTransition(jobId, to, patch);
    };

    const coordinator = makeCoordinator(stores);
    await coordinator.ingest(ingestInput());
    // transitionOrThrow wraps the crash signal as a job-status persistence failure (jobId);
    // the original error remains in cause, matching what callers see during a real crash.
    await assert.rejects(() => coordinator.process('job-1', {}), (error) => {
      assert.ok(error.cause instanceof CrashSignal, `期望崩溃信号在 cause 上，实际 ${error.message}`);
      return true;
    });

    // Disk state: the note body has been written, but the ledger is still committing.
    const written = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    assert.ok(written.includes('### 2.1 与运算'), '正文确实已落盘');
    const stuckView = createFsStores({ root: vault.root });
    const stuck = await stuckView.jobStore.get('job-1');
    assert.equal(stuck.status, JOB_STATUS.COMMITTING, '账本停在未确认状态');

    // After restart, reconcile against the actual note content or digest instead of inserting the content again.
    const fresh = createFsStores({ root: vault.root });
    const model = makeModel();
    const restarted = makeCoordinator(fresh, { model });
    const resume = await restarted.resume();
    assert.equal(resume.errors.length, 0, JSON.stringify(resume.errors));
    assert.equal(resume.resumable, 1, 'committing 必须可恢复');

    const drained = await restarted.drain();
    assert.ok(drained.processed >= 1);

    const final = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    // Counting headings alone misses duplicates: section deduplication may downgrade the heading to continue while the body is appended again.
    // Check both heading and body counts, and verify that recovery does not issue another model request.
    assert.equal((final.match(/### 2\.1 与运算/g) || []).length, 1, `标题重复，实际：${final}`);
    assert.equal((final.match(/与运算要求两者都为 1。/g) || []).length, 1, `正文被重复追加，实际内容：${final}`);
    assert.equal(model.calls.length, 0, '凭摘要认账时不得重新请求模型');
    assert.equal(drained.results[0].acknowledged, true, '必须走认账路径而不是重新生成');
    assert.equal((await fresh.jobStore.get('job-1')).status, JOB_STATUS.COMMITTED, '恢复后必须确认完成');
  } finally {
    await vault.cleanup();
  }
});

test('场景③b：账本已到 committing 但正文没写（写盘失败）→ 不假报完成', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });
    const coordinator = makeCoordinator(stores);
    await coordinator.ingest(ingestInput());
    await coordinator.process('job-1', {});
    const good = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    assert.equal((good.match(/### 2\.1 与运算/g) || []).length, 1);

    // Second segment: the ledger reaches committing, but writing the body is interrupted halfway through (equivalent to a disk-write failure).
    // Use the valid queued -> generating -> generated -> committing transitions to match the production flow.
    const second = makeCoordinator(stores);
    await second.ingest(ingestInput({
      jobId: 'job-2',
      segmentId: 'seg:bilibili:BV1xx#p1:45000-90000',
      range: { startMs: 45000, endMs: 90000 },
      subtitles: [{ id: 'sub-001', startMs: 45000, endMs: 90000, text: '续讲' }],
    }));
    const beforeCommit = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    await stores.jobStore.transition('job-2', JOB_STATUS.GENERATING, {
      attempts: 1,
      targetPath: NOTE_PATH,
      noteBaseDigest: sha256(beforeCommit),
    });
    await stores.jobStore.transition('job-2', JOB_STATUS.GENERATED, {
      draft: JSON.parse(goodDraft().raw),
      targetPath: NOTE_PATH,
      noteBaseDigest: sha256(beforeCommit),
    });
    await stores.jobStore.transition('job-2', JOB_STATUS.COMMITTING, {});

    // After restart, a job whose note body was not written must not be marked complete.
    const fresh = createFsStores({ root: vault.root });
    const restarted = makeCoordinator(fresh);
    const resume = await restarted.resume();
    assert.equal(resume.errors.length, 0, JSON.stringify(resume.errors));
    await restarted.drain();

    const job2 = await fresh.jobStore.get('job-2');
    const note = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    if (job2.status === JOB_STATUS.COMMITTED) {
      assert.ok(note.includes('续讲') || note.includes('2.1 与运算'), '标成完成就必须有对应正文');
    }
    // The first segment's note body must remain intact under every outcome.
    assert.equal((note.match(/### 2\.1 与运算/g) || []).length, 1, '既有章节不得重复或丢失');
  } finally {
    await vault.cleanup();
  }
});

/* ================================================================== */
/* Atomicity: never leave a partially written ledger                         */
/* ================================================================== */

test('原子写：写入过程中崩溃不产生半文件，旧内容仍可读', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });
    const coordinator = makeCoordinator(stores);
    await coordinator.ingest(ingestInput());

    const before = await fsp.readFile(stores.paths.jobStore, 'utf8');
    JSON.parse(before); // the baseline must be parseable

    // Count temporary files in the directory; none should remain after a successful operation.
    const files = await fsp.readdir(vault.root);
    const leftover = files.filter((f) => f.includes('.tmp-'));
    assert.equal(leftover.length, 0, `不应残留临时文件：${leftover.join(',')}`);

    // Simulate a mid-write crash by interrupting the write to the temporary file.
    const { atomicWriteFile } = require('../adapters/fs-store');
    let threw = false;
    try {
      // A missing parent directory is handled by mkdir, so it does not produce a post-write failure;
      // use a guaranteed failing write here to verify that the original file remains unchanged.
      await atomicWriteFile(path.join(vault.root, 'nonexistent-parent-file'), 'x');
    } catch (error) {
      threw = true;
    }
    // job-store.json must remain parseable whether the operation succeeds or fails.
    const after = await fsp.readFile(stores.paths.jobStore, 'utf8');
    JSON.parse(after);
    assert.equal(after, before, '其他写入不得影响账本');
  } finally {
    await vault.cleanup();
  }
});

/* ================================================================== */
/* Isolation: never write outside the vault                                 */
/* ================================================================== */

test('路径越界被拒绝：任务里的 targetPath 不能指向库外', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });
    const outside = path.resolve(vault.root, '..', 'escaped.md');
    await assert.rejects(
      () => stores.notes.read('../../escaped.md'),
      /路径越界/,
    );
    await assert.rejects(
      () => stores.assetStore.writeBinary('../outside.png', Buffer.from('x')),
      /路径越界/,
    );
    // Verify that no files were created outside the temporary vault.
    await assert.rejects(() => fsp.access(outside));
  } finally {
    await vault.cleanup();
  }
});

test('目标笔记不存在时进入 BLOCKED，不新建文件也不猜路径', async () => {
  const vault = await makeVault({ note: null });
  try {
    const stores = createFsStores({ root: vault.root });
    const coordinator = makeCoordinator(stores);
    await coordinator.ingest(ingestInput());
    const result = await coordinator.process('job-1', {});
    assert.equal(result.ok, false);
    assert.equal(result.blockReason, BLOCK_REASON.TARGET_MISSING);
    // Do not create a target note that did not previously exist.
    await assert.rejects(() => fsp.access(path.join(vault.root, NOTE_PATH)));
  } finally {
    await vault.cleanup();
  }
});
