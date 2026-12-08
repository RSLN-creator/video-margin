'use strict';

/**
 * 真实重启恢复验证。
 *
 * 三个阶段，必须分进程执行（脚本自己不会重启 Obsidian）：
 *   prepare  —— 在隔离库里造一条"生成中途被打断"的任务（generating），
 *               并记录账本原文；
 *   restart  —— 杀掉 Obsidian 进程，重新以调试端口启动（由调用方执行）；
 *   verify   —— 重新连上，读 resume() 的结果与账本最终状态。
 *
 * 为什么必须真重启：resume() 的单元测试用的是内存账本，
 * 它证明的是"逻辑正确"，不是"磁盘上的 job-store.json 能被读回并按预期推进"。
 * 这两件事之间的差异（序列化、并发写、恢复顺序）只有真进程能暴露。
 *
 * 安全边界：只操作隔离库；不动正式库。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect, ISO_VAULT } = require('./cdp-real-course.cjs');

const OUT_DIR = 'D:\\9_Code_Workspace\\_diag\\visual-probe';
const STATE_DIR = path.join(ISO_VAULT, '.obsidian', 'plugins', 'video-margin', 'pipeline2');
const LEDGER = path.join(STATE_DIR, 'job-store.json');
const MARKER = path.join(OUT_DIR, 'restart-probe-job.json');
const NOTE_PATH = '课程/重启恢复验证.md';
const INITIAL = '---\nvideo: "restart-probe"\n---\n\n## 随堂笔记\n\n  （手写基线。）\n';

const PREPARE = `(async () => {
  const plugin = app.plugins.plugins['video-margin'];
  const coordinator = plugin.pipeline2.coordinator;
  const notePath = ${JSON.stringify(NOTE_PATH)};
  let file = app.vault.getAbstractFileByPath(notePath);
  const initial = ${JSON.stringify(INITIAL)};
  if (file) await app.vault.modify(file, initial);
  else file = await app.vault.create(notePath, initial);

  const probeId = 'restart-' + Date.now();
  const job = {
    schemaVersion: 2,
    jobId: 'job:restart:' + probeId,
    courseId: 'bilibili:BV1Jc6TYoEzQ#p3',
    courseAssetKey: 'bilibili_BV1Jc6TYoEzQ_p3',
    sessionId: 'sess:restart:' + probeId,
    segmentId: 'seg:restart:' + probeId,
    media: { provider: 'bilibili', sourceKey: 'bilibili:BV1Jc6TYoEzQ#p3', videoId: 'BV1Jc6TYoEzQ', pageId: 'p3', durationMs: 1143000 },
    range: { startMs: 90000, endMs: 120000 },
    targetPath: notePath,
    evidence: { bundle: {
      segmentId: 'seg:restart:' + probeId,
      range: { startMs: 90000, endMs: 120000 },
      subtitles: [{ id: 'sub-001', startMs: 90000, endMs: 91000, text: '重启恢复探针字幕' }],
      frames: [], transcripts: [], sourceFingerprint: 'bilibili:BV1Jc6TYoEzQ#p3',
    } },
    status: 'captured',
    attempts: 0,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
    lastError: null,
    promptVersion: null,
    model: null,
    noteBaseDigest: null,
  };
  await coordinator.jobStore.enqueue(job);
  for (const next of ['persisted', 'queued', 'generating']) {
    await coordinator.jobStore.transition(job.jobId, next, { updatedAtMs: Date.now() });
  }
  const saved = await coordinator.jobStore.get(job.jobId);
  return { jobId: job.jobId, status: saved.status, notePath };
})()`;

const VERIFY = `(async () => {
  const plugin = app.plugins.plugins['video-margin'];
  const coordinator = plugin.pipeline2.coordinator;
  const jobId = ${JSON.stringify('__JOB_ID__')};
  const job = await coordinator.jobStore.get(jobId);
  const resume = plugin.pipeline2Resume ?? null;
  const file = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_PATH)});
  const note = file ? await app.vault.read(file) : null;
  return {
    jobStatus: job?.status ?? null,
    jobExists: Boolean(job),
    resume,
    noteBytes: note ? note.length : null,
    noteHead: note ? note.slice(0, 200) : null,
  };
})()`;

function readLedgerRaw() {
  if (!fs.existsSync(LEDGER)) return null;
  return fs.readFileSync(LEDGER, 'utf8');
}

async function withCdp(fn) {
  const target = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!target) throw new Error('没有可连接的 Obsidian 实例');
  const cdp = await connect(target.webSocketDebuggerUrl);
  try { return await fn(cdp); } finally { cdp.close(); }
}

async function prepare() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const result = await withCdp(async (cdp) => {
    const vault = await cdp.evaluate('app.vault.getName()');
    if (vault !== 'vm-isolated-vault') throw new Error(`当前库是 ${vault}，拒绝操作`);
    return cdp.evaluate(PREPARE);
  });
  fs.writeFileSync(MARKER, JSON.stringify({
    ...result,
    ledgerBefore: readLedgerRaw()?.length ?? null,
    preparedAt: new Date().toISOString(),
  }, null, 2));
  console.log(JSON.stringify(result, null, 2));
  console.log('账本字节：', readLedgerRaw()?.length ?? null);
  console.log('标记文件：', MARKER);
}

async function verify() {
  const marker = JSON.parse(fs.readFileSync(MARKER, 'utf8'));
  const script = VERIFY.replace('__JOB_ID__', marker.jobId);
  const result = await withCdp(async (cdp) => {
    const vault = await cdp.evaluate('app.vault.getName()');
    if (vault !== 'vm-isolated-vault') throw new Error(`当前库是 ${vault}，拒绝操作`);
    return cdp.evaluate(script);
  });
  const report = {
    jobId: marker.jobId,
    statusBefore: marker.status,
    ...result,
    ledgerAfterBytes: readLedgerRaw()?.length ?? null,
    verifiedAt: new Date().toISOString(),
  };
  const file = path.join(OUT_DIR, `restart-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log('\n报告：', file);
}

const mode = process.argv[2];
if (mode === 'prepare') prepare().catch((e) => { console.error(e); process.exitCode = 1; });
else if (mode === 'verify') verify().catch((e) => { console.error(e); process.exitCode = 1; });
else {
  console.log('用法：node tools/restart-probe.cjs prepare|verify');
  process.exitCode = 2;
}
