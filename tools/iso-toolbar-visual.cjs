'use strict';

/**
 * Real-geometry inspection of the floating toolbar (#22).
 *
 * The user's requirements are specific:
 *   - No text field may overflow its container.
 *   - The time increment/decrement controls must not draw a separate box around the center value.
 *   - The bottom glass effect must use real refraction, not ordinary blur.
 *
 * These are all **computed-style and geometry** requirements that cannot be verified from source alone. Read the actual
 * 'getBoundingClientRect' and 'getComputedStyle' values and validate each requirement.
 * Safety boundary: connect only to the isolated vault.
 */

const path = require('node:path');
const fs = require('node:fs');
const { listTargets, pickMainTarget, connect, sleep } = require('./cdp-real-course.cjs');

const VIDEO = '测试视频.mp4';

(async () => {
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok: Boolean(ok), detail });
    console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  };

  // Open the plugin's own player view so that the toolbar is mounted.
  // Remove any existing player leaf first. Reusing an old leaf does not call 'mount()' again,
  // so the mount-time glass refraction is not triggered. That indicates the probe did not run, not a product defect.
  const opened = await cdp.evaluate(`(async () => {
    const file = app.vault.getFiles().find((f) => f.name === ${JSON.stringify(VIDEO)});
    if (!file) return { ok: false, reason: 'vault 里没有测试视频' };
    const p = app.plugins.plugins['video-margin'];
    // Remove the existing media view so it can mount again.
    for (const leaf of app.workspace.getLeavesOfType('video-margin-player')) {
      try { leaf.detach(); } catch (e) { /* some cannot be closed */ }
    }
    await new Promise((r) => setTimeout(r, 600));
    const leaf = app.workspace.getLeaf(true);
    await leaf.setViewState({ type: 'video-margin-player', active: true, state: { source: { kind: 'file', path: file.path } } });
    await app.workspace.revealLeaf(leaf);
    app.workspace.setActiveLeaf(leaf, { focus: true });
    const v = leaf.view.containerEl.querySelector('video');
    if (v) { try { await v.play(); } catch (e) { /* autoplay policy */ } }
    await new Promise((r) => setTimeout(r, 2500));
    return { ok: Boolean(leaf.view.containerEl.querySelector('.vm-bar')) };
  })()`).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
  check('打开播放器视图', opened.ok, opened.ok ? '' : opened.reason);

  // Wait until the toolbar appears **and is measurable**. With multiple tabs, a hidden player view may appear first;
  // its '.vm-bar' has zero dimensions, which would make a zero-geometry result look like missing styles.
  for (let i = 0; i < 20; i += 1) {
    const ready = await cdp.evaluate(
      `(() => { const bs = [...document.querySelectorAll('.vm-bar')]; return bs.some((b) => b.getBoundingClientRect().width > 0); })()`,
    ).catch(() => false);
    if (ready) break;
    await sleep(600);
  }

  // ---- 1. Stepper: the center value must not have its own border ----
  const stepper = await cdp.evaluate(`(() => {
    const bar = [...document.querySelectorAll('.vm-bar')].find((b) => b.getBoundingClientRect().width > 0) ?? document.querySelector('.vm-bar');
    if (!bar) return { error: 'no .vm-bar' };
    const step = bar.querySelector('.vm-step');
    if (!step) return { error: 'no .vm-step' };
    const val = step.querySelector('.vm-step-val');
    const minus = step.querySelector('.vm-step-btn');
    if (!val) return { error: 'no .vm-step-val' };
    const cs = getComputedStyle(val);
    const stepCs = getComputedStyle(step);
    return {
      valBorder: cs.borderTopWidth + '|' + cs.borderLeftWidth,
      valBackground: cs.backgroundColor,
      valBoxShadow: cs.boxShadow,
      valRadius: cs.borderRadius,
      stepBackground: stepCs.backgroundColor,
      stepBorder: stepCs.borderTopWidth,
      stepBoxShadow: stepCs.boxShadow,
      valText: val.textContent,
      valWidth: val.getBoundingClientRect().width,
      hasMinus: Boolean(minus),
    };
  })()`).catch((e) => ({ error: String(e?.message || e) }));

  if (stepper.error) check('读取步进器样式', false, stepper.error);
  else {
    const transparentBg = /rgba\(0, 0, 0, 0\)|transparent/.test(stepper.valBackground);
    const noBorder = stepper.valBorder === '0px|0px';
    const noShadow = stepper.valBoxShadow === 'none';
    check('时间中间数字未被单独框起', transparentBg && noBorder && noShadow,
      `bg=${stepper.valBackground} border=${stepper.valBorder} shadow=${stepper.valBoxShadow}`);
    check('步进器容器本身也没有独立底板',
      /rgba\(0, 0, 0, 0\)|transparent/.test(stepper.stepBackground) && stepper.stepBoxShadow === 'none',
      `stepBg=${stepper.stepBackground} stepShadow=${stepper.stepBoxShadow}`);
  }

  // ---- 2. Text overflow: no text node may extend beyond its container ----
  const overflow = await cdp.evaluate(`(() => {
    const bar = [...document.querySelectorAll('.vm-bar')].find((b) => b.getBoundingClientRect().width > 0) ?? document.querySelector('.vm-bar');
    if (!bar) return { error: 'no bar' };
    const issues = [];
    const barRect = bar.getBoundingClientRect();
    for (const el of bar.querySelectorAll('button, span, i')) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // The element overflows its container horizontally.
      if (r.right > barRect.right + 1 || r.left < barRect.left - 1) {
        issues.push({ cls: el.className, kind: 'outside-bar', right: Math.round(r.right - barRect.right), left: Math.round(barRect.left - r.left) });
      }
      // The content is wider than its element ('scrollWidth' exceeds 'clientWidth' and no ellipsis is applied).
      if (el.scrollWidth > el.clientWidth + 2 && !/ellipsis/.test(cs.textOverflow)) {
        issues.push({ cls: el.className, kind: 'text-overflow', scroll: el.scrollWidth, client: el.clientWidth });
      }
    }
    return { barWidth: Math.round(barRect.width), barHeight: Math.round(barRect.height), issues, count: bar.querySelectorAll('button, span, i').length };
  })()`).catch((e) => ({ error: String(e?.message || e) }));

  if (overflow.error) check('读取文本溢出', false, overflow.error);
  else {
    check('工具栏内无文本溢出容器', overflow.issues.length === 0,
      overflow.issues.length ? JSON.stringify(overflow.issues.slice(0, 5)) : `检查了 ${overflow.count} 个元素，bar=${overflow.barWidth}×${overflow.barHeight}`);
  }

  // ---- 3. Glass effect: a warp layer must exist and actually distort the background ----
  // Refraction is asynchronous (capture a frame, then paint the canvas), so wait for it to finish before asserting;
  // measuring immediately would see an empty warp layer that has not been painted yet, which is not a defect.
  for (let i = 0; i < 20; i += 1) {
    const painted = await cdp.evaluate(`(() => {
      const bs = [...document.querySelectorAll('.vm-bar')].filter((b) => b.getBoundingClientRect().width > 0);
      return bs.some((b) => b.querySelector('.vm-glass-warp canvas'));
    })()`).catch(() => false);
    if (painted) break;
    await sleep(500);
  }

  const glass = await cdp.evaluate(`(() => {
    const bar = [...document.querySelectorAll('.vm-bar')].find((b) => b.getBoundingClientRect().width > 0) ?? document.querySelector('.vm-bar');
    if (!bar) return { error: 'no bar' };
    const style = bar.dataset.style;
    const warp = bar.querySelector('.vm-glass-warp');
    const lens = bar.querySelector('.vm-lens');
    const barCs = getComputedStyle(bar);
    let warpCs = null;
    let hasCanvas = false;
    if (warp) {
      warpCs = getComputedStyle(warp);
      hasCanvas = Boolean(warp.querySelector('canvas'));
    }
    return {
      style,
      hasWarp: Boolean(warp),
      hasLens: Boolean(lens),
      hasCanvas,
      barBackdrop: barCs.backdropFilter,
      warpBackdrop: warpCs ? warpCs.backdropFilter : null,
      warpFilter: warpCs ? warpCs.filter : null,
      warpOverflow: warpCs ? warpCs.overflow : null,
      barBackground: barCs.backgroundColor,
    };
  })()`).catch((e) => ({ error: String(e?.message || e) }));

  if (glass.error) check('读取玻璃材质', false, glass.error);
  else {
    check('玻璃有独立折射层（warp）', glass.hasWarp && glass.hasLens,
      `warp=${glass.hasWarp} lens=${glass.hasLens}`);
    // Real refraction requires a filter on the warp layer or actual canvas sampling; ordinary 'backdrop-filter' blur does not count.
    const realRefraction = glass.hasCanvas || Boolean(glass.warpFilter && glass.warpFilter !== 'none');
    check('折射层是真实处理而非普通模糊', realRefraction,
      `canvas=${glass.hasCanvas} filter=${glass.warpFilter} warpBackdrop=${glass.warpBackdrop}`);
    check('容器本身不再整块刷 backdrop-filter（否则像实心板）',
      !glass.barBackdrop || glass.barBackdrop === 'none',
      `barBackdrop=${glass.barBackdrop}`);
  }

  // Cleanup.
  await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    for (const v of p.media.allMediaViews()) {
      const bar = v.containerEl.querySelector('.vm-bar');
      const s = [...p.sessions.values()].find((x) => x.bar === bar);
      if (s) { p.destroy(s); p.sessions.delete(s.id); }
      v.leaf?.detach?.();
    }
    return true;
  })()`).catch(() => false);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  const outPath = path.join('D:\\9_Code_Workspace\\_diag', `vm-toolbar-visual-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), stepper, overflow, glass, results }, null, 2), 'utf8');
  console.log('报告：' + outPath);
  if (failed.length) process.exitCode = 1;
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
