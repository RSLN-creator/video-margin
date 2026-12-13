'use strict';
// Reload the plugin in the isolated vault so the new build and settings take effect.
const { listTargets, connect } = require('./cdp-real-course.cjs');

(async () => {
  const pages = (await listTargets()).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  // The main window loads `app://`; the settings window uses `about:blank` and has no `app` in its context.
  // Selecting the first page connected to the wrong window after the settings window opened, causing `app is not defined`.
  const target = pages.find((t) => /^app:\/\//.test(t.url || ''))
    || pages.find((t) => !/^设置/.test(t.title || ''))
    || pages[0];
  if (!target) { console.log('无实例'); process.exitCode = 2; return; }
  console.log('连接主窗口:', target.title);
  const cdp = await connect(target.webSocketDebuggerUrl);
  const code = `(async () => {
    const id = 'video-margin';
    await app.plugins.disablePlugin(id);
    await new Promise((r) => setTimeout(r, 500));
    await app.plugins.enablePlugin(id);
    await new Promise((r) => setTimeout(r, 1500));
    const p = app.plugins.plugins[id];
    return {
      loaded: Boolean(p),
      grid: p?.settings?.visualGridWidth ?? null,
      visualAssets: p?.settings?.visualAssets ?? null,
      pipeline2: p?.settings?.pipeline2 ?? null,
      bridge: Boolean(p?.pipeline2?.coordinator?.visualBridge),
      bridgeEnabled: p?.pipeline2?.coordinator?.visualBridge?.enabled ?? null,
      status: p?.pipeline2Status ?? null,
    };
  })()`;
  const r = await cdp.evaluate(code).catch((e) => ({ error: String(e) }));
  console.log(JSON.stringify(r, null, 2));
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
