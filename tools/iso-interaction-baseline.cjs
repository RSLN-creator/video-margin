'use strict';

/**
 * Interaction responsiveness baseline (the measurable part of Issue #40's "10–1000x experience target").
 *
 * Measures the measurable part of Issue #40's "10–1000x experience target".
 *
 * Measurement semantics (state these first to avoid misreading the numbers):
 *   This measures the time from invocation to synchronous return, i.e. how long the main thread is occupied.
 *   Do not wait for `requestAnimationFrame`: waiting for two frames alone has a measured median of 12.1 ms (the throttling floor),
 *   which would make every 0.5 ms operation appear to take 12 ms. That would be a measurement artifact.
 *
 * This does **not** represent the wait perceived by the user:
 *   - Opening Home or the settings page is asynchronous; rendering completes in later frames.
 *   - The media player must wait for `<video>` metadata to load, which is I/O.
 * This report therefore answers only how long the main thread is occupied, not how long the user waits.
 * The latter requires `PerformanceObserver` measurements of long tasks and the first frame; that was not done in this run.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const ROUNDS = 7;

/** Execute `fn` repeatedly in the page and return each `performance.now()` duration. */
const measure = (label, body, rounds) => `(async () => {
  const times = [];
  for (let i = 0; i < ${rounds}; i += 1) {
    const t0 = performance.now();
    ${body}
    // Measure only until synchronous work completes. Deliberately **do not wait for two frames**:
    // waiting for two frames alone has a measured median of 12.1 ms (the `requestAnimationFrame` throttling floor).
    // Including that floor in every result would make 12 ms look like rendering cost,
    // which is a measurement artifact, not performance data.
    times.push(performance.now() - t0);
  }
  return { label: ${JSON.stringify(label)}, times };
})()`;

const stats = (times) => {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return {
    median: Number(at(0.5).toFixed(2)),
    p95: Number(at(0.95).toFixed(2)),
    min: Number(sorted[0].toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
    rounds: times.length,
  };
};

(async () => {
  const targets = await listTargets();
  const page = targets.find((t) => t.type === 'page' && /^app:\/\//.test(t.url || ''))
    || targets.find((t) => t.type === 'page' && !/^设置/.test(t.title || ''));
  if (!page) { console.error('没有主窗口'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const results = [];
  const run = async (label, body) => {
    const r = await cdp.evaluate(measure(label, body, ROUNDS))
      .catch((e) => ({ error: String(e?.message || e) }));
    if (r.error) { console.log(`❌ ${label}: ${r.error}`); return; }
    const s = stats(r.times);
    results.push({ label, ...s });
    console.log(`${label.padEnd(34)} median ${String(s.median).padStart(7)}ms   p95 ${String(s.p95).padStart(7)}ms`);
  };

  // 1. Open Home (including its rendering).
  await run('打开 Home 工作台', `
    const p = app.plugins.plugins['video-margin'];
    await p.activateHomeView();
  `);

  // 2. Locate the "Recent courses" section in Home (visible once the DOM is ready).
  await run('Home 渲染最近课程区块', `
    const root = document.querySelector('.vm-home');
    if (!root) throw new Error('home not rendered');
    void root.querySelector('.vm-home-recent');
  `);

  // 3. Open the player (media entry point).
  await run('打开媒体播放器', `
    const file = app.vault.getFiles().find((f) => f.name === '测试视频.mp4');
    if (!file) throw new Error('no test video');
    const leaf = app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: 'video-margin-player', active: true, state: { source: { kind: 'file', path: file.path } } });
  `);

  // 4. Mount the toolbar (the first glass-refraction paint is excluded because it is asynchronous).
  await run('工具栏挂载到媒体视图', `
    const bs = [...document.querySelectorAll('.vm-bar')].filter((b) => b.getBoundingClientRect().width > 0);
    if (!bs.length) throw new Error('no visible bar');
    void bs[0].getBoundingClientRect();
  `);

  // 5. Display the settings page (command-driven measurement; excludes human reading time).
  await run('设置页 display() 完成', `
    const p = app.plugins.plugins['video-margin'];
    const tabs = [];
    for (const t of app.setting?.settingTabs || []) if (t?.plugin === p) tabs.push(t);
    for (const t of app.setting?.pluginTabs || []) if (t?.plugin === p) tabs.push(t);
    const tab = tabs[0];
    if (!tab) throw new Error('setting tab not found');
    tab.containerEl.empty?.();
    tab.display();
  `);

  // 6. Switch the theme in the settings page. The settings window is a separate CDP target (`about:blank`),
  //    so its tabs are not present in the main window's `document`; query the settings instance's own container,
  //    while invoking the same handler used by a user click.
  await run('设置页主题切换', `
    const p = app.plugins.plugins['video-margin'];
    const tabs = [];
    for (const t of app.setting?.settingTabs || []) if (t?.plugin === p) tabs.push(t);
    for (const t of app.setting?.pluginTabs || []) if (t?.plugin === p) tabs.push(t);
    const tab = tabs[0];
    if (!tab) throw new Error('setting tab not found');
    const links = [...tab.containerEl.querySelectorAll('.vm-settings-nav-link')];
    if (links.length < 2) throw new Error('no nav links');
    links[1].click();
  `);

  const outPath = path.join('D:\\9_Code_Workspace\\_diag', `vm-interaction-baseline-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({
    at: new Date().toISOString(),
    obsidian: await cdp.evaluate(`app.version ?? 'unknown'`).catch(() => 'unknown'),
    rounds: ROUNDS,
    results,
  }, null, 2), 'utf8');

  console.log(`\n样本数 ${ROUNDS} 次/项；报告：${outPath}`);

  // Cleanup: close the player tab opened by this run.
  await cdp.evaluate(`(() => {
    for (const leaf of app.workspace.getLeavesOfType('video-margin-player')) {
      try { leaf.detach(); } catch (e) { /* ignore */ }
    }
    return true;
  })()`).catch(() => false);

  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
