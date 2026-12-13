'use strict';

/**
 * Real screenshot evidence for the missing half of Issues #21 / #22.
 *
 * Earlier checks used computed styles and DOM structure, proving only that layers, groups, and a canvas existed.
 * They could not prove that the result looked right. The user needs the actual visual result, so this script captures the window and saves it as a PNG.
 *
 * The screenshot comes from Electron's `webContents.capturePage`; it is neither a collage nor an illustration.
 * The output path is printed at the end for manual inspection.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const OUT = 'D:\\9_Code_Workspace\\_diag\\vm-shots';

async function capture(cdp, label, file) {
  // Use CDP's `Page.captureScreenshot` instead of `@electron/remote`:
  // The latter is unavailable in Obsidian's plugin context because the module is not exposed; real testing produced
  // "Cannot read properties of undefined (reading 'getCurrentWebContents')"。
  // CDP screenshots capture the renderer's actual output and do not depend on plugin-exposed APIs.
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    .catch((e) => ({ error: String(e?.message || e) }));
  if (shot?.error || !shot?.data) {
    console.log(`❌ ${label}: ${shot?.error || 'no data'}`);
    return null;
  }
  const buf = Buffer.from(shot.data, 'base64');
  fs.mkdirSync(OUT, { recursive: true });
  const full = path.join(OUT, file);
  fs.writeFileSync(full, buf);
  console.log(`✅ ${label} → ${full} (${(buf.length / 1024).toFixed(0)} KB)`);
  return full;
}

(async () => {
  const targets0 = await listTargets();
  const main0 = targets0.find((t) => t.type === 'page' && /^app:\/\//.test(t.url || ''));
  if (!main0) { console.error('没有主窗口'); process.exitCode = 2; return; }

  // Open the settings window first; it may be a separate target, so inspect the target list afterward.
  const boot = await connect(main0.webSocketDebuggerUrl);
  await boot.evaluate(`(() => { app.setting?.open?.(); return true; })()`).catch(() => false);
  await sleep(1500);
  boot.close();

  const targets = await listTargets();
  const main = targets.find((t) => t.type === 'page' && /^app:\/\//.test(t.url || ''));
  const settingsWin = targets.find((t) => t.type === 'page' && /^设置/.test(t.title || ''));
  if (!main) { console.error('没有主窗口'); process.exitCode = 2; return; }

  const cdp = await connect(main.webSocketDebuggerUrl);

  // ---- 1. Home workspace ----
  await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    for (const leaf of app.workspace.getLeavesOfType('video-margin-player')) {
      try { leaf.detach(); } catch (e) { /* ignore */ }
    }
    await p.activateHomeView();
    await new Promise((r) => setTimeout(r, 1200));
    return true;
  })()`);
  const homeShot = await capture(cdp, 'Home 工作台', 'home.png');

  // ---- 2. Toolbar (open a local video and wait for refraction to render) ----
  await cdp.evaluate(`(async () => {
    const file = app.vault.getFiles().find((f) => f.name === '测试视频.mp4');
    if (!file) return false;
    const leaf = app.workspace.getLeaf(true);
    await leaf.setViewState({ type: 'video-margin-player', active: true, state: { source: { kind: 'file', path: file.path } } });
    await app.workspace.revealLeaf(leaf);
    app.workspace.setActiveLeaf(leaf, { focus: true });
    const v = leaf.view.containerEl.querySelector('video');
    if (v) { try { await v.play(); } catch (e) { /* autoplay */ } }
    await new Promise((r) => setTimeout(r, 3000));
    return true;
  })()`);

  // Wait for the refraction canvas to appear (the operation is asynchronous); otherwise the screenshot will show only frosted glass.
  for (let i = 0; i < 15; i += 1) {
    const ok = await cdp.evaluate(`(() => {
      const b = [...document.querySelectorAll('.vm-bar')].find((x) => x.getBoundingClientRect().width > 0);
      return Boolean(b?.querySelector('.vm-glass-warp canvas'));
    })()`).catch(() => false);
    if (ok) break;
    await sleep(500);
  }
  const toolbarShot = await capture(cdp, '悬浮工具栏（含折射）', 'toolbar.png');

  // Check whether the refraction layer was actually painted (structural evidence in addition to the screenshot).
  const glassState = await cdp.evaluate(`(() => {
    const b = [...document.querySelectorAll('.vm-bar')].find((x) => x.getBoundingClientRect().width > 0);
    const c = b?.querySelector('.vm-glass-warp canvas');
    const r = b?.getBoundingClientRect();
    return { canvas: Boolean(c), size: c ? c.width + 'x' + c.height : null, bar: r ? Math.round(r.width) + 'x' + Math.round(r.height) : null };
  })()`).catch(() => ({}));
  console.log('  玻璃状态:', JSON.stringify(glassState));

  // ---- 3. Settings page (separate window; connect to another target) ----
  let settingsShot = null;
  if (settingsWin) {
    const scdp = await connect(settingsWin.webSocketDebuggerUrl);
    await scdp.evaluate(`(() => {
      const items = [...document.querySelectorAll('.vertical-tab-nav-item')];
      const t = items.find((x) => /Video Margin/i.test(x.textContent || ''));
      if (t) t.click();
      return true;
    })()`);
    await sleep(1000);
    settingsShot = await capture(scdp, '设置页（概览）', 'settings-overview.png');

    // Switch to the "Study Notes" theme and capture another screenshot to verify that the pane content actually changes.
    await scdp.evaluate(`(() => {
      const links = [...document.querySelectorAll('.vm-settings-nav-link')];
      const t = links.find((x) => /学习笔记/.test(x.textContent || ''));
      if (t) t.click();
      return true;
    })()`);
    await sleep(700);
    const notesShot = await capture(scdp, '设置页（学习笔记）', 'settings-notes.png');
    scdp.close();
    if (!settingsShot || !notesShot) console.log('  ⚠️ 设置页截图不完整');
  } else {
    console.log('❌ 没有设置窗口（无法截图设置页）');
  }

  console.log('\n截图目录:', OUT);
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
