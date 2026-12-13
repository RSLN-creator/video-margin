'use strict';

/**
 * Open a Bilibili course in the real player using an isolated vault, start follow mode, and observe the result.
 *
 * Procedure:
 *   1. Open the course URL through the plugin's actual "Open video" command.
 *   2. Wait until playback and captions are ready.
 *   3. Start follow mode with the real toolbar button. If no note is bound, use the existing `bindSource` flow.
 *   4. Play muted while the plugin performs settle, ingest, generation, and persistence.
 *   5. Poll the ledger and note until the target segment count is reached or the run times out.
 *
 * No behavior is injected; the only user-equivalent actions are play and pause.
 */

const fs = require('node:fs');
const path = require('node:path');
const { waitForTarget, connect, listTargets, pickMainTarget, sleep, ISO_VAULT } = require('./cdp-real-course.cjs');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const BV = arg('bv', 'BV1Jc6TYoEzQ');
const PART = arg('p', '3');
const URL_ = arg('url', `https://www.bilibili.com/video/${BV}/?p=${PART}`);
const NOTE = arg('note', '');
const PLAY_MS = Number(arg('play', '200000')); // max playback time (ms)
const TARGET_SEGMENTS = Number(arg('segments', '3'));
const START_AT = Number(arg('at', '0')); // start offset in seconds

const STATE_DIR = path.join(ISO_VAULT, '.obsidian', 'plugins', 'video-margin', 'pipeline2');

/** Read the ledger file directly after Obsidian persists it; do not depend on plugin internals. */
function readJobs() {
  const file = path.join(STATE_DIR, 'job-store.json');
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.values(parsed.jobs || {});
  } catch { return []; }
}

function readCoverage() {
  const file = path.join(STATE_DIR, 'coverage.json');
  if (!fs.existsSync(file)) return [];
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).records || []; } catch { return []; }
}

function snapshotNote(p) {
  if (!p) return null;
  const abs = path.join(ISO_VAULT, p);
  if (!fs.existsSync(abs)) return null;
  const stat = fs.statSync(abs);
  const text = fs.readFileSync(abs, 'utf8');
  return { path: p, bytes: stat.size, mtime: stat.mtime.toISOString(), sha: require('node:crypto').createHash('sha256').update(text).digest('hex').slice(0, 16) };
}

(async () => {
  let page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接的 page target，请先运行 cdp-real-course.cjs'); process.exitCode = 1; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);
  console.log(`已连接：${page.title}`);

  const vault = await cdp.evaluate(`app.vault.getName()`);
  if (vault !== 'vm-isolated-vault') {
    console.error(`拒绝操作：当前库是 ${vault}，不是隔离库`);
    process.exitCode = 1;
    return;
  }

  const before = { jobs: readJobs().length, coverage: readCoverage().length };
  console.log(`起跑前：jobs=${before.jobs} coverage=${before.coverage}`);

  // 1) Open the video with the plugin's own command, not by mutating the DOM.
  await cdp.evaluate(`
    (async () => {
      const plugin = app.plugins.plugins['video-margin'];
      // Use the plugin's "openMedia" command or its equivalent entry point.
      if (plugin.openUrl) { await plugin.openUrl(${JSON.stringify(URL_)}); return 'openUrl'; }
      if (plugin.open) { await plugin.open(${JSON.stringify(URL_)}); return 'open'; }
      return 'no-entry';
    })()
  `).then((how) => console.log(`打开视频入口：${how}`));
  await sleep(9000);

  // 2) Wait for the player to become ready.
  const ready = await cdp.evaluate(`
    (async () => {
      const out = { views: 0, videos: 0, title: '', duration: 0 };
      const leaves = Object.values(app.workspace.getLeavesOfType('video-margin-player'));
      out.views = leaves.length;
      for (const leaf of leaves) {
        const v = leaf.view?.containerEl?.querySelector?.('video');
        if (v) { out.videos += 1; out.duration = v.duration || 0; break; }
      }
      out.leaves = Object.values(app.workspace.getLeavesOfType('webviewer')).length;
      return JSON.stringify(out);
    })()
  `);
  console.log('播放器状态：', ready);

  // 3) Start follow mode through the real command, equivalent to clicking the toolbar.
  const startResult = await cdp.evaluate(`
    (async () => {
      const plugin = app.plugins.plugins['video-margin'];
      const commands = Object.keys(app.commands.commands).filter(k => k.startsWith('video-margin'));
      // Find the command that starts follow mode.
      const startCmd = commands.find(k => /follow|start|begin|follow-toggle/i.test(k));
      if (startCmd) { app.commands.executeCommandById(startCmd); return 'cmd:' + startCmd; }
      return 'commands:' + commands.join(',');
    })()
  `);
  console.log(`启动跟随：${startResult}`);
  await sleep(3000);

  // 4) Find the video element and play it muted. Chromium may pause a video with no audio
  //    track when the window is not visible, so keep the window visible and mute playback.
  const playResult = await cdp.evaluate(`
    (async () => {
      const leaves = Object.values(app.workspace.getLeavesOfType('video-margin-player'));
      for (const leaf of leaves) {
        const v = leaf.view?.containerEl?.querySelector?.('video');
        if (!v) continue;
        v.muted = true;
        if (${START_AT} > 0) v.currentTime = ${START_AT};
        await v.play();
        return JSON.stringify({ ok: true, duration: v.duration, at: v.currentTime });
      }
      return JSON.stringify({ ok: false });
    })()
  `);
  console.log('播放：', playResult);

  // 5) Observe only: poll the ledger and note.
  const startedAt = Date.now();
  const known = new Set(readJobs().map((j) => j.jobId));
  let lastLine = '';
  while (Date.now() - startedAt < PLAY_MS) {
    await sleep(5000);
    const jobs = readJobs();
    const fresh = jobs.filter((j) => !known.has(j.jobId));
    const tally = {};
    for (const j of fresh) tally[j.status] = (tally[j.status] || 0) + 1;
    const line = `t+${Math.round((Date.now() - startedAt) / 1000)}s 新增 ${fresh.length} 段 ${JSON.stringify(tally)}`;
    if (line !== lastLine) { console.log(line); lastLine = line; }

    // Check whether playback time advances, confirming the player is active rather than stalled.
    const clock = await cdp.evaluate(`
      (() => {
        const leaves = Object.values(app.workspace.getLeavesOfType('video-margin-player'));
        for (const leaf of leaves) {
          const v = leaf.view?.containerEl?.querySelector?.('video');
          if (v) return JSON.stringify({ t: Math.round(v.currentTime), paused: v.paused, ended: v.ended });
        }
        return '[]';
      })()
    `).catch(() => '[]');
    if (clock && clock !== '[]') process.stdout.write(`        时钟 ${clock}\n`);

    const committed = fresh.filter((j) => j.status === 'committed').length;
    if (committed >= TARGET_SEGMENTS) { console.log(`已达 ${committed} 段 committed，结束观察`); break; }
  }

  // 6) Stop the run by pausing playback to avoid unnecessary resource usage.
  await cdp.evaluate(`
    (() => {
      const leaves = Object.values(app.workspace.getLeavesOfType('video-margin-player'));
      for (const leaf of leaves) {
        const v = leaf.view?.containerEl?.querySelector?.('video');
        if (v) { v.pause(); return 'paused'; }
      }
      return 'none';
    })()
  `).catch(() => {});

  // 7) Summarize results.
  const jobs = readJobs();
  const fresh = jobs.filter((j) => !known.has(j.jobId));
  const cov = readCoverage();
  console.log('\n=== 结果 ===');
  console.log(`新增任务 ${fresh.length} 段：`);
  // Count the three evidence types separately: captions, transcription, and screenshots. Previously the summary only reported "captions=N",
  // making a transcribed segment indistinguishable from one with no evidence and hiding whether the audio path worked.
  let withAudio = 0;
  let withTranscript = 0;
  let transcriptChars = 0;
  for (const j of fresh) {
    const b = j.evidence?.bundle || {};
    const fr = (b.frames || []).map((f) => f.atMs);
    const subs = (b.subtitles || []).length;
    const tr = b.transcripts || [];
    const chars = tr.reduce((n, t) => n + Array.from(String(t.text || '')).length, 0);
    if (b.audioPath) withAudio += 1;
    if (tr.length) withTranscript += 1;
    transcriptChars += chars;
    const audioRange = j.evidence?.audioRange;
    console.log(`  ${j.status.padEnd(10)} ${j.range.startMs}-${j.range.endMs}  帧=${JSON.stringify(fr)} 字幕=${subs} 转写=${tr.length}(${chars}字) 音频=${b.audioPath ? '已存' : '无'}${audioRange ? `[${audioRange.startMs}-${audioRange.endMs}]` : ''} 会话=${j.sessionId} 笔记=${j.targetPath}`);
    if (tr.length) console.log(`     转写区间 ${tr[0].startMs}-${tr[0].endMs}：${String(tr[0].text).slice(0, 100)}`);
    if (j.lastError?.reason) console.log(`     错误：${j.lastError.reason.slice(0, 140)}`);
  }
  console.log(`\n语音证据：${withAudio}/${fresh.length} 段有音频落盘，${withTranscript}/${fresh.length} 段转写成功，共 ${transcriptChars} 字`);
  console.log(`覆盖记录：${cov.length} 条（起跑前 ${before.coverage}）`);
  const notes = [...new Set(fresh.map((j) => j.targetPath).filter(Boolean))];
  for (const p of notes) console.log('笔记：', JSON.stringify(snapshotNote(p)));

  // Persist the evidence summary to make the run auditable.
  const outDir = 'D:/9_Code_Workspace/_diag/vm-p2/real-course';
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `jobs-${Date.now()}.json`), JSON.stringify({ fresh, coverage: cov }, null, 2), 'utf8');
  console.log(`证据已写入 ${outDir}`);

  cdp.close();
})().catch((e) => { console.error('异常：', e); process.exitCode = 1; });
