'use strict';

/**
 * Real-device check: does the review-cards section of the settings page honestly show the active scheduler (Issue #16)?
 *
 * Unit tests verified the logic with a fake plugin double; what is verified here is that the real
 * device really read the SR settings and shows `SM-2-OSR` rather than defaulting to FSRS.
 *
 * Method: render the full settings page into a temporary container and extract the review-cards text.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

const OUT_DIR = path.join(__dirname, '..', '_diag', 'sr-verify');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  /* 1. The real SR algorithm on the device (reference baseline) */
  const truth = await cdp.evaluate(`(() => {
    const inst = app.plugins.plugins['obsidian-spaced-repetition'];
    const s = inst?._dataManager?._osrCore?.settings;
    return { installed: Boolean(inst), algorithm: s?.algorithm ?? null };
  })()`);
  check('真机上确实装了 SR 且读到算法', Boolean(truth?.algorithm), `algorithm=${truth?.algorithm}`);

  /* 2. Render the settings page and capture the review-cards section text */
  const shown = await cdp.evaluate(`(async () => {
    // Obsidian's settings-page class is local to main.js, so its constructor is not reachable;
    // use the plugin's own setting-tab instance instead (registered during load).
    const p = app.plugins.plugins['video-margin'];
    const tab = p.app.setting?.pluginTabs?.find((t) => t.plugin === p);
    if (!tab) return { error: '找不到设置页实例' };
    // Run display() against a temporary container so the user's current settings page is not polluted.
    const host = document.createElement('div');
    host.className = 'vertical-tab-content';
    tab.containerEl = host;
    try { tab.display(); } catch (e) { return { error: 'display 抛错：' + String(e && e.message ? e.message : e) }; }
    const text = (host.innerText || '').trim();
    // Find the block after the "Review cards" label (up to, but not including, the "multi-part course note ownership" label).
    const i = text.indexOf('复习卡');
    const j = text.indexOf('多 P 课程');
    const section = i >= 0 ? text.slice(i, j > i ? j : i + 500) : '';
    return { textLen: text.length, section: section.slice(0, 600) };
  })()`);

  console.log('');
  console.log('设置页「复习卡」区块：');
  console.log((shown?.section || shown?.error || '(空)').replace(/\n+/g, '\n'));

  const section = String(shown?.section || '');
  check('设置页有「复习卡」区块', section.length > 0, `len=${section.length}`);
  check('显示出真实算法名（与 SR 设置一致）',
    Boolean(truth?.algorithm) && section.includes(truth.algorithm),
    `期望含 ${truth?.algorithm}；实际：${section.replace(/\s+/g, ' ').slice(0, 160)}`);
  check('SM-2 状态下明确说不是 FSRS',
    section.includes('不是 FSRS'),
    section.includes('不是 FSRS') ? 'ok' : '未看到"不是 FSRS"');
  check('不谎称 FSRS 已启用',
    !/FSRS 已启用/.test(section) && !/按 FSRS 排期/.test(section),
    /FSRS 已启用|按 FSRS 排期/.test(section) ? '出现了不该有的措辞' : 'ok');

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`=== 结果：${results.length - failed.length}/${results.length} 通过 ===`);
  const outPath = path.join(OUT_DIR, `settings-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), truth, shown, results }, null, 2));
  console.log(`明细：${outPath}`);

  cdp.close();
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error(String(e && e.stack ? e.stack : e)); process.exitCode = 1; });
