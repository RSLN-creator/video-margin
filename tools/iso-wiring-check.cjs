'use strict';

/**
 * Real-device assembly verification after module extraction (Issue #19).
 *
 * Why Node tests alone are insufficient: extraction changes how modules are required and assembled.
 * Node tests load modules through stubs; only running the real plugin in Electron can prove
 * that the production module graph is connected and that its host APIs actually exist in this Obsidian version.
 *
 * All criteria are **observable runtime states**, not source-code strings:
 *   - Whether the plugin loads successfully and `pipeline2` is assembled.
 *   - Whether the four extracted adapters are actual module instances with callable methods.
 *   - Whether the settings page actually renders controls through `ui/settings-tab.js`.
 *   - Whether the toolbar mounts on a real media view.
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

const PROBE = `(async () => {
  const id = 'video-margin';
  const p = app.plugins.plugins[id];
  if (!p) return { loaded: false };

  const out = { loaded: true, version: p.manifest?.version ?? null };

  // 1. Pipeline assembly result (single path; failures retain structured reasons).
  out.pipelineLink = p.pipelineLink ?? null;
  out.pipeline2 = Boolean(p.pipeline2);
  out.coordinator = Boolean(p.pipeline2?.coordinator);
  out.jobStore = Boolean(p.pipeline2?.jobStore);

  // 2. Whether the four extracted adapters exist and expose usable methods.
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

  // 3. Whether the settings page actually renders controls through `display` in `ui/settings-tab.js`.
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

  // 4. Whether the single settings-schema source of truth is active and factory defaults are read.
  out.settings = {
    visualAssets: p.settings?.visualAssets ?? null,
    model: p.settings?.model ?? null,
    recordIntervalSec: p.settings?.recordIntervalSec ?? null,
    hasPrompt: typeof p.settings?.prompt === 'string' && p.settings.prompt.length > 0,
  };

  // 5. Toolbar: whether a media view is present and how the toolbar mounts.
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

  // 6. Whether host responsibilities such as review cards and commands remain available.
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
