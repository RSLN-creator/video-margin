'use strict';

/**
 * 拆分后的真机装配验证（Issue #19）。
 *
 * 为什么不能只靠 Node 测试：拆分改变的是"模块怎么被 require 与装配"，
 * 而 Node 测试用替身加载模块，只有 Electron 里跑真实插件才能证明
 * 生产构建的模块图是通的、它引用的宿主 API 在这个 Obsidian 版本里真的存在。
 *
 * 判据都是**可观察的运行状态**，不是源码字符串：
 *   - 插件是否 load 成功且 pipeline2 装配完成；
 *   - 四个迁出的适配器是否真的是模块实例且方法可用；
 *   - 设置页能否真的 display() 出控件（走 ui/settings-tab.js）；
 *   - 工具栏能否在真实媒体视图上挂载。
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

const PROBE = `(async () => {
  const id = 'video-margin';
  const p = app.plugins.plugins[id];
  if (!p) return { loaded: false };

  const out = { loaded: true, version: p.manifest?.version ?? null };

  // 1) 链路装配结果（唯一链路，失败会留下结构化原因）
  out.pipelineLink = p.pipelineLink ?? null;
  out.pipeline2 = Boolean(p.pipeline2);
  out.coordinator = Boolean(p.pipeline2?.coordinator);
  out.jobStore = Boolean(p.pipeline2?.jobStore);

  // 2) 四个迁出的适配器是否真实存在且方法可用
  out.adapters = {
    capture: {
      present: Boolean(p.capture),
      hasWebContentsFor: typeof p.capture?.webContentsFor === 'function',
      hasContentsForCapture: typeof p.capture?.contentsForCapture === 'function',
    },
    media: {
      present: Boolean(p.media),
      hasMeta: typeof p.media?.meta === 'function',
      hasCues: typeof p.media?.cues === 'function',
      hasIdentity: typeof p.media?.identity === 'function',
      hasAllMediaViews: typeof p.media?.allMediaViews === 'function',
      hasNoteFileFor: typeof p.media?.noteFileFor === 'function',
      hasRefreshPlayedPart: typeof p.media?.refreshPlayedPart === 'function',
    },
    secrets: {
      present: Boolean(p.secrets),
      hasCurrent: typeof p.secrets?.current === 'function',
      hasSet: typeof p.secrets?.set === 'function',
      hasClear: typeof p.secrets?.clear === 'function',
      available: (() => { try { return p.secrets?.available?.() ?? null; } catch (e) { return 'throw:' + (e?.message || e); } })(),
    },
    model: {
      present: Boolean(p.model),
      hasKey: typeof p.model?.key === 'function',
      hasPost: typeof p.model?.post === 'function',
      hasAsr: typeof p.model?.asr === 'function',
      hasTts: typeof p.model?.tts === 'function',
      hasProbe: typeof p.model?.probe === 'function',
    },
  };

  // 3) 设置页能否真的装配出控件（走 ui/settings-tab.js 的 display）
  let settingTab = null;
  try {
    const tabs = app.setting?.settingTabs ?? [];
    const tab = tabs.find((t) => t?.plugin === p);
    if (tab) {
      tab.containerEl.empty?.();
      tab.display();
      const settings = tab.containerEl.querySelectorAll('.setting-item');
      const advanced = tab.containerEl.querySelectorAll('details.vm-settings-advanced');
      const nav = tab.containerEl.querySelectorAll('.vm-settings-nav-link');
      settingTab = { rendered: true, settingItems: settings.length, advancedSections: advanced.length, navLinks: nav.length };
    } else {
      settingTab = { rendered: false, reason: 'setting tab not registered' };
    }
  } catch (e) {
    settingTab = { rendered: false, reason: 'display threw: ' + (e?.message || e) };
  }
  out.settingTab = settingTab;

  // 4) Settings schema 单一来源是否生效（出厂默认真的被读到）
  out.settings = {
    visualAssets: p.settings?.visualAssets ?? null,
    model: p.settings?.model ?? null,
    recordIntervalSec: p.settings?.recordIntervalSec ?? null,
    hasPrompt: typeof p.settings?.prompt === 'string' && p.settings.prompt.length > 0,
  };

  // 5) 工具栏：当前是否有媒体视图，以及它会挂载成什么样
  try {
    const views = p.media?.allMediaViews?.() ?? [];
    out.mediaViews = views.length;
    if (views.length) {
      const v = views[0];
      out.toolbar = {
        viewType: v?.getViewType?.() ?? null,
        hasHostClass: Boolean(v?.containerEl?.classList?.contains('vm-host')),
        bars: v?.containerEl?.querySelectorAll?.('.vm-bar')?.length ?? 0,
        barFit: v?.containerEl?.querySelector?.('.vm-bar')?.dataset?.fit ?? null,
      };
    } else {
      out.toolbar = { mounted: false, reason: 'no media view open' };
    }
  } catch (e) {
    out.toolbar = { mounted: false, reason: 'threw: ' + (e?.message || e) };
  }

  // 6) 复习卡/命令等宿主职责仍在
  out.hostMethods = {
    makeReviewCards: typeof p.makeReviewCards === 'function',
    openReviewCards: typeof p.openReviewCards === 'function',
    persistSegment: typeof p.persistSegment === 'function',
    pumpGeneration: typeof p.pumpGeneration === 'function',
    start: typeof p.start === 'function',
    fitBar: typeof p.fitBar === 'function',
  };

  return out;
})()`;

(async () => {
  const targets = await listTargets();
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);
  const result = await cdp.evaluate(PROBE).catch((e) => ({ error: String(e) }));
  console.log(JSON.stringify(result, null, 2));
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
