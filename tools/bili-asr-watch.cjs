'use strict';

/**
 * Start following and observe in the Bilibili webview. Startup and observation are two separate
 * evaluate calls so the outer timeout cannot cut a long one short; a whole run once came back empty for that reason.
 */
const { connect, listTargets, pickMainTarget, sleep } = require('./cdp-real-course.cjs');
const fs = require('node:fs');
const path = require('node:path');

const ISO_VAULT = 'D:\\9_Code_Workspace\\_work\\vm-isolated-vault';
const STATE_DIR = path.join(ISO_VAULT, '.obsidian', 'plugins', 'video-margin', 'pipeline2');
const WATCH_MS = Number(process.argv[2] || '150000');

function readJobs() {
  const f = path.join(STATE_DIR, 'job-store.json');
  if (!fs.existsSync(f)) return [];
  try { return Object.values(JSON.parse(fs.readFileSync(f, 'utf8')).jobs || {}); } catch { return []; }
}

(async () => {
  const page = pickMainTarget(await listTargets());
  const cdp = await connect(page.webSocketDebuggerUrl);

  // reload the plugin so it picks up the new useSubtitles setting
  await cdp.evaluate(`(async function(){
    await app.plugins.disablePlugin('video-margin');
    await new Promise(function(r){ setTimeout(r, 800); });
    app.plugins.enablePlugin('video-margin');
    await new Promise(function(r){ setTimeout(r, 2600); });
    var p = app.plugins.plugins['video-margin'];
    return JSON.stringify({ useSubtitles: p.settings.useSubtitles, asr: p.settings.asrFallback, p2: !!p.pipeline2 });
  })()`, 30000).then((r) => console.log('重载：', r));
  await sleep(2000);

  // start following (single call, returns quickly)
  const started = await cdp.evaluate(`(async function(){
    var p = app.plugins.plugins['video-margin'];
    var leaves = Object.values(app.workspace.getLeavesOfType('webviewer'));
    if (!leaves.length) return JSON.stringify({ ok: false, reason: 'no-webviewer' });
    var view = leaves[0].view;
    var s = p.sessionFor(view);
    await p.start(s);
    return JSON.stringify({ ok: true, phase: s.phase, label: s.label, enabled: s.enabled });
  })()`, 45000);
  console.log('启动跟随：', started);

  // keep-alive: play and mute
  await cdp.evaluate(`(function(){
    var leaves = Object.values(app.workspace.getLeavesOfType('webviewer'));
    var wv = leaves[0] && leaves[0].view.containerEl.querySelector('webview');
    return wv ? wv.executeJavaScript('(function(){ var v=document.querySelector("video"); if(!v) return "no-video"; v.muted=true; if(v.paused) v.play(); return JSON.stringify({paused:v.paused,t:Math.round(v.currentTime)}); })()') : 'none';
  })()`, 20000).then((r) => console.log('播放：', r));

  const known = new Set(readJobs().map((j) => j.jobId));
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < WATCH_MS) {
    await sleep(5000);
    const fresh = readJobs().filter((j) => !known.has(j.jobId));
    const tally = {};
    for (const j of fresh) tally[j.status] = (tally[j.status] || 0) + 1;
    const line = `t+${Math.round((Date.now() - t0) / 1000)}s 新增 ${fresh.length} ${JSON.stringify(tally)}`;
    if (line !== last) { console.log(line); last = line; }
    if (fresh.filter((j) => j.status === 'committed').length >= 2) break;
  }

  // summary
  const fresh = readJobs().filter((j) => !known.has(j.jobId));
  console.log('\n=== 结果 ===');
  let a = 0; let t = 0; let c = 0;
  for (const j of fresh) {
    const b = j.evidence?.bundle || {};
    const tr = b.transcripts || [];
    const n = tr.reduce((s, x) => s + Array.from(String(x.text || '')).length, 0);
    if (b.audioPath) a += 1;
    if (tr.length) t += 1;
    c += n;
    const ar = j.evidence?.audioRange;
    console.log(`  ${j.status.padEnd(10)} ${j.range.startMs}-${j.range.endMs} 字幕=${(b.subtitles || []).length} 帧=${(b.frames || []).length} 转写=${tr.length}(${n}字) 音频=${b.audioPath ? '已存' : '无'}${ar ? `[${ar.startMs}-${ar.endMs}]` : ''}`);
    if (tr.length) console.log(`     转写：${String(tr[0].text).slice(0, 130)}`);
    if (j.lastError?.reason) console.log(`     错误：${j.lastError.reason.slice(0, 150)}`);
  }
  console.log(`\nB站语音证据：${a}/${fresh.length} 段有音频，${t}/${fresh.length} 段转写成功，共 ${c} 字`);
  cdp.close();
})().catch((e) => { console.error('失败：', e.message); process.exitCode = 1; });
