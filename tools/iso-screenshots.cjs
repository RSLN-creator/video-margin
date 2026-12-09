'use strict';

/**
 * 真实截图取证（#21 / #22 一直缺的那一半）。
 *
 * 之前几轮我用的是"计算样式 + DOM 结构"判据，只能证明"有层次、有分组、有 canvas"，
 * 不能证明"看起来对"。用户要的是实际效果，所以这里真的把窗口截下来存成 PNG。
 *
 * 截图来自 Electron 的 webContents.capturePage，不是拼贴也不是示意。
 * 产出路径打印在最后，供人工查看。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const OUT = 'D:\\9_Code_Workspace\\_diag\\vm-shots';

async function capture(cdp, label, file) {
  // 用 CDP 的 Page.captureScreenshot，而不是 @electron/remote：
  // 后者在 Obsidian 加载的插件上下文里不可用（模块未暴露），实测报
  // "Cannot read properties of undefined (reading 'getCurrentWebContents')"。
  // CDP 截图是渲染进程真实画面，不依赖任何插件可见的 API。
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

  // 先把设置窗口打开（它可能是独立 target，之后再查列表）
  const boot = await connect(main0.webSocketDebuggerUrl);
  await boot.evaluate(`(() => { app.setting?.open?.(); return true; })()`).catch(() => false);
  await sleep(1500);
  boot.close();

  const targets = await listTargets();
  const main = targets.find((t) => t.type === 'page' && /^app:\/\//.test(t.url || ''));
  const settingsWin = targets.find((t) => t.type === 'page' && /^设置/.test(t.title || ''));
  if (!main) { console.error('没有主窗口'); process.exitCode = 2; return; }

  const cdp = await connect(main.webSocketDebuggerUrl);

  // ---- 1. Home 工作台 ----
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

  // ---- 2. 工具栏（打开本地视频，等折射画出来） ----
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

  // 等折射 canvas 真的出现（异步），否则截到的是毛玻璃
  for (let i = 0; i < 15; i += 1) {
    const ok = await cdp.evaluate(`(() => {
      const b = [...document.querySelectorAll('.vm-bar')].find((x) => x.getBoundingClientRect().width > 0);
      return Boolean(b?.querySelector('.vm-glass-warp canvas'));
    })()`).catch(() => false);
    if (ok) break;
    await sleep(500);
  }
  const toolbarShot = await capture(cdp, '悬浮工具栏（含折射）', 'toolbar.png');

  // 是否真的画了折射层（截图之外的结构证据）
  const glassState = await cdp.evaluate(`(() => {
    const b = [...document.querySelectorAll('.vm-bar')].find((x) => x.getBoundingClientRect().width > 0);
    const c = b?.querySelector('.vm-glass-warp canvas');
    const r = b?.getBoundingClientRect();
    return { canvas: Boolean(c), size: c ? c.width + 'x' + c.height : null, bar: r ? Math.round(r.width) + 'x' + Math.round(r.height) : null };
  })()`).catch(() => ({}));
  console.log('  玻璃状态:', JSON.stringify(glassState));

  // ---- 3. 设置页（独立窗口，要连另一个 target） ----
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

    // 切到"学习笔记"主题再截一张，证明分栏真的换内容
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
