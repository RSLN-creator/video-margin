'use strict';

/**
 * 单点定位：真机 `makeReviewCards` 里读到的正文，与磁盘正文是否逐字节相同。
 *
 * 已经排除的：bundle 哈希一致、进程完整重启、bundle 内含最新判据。
 * 剩下的唯一可疑点是**读取路径**：`this.editorFor(file)?.getValue()`
 * 可能拿到编辑器缓冲区，而它未必等于 `vault.read()`。
 *
 * 做法：在真机里同时取三种来源，各自求长度与首尾哈希，再比对。
 */

const crypto = require('node:crypto');
const { listTargets, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';

(async () => {
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const r = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    const vaultText = await app.vault.read(f);
    const editorText = p.editorFor(f)?.getValue() ?? null;
    // 插件内部用的正是这一句
    const usedText = p.editorFor(f)?.getValue() ?? await app.vault.read(f);
    return {
      vaultLen: vaultText.length,
      editorLen: editorText ? editorText.length : null,
      usedLen: usedText.length,
      editorEqualsVault: editorText === null ? null : editorText === vaultText,
      usedEqualsVault: usedText === vaultText,
      // 取前 80 字与后 80 字做指纹，避免整段回传
      vaultHead: vaultText.slice(0, 80),
      usedHead: usedText.slice(0, 80),
      vaultTail: vaultText.slice(-80),
      usedTail: usedText.slice(-80),
    };
  })()`);
  console.log(JSON.stringify(r, null, 2));
  console.log('vaultHead sha:', crypto.createHash('sha256').update(r.vaultHead).digest('hex').slice(0, 16));
  console.log('usedHead  sha:', crypto.createHash('sha256').update(r.usedHead).digest('hex').slice(0, 16));

  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
