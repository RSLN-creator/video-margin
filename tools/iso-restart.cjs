'use strict';

/**
 * 完整重启隔离库实例，让 Obsidian 重新从磁盘加载 main.js。
 *
 * 为什么需要 `app.relaunch()` 而不是 disable/enable 插件：
 * 实测发现 `disablePlugin()` + `enablePlugin()` 之后，插件实例上的**新符号确实存在**
 * （说明代码对象换了），但 `rebuildFromMarkdown` 的旧行为仍在生效——
 * 也就是模块级缓存/闭包没有被真正重新求值。用插件 API 做的"重载"
 * 不等于"从磁盘重新加载 bundle"。
 *
 * 这一点本身就是部署纪律：替换 main.js 后**必须重启 Obsidian**，
 * 只看"插件已启用"不能证明新代码在跑。
 */

const { listTargets, connect, launch, waitForTarget, sleep } = require('./cdp-real-course.cjs');

(async () => {
  const before = await listTargets();
  if (before.length) {
    const page = before.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (page) {
      const cdp = await connect(page.webSocketDebuggerUrl).catch(() => null);
      if (cdp) {
        // app.relaunch 在 Obsidian 里可用；失败也不影响下面的兜底提示。
        await cdp.evaluate(`(() => {
          try { app.relaunch(); app.quit(); return 'relaunch'; }
          catch (e) { return 'failed: ' + String(e); }
        })()`).catch(() => {});
        cdp.close();
        await sleep(4000);
      }
    }
  }

  // 等旧进程彻底退出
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
