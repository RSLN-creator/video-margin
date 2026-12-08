'use strict';

/**
 * 核对"文件已替换"与"进程已加载"是否一致。
 *
 * 判据：比较 `main.js` 的 mtime 与 Obsidian 进程的启动时间。
 * 若进程先于文件启动，那它加载的一定是旧内容——不管文件现在多新。
 *
 * 这一类坑在部署上很常见：以为"换了文件就生效"，实际要重启应用。
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { listTargets, connect } = require('./cdp-real-course.cjs');

const MAIN = 'D:\\9_Code_Workspace\\_work\\vm-isolated-vault\\.obsidian\\plugins\\video-margin\\main.js';

(async () => {
  const st = fs.statSync(MAIN);
  console.log('main.js mtime:', st.mtime.toISOString(), `${st.size} 字节`);

  // 用插件的 loadedAt（若有）与进程信息推断启动时刻
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const info = await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    return {
      // Obsidian 没直接暴露启动时间，用 performance.timeOrigin 作为页面创建时刻
      pageTimeOrigin: performance.timeOrigin,
      pageAgeSec: Math.round((Date.now() - performance.timeOrigin) / 1000),
      pluginHasTarget: typeof p?.reviewTargetFile === 'function',
    };
  })()`);
  const startedAt = new Date(info.pageTimeOrigin).toISOString();
  console.log('进程页面创建时刻:', startedAt, `（已运行 ${info.pageAgeSec}s）`);

  const fileNewer = st.mtime.getTime() > info.pageTimeOrigin;
  console.log('');
  console.log(fileNewer
    ? '⚠ main.js 比进程**更新**：当前进程加载的是旧内容，必须重启 Obsidian'
    : '✅ main.js 早于进程启动：进程加载的应当就是这份文件');

  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
