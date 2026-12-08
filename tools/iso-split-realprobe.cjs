'use strict';

/**
 * 拆分后的真机工具栏挂载验证（Issue #19）。
 *
 * 为什么必须真机：
 *   `mount()` / `fitBar()` / `applyLayout()` 全是 DOM 操作，Node 测试只能断言
 *   纯函数 `chooseFitStep`。拆分时最危险的正是"类搬走了、宿主对它的调用没接上"，
 *   这类接缝只有在真实 Obsidian 里挂载一个真实媒体视图才会暴露
 *   （本次就真撞到 `VIEW_TYPE is not defined`，Node 全绿而工具栏整个挂不上）。
 *
 * 安全边界：只操作隔离库；用库内已有的测试视频，不碰正式库。
 */

const path = require('node:path');
const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const VIDEO = '测试视频.mp4';

async function waitUntil(cdp, expression, { timeoutMs = 30000, intervalMs = 800 } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    try { last = await cdp.evaluate(expression); } catch (e) { last = { error: String(e?.message || e) }; }
    if (last && last.ok) return last;
    await sleep(intervalMs);
  }
  return last;
}

(async () => {
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok: Boolean(ok), detail });
    console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
    return ok;
  };

  // 1. 打开库内本地视频：走插件自己的播放器视图（生产路径），
  //    否则 Obsidian 会用内建的 video 视图打开，而那不是本插件的媒体视图。
  const opened = await cdp.evaluate(`(async () => {
    const file = app.vault.getFiles().find((f) => f.name === ${JSON.stringify(VIDEO)});
    if (!file) return { ok: false, reason: '库内没有测试视频' };
    const leaf = app.workspace.getLeaf('tab');
    // 与 player.openVideo 的非 native 分支一致：设成本插件自己的视图类型
    await leaf.setViewState({
      type: 'video-margin-player',
      active: true,
      state: { source: { kind: 'file', path: file.path } },
    });
    await app.workspace.revealLeaf(leaf);
    await new Promise((r) => setTimeout(r, 3000));
    return { ok: true, path: file.path, viewType: leaf.view?.getViewType?.() ?? null };
  })()`).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
  check('打开库内本地视频（插件播放器视图）', opened.ok,
    opened.ok ? `${opened.path} (${opened.viewType})` : opened.reason);

  // 2. 等工具栏挂载（真实 DOM 断言，不是源码断言）
  const mounted = await waitUntil(cdp, `(() => {
    const p = app.plugins.plugins['video-margin'];
    const views = p.media.allMediaViews();
    if (!views.length) return { ok: false, reason: 'no media view' };
    const v = views[0];
    const bar = v.containerEl.querySelector('.vm-bar');
    if (!bar) return { ok: false, reason: 'bar not mounted', hostClass: v.containerEl.classList.contains('vm-host') };
    return {
      ok: true,
      viewType: v.getViewType?.() ?? null,
      hasHostClass: v.containerEl.classList.contains('vm-host'),
      barRole: bar.getAttribute('role'),
      barFit: bar.dataset.fit || null,
      hasRec: Boolean(bar.querySelector('.vm-rec')),
      hasStep: Boolean(bar.querySelector('.vm-step')),
      hasStatus: Boolean(bar.querySelector('.vm-status')),
      hasIbtns: bar.querySelectorAll('.vm-ibtn').length,
      hasWarp: Boolean(bar.querySelector('.vm-glass-warp')),
      hasLens: Boolean(bar.querySelector('.vm-lens')),
    };
  })()`, { timeoutMs: 30000 });
  check('工具栏真实挂载到媒体视图', mounted.ok, mounted.ok
    ? `fit=${mounted.barFit} ibtns=${mounted.hasIbtns} role=${mounted.barRole}`
    : mounted.reason);

  // 3. 工具栏容器与无障碍属性（用户可见的真实结果）
  if (mounted.ok) {
    check('工具栏带 toolbar 语义与开关控件',
      mounted.barRole === 'toolbar' && mounted.hasRec && mounted.hasStep && mounted.hasStatus,
      `rec=${mounted.hasRec} step=${mounted.hasStep} status=${mounted.hasStatus}`);
    check('玻璃两层结构存在（warp + lens）', mounted.hasWarp && mounted.hasLens,
      `warp=${mounted.hasWarp} lens=${mounted.hasLens}`);
    check('宿主加了 vm-host 类（布局依赖它）', mounted.hasHostClass, String(mounted.hasHostClass));
    check('fit 档位已按真实宽度选定', Boolean(mounted.barFit), String(mounted.barFit));
  }

  // 4. 零宽度路径：真实调用 fitBar，而不是只测纯函数（PR #26 的回归点）
  const zeroWidth = await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    const views = p.media.allMediaViews();
    if (!views.length) return { ok: false, reason: 'no media view' };
    const v = views[0];
    const bar = v.containerEl.querySelector('.vm-bar');
    if (!bar) return { ok: false, reason: 'no bar' };
    const session = [...p.sessions.values()].find((s) => s.bar === bar);
    if (!session) return { ok: false, reason: 'no session' };
    const before = session.fitWidths;
    // 造一个不可测量的父容器：真实调用生产方法
    const fakeParent = { clientWidth: 0, getBoundingClientRect: () => ({ width: 0 }) };
    const realParent = bar.parentElement;
    Object.defineProperty(bar, 'parentElement', { value: fakeParent, configurable: true });
    p.fitBar(session);
    const afterFit = bar.dataset.fit;
    const cacheUntouched = session.fitWidths === before;
    Object.defineProperty(bar, 'parentElement', { value: realParent, configurable: true });
    // 恢复：让真实布局重新测量一次
    session.fitWidths = null;
    p.fitBar(session);
    const restored = bar.dataset.fit;
    return { ok: true, afterFit, cacheUntouched, restored };
  })()`).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
  check('真实 fitBar 在零宽度时进入 micro', zeroWidth.ok && zeroWidth.afterFit === 'micro',
    zeroWidth.ok ? `fit=${zeroWidth.afterFit}` : zeroWidth.reason);
  check('零宽度不把测量结果写进缓存', zeroWidth.ok && zeroWidth.cacheUntouched === true,
    String(zeroWidth.cacheUntouched));
  check('恢复尺寸后重新测量并选出档位', zeroWidth.ok && Boolean(zeroWidth.restored),
    String(zeroWidth.restored));

  // 5. 设置页：走 ui/settings-tab.js 真实 display()
  const settingsResult = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    let tab = null;
    // 设置页实例由 addSettingTab 注册，位置随版本不同，两个来源都查
    const candidates = [];
    if (app.setting?.settingTabs) candidates.push(...app.setting.settingTabs);
    if (app.setting?.pluginTabs) candidates.push(...app.setting.pluginTabs);
    tab = candidates.find((t) => t?.plugin === p) || null;
    if (!tab) {
      // 兜底：直接按注册表实例化一次真实设置页（仍是同一个类）
      try {
        const leaf = app.setting;
        const tabList = leaf?.tabContentContainer?.children;
        if (tabList) return { ok: false, reason: 'no tab object', count: tabList.length };
      } catch (e) { /* fallthrough */ }
      return { ok: false, reason: 'setting tab object not found' };
    }
    tab.containerEl.empty?.();
    tab.display();
    return {
      ok: true,
      settingItems: tab.containerEl.querySelectorAll('.setting-item').length,
      advanced: tab.containerEl.querySelectorAll('details.vm-settings-advanced').length,
      nav: tab.containerEl.querySelectorAll('.vm-settings-nav-link').length,
      hasVisual: tab.containerEl.textContent.includes('视觉'),
      hasReview: tab.containerEl.textContent.includes('复习'),
    };
  })()`).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
  check('设置页真实渲染出控件（ui/settings-tab.js）', settingsResult.ok && settingsResult.settingItems > 0,
    settingsResult.ok ? `items=${settingsResult.settingItems} advanced=${settingsResult.advanced} nav=${settingsResult.nav}`
      : settingsResult.reason);
  if (settingsResult.ok) {
    check('高级分区与分类导航都在', settingsResult.advanced >= 3 && settingsResult.nav >= 3,
      `advanced=${settingsResult.advanced} nav=${settingsResult.nav}`);
  }

  // 6. 清理：关掉刚打开的标签，不把状态留给下一轮
  await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    for (const v of p.media.allMediaViews()) {
      const bar = v.containerEl.querySelector('.vm-bar');
      const s = [...p.sessions.values()].find((x) => x.bar === bar);
      if (s) { p.destroy(s); p.sessions.delete(s.id); }
      v.leaf?.detach?.();
    }
    return true;
  })()`).catch(() => false);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  const outPath = path.join('D:\\9_Code_Workspace\\_diag', `vm-split-realprobe-${Date.now()}.json`);
  require('node:fs').writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), results }, null, 2), 'utf8');
  console.log('报告：' + outPath);
  if (failed.length) process.exitCode = 1;
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
