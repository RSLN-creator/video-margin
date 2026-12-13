'use strict';

/**
 * Verify whether the replaced file matches the code loaded by the running process.
 *
 * Criterion: compare the 'main.js' modification time with the Obsidian process start time.
 * If the process started before the file was modified, it must have loaded the old content, regardless of how recent the file is now.
 *
 * This is a common deployment pitfall: replacing a file does not activate it; the application must be restarted.
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

const MAIN = 'D:\\9_Code_Workspace\\_work\\vm-isolated-vault\\.obsidian\\plugins\\video-margin\\main.js';

(async () => {
  const st = fs.statSync(MAIN);
  console.log('main.js mtime:', st.mtime.toISOString(), `${st.size} 字节`);

  // Use the plugin's 'loadedAt' value, if available, together with process information to infer startup time.
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const info = await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    return {
      // Obsidian does not expose its startup time directly; use 'performance.timeOrigin' as the page creation time.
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
