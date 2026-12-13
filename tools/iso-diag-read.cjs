'use strict';

/**
 * Isolate whether the body read by `makeReviewCards` on a real device is byte-for-byte identical to the body on disk.
 *
 * Already ruled out: matching bundle hashes, a full process restart, and the latest criteria being present in the bundle.
 * The remaining suspect is the **read path**: `this.editorFor(file)?.getValue()`
 * may return the editor buffer, which is not necessarily the same as `vault.read()`.
 *
 * Method: retrieve all three sources on the real device, calculate each length and prefix/suffix hash, then compare them.
 */

const crypto = require('node:crypto');
const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';

(async () => {
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const r = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    const vaultText = await app.vault.read(f);
    const editorText = p.editorFor(f)?.getValue() ?? null;
    // This is the exact expression used internally by the plugin.
    const usedText = p.editorFor(f)?.getValue() ?? await app.vault.read(f);
    return {
      vaultLen: vaultText.length,
      editorLen: editorText ? editorText.length : null,
      usedLen: usedText.length,
      editorEqualsVault: editorText === null ? null : editorText === vaultText,
      usedEqualsVault: usedText === vaultText,
      // Fingerprint the first and last 80 characters instead of returning the entire body.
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
