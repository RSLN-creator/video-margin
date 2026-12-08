'use strict';

/**
 * 核对"当前 Obsidian 进程里真正加载的插件代码"是哪一份。
 *
 * 为什么需要单列一个检查：`app.plugins.disablePlugin()` + `enablePlugin()` 不一定
 * 重新从磁盘读 main.js —— Obsidian 会缓存已加载的 bundle。于是
 * "文件已替换、哈希已一致"与"运行的是新代码"是两件事。
 *
 * 本脚本用**只有新代码才有的符号**判断：
 *   - `reviewTargetFile`（本轮新加，旧版没有）
 *   - `persistSegment` / `pumpGeneration`（P1 拆分，更早的版本没有）
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

(async () => {
  const targets = await listTargets();
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);
  const r = await cdp.evaluate(`(() => {
    const id = 'video-margin';
    const p = app.plugins.plugins[id];
    if (!p) return { loaded: false };
    const marks = {
      reviewTargetFile: typeof p.reviewTargetFile,
      makeReviewCards: typeof p.makeReviewCards,
      openReviewCards: typeof p.openReviewCards,
      persistSegment: typeof p.persistSegment,
      pumpGeneration: typeof p.pumpGeneration,
      ingestIntoSegment: typeof p.ingestIntoSegment,
    };
    // 新版才有 reviewTargetFile；它的存在说明加载的是本轮之后的 bundle。
    return {
      loaded: true,
      marks,
      isCurrentBuild: marks.reviewTargetFile === 'function' && marks.persistSegment === 'function',
    };
  })()`);
  console.log(JSON.stringify(r, null, 2));
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
