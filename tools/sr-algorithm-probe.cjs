'use strict';

/**
 * Read the active **scheduling algorithm** and related settings from SR 1.15.4 (Issue #16 requires the algorithm to be identified explicitly).
 *
 * Read the actual setting instead of making an assumption: SR supports both SM-2 and FSRS, and **the plugin determines the default**.
 * Users can also switch algorithms manually in settings. The issue explicitly says that generating cards alone is not evidence that FSRS is active.
 * Read the settings exposed by SR itself and record the actual state.
 *
 * Read-only.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

const OUT_DIR = path.join(__dirname, '..', '_diag', 'sr-verify');

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const r = await cdp.evaluate(`(() => {
    const inst = app.plugins.plugins['obsidian-spaced-repetition'];
    const core = inst?._dataManager?._osrCore;
    const settings = core?.settings || inst?._dataManager?.settingsManager?.settings || null;
    if (!settings) return { error: '拿不到 settings' };

    const out = { allKeys: Object.keys(settings) };
    // Keys related to the scheduling algorithm.
    const algoKeys = Object.keys(settings).filter((k) => /algorithm|fsrs|sm2|sm-2|schedul/i.test(k));
    out.algorithmSettings = {};
    for (const k of algoKeys) {
      const v = settings[k];
      out.algorithmSettings[k] = (v && typeof v === 'object') ? '[object]' : v;
    }
    // Check common key names directly because names vary between versions.
    for (const k of ['baseEase', 'algorithm', 'schedulingAlgorithm', 'fsrs', 'enableFsrs', 'useFsrs']) {
      if (k in settings) out['direct_' + k] = (settings[k] && typeof settings[k] === 'object') ? '[object]' : settings[k];
    }
    // Check whether cards expose FSRS fields (`stability`, `difficulty`, or `state`).
    const root = core?.fullDeckTree;
    const sample = [];
    const walk = (node, d) => {
      if (!node || d > 6 || sample.length > 4) return;
      for (const c of (node.newRepItems || []).concat(node.dueRepItems || [])) {
        if (sample.length > 4) break;
        sample.push({
          front: String(c.front ?? '').slice(0, 30),
          statsKeys: c.stats ? Object.keys(c.stats) : null,
          hasFsrsFields: Boolean(c.stats && ('stability' in c.stats || 'difficulty' in c.stats || 'state' in c.stats)),
          interval: c.stats?.interval ?? null,
          ease: c.stats?.ease ?? null,
        });
      }
      for (const s of (node.subdecks || [])) walk(s, d + 1);
    };
    if (root) walk(root, 0);
    out.cardSample = sample;
    return out;
  })()`);

  console.log(JSON.stringify(r, null, 2).slice(0, 2500));

  const algo = r?.algorithmSettings || {};
  const isFsrs = /fsrs/i.test(JSON.stringify(algo)) || (r?.cardSample || []).some((c) => c.hasFsrsFields);
  console.log('');
  console.log(isFsrs
    ? '→ 当前有 FSRS 迹象（设置或卡片字段里有 fsrs/stability/difficulty）'
    : '→ 未发现 FSRS 迹象，可能是 SM-2 默认档');

  const outPath = path.join(OUT_DIR, `algo-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), r, isFsrs }, null, 2));
  console.log(`明细：${outPath}`);

  cdp.close();
})().catch((e) => { console.error(String(e && e.stack ? e.stack : e)); process.exitCode = 1; });
