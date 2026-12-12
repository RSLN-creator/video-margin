'use strict';

/**
 * Capture the real Video Margin settings surface through Obsidian's debugging
 * target. The audit covers light/dark themes and wide/medium/narrow viewports,
 * and records measurable overflow/alignment failures alongside screenshots.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  listTargets,
  pickMainTarget,
  pickSettingsTarget,
  connect,
  sleep,
} = require('./cdp-real-course.cjs');

const OUT = path.resolve(
  process.argv.find((value) => value.startsWith('--out='))?.slice('--out='.length)
  || path.join(__dirname, '..', '_diag', 'settings-baseline'),
);
const VIEWPORTS = [
  { name: 'wide', width: 960, height: 820 },
  { name: 'medium', width: 720, height: 820 },
  { name: 'narrow', width: 520, height: 820 },
];
const THEMES = ['light', 'dark'];

async function openPluginSettings() {
  const mainTarget = pickMainTarget(await listTargets());
  if (!mainTarget) throw new Error('Obsidian debugging target not found');
  const cdp = await connect(mainTarget.webSocketDebuggerUrl);
  const state = await cdp.evaluate(`(async()=>{
    const id = 'video-margin';
    if (!await app.plugins.isEnabled(id)) {
      throw new Error('Video Margin must be enabled before running this read-only audit');
    }
    app.setting.open();
    app.setting.openTabById(id);
    return { vault: app.vault.getName() };
  })()`);
  cdp.close();
  await sleep(1200);
  return state;
}

async function settingsCdp() {
  const target = pickSettingsTarget(await listTargets());
  if (!target) throw new Error('Settings target did not open');
  return connect(target.webSocketDebuggerUrl);
}

function readMetrics(tabId) {
  return `(async()=>{
    const tab = document.querySelector('[data-vm-settings-tab="${tabId}"]')
      || [...document.querySelectorAll('.vm-settings-nav-link')].find((el) => el.id === 'vm-settings-tab-${tabId}');
    if (tab) tab.click();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const panelId = 'vm-settings-panel-${tabId}';
    const panel = document.getElementById(panelId);
    const nav = document.querySelector('.vm-settings-nav');
    const rows = [...(panel?.querySelectorAll('.setting-item') || [])];
    const groups = [...(panel?.querySelectorAll('.vm-settings-group') || [])];
    const visibleTabs = [...document.querySelectorAll('.vm-settings-nav-link')]
      .filter((el) => el.getBoundingClientRect().width > 0);
    const navRows = new Set(visibleTabs.map((el) => Math.round(el.getBoundingClientRect().top))).size;
    const overflow = rows.flatMap((row, index) => {
      const name = row.querySelector('.setting-item-name')?.textContent?.trim() || '';
      const rect = row.getBoundingClientRect();
      const control = row.querySelector('.setting-item-control');
      const info = row.querySelector('.setting-item-info');
      const controlRect = control?.getBoundingClientRect();
      const infoRect = info?.getBoundingClientRect();
      return [
        controlRect && controlRect.right > rect.right + 1 ? { index, name, part: 'control-right' } : null,
        infoRect && infoRect.right > rect.right + 1 ? { index, name, part: 'info-right' } : null,
      ].filter(Boolean);
    });
    const promptRow = rows.find((row) => row.classList.contains('vm-setting-wide'));
    return {
      tabId: '${tabId}',
      activeTab: tab?.textContent?.trim() || null,
      panelVisible: Boolean(panel && !panel.hidden),
      navRows,
      navOverflow: Boolean(nav && nav.scrollWidth > nav.clientWidth + 1),
      pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      groups: groups.length,
      firstGroupBorder: groups[0] ? getComputedStyle(groups[0]).borderTopWidth : null,
      rows: rows.length,
      overflow,
      promptWidth: promptRow?.querySelector('textarea')?.getBoundingClientRect().width || null,
      promptRowClasses: promptRow?.className || null,
    };
  })()`;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const state = await openPluginSettings();
  const cdp = await settingsCdp();
  const results = [];
  try {
    await cdp.send('Page.enable');
    for (const viewport of VIEWPORTS) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      for (const theme of THEMES) {
        await cdp.evaluate(`(()=>{
          document.body.classList.toggle('theme-dark', ${theme === 'dark'});
          document.body.classList.toggle('theme-light', ${theme === 'light'});
        })()`);
        await sleep(100);
        const tabs = await cdp.evaluate(`[...document.querySelectorAll('.vm-settings-nav-link')]
          .map((el) => ({ id: el.id.replace('vm-settings-tab-', ''), label: el.textContent.trim() }))`);
        for (const tab of tabs) {
          const metrics = await cdp.evaluate(readMetrics(tab.id));
          const capture = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
          const screenshot = path.join(OUT, `${theme}-${viewport.name}-${tab.id}.png`);
          fs.writeFileSync(screenshot, Buffer.from(capture.data, 'base64'));
          results.push({ theme, viewport, label: tab.label, screenshot, ...metrics });
        }
      }
    }
    const report = {
      at: new Date().toISOString(),
      vault: state?.vault || null,
      output: OUT,
      failures: results.filter((item) =>
        item.navRows > 1 || item.navOverflow || item.pageOverflow || item.overflow.length > 0),
      results,
    };
    fs.writeFileSync(
      path.join(OUT, 'settings-audit.json'),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    );
    process.stdout.write(`${JSON.stringify({
      output: OUT,
      captures: results.length,
      failures: report.failures.length,
    }, null, 2)}\n`);
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => null);
    await cdp.evaluate("document.body.classList.remove('theme-light','theme-dark')").catch(() => null);
    cdp.close();
  }
})().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
