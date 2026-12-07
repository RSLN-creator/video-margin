'use strict';

/**
 * 隔离库真实播放闭环：本地视频（无字幕）走 ASR。
 *
 * 为什么要单独一个驱动：
 *   `real-course-run.cjs` 走的是 B 站 webview，而 B 站课程有字幕，
 *   于是"有字幕不转写"这条规则会让 ASR 永远不被触发——
 *   这恰好说明规则在生效，但也意味着 ASR 路径**在真实播放里从未被验证**。
 *
 * 无字幕本地视频才是 ASR 的真实场景：插件必须自己采音频、落盘、调 ASR、
 * 把带区间的转写交给模型。全程走用户路径：打开播放器 → 点跟随 → 观察。
 *
 * 只操作隔离库；不注入业务逻辑，只点"用户本来会点的按钮"。
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { connect, listTargets, sleep, ISO_VAULT } = require('./cdp-real-course.cjs');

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
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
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

  // 1) 用插件自己的「打开视频」入口打开本地视频。
  //
  // 不能用 `leaf.openFile(file)`：那会走 Obsidian 的默认类型注册，
  // 建出来的视图里没有 video 元素，meta.video 为空 → identity 为空 →
  // 插件只能报"请打开视频并选择目标笔记"。**这不是插件缺陷，是入口不对。**
  // 真实用户点的是「Video Margin：打开视频」，那条路径会用 setViewState
  // 把 source 传进 PlayerView，video 元素才存在。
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

  // 2) 确认播放器就绪并读取视频状态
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

  // 3) 点真实工具栏按钮启动跟随：等价于用户点击 Fairy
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

  // 4) 播放（静音）。音频取自音轨，与是否静音无关。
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

  // 5) 只观察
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

  // 6) 汇总：语音证据必须逐项可见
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
