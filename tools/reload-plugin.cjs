'use strict';
// 在隔离库里重新加载插件，让新构建与设置生效。
const { listTargets, connect } = require('./cdp-real-course.cjs');

(async () => {
  const pages = (await listTargets()).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  // 主窗口是加载了 app:// 的那个；设置窗口是 about:blank，它的上下文里没有 `app`。
  // 之前只按"第一个 page"取，打开过设置窗口后就会连错窗口并报 app is not defined。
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
