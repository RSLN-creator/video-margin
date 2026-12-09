'use strict';

/**
 * 设置页视觉缺陷量化（Issue #88 第二轮，只读）。
 *
 * 用户点名的每一类问题都变成可测数字，避免"我觉得难看"式的扯皮：
 *   - 标题/导航/卡片是否同宽同左边缘（对不齐 = 视觉散）
 *   - 设置项名称与控件是否顶对齐（错位 = "文字对齐问题"）
 *   - 说明文字是否被控件挤成窄列
 *   - 分隔线有几套（1px/0.5px、dashed/solid 混用 = "线隔开有问题"）
 *   - 提示词 textarea 的实际宽度与可见高度
 *   - 折叠组看起来是否像一个整体
 *
 * 安全边界：只连隔离库；只读，不改任何可见状态。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const OUT = 'D:\\9_Code_Workspace\\_diag\\vm-settings-shots';

const PROBE = `(() => {
  const root = document.querySelector('.vm-settings');
  if (!root) return { error: 'no .vm-settings' };
  const r2 = (v) => Math.round(v * 10) / 10;
  const box = (el) => { const r = el.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; };
  const panel = [...root.querySelectorAll('.vm-settings-panel')].find((p) => !p.hidden && p.style.display !== 'none');
  if (!panel) return { error: 'no panel' };

  const h2 = root.querySelector('h2');
  const lead = root.querySelector('.vm-settings-lead');
  const nav = root.querySelector('.vm-settings-nav');
  const secTitle = panel.querySelector('.vm-settings-section-title');
  const groups = [...panel.querySelectorAll('.vm-settings-group')];
  const items = [...panel.querySelectorAll('.setting-item')];

  // 左边缘与宽度一致性：标题、导航、分区、内容
  const edges = {
    h2: h2 ? box(h2) : null,
    lead: lead ? box(lead) : null,
    nav: nav ? box(nav) : null,
    sectionTitle: secTitle ? box(secTitle) : null,
    firstGroup: groups[0] ? box(groups[0]) : null,
    firstItem: items[0] ? box(items[0]) : null,
  };

  // 名称与控件顶对齐偏差
  const align = items.map((item) => {
    const name = item.querySelector('.setting-item-name');
    const ctrl = item.querySelector('.setting-item-control');
    const desc = item.querySelector('.setting-item-description');
    if (!name || !ctrl) return null;
    const nb = box(name); const cb = box(ctrl); const ib = box(item);
    return {
      name: name.textContent.trim().slice(0, 20),
      offset: Math.round(cb.t - nb.t),
      nameW: nb.w, ctrlW: cb.w,
      descW: desc ? box(desc).w : null,
      itemW: ib.w,
    };
  }).filter(Boolean);

  // 分隔线谱系：统计各元素上/下边框的宽度与样式
  const borders = {};
  for (const el of panel.querySelectorAll('*')) {
    const cs = getComputedStyle(el);
    for (const side of ['Top', 'Bottom']) {
      const w = cs['border' + side + 'Width'];
      const st = cs['border' + side + 'Style'];
      const col = cs['border' + side + 'Color'];
      if (w !== '0px' && st !== 'none') {
        const key = w + ' ' + st + ' ' + col;
        borders[key] = (borders[key] || 0) + 1;
      }
    }
  }

  // 提示词区
  const ta = panel.querySelector('textarea');
  const pre = panel.querySelector('.vm-preference-text');
  const preview = panel.querySelector('.vm-preference-preview');
  const prompt = ta ? {
    w: box(ta).w, h: box(ta).h, rows: ta.rows,
    parentW: ta.closest('.setting-item-control') ? box(ta.closest('.setting-item-control')).w : null,
    itemW: ta.closest('.setting-item') ? box(ta.closest('.setting-item')).w : null,
    zoom: devicePixelRatio,
  } : null;

  // 折叠组是否像一个整体（有无外框/背景，summary 与新内容之间是否有分隔）
  const collapsible = [...panel.querySelectorAll('.vm-settings-group-collapsible')].map((d) => {
    const cs = getComputedStyle(d);
    const sum = d.querySelector('summary');
    return {
      label: sum?.textContent.trim(),
      border: cs.borderTopWidth + ' ' + cs.borderTopStyle,
      radius: cs.borderTopLeftRadius,
      bg: cs.backgroundColor,
      sumH: sum ? Math.round(sum.getBoundingClientRect().height) : null,
      gapToNext: null,
    };
  });

  return {
    ok: true,
    title: secTitle ? secTitle.textContent.trim() : null,
    rootW: box(root).w,
    winW: window.innerWidth,
    edges,
    align,
    borderVariants: borders,
    prompt, previewW: preview ? box(preview).w : null,
    preH: pre ? box(pre).h : null,
    collapsible,
    groupCount: groups.length,
    itemCount: items.length,
  };
})()`;

(async () => {
  const settingTarget = (await listTargets()).find((t) => t.type === 'page' && /^设置/.test(t.title || ''));
  if (!settingTarget) { console.error('没有设置窗口'); process.exitCode = 2; return; }
  const cdp = await connect(settingTarget.webSocketDebuggerUrl);

  const mainTarget = (await listTargets()).find((t) => t.type === 'page' && /^app:\/\//.test(t.url || ''));
  const mainCdp = mainTarget ? await connect(mainTarget.webSocketDebuggerUrl) : null;
  const vault = mainCdp ? await mainCdp.evaluate(`app.vault.getName()`).catch(() => '?') : '?';
  mainCdp?.close();
  if (vault !== 'vm-isolated-vault') { console.error(`拒绝：${vault}`); process.exitCode = 1; cdp.close(); return; }

  const tabs = await cdp.evaluate(`(() => [...document.querySelectorAll('.vm-settings-nav-link')].map((x, i) => ({ i, text: x.textContent.trim() })))()`).catch(() => []);
  const report = {};
  for (const tab of tabs) {
    await cdp.evaluate(`(() => { document.querySelectorAll('.vm-settings-nav-link')[${tab.i}].click(); return true; })()`).catch(() => null);
    await sleep(600);
    // 高级主题：展开全部分组，才能量到内容
    await cdp.evaluate(`(() => { for (const d of document.querySelectorAll('.vm-settings-group-collapsible')) d.open = true; return true; })()`);
    await sleep(400);
    report[tab.text] = await cdp.evaluate(PROBE).catch((e) => ({ error: e.message }));
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'defects.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(report, null, 2).slice(0, 6000));
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
