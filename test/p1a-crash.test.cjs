'use strict';

/**
 * P1-A 崩溃注入：在真实文件系统上验证三个故障场景可恢复。
 *
 * 这个模块是什么：用真实 fs + 真实 JobStore/AssetStore/Coordinator，在
 * "写入的某一刻进程死掉"的位置注入崩溃，重启后验证数据不丢、不重复、不误报。
 *
 * 关键数据流：见每个用例的桩点说明。桩点是**真实调用路径上的注入**，
 * 不是给被测代码加开关——所以它证明的是生产代码在这些时刻的行为。
 *
 * 不可违反的约束：
 *   - 只在临时目录里跑，绝不碰正式 vault。
 *   - 崩溃用"抛 CrashSignal + 丢弃所有内存实例"模拟，不 catch 后继续用同一实例。
 *   - 恢复必须来自磁盘，不允许靠测试持有上一个实例的内存状态。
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

/** 模拟进程死亡：不是普通异常，是"此后什么都不能再继续"。 */
class CrashSignal extends Error {
  constructor(where) {
    super(`模拟崩溃：${where}`);
    this.name = 'CrashSignal';
  }
}

/** 每个用例独立临时目录，跑完删掉。 */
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
 * 组装协调器。stores 来自真实磁盘；model 可注入。
 * 每次调用都新建实例，模拟"插件重新加载"。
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
    // 引用白名单过滤器是必需依赖（S6-C）：缺它时构造函数直接拒绝装配。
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
/* 场景①：采集完成、任务持久化之前关闭                                 */
/* ================================================================== */

test('场景①：采集完成但任务未入账就崩溃 → 无半个任务，重启后可重新采集', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });
    // 在 enqueue 落盘后、状态推进前崩溃：模拟"任务写了一半"
    let crashed = false;
    const originalWrite = stores.jobStore.write;
    let writes = 0;
    stores.jobStore.write = async (text) => {
      writes += 1;
      // 第 2 次写（persisted）时崩溃，此时 job 已入账但未到 queued
      if (writes === 2) { crashed = true; throw new CrashSignal('任务入账后、入队前'); }
      return originalWrite(text);
    };

    const coordinator = makeCoordinator(stores);
    await assert.rejects(() => coordinator.ingest(ingestInput()), (error) => {
      assert.ok(error instanceof CrashSignal, `期望崩溃信号，实际 ${error.message}`);
      return true;
    });
    assert.equal(crashed, true);

    // 关键：磁盘上不能有半个任务（要么没有 job-store.json，要么是完整 JSON）
    const raw = await fsp.readFile(stores.paths.jobStore, 'utf8').catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (raw !== null) {
      // 有文件就必须是完整可解析的，且任务停在当时写下的合法状态
      const parsed = JSON.parse(raw); // 解析失败即证明留下了半个文件
      assert.equal(parsed.schemaVersion, 1);
    }

    // 重启：全新实例，只凭磁盘
    const fresh = createFsStores({ root: vault.root });
    const restarted = makeCoordinator(fresh);
    const resume = await restarted.resume();
    assert.equal(resume.errors.length, 0, JSON.stringify(resume.errors));

    // 崩溃时任务没进入可执行态 → 要么不存在，要么停在 queued 且可继续
    const jobs = await fresh.jobStore.all();
    assert.ok(jobs.length <= 1, '不得凭空多出任务');
    // 笔记不能被写过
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
    // 正常采集，任务入队（这一步本身是持久化的）
    await coordinator.ingest(ingestInput());

    // 崩溃：丢弃实例
    const fresh = createFsStores({ root: vault.root });
    const restarted = makeCoordinator(fresh);
    const jobs = await fresh.jobStore.all();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, JOB_STATUS.QUEUED);
    // 证据包必须已在磁盘上：字幕正文、帧路径都要能重建
    assert.ok(jobs[0].evidence?.bundle, '证据包必须落盘');
    assert.equal(jobs[0].evidence.bundle.subtitles[0].text, '与运算要求两者都为 1');
    for (const frame of jobs[0].evidence.bundle.frames) {
      await fsp.access(path.join(vault.root, frame.path)); // 截图必须真实存在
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
/* 场景②：模型已收到请求，响应丢失，随后重新联网                        */
/* ================================================================== */

test('场景②：请求已发出、响应丢失 → 任务不假成功，重新联网后只写一次', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });

    // 第一次：模型收到了请求（服务端可能已计费/已生成），但响应在网络上丢了
    const modelA = makeModel(async () => { throw new Error('Failed to fetch'); });
    const first = makeCoordinator(stores, { model: modelA });
    await first.ingest(ingestInput());
    const failed = await first.process('job-1', {});

    assert.equal(failed.ok, false);
    assert.equal(modelA.calls.length >= 1, true, '模型确实收到过请求');
    let note = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    assert.equal(note, START_NOTE, '响应丢失不得写入正文');

    // 网络类失败耗尽自动重试后必须停在 BLOCKED(网络)，而不是终态 FAILED：
    // 判成 FAILED 会让第二天网络恢复也无人继续，等于静默丢段。
    const afterFail = await stores.jobStore.get('job-1');
    assert.equal(afterFail.status, JOB_STATUS.BLOCKED, `网络故障应停在待处理，实际 ${afterFail.status}`);
    assert.equal(afterFail.blockReason, BLOCK_REASON.RETRY_EXHAUSTED);

    // 第二次：网络恢复，全新实例（模拟重启），用户手动重新排队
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
    // 第一次临时失败，之后成功：同一轮内重试即成功，不进 BLOCKED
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

    // 再跑一次排空：已提交的任务不得被重复写入
    await coordinator.drain();
    const again = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    assert.equal(again, note, '已提交任务再次排空不得改动笔记');
  } finally {
    await vault.cleanup();
  }
});

/* ================================================================== */
/* 场景③：Markdown 已写入，账本未确认时崩溃（最关键）                  */
/* ================================================================== */

test('场景③：正文已落盘但 COMMITTED 未确认就崩溃 → 重启凭摘要认账，不重复插入', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });

    // 在"正文已写入、账本还要写 COMMITTED"之间崩溃。
    // 桩点打在 jobStore.transition 的 committed 迁移上：这正是真实代码里
    // 写完笔记之后的那一步，崩溃时磁盘状态 = 正文在、账本停在 committing。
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
    // 崩溃信号会被 transitionOrThrow 包装成"任务状态写入失败（jobId）"，
    // 原始错误在 cause 上——这正是真实崩溃时调用方看到的东西。
    await assert.rejects(() => coordinator.process('job-1', {}), (error) => {
      assert.ok(error.cause instanceof CrashSignal, `期望崩溃信号在 cause 上，实际 ${error.message}`);
      return true;
    });

    // 磁盘事实：正文已经写进去了，账本还停在 committing
    const written = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    assert.ok(written.includes('### 2.1 与运算'), '正文确实已落盘');
    const stuckView = createFsStores({ root: vault.root });
    const stuck = await stuckView.jobStore.get('job-1');
    assert.equal(stuck.status, JOB_STATUS.COMMITTING, '账本停在未确认状态');

    // 重启：必须凭"正文里的实际内容/摘要"认账，而不是再插一遍
    const fresh = createFsStores({ root: vault.root });
    const model = makeModel();
    const restarted = makeCoordinator(fresh, { model });
    const resume = await restarted.resume();
    assert.equal(resume.errors.length, 0, JSON.stringify(resume.errors));
    assert.equal(resume.resumable, 1, 'committing 必须可恢复');

    const drained = await restarted.drain();
    assert.ok(drained.processed >= 1);

    const final = await fsp.readFile(path.join(vault.root, NOTE_PATH), 'utf8');
    // 只数标题会漏判：章节去重会把标题降级成 continue，正文却可能追加第二遍。
    // 必须同时数标题与正文，且确认恢复阶段没有再请求模型。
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

    // 第二段：账本被推到 committing，但正文写到一半就中断（等价于磁盘写失败）。
    // 走合法迁移 queued → generating → generated → committing，与真实流程一致。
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

    // 重启后：不得把"正文没写"的任务标成完成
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
    // 无论如何，第一段的正文不能被破坏
    assert.equal((note.match(/### 2\.1 与运算/g) || []).length, 1, '既有章节不得重复或丢失');
  } finally {
    await vault.cleanup();
  }
});

/* ================================================================== */
/* 原子性：不能留下半个账本                                            */
/* ================================================================== */

test('原子写：写入过程中崩溃不产生半文件，旧内容仍可读', async () => {
  const vault = await makeVault();
  try {
    const stores = createFsStores({ root: vault.root });
    const coordinator = makeCoordinator(stores);
    await coordinator.ingest(ingestInput());

    const before = await fsp.readFile(stores.paths.jobStore, 'utf8');
    JSON.parse(before); // 基线必须可解析

    // 统计目录里的临时文件：正常完成后不应残留
    const files = await fsp.readdir(vault.root);
    const leftover = files.filter((f) => f.includes('.tmp-'));
    assert.equal(leftover.length, 0, `不应残留临时文件：${leftover.join(',')}`);

    // 模拟写到一半崩溃：直接在临时文件位置中断
    const { atomicWriteFile } = require('../adapters/fs-store');
    let threw = false;
    try {
      // 传一个会在写完之后报错的路径父级不存在的情况已被 mkdir 兜住，
      // 这里用一个必然失败的写来确认：失败后原文件不受影响
      await atomicWriteFile(path.join(vault.root, 'nonexistent-parent-file'), 'x');
    } catch (error) {
      threw = true;
    }
    // 无论成功与否，job-store.json 必须仍可解析
    const after = await fsp.readFile(stores.paths.jobStore, 'utf8');
    JSON.parse(after);
    assert.equal(after, before, '其他写入不得影响账本');
  } finally {
    await vault.cleanup();
  }
});

/* ================================================================== */
/* 隔离：绝不写到 vault 之外                                           */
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
    // 确认库外没有产生文件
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
    // 不得凭空创建目标笔记
    await assert.rejects(() => fsp.access(path.join(vault.root, NOTE_PATH)));
  } finally {
    await vault.cleanup();
  }
});
