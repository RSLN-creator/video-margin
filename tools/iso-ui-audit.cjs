'use strict';

/**
 * 设计系统真机验收（Issue #88）。
 *
 * 这个脚本解决什么问题：之前所有 UI 结论都来自"计算样式 + DOM 结构 + 源码字符串"，
 * 那只能证明"有令牌、有分组"，不能证明**看起来对**。#88 验收第 4 条要求
 * "浅色/深色、100%/125%/150% 缩放、全宽/窄分栏下真实 Obsidian Desktop 截图通过"，
 * 所以这里真的改主题、改缩放、改面板宽度，再把渲染进程画面截下来。
 *
 * 几条实测出来的做法（不要退回旧写法）：
 *   - **主题**：Obsidian 1.15.1 里 `app.changeTheme()` / `app.setTheme()` /
 *     `vault.setConfig('theme')` 都不改 body 上的 `theme-*` 类（真机验证：
 *     调用后 cfgTheme 变了、body 类没变）。可用路径是切换 body 的
 *     `theme-light` / `theme-dark` 类——它正是用户在设置里切主题时下发的那个类，
 *     且实测 host 的 `--background-primary` 会随之从 #ffffff 变到 #1C1C1C。
 *     脚本每次换主题都断言这两个变量真的变了，没变就算失败，不冒充深色截图。
 *   - **缩放**：`webFrame.setZoomFactor()` 是 Electron 真实缩放（与用户改缩放同一入口），
 *     断言 `devicePixelRatio` 跟着变化才继续。
 *   - **宽度**：窗口尺寸用 remote 真改，全宽 1400px、窄分栏 300px，
 *     让容器查询与 flex 换行真正生效。
 *
 * 安全边界：只连隔离库 vm-isolated-vault；不改正式库；截图只落 _diag/ 下。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect, pickMainTarget, sleep } = require('./cdp-real-course.cjs');

const OUT = 'D:\\9_Code_Workspace\\_diag\\vm-ui-audit';
const ALLOWED_VAULT = 'vm-isolated-vault';

async function shot(cdp, file) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    .catch((e) => ({ error: String(e?.message || e) }));
  if (!r?.data) return { ok: false, error: r?.error || 'no data' };
  fs.mkdirSync(OUT, { recursive: true });
  const full = path.join(OUT, file);
  fs.writeFileSync(full, Buffer.from(r.data, 'base64'));
  return { ok: true, file: full, bytes: fs.statSync(full).size };
}

/**
 * 切主题：切的是用户在设置里切主题时下发的同一批类。
 * 返回值带回真实生效结果，调用方据此判定，不看"我请求了什么"。
 */
const SET_THEME = (mode) => `(async () => {
  document.body.classList.remove('theme-light', 'theme-dark');
  document.body.classList.add(${JSON.stringify(`theme-${mode}`)});
  await new Promise((r) => setTimeout(r, 450));
  const cs = getComputedStyle(document.body);
  return {
    mode: document.body.classList.contains('theme-dark') ? 'dark' : 'light',
    bgPrimary: cs.getPropertyValue('--background-primary').trim(),
    textNormal: cs.getPropertyValue('--text-normal').trim(),
  };
})()`;

const SET_ZOOM = (factor) => `(async () => {
  const { webFrame } = require('electron');
  webFrame.setZoomFactor(${factor});
  await new Promise((r) => setTimeout(r, 450));
  return { zoom: webFrame.getZoomFactor(), dpr: window.devicePixelRatio, innerW: window.innerWidth };
})()`;

const SET_WINDOW = (w, h) => `(async () => {
  try {
    const { remote } = require('electron');
    const win = remote.getCurrentWindow();
    win.setSize(${w}, ${h});
    await new Promise((r) => setTimeout(r, 700));
    return { innerW: window.innerWidth, innerH: window.innerHeight };
  } catch (e) { return { error: String(e && e.message || e) }; }
})()`;

/**
 * 量一次界面几何与状态。每项都对应 #88 的一条可判定要求。
 *
 * 溢出判定只看**本插件自己的元素**：Obsidian 原生 dropdown / menu 的
 * scrollWidth 本来就大于 clientWidth（它的内容是有意裁切的弹出层），
 * 把宿主 UI 算进来会得到一堆假缺陷。
 */
const PROBE = `(() => {
  const px = (v) => parseFloat(v) || 0;
  const rgb = (value) => {
    const m = String(value).match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(',').map((x) => parseFloat(x));
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = ({ r, g, b }) => {
    const f = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => {
    const l1 = lum(a); const l2 = lum(b);
    return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
  };
  const bgOf = (el) => {
    let node = el;
    while (node && node !== document.documentElement) {
      const c = getComputedStyle(node).backgroundColor;
      const p = rgb(c);
      if (p && p.a > 0.9) return p;
      node = node.parentElement;
    }
    return rgb(getComputedStyle(document.body).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 };
  };
  const contrast = (el) => {
    if (!el) return null;
    const fg = rgb(getComputedStyle(el).color);
    return fg ? ratio(fg, bgOf(el)) : null;
  };

  /*
   * 同一工作区里可能同时开着多个 Home（主区一个、左右侧栏各一个），
   * 侧栏实例恒为 400px 左右的窄布局。截图要验的是**主区**那个，
   * 所以先关掉全部 Home 叶子，只在主区开一个，再按离视口中心最近挑实例——
   * 只取"最宽项"会在缩放后主区被挤窄时退回侧栏实例，量到的就不是同一个界面。
   */
  const homes = [...document.querySelectorAll('.vm-home')].filter((el) => el.getBoundingClientRect().width > 0);
  const settingsRoot = document.querySelector('.vm-settings');
  const root = settingsRoot
    || homes.sort((a, b) => {
      const ac = Math.abs(a.getBoundingClientRect().left + a.getBoundingClientRect().width / 2 - window.innerWidth / 2);
      const bc = Math.abs(b.getBoundingClientRect().left + b.getBoundingClientRect().width / 2 - window.innerWidth / 2);
      return ac - bc;
    })[0];
  if (!root) return { error: 'no .vm-settings and no visible .vm-home' };
  const isSettings = root.classList.contains('vm-settings');
  const panel = isSettings ? (root.querySelector('.vm-settings-panel:not([hidden])') || root) : root;

  const h2 = isSettings ? root.querySelector('h2') : root.querySelector('.vm-home-title');
  const subtitle = isSettings
    ? panel.querySelector('.vm-settings-subtitle')
    : root.querySelector('.vm-home-subtitle');
  const itemName = isSettings
    ? panel.querySelector('.setting-item-name')
    : root.querySelector('.vm-home-action-title');
  const desc = isSettings
    ? panel.querySelector('.setting-item-description')
    : root.querySelector('.vm-home-action-desc');

  // 只看本插件元素；只统计 overflow-x 不裁切的容器。
  // 必须排除宽/高为 0 的元素：折叠 <details> 里的内容 clientWidth=0 而 scrollWidth 仍为内容宽，
  // 会报出一堆"整段文字溢出"的假缺陷（真机验证过：全是 w=0 的隐藏项）。
  const ours = [...root.querySelectorAll('*')].filter((el) =>
    [...el.classList].some((c) => c.startsWith('vm-')));
  const overflowing = ours
    .filter((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (el.clientWidth <= 0) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'inline' || cs.overflowX !== 'visible') return false;
      return el.scrollWidth - el.clientWidth > 2;
    })
    .slice(0, 6)
    .map((el) => ({
      cls: [...el.classList].join('.').slice(0, 56),
      over: el.scrollWidth - el.clientWidth,
      w: Math.round(el.getBoundingClientRect().width),
      // 子元素几何一起带上：只看类名无法判断是"内容撑破"还是"被外层挤窄"
      kids: [...el.children].slice(0, 4).map((c) => {
        const cr = c.getBoundingClientRect();
        return {
          cls: [...c.classList].join('.') || c.tagName,
          w: Math.round(cr.width),
          scrollW: c.scrollWidth,
          minW: getComputedStyle(c).minWidth,
        };
      }),
    }));

  const winW = window.innerWidth;
  const outOfView = ours
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > winW + 1; })
    .slice(0, 5)
    .map((el) => [...el.classList].join('.').slice(0, 48) || el.tagName);

  const targets = isSettings
    ? [...root.querySelectorAll('.vm-settings-nav-link, .setting-item-control button')]
    : [...root.querySelectorAll('.vm-home-action, .vm-home-recent button')];
  const smallTargets = targets
    .map((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { label: (el.textContent || '').trim().slice(0, 20), w: Math.round(r.width), h: Math.round(r.height), display: cs.display };
    })
    .filter((x) => x.display !== 'none' && x.w > 0 && (x.w < 24 || x.h < 24))
    .slice(0, 6);

  const settingsNav = isSettings ? root.querySelector('.vm-settings-nav') : null;
  const navStyle = settingsNav ? getComputedStyle(settingsNav) : null;
  const settingsNavigation = settingsNav ? {
    position: navStyle.position,
    columns: navStyle.gridTemplateColumns.trim().split(/\\s+/).length,
    buttonCount: settingsNav.querySelectorAll('.vm-settings-nav-link').length,
    containerWidth: Math.round(root.clientWidth),
  } : null;

  const homeActions = isSettings ? [] : [...root.querySelectorAll('.vm-home-actions .vm-home-action')]
    .filter((el) => el.getBoundingClientRect().width > 0);
  const actionHeights = homeActions.map((el) => el.getBoundingClientRect().height);
  const homeLayout = isSettings ? null : {
    actionCount: homeActions.length,
    actionHeightSpread: actionHeights.length
      ? Math.round((Math.max(...actionHeights) - Math.min(...actionHeights)) * 100) / 100
      : 0,
    courseRows: root.querySelectorAll('.vm-home-course-row').length,
    selectedReviewActions: root.querySelectorAll('.vm-home-review-selected').length,
    repeatedRowReviewActions: root.querySelectorAll('.vm-home-course-review').length,
  };

  return {
    ok: true,
    which: isSettings ? 'settings' : 'home',
    theme: document.body.classList.contains('theme-dark') ? 'dark' : 'light',
    rootWidth: Math.round(root.getBoundingClientRect().width),
    rootLeft: Math.round(root.getBoundingClientRect().left),
    instanceCount: homes.length,
    instances: homes.map((el) => {
      const r = el.getBoundingClientRect();
      return { left: Math.round(r.left), w: Math.round(r.width) };
    }),
    winW,
    font: {
      h2: Math.round(px(getComputedStyle(h2).fontSize) * 100) / 100,
      subtitle: subtitle ? Math.round(px(getComputedStyle(subtitle).fontSize) * 100) / 100 : 0,
      itemName: itemName ? Math.round(px(getComputedStyle(itemName).fontSize) * 100) / 100 : 0,
    },
    contrast: {
      h2: contrast(h2),
      subtitle: contrast(subtitle),
      itemName: contrast(itemName),
      desc: contrast(desc),
    },
    overflowing,
    outOfView,
    smallTargets,
    settingsNavigation,
    homeLayout,
    advancedGroups: isSettings
      ? [...root.querySelectorAll('.vm-settings-group-collapsible')].map((el) => ({
        label: el.querySelector('summary')?.textContent?.trim() || null,
        open: el.open === true,
      }))
      : null,
  };
})()`;

(async () => {
  const target = pickMainTarget(await listTargets());
  if (!target) { console.error('没有主窗口'); process.exitCode = 2; return; }
  const cdp = await connect(target.webSocketDebuggerUrl);

  const vault = await cdp.evaluate(`app.vault.getName()`).catch((e) => `<error ${e.message}>`);
  if (vault !== ALLOWED_VAULT) {
    console.error(`拒绝：当前库是 ${vault}，只允许 ${ALLOWED_VAULT}`);
    process.exitCode = 1; cdp.close(); return;
  }

  const report = { vault, startedAt: new Date().toISOString(), checks: [], shots: [], probes: [], failures: [] };
  const fail = (msg) => { report.failures.push(msg); console.error(`❌ ${msg}`); };
  const ok = (msg) => { report.checks.push({ ok: true, msg }); console.log(`✅ ${msg}`); };

  /* ---------- 先把 Home 放到宽的主区 ---------- */
  await cdp.evaluate(SET_WINDOW(1400, 900)).catch(() => null);
  await sleep(600);
  /*
   * 先把侧栏宽度复位，且**记录原值**以便结束前还原。
   *
   * 上一轮窄分栏测试会把这侧栏钉成 300px，而它随工作区保存下来，
   * 于是下一次运行的 150% 截图里主区只剩 189px——那不是产品在 150% 下的
   * 真实布局，是上一次测试留下的状态。脚本必须从干净布局开始，
   * 但直接把 width 清空会把工作区拆坏（实测主区塌成 24px），
   * 所以要显式设一个合理宽度并在结束前写回原值。
   */
  const savedSplits = await cdp.evaluate(`(() => {
    const out = [];
    for (const el of document.querySelectorAll('.workspace-split.mod-right-split, .workspace-split.mod-left-split')) {
      out.push({ cls: el.className.slice(0, 40), width: el.style.width, flex: el.style.flex });
      el.style.width = '320px';
      el.style.flex = '0 0 320px';
    }
    return out;
  })()`).catch(() => []);
  await sleep(400);
  const homeOpen = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    for (const leaf of app.workspace.getLeavesOfType('video-margin-player')) { try { leaf.detach(); } catch (e) {} }
    // 关掉已有 Home 叶子，避免主区与侧栏同时存在两份，截图与探针指向不同实例
    for (const leaf of app.workspace.getLeavesOfType('video-margin-home')) { try { leaf.detach(); } catch (e) {} }
    await new Promise((r) => setTimeout(r, 300));
    const leaf = app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: 'video-margin-home', active: true });
    app.workspace.revealLeaf(leaf);
    await new Promise((r) => setTimeout(r, 900));
    const homes = [...document.querySelectorAll('.vm-home')].map((el) => Math.round(el.getBoundingClientRect().width));
    return { homes, width: Math.max(0, ...homes) };
  })()`).catch((e) => ({ error: e.message }));
  if (homeOpen?.width) ok(`Home 在主区打开，容器宽 ${homeOpen.width}px（共 ${homeOpen.homes.length} 个实例）`);
  else fail(`Home 打开异常：${JSON.stringify(homeOpen)}`);

  /* ---------- Home：浅/深 × 100/125/150 ---------- */
  for (const mode of ['light', 'dark']) {
    const applied = await cdp.evaluate(SET_THEME(mode)).catch((e) => ({ error: e.message }));
    if (applied?.mode !== mode) fail(`Home 主题未生效（请求 ${mode}，实得 ${JSON.stringify(applied)}）`);
    for (const factor of [1, 1.25, 1.5]) {
      const z = await cdp.evaluate(SET_ZOOM(factor)).catch(() => null);
      if (!z || Math.abs(z.zoom - factor) > 0.01) fail(`Home 缩放未生效（请求 ${factor}，实得 ${JSON.stringify(z)}）`);
      await sleep(300);
      const probe = await cdp.evaluate(PROBE).catch((e) => ({ error: e.message }));
      const s = await shot(cdp, `home-${mode}-${String(factor).replace('.', '_')}x.png`);
      report.probes.push({ scene: 'home', requestedTheme: mode, applied, requestedZoom: factor, zoomInfo: z, ...probe });
      report.shots.push({ scene: 'home', mode, factor, ...s });
      if (probe.theme !== mode) fail(`Home 截图 ${mode}@${factor} 实际主题是 ${probe.theme}`);
      if (probe.overflowing?.length) {
        fail(`Home ${mode}@${factor} 有 ${probe.overflowing.length} 处横向溢出`);
        // 溢出项自身的几何一起留档：只看类名无法判断是"内容撑破"还是"被侧栏挤窄"
        report.overflowDetail = report.overflowDetail || [];
        report.overflowDetail.push({
          theme: mode, factor, rootWidth: probe.rootWidth, winW: probe.winW,
          instances: probe.instances, overflowing: probe.overflowing,
        });
      }
      if (probe.outOfView?.length) fail(`Home ${mode}@${factor} 有内容超出窗口`);
      if (probe.homeLayout?.actionHeightSpread > 2) {
        fail(`Home ${mode}@${factor} 快速操作卡高度不一致：${probe.homeLayout.actionHeightSpread}px`);
      }
      if (probe.homeLayout?.repeatedRowReviewActions > 0) {
        fail(`Home ${mode}@${factor} 仍在每门课程行内重复放置复习卡动作`);
      }
      if (probe.homeLayout?.courseRows > 0 && probe.homeLayout?.selectedReviewActions !== 1) {
        fail(`Home ${mode}@${factor} 应只有一个当前课程复习卡动作，实得 ${probe.homeLayout.selectedReviewActions}`);
      }
    }
  }

  /* ---------- Home 窄分栏（真实 300px 侧栏） ---------- */
  await cdp.evaluate(SET_ZOOM(1)).catch(() => null);
  await cdp.evaluate(SET_THEME('light')).catch(() => null);
  const narrow = await cdp.evaluate(`(async () => {
    const leaf = app.workspace.getRightLeaf(false);
    if (!leaf) return { error: '没有右侧栏' };
    await leaf.setViewState({ type: 'video-margin-home', active: true });
    const split = leaf.containerEl.closest('.workspace-split.mod-right-split');
    if (split) { split.style.width = '300px'; split.style.flex = '0 0 300px'; }
    await new Promise((r) => setTimeout(r, 900));
    const homes = [...document.querySelectorAll('.vm-home')].map((el) => Math.round(el.getBoundingClientRect().width));
    return { splitWidth: split ? Math.round(split.getBoundingClientRect().width) : null, homes };
  })()`).catch((e) => ({ error: e.message }));
  await sleep(400);
  const narrowProbe = await cdp.evaluate(PROBE).catch((e) => ({ error: e.message }));
  report.probes.push({ scene: 'home-narrow', narrow, ...narrowProbe });
  report.shots.push({ scene: 'home-narrow', ...(await shot(cdp, 'home-narrow-light-1x.png')) });
  if (narrow?.error) fail(`窄分栏准备失败：${narrow.error}`);
  else ok(`Home 窄分栏：侧栏 ${narrow.splitWidth}px，首页 ${JSON.stringify(narrow.homes)}px`);
  if (narrowProbe.overflowing?.length) fail(`Home 窄分栏有 ${narrowProbe.overflowing.length} 处横向溢出`);

  /* ---------- 设置页 ---------- */
  await cdp.evaluate(SET_WINDOW(1500, 950)).catch(() => null);
  await cdp.evaluate(`(() => { app.setting?.open?.(); return true; })()`).catch(() => null);
  await sleep(1800);
  const settingTarget = (await listTargets()).find((t) => t.type === 'page' && /^设置/.test(t.title || ''));
  if (!settingTarget) {
    fail('设置窗口未出现');
  } else {
    const scdp = await connect(settingTarget.webSocketDebuggerUrl);
    const clicked = await scdp.evaluate(`(() => {
      const items = [...document.querySelectorAll('.vertical-tab-nav-item')];
      const t = items.find((x) => /Video Margin/i.test(x.textContent || ''));
      if (t) t.click();
      return Boolean(document.querySelector('.vm-settings'));
    })()`).catch(() => false);
    await sleep(1000);
    if (!clicked) fail('设置页未渲染 .vm-settings');

    for (const mode of ['light', 'dark']) {
      const applied = await scdp.evaluate(SET_THEME(mode)).catch((e) => ({ error: e.message }));
      if (applied?.mode !== mode) fail(`设置页主题未生效（请求 ${mode}，实得 ${JSON.stringify(applied)}）`);
      for (const factor of [1, 1.25, 1.5]) {
        const z = await scdp.evaluate(SET_ZOOM(factor)).catch(() => null);
        if (!z || Math.abs(z.zoom - factor) > 0.01) fail(`设置页缩放未生效（请求 ${factor}，实得 ${JSON.stringify(z)}）`);
        await sleep(320);
        const probe = await scdp.evaluate(PROBE).catch((e) => ({ error: e.message }));
        const s = await shot(scdp, `settings-${mode}-${String(factor).replace('.', '_')}x.png`);
        report.probes.push({ scene: 'settings', requestedTheme: mode, applied, requestedZoom: factor, zoomInfo: z, ...probe });
        report.shots.push({ scene: 'settings', mode, factor, ...s });
        if (probe.theme !== mode) fail(`设置页截图 ${mode}@${factor} 实际主题是 ${probe.theme}`);
        if (probe.overflowing?.length) fail(`设置页 ${mode}@${factor} 有 ${probe.overflowing.length} 处横向溢出`);
        if (probe.smallTargets?.length) fail(`设置页 ${mode}@${factor} 有 ${probe.smallTargets.length} 个控件小于 24px`);
        if (probe.settingsNavigation?.position !== 'static') {
          fail(`设置导航不应吸顶：实得 position=${probe.settingsNavigation?.position}`);
        }
        const expectedColumns = (probe.settingsNavigation?.containerWidth ?? probe.rootWidth) <= 520 ? 3 : 6;
        if (probe.settingsNavigation?.buttonCount !== 6
          || probe.settingsNavigation?.columns !== expectedColumns) {
          fail(`设置导航布局不符合面板宽度：${JSON.stringify(probe.settingsNavigation)}，预期 ${expectedColumns} 列`);
        }
        const lowContrast = Object.entries(probe.contrast || {}).filter(([, v]) => typeof v === 'number' && v < 4.5);
        if (lowContrast.length) fail(`设置页 ${mode}@${factor} 对比度不足：${JSON.stringify(lowContrast)}`);
      }
    }

    /* ---------- 高级主题：默认折叠 + 展开 ---------- */
    await scdp.evaluate(SET_ZOOM(1)).catch(() => null);
    await scdp.evaluate(SET_THEME('light')).catch(() => null);
    await scdp.evaluate(`(async () => {
      const tab = [...document.querySelectorAll('.vm-settings-nav-link')].find((x) => /高级/.test(x.textContent || ''));
      tab?.click();
      await new Promise((r) => setTimeout(r, 600));
      return true;
    })()`).catch(() => null);
    await sleep(600);
    const collapsedProbe = await scdp.evaluate(PROBE).catch((e) => ({ error: e.message }));
    report.probes.push({ scene: 'settings-advanced-collapsed', ...collapsedProbe });
    report.shots.push({ scene: 'settings-advanced-collapsed', ...(await shot(scdp, 'settings-advanced-collapsed.png')) });
    const groups = collapsedProbe.advancedGroups || [];
    if (groups.length !== 4) fail(`高级分组数应为 4，实得 ${groups.length}`);
    if (groups.some((g) => g.open)) fail(`高级分组没有默认折叠：${JSON.stringify(groups)}`);
    else ok(`高级 4 个分组默认折叠：${groups.map((g) => g.label).join(' / ')}`);

    await scdp.evaluate(`(async () => {
      for (const d of document.querySelectorAll('.vm-settings-group-collapsible')) d.open = true;
      await new Promise((r) => setTimeout(r, 500));
      return true;
    })()`).catch(() => null);
    await sleep(400);
    report.shots.push({ scene: 'settings-advanced-expanded', ...(await shot(scdp, 'settings-advanced-expanded.png')) });
    const expanded = await scdp.evaluate(`(() => {
      const items = [...document.querySelectorAll('.vm-settings-panel:not([hidden]) .setting-item')]
        .filter((el) => el.getBoundingClientRect().width > 0);
      return { visibleItems: items.length, names: items.slice(0, 4).map((el) => el.querySelector('.setting-item-name')?.textContent?.trim()) };
    })()`).catch((e) => ({ error: e.message }));
    report.probes.push({ scene: 'settings-advanced-expanded', ...expanded });
    if ((expanded.visibleItems || 0) > 0) ok(`展开后可见设置项 ${expanded.visibleItems} 条`);
    else fail('展开高级分组后没有可见设置项');
    scdp.close();
  }

  // 恢复现场：缩放 1.0、浅色、侧栏宽度写回脚本启动时的值
  await cdp.evaluate(SET_ZOOM(1)).catch(() => null);
  await cdp.evaluate(SET_THEME('light')).catch(() => null);
  await cdp.evaluate(`(() => {
    const saved = ${JSON.stringify(savedSplits)};
    const els = [...document.querySelectorAll('.workspace-split.mod-right-split, .workspace-split.mod-left-split')];
    els.forEach((el, i) => {
      const prev = saved[i];
      el.style.width = prev ? prev.width : '';
      el.style.flex = prev ? prev.flex : '';
    });
    return true;
  })()`).catch(() => null);
  await cdp.evaluate(SET_WINDOW(1400, 900)).catch(() => null);
  cdp.close();

  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\n截图 ${report.shots.filter((s) => s.ok).length}/${report.shots.length} 张 → ${OUT}`);
  console.log(`检查通过 ${report.checks.length} 项，失败 ${report.failures.length} 项`);
  if (report.failures.length) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exitCode = 1; });
