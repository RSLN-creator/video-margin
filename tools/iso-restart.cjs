'use strict';

/**
 * Fully restart the isolated vault instance so Obsidian reloads `main.js` from disk.
 *
 * Why use `app.relaunch()` instead of disabling and re-enabling the plugin:
 * Testing showed that after `disablePlugin()` + `enablePlugin()`, **new symbols did exist** on the plugin instance,
 * which indicated that the code object had changed, but the old `rebuildFromMarkdown` behavior was still active.
 * Module-level caches and closures had not been re-evaluated. A reload through the plugin API
 * is not the same as reloading the bundle from disk.
 *
 * This is a deployment requirement: after replacing `main.js`, **Obsidian must be restarted**.
 * Seeing that the plugin is enabled does not prove that the new code is running.
 */

const { listTargets, connect, launch, waitForTarget, sleep } = require('./cdp-real-course.cjs');

(async () => {
  const before = await listTargets();
  if (before.length) {
    const page = before.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (page) {
      const cdp = await connect(page.webSocketDebuggerUrl).catch(() => null);
      if (cdp) {
        // `app.relaunch` is available in Obsidian; if it fails, the fallback instructions below still apply.
        await cdp.evaluate(`(() => {
          try { app.relaunch(); app.quit(); return 'relaunch'; }
          catch (e) { return 'failed: ' + String(e); }
        })()`).catch(() => {});
        cdp.close();
        await sleep(4000);
      }
    }
  }

  // Wait for the old process to exit completely.
  for (let i = 0; i < 20; i += 1) {
    if ((await listTargets()).length === 0) break;
    await sleep(1000);
  }

  launch();
  const page = await waitForTarget({ timeoutMs: 120000 });
  if (!page) { console.error('重启后连接超时'); process.exitCode = 2; return; }
  await sleep(6000);

  const cdp = await connect(page.webSocketDebuggerUrl);
  const info = await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    return {
      vault: app.vault.getName(),
      loaded: Boolean(p),
      version: p?.manifest?.version ?? null,
      hasTarget: typeof p?.reviewTargetFile === 'function',
      hasPersist: typeof p?.persistSegment === 'function',
    };
  })()`);
  console.log(JSON.stringify(info, null, 2));
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
