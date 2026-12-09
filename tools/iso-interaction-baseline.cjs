'use strict';

/**
 * 交互到达时间基线（Issue #40 的"10–1000x 体验目标"可测部分）。
 *
 * 通过 (Issue #40 的“10–1000x 体验目标”可测部分”。
 *
 * 测量口径（必须先说清，否则数字会被误读）：
 *   这里测的是**调用到同步返回**的耗时，即主线程被占用的时间。
 *   刻意不等 rAF：实测纯等两帧中位数就是 12.1ms（rAF 节流下限），
 *   混进来会把每个 0.5ms 的操作显示成 12ms——那是采样假象。
 *
 * 它**不代表**用户感知到的等待：
 *   - 打开 Home / 设置页是异步的，真正的渲染完成发生在后续帧；
 *   - 媒体播放器要等 <video> 元数据加载，属于 I/O。
 * 所以本报告只回答"主线程被占多久"，不回答"用户等多久"。
 * 后者需要 PerformanceObserver 采集 long task 与首帧，本轮未做。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const ROUNDS = 7;

/** 在页面里反复执行 fn，返回每次的 performance.now() 差值。 */
const measure = (label, body, rounds) => `(async () => {
  const times = [];
  for (let i = 0; i < ${rounds}; i += 1) {
    const t0 = performance.now();
    ${body}
    // 只测到"同步工作完成"。刻意**不等两帧**：
    // 实测纯等两帧本身中位数就是 12.1ms（rAF 节流下限），
    // 会把这个地板混进每项结果里，让 12ms 看起来像渲染成本——
    // 那是采样假象，不是性能数据。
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

  // 1. 打开 Home（含渲染）
  await run('打开 Home 工作台', `
    const p = app.plugins.plugins['video-margin'];
    await p.activateHomeView();
  `);

  // 2. Home 里定位"最近课程"区块（DOM 就绪即可见）
  await run('Home 渲染最近课程区块', `
    const root = document.querySelector('.vm-home');
    if (!root) throw new Error('home not rendered');
    void root.querySelector('.vm-home-recent');
  `);

  // 3. 打开播放器（媒体入口）
  await run('打开媒体播放器', `
    const file = app.vault.getFiles().find((f) => f.name === '测试视频.mp4');
    if (!file) throw new Error('no test video');
    const leaf = app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: 'video-margin-player', active: true, state: { source: { kind: 'file', path: file.path } } });
  `);

  // 4. 工具栏挂载（含玻璃折射的首次绘制不在此测——那是异步的）
  await run('工具栏挂载到媒体视图', `
    const bs = [...document.querySelectorAll('.vm-bar')].filter((b) => b.getBoundingClientRect().width > 0);
    if (!bs.length) throw new Error('no visible bar');
    void bs[0].getBoundingClientRect();
  `);

  // 5. 设置页显示（命令式判定，不含人工阅读时间）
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

  // 6. 设置页里切主题。设置窗口是独立 CDP 目标（about:blank），
  //    主窗口的 document 里没有那些 tab，所以要从设置实例自己的容器里取，
  //    但调用的仍是用户点击时的同一个处理函数。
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

  // 清理：关掉本次打开的 player 标签
  await cdp.evaluate(`(() => {
    for (const leaf of app.workspace.getLeavesOfType('video-margin-player')) {
      try { leaf.detach(); } catch (e) { /* ignore */ }
    }
    return true;
  })()`).catch(() => false);

  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
