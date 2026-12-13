'use strict';

/**
 * Real-process restart and recovery verification.
 *
 * Run these three stages in separate processes; the script does not restart Obsidian itself:
 *   `prepare` — create a task in the isolated vault that is interrupted during generation (`generating`),
 *               and record the original ledger contents.
 *   `restart` — terminate Obsidian and relaunch it with a debugging port (performed by the caller).
 *   `verify` — reconnect and inspect the result of `resume()` and the final ledger state.
 *
 * Why a real restart is required: unit tests for `resume()` use an in-memory ledger,
 * so they prove logical correctness, not that the on-disk `job-store.json` can be reloaded and advanced as expected.
 * Differences in serialization, concurrent writes, and recovery ordering can be exposed only by a real process.
 *
 * Safety boundary: operate only on the isolated vault; never touch the production vault.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, pickMainTarget, connect, ISO_VAULT } = require('./cdp-real-course.cjs');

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
  const target = pickMainTarget(await listTargets());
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
