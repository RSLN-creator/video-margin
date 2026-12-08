'use strict';

/**
 * 读出 SR 1.15.4 当前的**调度算法**与相关设置（Issue #16 要求"明确算法"）。
 *
 * 为什么必须读而不是假设：SR 同时支持 SM-2 与 FSRS，**默认是哪个由插件决定**，
 * 而且要用户在设置里手动切换。issue 原文强调的是"不能只生成卡就宣称在用 FSRS"。
 * 所以这里读它自己承认的 settings，把实际状态记下来。
 *
 * 只读。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect } = require('./cdp-real-course.cjs');

const OUT_DIR = path.join(__dirname, '..', '_diag', 'sr-verify');

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const r = await cdp.evaluate(`(() => {
    const inst = app.plugins.plugins['obsidian-spaced-repetition'];
    const core = inst?._dataManager?._osrCore;
    const settings = core?.settings || inst?._dataManager?.settingsManager?.settings || null;
    if (!settings) return { error: '拿不到 settings' };

    const out = { allKeys: Object.keys(settings) };
    // 与调度算法相关的键
    const algoKeys = Object.keys(settings).filter((k) => /algorithm|fsrs|sm2|sm-2|schedul/i.test(k));
    out.algorithmSettings = {};
    for (const k of algoKeys) {
      const v = settings[k];
      out.algorithmSettings[k] = (v && typeof v === 'object') ? '[object]' : v;
    }
    // 常见键名直接取（不同版本命名不同，多个都试）
    for (const k of ['baseEase', 'algorithm', 'schedulingAlgorithm', 'fsrs', 'enableFsrs', 'useFsrs']) {
      if (k in settings) out['direct_' + k] = (settings[k] && typeof settings[k] === 'object') ? '[object]' : settings[k];
    }
    // 卡片上是否有 FSRS 字段（stability/difficulty/state）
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
