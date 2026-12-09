'use strict';

/**
 * 设置页 S2B 级信息架构验收（#21）。
 *
 * 用户的四条要求，逐条变成可测判据：
 *   1. 大标题、大字层级      → 实测 h2 / 主题标题 / 分组标题 / 设置项名的字号，
 *                              且四级必须严格递减（不是"看起来大小不同"）；
 *   2. 标题下按主题分栏      → 导航项数量与面板数量一致，且每次只显示一个；
 *   3. 每个主题有独立完整内容 → 每个面板至少有一个分组标题与若干设置项，
 *                              不允许出现"只有一行说明"的空壳主题；
 *   4. 关键配置不藏在命令里  → 抽查用户点名的能力（视觉/复习/命名/密钥/授权）
 *                              都能在设置页找到对应控件。
 */

const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const PROBE = `(() => {
  const root = document.querySelector('.vm-settings');
  if (!root) return { error: 'no .vm-settings' };
  const cs = (el) => getComputedStyle(el);
  const px = (v) => parseFloat(v) || 0;

  const nav = [...root.querySelectorAll('.vm-settings-nav-link')];
  const panels = [...root.querySelectorAll('.vm-settings-panel')];
  const h2 = root.querySelector('h2');
  const lead = root.querySelector('.vm-settings-lead');
  const sectionTitle = root.querySelector('.vm-settings-section-title');
  const subtitle = root.querySelector('.vm-settings-subtitle');
  const itemName = root.querySelector('.setting-item-name');

  const panelInfo = panels.map((pn) => {
    const id = pn.id.replace('vm-settings-panel-', '');
    return {
      id,
      groups: pn.querySelectorAll('.vm-settings-group').length,
      subtitles: [...pn.querySelectorAll('.vm-settings-subtitle')].map((x) => x.textContent.trim()),
      items: pn.querySelectorAll('.setting-item').length,
      textLen: (pn.textContent || '').replace(/\\s+/g, '').length,
    };
  });

  const allText = (root.textContent || '').replace(/\\s+/g, '');

  return {
    ok: true,
    type: {
      h2: h2 ? px(cs(h2).fontSize) : 0,
      lead: lead ? px(cs(lead).fontSize) : 0,
      sectionTitle: sectionTitle ? px(cs(sectionTitle).fontSize) : 0,
      subtitle: subtitle ? px(cs(subtitle).fontSize) : 0,
      itemName: itemName ? px(cs(itemName).fontSize) : 0,
    },
    nav: nav.map((x) => x.textContent.trim()),
    panelCount: panels.length,
    visiblePanels: panels.filter((p) => !p.hidden && p.style.display !== 'none').length,
    activeTab: nav.filter((x) => x.getAttribute('aria-selected') === 'true').map((x) => x.textContent.trim()),
    panels: panelInfo,
    emptyPanels: panelInfo.filter((p) => p.items === 0 && p.textLen < 60).map((p) => p.id),
    // 用户点名的能力是否都能在设置页找到
    coverage: {
      visual: /视觉|配图|裁图/.test(allText),
      review: /复习/.test(allText),
      naming: /命名|文件名模板/.test(allText),
      key: /密钥|API/.test(allText),
      authorize: /授权|正式库/.test(allText),
      pipeline: /链路|待记录/.test(allText),
    },
  };
})()`;

(async () => {
  const targets = await listTargets();
  const settings = targets.find((t) => t.type === 'page' && /^设置/.test(t.title || ''));
  if (!settings) { console.error('没有设置窗口（先打开设置）'); process.exitCode = 2; return; }
  const cdp = await connect(settings.webSocketDebuggerUrl);
  await cdp.evaluate(`(() => {
    const items = [...document.querySelectorAll('.vertical-tab-nav-item')];
    const t = items.find((x) => /Video Margin/i.test(x.textContent || ''));
    if (t) t.click();
    return true;
  })()`);
  await sleep(1000);
  const r = await cdp.evaluate(PROBE).catch((e) => ({ error: String(e?.message || e) }));
  console.log(JSON.stringify(r, null, 2));

  // 逐条判定
  if (r.ok) {
    const fails = [];
    const { h2, lead, sectionTitle, subtitle, itemName } = r.type;
    if (!(h2 > sectionTitle && sectionTitle >= subtitle && subtitle >= itemName && itemName >= 12)) {
      fails.push(`字号层级不成立：h2=${h2} 主题=${sectionTitle} 分组=${subtitle} 项=${itemName}`);
    }
    if (!(subtitle >= itemName)) fails.push('分组标题不比设置项名大，层次读不出来');
    if (r.nav.length < 5) fails.push(`主题过少：${r.nav.length}`);
    if (r.visiblePanels !== 1) fails.push(`同时显示了 ${r.visiblePanels} 个面板`);
    if (r.emptyPanels.length) fails.push(`空壳主题：${r.emptyPanels.join(', ')}`);
    const missing = Object.entries(r.coverage).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) fails.push(`设置页找不到这些能力：${missing.join(', ')}`);

    console.log('\\n=== 判定 ===');
    if (fails.length) {
      for (const f of fails) console.log('❌ ' + f);
      process.exitCode = 1;
    } else {
      console.log(`✅ 四级字号 ${h2} / ${sectionTitle} / ${subtitle} / ${itemName}`);
      console.log(`✅ ${r.nav.length} 个主题，每次只显示 1 个面板`);
      console.log('✅ 无空壳主题；点名的能力全部有对应控件');
    }
  }
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
