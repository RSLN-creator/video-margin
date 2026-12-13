'use strict';

/**
 * Continuous check of glass refraction (no cleanup, no tab close, so persistence stays observable).
 *
 * Key criterion: does the refraction layer still exist **while the pointer is not over the toolbar**?
 * That distinction is the crux of "Liquid Glass" versus plain blur:
 * if refraction only happens on hover, what people normally see is just CSS blur.
 */

const { listTargets, pickMainTarget, connect, sleep } = require('./cdp-real-course.cjs');

const OPEN = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  const file = app.vault.getFiles().find((f) => f.name === '测试视频.mp4');
  for (const leaf of app.workspace.getLeavesOfType('video-margin-player')) {
    try { leaf.detach(); } catch (e) { /* ignore */ }
  }
  await new Promise((r) => setTimeout(r, 500));
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({ type: 'video-margin-player', active: true, state: { source: { kind: 'file', path: file.path } } });
  await app.workspace.revealLeaf(leaf);
  app.workspace.setActiveLeaf(leaf, { focus: true });
  const v = leaf.view.containerEl.querySelector('video');
  if (v) { try { await v.play(); } catch (e) { /* autoplay */ } }
  return { ok: true };
})()`;

const SAMPLE = `(() => {
  const bars = [...document.querySelectorAll('.vm-bar')].filter((b) => b.getBoundingClientRect().width > 0);
  const bar = bars[0] ?? null;
  if (!bar) return { hasBar: false };
  const s = [...app.plugins.plugins['video-margin'].sessions.values()].find((x) => x.bar === bar) ?? null;
  const canvas = bar.querySelector('.vm-glass-warp canvas');
  return {
    hasBar: true,
    canvas: Boolean(canvas),
    canvasSize: canvas ? canvas.width + 'x' + canvas.height : null,
    hoverBar: s?.hoverBar ?? null,
    capture: Boolean(s?.glassCapture),
  };
})()`;

(async () => {
  const page = pickMainTarget(await listTargets());
  const cdp = await connect(page.webSocketDebuggerUrl);
  console.log('打开:', JSON.stringify(await cdp.evaluate(OPEN).catch((e) => ({ error: String(e?.message || e) }))));

  const samples = [];
  for (let i = 0; i < 8; i += 1) {
    await sleep(900);
    const s = await cdp.evaluate(SAMPLE).catch((e) => ({ error: String(e?.message || e) }));
    samples.push({ t: (i + 1) * 900, ...s });
  }
  console.log(JSON.stringify(samples, null, 2));

  const painted = samples.filter((s) => s.canvas).length;
  const withoutHover = samples.filter((s) => s.canvas && s.hoverBar === false).length;
  console.log(`\n有折射层的采样：${painted}/${samples.length}`);
  console.log(`其中鼠标不在工具栏上仍有折射：${withoutHover}/${samples.length}`);
  if (painted === 0 || withoutHover === 0) {
    console.log('❌ 常驻折射未成立');
    process.exitCode = 1;
  } else {
    console.log('✅ 折射在非悬停状态下常驻');
  }
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
