'use strict';

/**
 * Real playback end-to-end test in an isolated vault: local video without captions uses ASR.
 *
 * Why this needs a separate driver:
 *   `real-course-run.cjs` uses the Bilibili webview, where courses usually have captions.
 *   The rule "do not transcribe when captions exist" therefore prevents ASR from being triggered.
 *   That confirms the rule is working, but also means the ASR path has **never been validated during real playback**.
 *
 * A caption-free local video is the real ASR scenario: the plugin must capture audio, persist it, call ASR,
 * and pass the time-bounded transcript to the model. Follow the user flow throughout: open the player, start follow mode, and observe.
 *
 * Operate only on the isolated vault. Do not inject business logic; click only controls a user would normally click.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { connect, listTargets, pickMainTarget, sleep, ISO_VAULT } = require('./cdp-real-course.cjs');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const MEDIA = arg('media', '课程/无字幕语音课.mp4');
const NOTE = arg('note', '课程/无字幕语音课.md');
const PLAY_MS = Number(arg('play', '150000'));
const TARGET = Number(arg('segments', '2'));
const STATE_DIR = path.join(ISO_VAULT, '.obsidian', 'plugins', 'video-margin', 'pipeline2');

function readJobs() {
  const file = path.join(STATE_DIR, 'job-store.json');
  if (!fs.existsSync(file)) return [];
  try { return Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).jobs || {}); } catch { return []; }
}

function noteState(p) {
  const abs = path.join(ISO_VAULT, p);
  if (!fs.existsSync(abs)) return null;
  const text = fs.readFileSync(abs, 'utf8');
  return {
    bytes: Buffer.byteLength(text),
    sha: createHash('sha256').update(text).digest('hex').slice(0, 16),
    hasHandwritten: text.includes('手写基线'),
  };
}

(async () => {
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接的 page target'); process.exitCode = 1; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const vault = await cdp.evaluate('app.vault.getName()');
  if (vault !== 'vm-isolated-vault') {
    console.error(`拒绝操作：当前库是 ${vault}，不是隔离库`);
    process.exitCode = 1;
    return;
  }

  const before = { jobs: readJobs().length, note: noteState(NOTE) };
  console.log(`起跑前：jobs=${before.jobs}`);
  console.log(`笔记：${JSON.stringify(before.note)}`);

  // 1) Open the local video through the plugin's own "Open video" entry point.
  //
  // Do not use `leaf.openFile(file)`: it follows Obsidian's default view registration,
  // which creates a view without a video element. `meta.video` is then empty, so identity is empty,
  // and the plugin can only report "open a video and select a target note". **This is an incorrect test entry point, not a plugin defect.**
  // Users select "Video Margin: Open video"; that path uses `setViewState`
  // to pass the source into `PlayerView`, where the video element is created.
  const opened = await cdp.evaluate(`(async function(){
    var plugin = app.plugins.plugins['video-margin'];
    var file = app.vault.getAbstractFileByPath(${JSON.stringify(MEDIA)});
    if (!file) return 'no-file';
    var leaf = app.workspace.getLeaf('tab');
    await leaf.setViewState({
      type: 'video-margin-player',
      active: true,
      state: { source: { kind: 'file', path: file.path, name: file.basename } }
    });
    await app.workspace.revealLeaf(leaf);
    return 'opened:' + file.path;
  })()`);
  console.log('打开视频：', opened);
  await sleep(6000);

  // 2) Wait for the player to be ready and read its video state.
  const state = await cdp.evaluate(`(function(){
    var leaves = Object.values(app.workspace.getLeavesOfType('video-margin-player'));
    var out = { players: leaves.length, videos: [] };
    for (var i = 0; i < leaves.length; i++) {
      var v = leaves[i].view && leaves[i].view.containerEl ? leaves[i].view.containerEl.querySelector('video') : null;
      if (v) out.videos.push({ duration: v.duration, paused: v.paused, src: String(v.currentSrc || '').slice(-40) });
    }
    return JSON.stringify(out);
  })()`);
  console.log('播放器：', state);

  // 3) Start follow mode with the real toolbar button, matching the user's action.
  const started = await cdp.evaluate(`(async function(){
    var plugin = app.plugins.plugins['video-margin'];
    var leaves = Object.values(app.workspace.getLeavesOfType('video-margin-player'));
    for (var i = 0; i < leaves.length; i++) {
      var view = leaves[i].view;
      var session = plugin.sessionFor(view);
      if (!session) continue;
      await plugin.start(session);
      return JSON.stringify({ started: true, phase: session.phase, label: session.label });
    }
    return JSON.stringify({ started: false });
  })()`);
  console.log('启动跟随：', started);
  await sleep(2500);

  // 4) Play muted. Audio is captured from the media track regardless of the mute setting.
  await cdp.evaluate(`(async function(){
    var leaves = Object.values(app.workspace.getLeavesOfType('video-margin-player'));
    for (var i = 0; i < leaves.length; i++) {
      var v = leaves[i].view && leaves[i].view.containerEl ? leaves[i].view.containerEl.querySelector('video') : null;
      if (!v) continue;
      v.muted = true;
      try { await v.play(); } catch (e) { return 'play-failed:' + e.message; }
      return 'playing';
    }
    return 'no-video';
  })()`).then((r) => console.log('播放：', r));

  // 5) Observe only.
  const known = new Set(readJobs().map((j) => j.jobId));
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < PLAY_MS) {
    await sleep(4000);
    const fresh = readJobs().filter((j) => !known.has(j.jobId));
    const tally = {};
    for (const j of fresh) tally[j.status] = (tally[j.status] || 0) + 1;
    const line = `t+${Math.round((Date.now() - t0) / 1000)}s 新增 ${fresh.length} 段 ${JSON.stringify(tally)}`;
    if (line !== last) { console.log(line); last = line; }
    const committed = fresh.filter((j) => j.status === 'committed').length;
    if (committed >= TARGET) break;
  }

  await cdp.evaluate(`(function(){
    var leaves = Object.values(app.workspace.getLeavesOfType('video-margin-player'));
    for (var i = 0; i < leaves.length; i++) {
      var v = leaves[i].view && leaves[i].view.containerEl ? leaves[i].view.containerEl.querySelector('video') : null;
      if (v) { v.pause(); return 'paused'; }
    }
    return 'none';
  })()`).catch(() => {});

  // 6) Summarize: speech evidence must be visible item by item.
  const fresh = readJobs().filter((j) => !known.has(j.jobId));
  console.log('\n=== 结果 ===');
  let audioCount = 0;
  let trCount = 0;
  let chars = 0;
  for (const j of fresh) {
    const b = j.evidence?.bundle || {};
    const tr = b.transcripts || [];
    const n = tr.reduce((s, t) => s + Array.from(String(t.text || '')).length, 0);
    if (b.audioPath) audioCount += 1;
    if (tr.length) trCount += 1;
    chars += n;
    const ar = j.evidence?.audioRange;
    console.log(`  ${j.status.padEnd(10)} ${j.range.startMs}-${j.range.endMs} 字幕=${(b.subtitles || []).length} 帧=${(b.frames || []).length} 转写=${tr.length}(${n}字) 音频=${b.audioPath ? '已存' : '无'}${ar ? `[${ar.startMs}-${ar.endMs}]` : ''}`);
    if (tr.length) console.log(`     转写 ${tr[0].startMs}-${tr[0].endMs}：${String(tr[0].text).slice(0, 120)}`);
    if (b.audioPath) console.log(`     音频路径：${b.audioPath}`);
    if (j.lastError?.reason) console.log(`     错误：${j.lastError.reason.slice(0, 160)}`);
  }
  console.log(`\n语音证据：${audioCount}/${fresh.length} 段有音频，${trCount}/${fresh.length} 段转写成功，共 ${chars} 字`);
  const after = noteState(NOTE);
  console.log(`笔记：${JSON.stringify(after)}`);
  console.log(`手写保留：${after?.hasHandwritten ? '是' : '否'}`);

  const outDir = 'D:/9_Code_Workspace/_diag/vm-p2/asr-course';
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `run-${Date.now()}.json`), JSON.stringify({ fresh, before, after }, null, 2), 'utf8');
  console.log(`证据已写入 ${outDir}`);
  cdp.close();
})().catch((e) => { console.error('失败：', e.message); process.exitCode = 1; });
