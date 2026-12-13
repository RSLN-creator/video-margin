'use strict';

/**
 * Whether the refraction follows the picture as it updates (#22).
 *
 * Drawing once is not enough: while the video plays, a glass layer still holding the first frame's
 * sample shows visibly misaligned edges - the same class of problem as "fake glass", only harder to notice.
 *
 * Check: sample the same glass layer's canvas pixels twice with a delay and compare them.
 */

const { listTargets, pickMainTarget, connect, sleep } = require('./cdp-real-course.cjs');

const OPEN = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  const file = app.vault.getFiles().find((f) => f.name === '测试视频.mp4');
  for (const leaf of app.workspace.getLeavesOfType('video-margin-player')) {
    try { leaf.detach(); } catch (e) { /* ignore */ }
  }
  await new Promise((r) => setTimeout(r, 400));
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({ type: 'video-margin-player', active: true, state: { source: { kind: 'file', path: file.path } } });
  await app.workspace.revealLeaf(leaf);
  app.workspace.setActiveLeaf(leaf, { focus: true });
  const v = leaf.view.containerEl.querySelector('video');
  if (v) {
    try { v.currentTime = 0; await v.play(); } catch (e) { /* autoplay */ }
  }
  return { ok: true, ready: v?.readyState ?? null };
})()`;

const SNAP = `(() => {
  const bars = [...document.querySelectorAll('.vm-bar')].filter((b) => b.getBoundingClientRect().width > 0);
  const bar = bars[0];
  const c = bar?.querySelector('.vm-glass-warp canvas');
  if (!c) return { canvas: false };
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const d = ctx.getImageData(0, 0, c.width, Math.min(8, c.height));
  // Take the first 64 pixels as a fingerprint (enough to detect frame changes without getting too large).
  const sig = [];
  for (let i = 0; i < Math.min(64 * 4, d.data.length); i += 4) sig.push(d.data[i], d.data[i + 1], d.data[i + 2]);
  const video = bar.closest('.workspace-leaf-content')?.querySelector('video');
  return { canvas: true, size: c.width + 'x' + c.height, sig, t: video?.currentTime ?? null, paused: video?.paused ?? null };
})()`;

(async () => {
  const page = pickMainTarget(await listTargets());
  const cdp = await connect(page.webSocketDebuggerUrl);
  console.log('打开:', JSON.stringify(await cdp.evaluate(OPEN).catch((e) => ({ error: String(e?.message || e) }))));
  await sleep(2500);

  const a = await cdp.evaluate(SNAP).catch((e) => ({ error: String(e?.message || e) }));
  await sleep(2500);
  const b = await cdp.evaluate(SNAP).catch((e) => ({ error: String(e?.message || e) }));

  console.log('第一次:', JSON.stringify({ canvas: a.canvas, size: a.size, t: a.t }));
  console.log('第二次:', JSON.stringify({ canvas: b.canvas, size: b.size, t: b.t }));

  if (!a.canvas || !b.canvas) {
    console.log('❌ 玻璃层没有 canvas');
    process.exitCode = 1;
  } else {
    const same = JSON.stringify(a.sig) === JSON.stringify(b.sig);
    const advanced = Number.isFinite(a.t) && Number.isFinite(b.t) && b.t > a.t + 0.5;
    console.log(`视频时间推进: ${advanced ? '是' : '否'}（${a.t} → ${b.t}）`);
    console.log(`折射像素变化: ${same ? '无变化' : '有变化'}`);
    if (!advanced) {
      console.log('⚠️ 视频没有推进，无法判断折射是否跟随画面（需要可播放的视频）');
    } else if (same) {
      console.log('❌ 画面在变但折射像素没变：玻璃停留在旧帧');
      process.exitCode = 1;
    } else {
      console.log('✅ 折射跟随画面更新');
    }
  }
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
