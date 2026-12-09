'use strict';

/**
 * 设置页逐主题真机取证（Issue #88 第二轮）。
 *
 * 与 iso-ui-audit.cjs 的分工：那个脚本证明"两套主题 × 三档缩放都几何干净"，
 * 这个脚本回答用户实际提的问题——**每一块长什么样**。它按主题逐个切过去，
 * 截图 + 量出每一块的几何（标题层级、控件宽度、输入框尺寸、行间分隔、
 * 文字是否溢出容器），用于定位"哪一块难看"而不是笼统说"不够高级"。
 *
 * 安全边界：只连隔离库 vm-isolated-vault。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const OUT = 'D:\\9_Code_Workspace\\_diag\\vm-settings-shots';

async function shot(cdp, file) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    .catch((e) => ({ error: String(e?.message || e) }));
  if (!r?.data) return { ok: false, error: r?.error };
  fs.mkdirSync(OUT, { recursive: true });
  const full = path.join(OUT, file);
  fs.writeFileSync(full, Buffer.from(r.data, 'base64'));
  return { ok: true, file: full, bytes: fs.statSync(full).size };
}

/** 量当前可见面板的块级几何。 */
const PANEL_PROBE = `(() => {
  const root = document.querySelector('.vm-settings');
  if (!root) return { error: 'no .vm-settings' };
  const px = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
  const panel = [...root.querySelectorAll('.vm-settings-panel')].find((p) => !p.hidden && p.style.display !== 'none');
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), left: Math.round(r.left) };
  };
  const rootW = Math.round(root.getBoundingClientRect().width);

  // 导航条：用户问"这块区域为什么被固定了"
  const nav = root.querySelector('.vm-settings-nav');
  const navCs = nav ? getComputedStyle(nav) : null;
  const navLinks = nav ? [...nav.querySelectorAll('.vm-settings-nav-link')] : [];

  // 设置项：名称/说明/控件三列的对齐与宽度
  const items = panel ? [...panel.querySelectorAll('.setting-item')].map((item) => {
    const name = item.querySelector('.setting-item-name');
    const desc = item.querySelector('.setting-item-description');
    const ctrl = item.querySelector('.setting-item-control');
    const b = box(item);
    const nb = name ? box(name) : null;
    const cb = ctrl ? box(ctrl) : null;
    return {
      name: name ? name.textContent.trim().slice(0, 24) : null,
      w: b.w,
      nameW: nb ? nb.w : null,
      descH: desc ? Math.round(desc.getBoundingClientRect().height) : null,
      descScrollH: desc ? desc.scrollHeight : null,
      ctrlW: cb ? cb.w : null,
      ctrlTop: cb ? cb.top : null,
      itemTop: b.top,
      // 控件顶边与名称顶边是否对齐（对不齐就是"文字对齐问题"的来源）
      alignOffset: nb && cb ? Math.round(cb.top - nb.top) : null,
      border: getComputedStyle(item).borderTopWidth,
    };
  }) : [];

  // 输入类控件尺寸
  const inputs = panel ? [...panel.querySelectorAll('textarea, input[type="text"], input[type="password"], select')].map((el) => {
    const b = box(el);
    const cs = getComputedStyle(el);
    return { tag: el.tagName, cols: el.cols || null, rows: el.rows || null, w: b.w, h: b.h, font: cs.fontSize, overflowX: cs.overflowX };
  }) : [];

  // 文本溢出容器（真实内容被裁）
  const clipped = panel ? [...panel.querySelectorAll('*')].filter((el) => {
    if (el.clientWidth <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.overflowX === 'visible') return false;
    return el.scrollWidth - el.clientWidth > 2;
  }).map((el) => ({ cls: [...el.classList].join('.').slice(0, 40), over: el.scrollWidth - el.clientWidth })).slice(0, 8) : [];

  return {
    ok: true,
    rootW,
    title: panel ? (panel.querySelector('.vm-settings-section-title')?.textContent || '').trim() : null,
    nav: nav ? {
      position: navCs.position,
      top: navCs.top,
      sticky: navCs.top !== 'auto',
      h: Math.round(nav.getBoundingClientRect().height),
      linkCount: navLinks.length,
      rows: (() => {
        const tops = [...new Set(navLinks.map((el) => Math.round(el.getBoundingClientRect().top)))];
        return tops.length;
      })(),
      linkW: navLinks.map((el) => Math.round(el.getBoundingClientRect().width)),
    } : null,
    itemCount: items.length,
    items,
    inputs,
    clipped,
  };
})()`;

(async () => {
  const settingTarget = (await listTargets()).find((t) => t.type === 'page' && /^设置/.test(t.title || ''));
  if (!settingTarget) { console.error('没有设置窗口'); process.exitCode = 2; return; }
  const cdp = await connect(settingTarget.webSocketDebuggerUrl);

  /*
   * 库名校验必须在主窗口做。
   *
   * 设置窗口是独立的 about:blank 目标，它的上下文里没有 `app`——
   * 在这里读库名只会拿到 undefined，然后被"拒绝"分支挡掉。
   * 这是一个会静默让验收脚本失效的坑（tools/reload-plugin.cjs 也踩过）。
   */
  const mainTarget = (await listTargets()).find((t) => t.type === 'page' && /^app:\/\//.test(t.url || ''));
  const mainCdp = mainTarget ? await connect(mainTarget.webSocketDebuggerUrl) : null;
  const vault = mainCdp ? await mainCdp.evaluate(`app.vault.getName()`).catch(() => '?') : '?';
  mainCdp?.close();
  if (vault !== 'vm-isolated-vault') {
    console.error(`拒绝：当前库是 ${vault}，只允许 vm-isolated-vault`);
    process.exitCode = 1; cdp.close(); return;
  }

  // 复位：1.0 缩放 + 浅色 + 宽窗口
  await cdp.evaluate(`(async () => {
    const { webFrame, remote } = require('electron');
    webFrame.setZoomFactor(1);
    remote.getCurrentWindow().setSize(1500, 980);
    document.body.classList.remove('theme-dark', 'theme-light');
    document.body.classList.add('theme-light');
    await new Promise((r) => setTimeout(r, 600));
    return true;
  })()`).catch(() => null);
  await sleep(700);

  await cdp.evaluate(`(() => {
    const items = [...document.querySelectorAll('.vertical-tab-nav-item')];
    const t = items.find((x) => /Video Margin/i.test(x.textContent || ''));
    if (t) t.click();
    return true;
  })()`).catch(() => null);
  await sleep(900);

  const tabs = await cdp.evaluate(`(() => [...document.querySelectorAll('.vm-settings-nav-link')].map((x, i) => ({ i, text: x.textContent.trim() })))()`)
    .catch(() => []);

  const report = { vault, startedAt: new Date().toISOString(), tabs, panels: [], shots: [] };
  for (const tab of tabs) {
    await cdp.evaluate(`(() => { document.querySelectorAll('.vm-settings-nav-link')[${tab.i}].click(); return true; })()`).catch(() => null);
    await sleep(700);
    const probe = await cdp.evaluate(PANEL_PROBE).catch((e) => ({ error: e.message }));
    report.panels.push({ tab: tab.text, ...probe });
    report.shots.push({ tab: tab.text, ...(await shot(cdp, `panel-${tab.i}.png`)) });
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`主题 ${tabs.length} 个，截图 ${report.shots.filter((s) => s.ok).length} 张 → ${OUT}`);
  for (const p of report.panels) {
    console.log(`\n[${p.tab}] rootW=${p.rootW} items=${p.itemCount} navLinks=${p.nav?.linkCount} navRows=${p.nav?.rows} navSticky=${p.nav?.sticky}`);
    if (p.clipped?.length) console.log('  clipped:', JSON.stringify(p.clipped));
    if (p.inputs?.length) console.log('  inputs:', JSON.stringify(p.inputs));
  }
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
