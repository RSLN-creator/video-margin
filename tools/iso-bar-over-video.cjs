'use strict';

/**
 * Whether the toolbar truly "floats over the video" (the core of #22).
 *
 * Liquid Glass only means something if it refracts content beneath it. If the toolbar sits in
 * the blank area above the video, it samples a white background: the canvas exists but nothing is visible, so the user still sees a white bar.
 *
 * What is measured here is real geometry: the overlap ratio between the warp rect and the video rect.
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

const PROBE = `(() => {
  const bars = [...document.querySelectorAll('.vm-bar')].filter((b) => b.getBoundingClientRect().width > 0);
  const bar = bars[0];
  if (!bar) return { error: 'no visible bar' };
  const warp = bar.querySelector('.vm-glass-warp');
  const leaf = bar.closest('.workspace-leaf-content') || bar.closest('.view-content');
  const video = leaf?.querySelector('video');
  if (!video) return { error: 'no video in same leaf' };
  const w = warp.getBoundingClientRect();
  const v = video.getBoundingClientRect();
  const overlapW = Math.max(0, Math.min(w.right, v.right) - Math.max(w.left, v.left));
  const overlapH = Math.max(0, Math.min(w.bottom, v.bottom) - Math.max(w.top, v.top));
  const area = (r) => Math.max(0, r.width) * Math.max(0, r.height);
  return {
    warp: { top: Math.round(w.top), bottom: Math.round(w.bottom), left: Math.round(w.left), right: Math.round(w.right) },
    video: { top: Math.round(v.top), bottom: Math.round(v.bottom), left: Math.round(v.left), right: Math.round(v.right) },
    overlapArea: Math.round(overlapW * overlapH),
    warpArea: Math.round(area(w)),
    overlapRatio: area(w) > 0 ? Number(((overlapW * overlapH) / area(w)).toFixed(3)) : 0,
    verticalGap: Math.round(v.top - w.bottom),
    canvas: Boolean(warp.querySelector('canvas')),
  };
})()`;

(async () => {
  const targets = await listTargets();
  const main = targets.find((t) => t.type === 'page' && /^app:\/\//.test(t.url || ''));
  const cdp = await connect(main.webSocketDebuggerUrl);
  const r = await cdp.evaluate(PROBE).catch((e) => ({ error: String(e?.message || e) }));
  console.log(JSON.stringify(r, null, 2));
  if (r.overlapRatio !== undefined) {
    if (r.overlapRatio >= 0.99) console.log('\n✅ 工具栏完全浮在视频上');
    else if (r.overlapRatio > 0) console.log(`\n⚠️ 只有 ${(r.overlapRatio * 100).toFixed(0)}% 落在视频上`);
    else console.log(`\n❌ 完全没有浮在视频上（间隔 ${r.verticalGap}px），折射采到的是空白`);
  }
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
