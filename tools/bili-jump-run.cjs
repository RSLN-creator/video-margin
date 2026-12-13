'use strict';

/**
 * P2.2 acceptance item 2: media identity must not be misattributed during automatic part switching.
 *
 * Acceptance criteria (all must pass):
 *   1. Events before and after the switch must use distinct `sourceKey` values (P7 / P8), not all be attributed to P7.
 *   2. Content from the new part must not be written into the previous part's note.
 *   3. The previous segment must be settled correctly during the switch without being lost.
 *
 * Procedure: start follow mode, play, click "Next episode" during playback (a normal user action), then observe only.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = 9333;
const ISO_VAULT = 'D:\\9_Code_Workspace\\_work\\vm-isolated-vault';
const STATE_DIR = path.join(ISO_VAULT, '.obsidian', 'plugins', 'video-margin', 'pipeline2');

function readJobs() {
  const f = path.join(STATE_DIR, 'job-store.json');
  if (!fs.existsSync(f)) return [];
  try { return Object.values(JSON.parse(fs.readFileSync(f, 'utf8')).jobs || {}); } catch { return []; }
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('open', () => resolve({
      evaluate: (expression, timeoutMs = 60000) => new Promise((res, rej) => {
        const seq = ++id;
        const timer = setTimeout(() => { pending.delete(seq); rej(new Error('timeout')); }, timeoutMs);
        pending.set(seq, { res, rej, timer });
        ws.send(JSON.stringify({ id: seq, method: 'Runtime.evaluate', params: {
          expression, awaitPromise: true, returnByValue: true, userGesture: true,
        } }));
      }),
      close: () => ws.close(),
    }));
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.id) return;
      const slot = pending.get(msg.id);
      if (!slot) return;
      pending.delete(msg.id);
      clearTimeout(slot.timer);
      if (msg.error) return slot.rej(new Error(msg.error.message));
      if (msg.result?.exceptionDetails) return slot.res(JSON.stringify({ __error: msg.result.exceptionDetails.text }));
      slot.res(msg.result?.result?.value);
    });
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const targets = await httpJson(`http://127.0.0.1:${PORT}/json/list`);
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const host = await connect(page.webSocketDebuggerUrl);

  const vault = await host.evaluate('app.vault.getName()');
  if (vault !== 'vm-isolated-vault') { console.error(`拒绝：${vault}`); process.exitCode = 1; return; }
  const guestTarget = targets.find((t) => t.type === 'webview' && /bilibili/i.test(t.title || ''));
  const guest = await connect(guestTarget.webSocketDebuggerUrl);

  // Seek back to the beginning of P7.
  await guest.evaluate(`(function(){ try { var u=new URL(location.href); u.searchParams.set('p','7'); if(location.href!==u.href){ location.href=u.href; return 'navigated'; } } catch(e){} return 'same'; })()`);
  await sleep(9000);

  // Reload the plugin to load the new build.
  await host.evaluate(`(async function(){
    await app.plugins.disablePlugin('video-margin');
    await new Promise(function(r){setTimeout(r,800);});
    app.plugins.enablePlugin('video-margin');
    await new Promise(function(r){setTimeout(r,2500);});
    return 'reloaded';
  })()`, 30000).then((r) => console.log('插件重载：', r));
  await sleep(2000);

  // Bind P8 to its own note so attribution is unambiguous.
  await host.evaluate(`(async function(){
    var p = app.plugins.plugins['video-margin'];
    var b = p.settings.noteBindings;
    if (!b['bilibili:BV1Jc6TYoEzQ#p8']) b['bilibili:BV1Jc6TYoEzQ#p8'] = '课程/B站P8 跳集测试.md';
    await p.saveData(p.settings);
    return JSON.stringify(b);
  })()`).then((r) => console.log('绑定：', r));

  // Create the P8 note.
  const p8 = path.join(ISO_VAULT, '课程', 'B站P8 跳集测试.md');
  if (!fs.existsSync(p8)) {
    fs.writeFileSync(p8, '---\nvideo: https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=8\n---\n\n## 随堂笔记\n\n  （手写基线：P8 笔记，AI 不得改动。）\n\n', 'utf8');
  }

  // Start follow mode.
  const started = await host.evaluate(`(async function(){
    var p = app.plugins.plugins['video-margin'];
    var leaves = Object.values(app.workspace.getLeavesOfType('webviewer'));
    if (!leaves.length) return JSON.stringify({ ok:false, reason:'no-webviewer' });
    var s = p.sessionFor(leaves[0].view);
    await p.start(s);
    return JSON.stringify({ ok:true, phase:s.phase, enabled:s.enabled });
  })()`, 45000);
  console.log('启动跟随：', started);

  await guest.evaluate(`(function(){ var v=document.querySelector('video'); if(v){ v.muted=true; if(v.paused) v.play(); } return 'playing'; })()`);
  const before = readJobs().length;
  console.log(`起跑前 jobs=${before}`);

  // Play for 50 seconds (long enough to create at least one P7 segment), then click Next episode.
  await sleep(50000);
  const afterP7 = readJobs().slice(before);
  console.log(`P7 阶段新增 ${afterP7.length} 段，sourceKey：`, [...new Set(afterP7.map((j) => j.media.sourceKey))]);

  const jumped = await guest.evaluate(`(function(){
    var btn = document.querySelector('.bpx-player-ctrl-next');
    if (!btn) return 'no-next-btn';
    btn.click();
    return 'clicked-next';
  })()`);
  console.log('点下一集：', jumped);

  // Continue observing for 70 seconds after the switch.
  await sleep(70000);

  const all = readJobs().slice(before);
  console.log('\n=== 跳集后汇总 ===');
  const byKey = {};
  for (const j of all) {
    const k = j.media.sourceKey;
    byKey[k] = byKey[k] || [];
    byKey[k].push(j);
  }
  for (const [k, list] of Object.entries(byKey)) {
    console.log(`\n${k}：${list.length} 段`);
    for (const j of list) {
      const b = j.evidence?.bundle || {};
      console.log(`  ${j.status.padEnd(10)} ${j.range.startMs}-${j.range.endMs} 字幕=${(b.subtitles || []).length} 帧=${(b.frames || []).length} 笔记=${j.targetPath}`);
    }
  }

  // Key criterion: whether any cross-part attribution occurs.
  const keys = Object.keys(byKey);
  const p7Jobs = byKey['bilibili:BV1Jc6TYoEzQ#p7'] || [];
  const p8Jobs = byKey['bilibili:BV1Jc6TYoEzQ#p8'] || [];
  console.log('\n=== 判据 ===');
  console.log(`出现分P：${keys.join(', ') || '（无）'}`);
  console.log(`P7 段数=${p7Jobs.length}  P8 段数=${p8Jobs.length}`);
  const mismatch = p8Jobs.filter((j) => j.targetPath && j.targetPath.includes('P7'));
  console.log(`P8 内容写进 P7 笔记的段数：${mismatch.length}（应为 0）`);

  const out = { all, byKey: Object.fromEntries(Object.entries(byKey).map(([k, v]) => [k, v.length])) };
  fs.mkdirSync('D:/9_Code_Workspace/_diag/vm-p2/jump', { recursive: true });
  fs.writeFileSync(`D:/9_Code_Workspace/_diag/vm-p2/jump/run-${Date.now()}.json`, JSON.stringify(out, null, 2), 'utf8');

  await guest.evaluate(`(function(){ var v=document.querySelector('video'); if(v) v.pause(); return 'paused'; })()`).catch(() => {});
  host.close();
  guest.close();
})().catch((e) => { console.error('失败：', e.message); process.exitCode = 1; });
