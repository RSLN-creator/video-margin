'use strict';

/**
 * Real-device verification that the extracted toolbar mounts (Issue #19).
 *
 * Why a real-device test is necessary:
 *   'mount()', 'fitBar()', and 'applyLayout()' all manipulate the DOM; Node tests can assert only
 *   the pure function 'chooseFitStep'. The most dangerous extraction regression is moving a class without reconnecting the host's call sites.
 *   This integration gap appears only when mounting a real media view inside Obsidian.
 *   (A real instance of this occurred: 'VIEW_TYPE is not defined'; all Node tests passed, but the toolbar could not mount.)
 *
 * Safety boundary: operate only on the isolated vault, using an existing test video; never touch the production vault.
 */

const path = require('node:path');
const { listTargets, pickMainTarget, connect, sleep } = require('./cdp-real-course.cjs');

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
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok: Boolean(ok), detail });
    console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
    return ok;
  };

  // 1. Open a local video from the vault through the plugin's own player view (the production path).
  //    Otherwise Obsidian opens its built-in video view, which is not this plugin's media view.
  const opened = await cdp.evaluate(`(async () => {
    const file = app.vault.getFiles().find((f) => f.name === ${JSON.stringify(VIDEO)});
    if (!file) return { ok: false, reason: '库内没有测试视频' };
    const leaf = app.workspace.getLeaf('tab');
    // Match the non-native branch of 'player.openVideo': set this plugin's own view type.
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

  // 2. Wait for the toolbar to mount (assert against the real DOM, not source text).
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

  // 3. Verify the toolbar container and accessibility attributes (actual user-visible results).
  if (mounted.ok) {
    check('工具栏带 toolbar 语义与开关控件',
      mounted.barRole === 'toolbar' && mounted.hasRec && mounted.hasStep && mounted.hasStatus,
      `rec=${mounted.hasRec} step=${mounted.hasStep} status=${mounted.hasStatus}`);
    check('玻璃两层结构存在（warp + lens）', mounted.hasWarp && mounted.hasLens,
      `warp=${mounted.hasWarp} lens=${mounted.hasLens}`);
    check('宿主加了 vm-host 类（布局依赖它）', mounted.hasHostClass, String(mounted.hasHostClass));
    check('fit 档位已按真实宽度选定', Boolean(mounted.barFit), String(mounted.barFit));
  }

  // 4. Zero-width path: invoke the real 'fitBar' method instead of testing only the pure function (the regression covered by PR #26).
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
    // Create an unmeasurable parent container and call the production method.
    const fakeParent = { clientWidth: 0, getBoundingClientRect: () => ({ width: 0 }) };
    const realParent = bar.parentElement;
    Object.defineProperty(bar, 'parentElement', { value: fakeParent, configurable: true });
    p.fitBar(session);
    const afterFit = bar.dataset.fit;
    const cacheUntouched = session.fitWidths === before;
    Object.defineProperty(bar, 'parentElement', { value: realParent, configurable: true });
    // Restore the layout and let the real measurement run again.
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

  // 5. Settings page: call the real 'display()' in 'ui/settings-tab.js'.
  const settingsResult = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    let tab = null;
    // The settings instance is registered through 'addSettingTab'; its location varies by version, so inspect both sources.
    const candidates = [];
    if (app.setting?.settingTabs) candidates.push(...app.setting.settingTabs);
    if (app.setting?.pluginTabs) candidates.push(...app.setting.pluginTabs);
    tab = candidates.find((t) => t?.plugin === p) || null;
    if (!tab) {
      // Fallback: instantiate the real settings page once from the registry; it is still the same class.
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

  // 6. Cleanup: close the tab opened by this probe so no state leaks into the next run.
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
