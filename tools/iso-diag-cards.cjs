'use strict';

/**
 * Diagnose why `makeReviewCards` does not produce a file in real Obsidian.
 *
 * The mock vault used by unit tests provides `process()`, `create()`, and `getAbstractFileByPath()`.
 * A real `TFile` has a different shape: `parent.path` may be `/` at the vault root, and `basename` has no extension.
 * In some versions, `vault.process` also requires a `TFile` rather than a path. Misunderstanding any of these details
 * can produce the result "the command ran, but no file appeared" while unit tests remain green.
 *
 * This script is read-only: it prints the real `TFile` shape, the calculated target path, and each intermediate result from the command.
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';

(async () => {
  const targets = await listTargets();
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const fileShape = await cdp.evaluate(`(() => {
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    if (!f) return { found: false };
    return {
      found: true,
      constructor: f.constructor?.name,
      path: f.path,
      name: f.name,
      basename: f.basename,
      extension: f.extension,
      parentPath: f.parent?.path ?? null,
      parentIsRoot: f.parent?.isRoot ?? null,
      hasVaultProcess: typeof app.vault.process,
      hasVaultCreate: typeof app.vault.create,
      hasVaultRead: typeof app.vault.read,
    };
  })()`);
  console.log('=== TFile 真实形状 ===');
  console.log(JSON.stringify(fileShape, null, 2));

  const computed = await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    let path = null; let err = null;
    try { path = p.reviewCardsPath(f); } catch (e) { err = String(e); }
    return { path, err };
  })()`);
  console.log('=== reviewCardsPath 计算结果 ===');
  console.log(JSON.stringify(computed, null, 2));

  // Reproduce the internal steps of `makeReviewCards` one by one to locate the failure.
  const steps = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    const out = {};
    try {
      const raw = p.editorFor(f)?.getValue() ?? await app.vault.read(f);
      out.readBytes = raw.length;
      const ctx = (typeof window !== 'undefined' ? null : null);
      return out;
    } catch (e) { out.readErr = String(e); }
    return out;
  })()`);
  console.log('=== 读正文 ===');
  console.log(JSON.stringify(steps, null, 2));

  // Capture the Notice text from one real invocation; the plugin reports errors through `Notice`.
  const call = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const captured = [];
    const OrigNotice = window.Notice || window.obsidian?.Notice;
    if (OrigNotice) {
      const old = OrigNotice.prototype.setMessage;
      OrigNotice.prototype.setMessage = function (msg) { captured.push(String(msg)); return old ? old.call(this, msg) : this; };
    }
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    const target = p.reviewCardsPath(f);
    const existedBefore = Boolean(app.vault.getAbstractFileByPath(target));
    await p.makeReviewCards({ view: app.workspace.activeLeaf?.view ?? null });
    await new Promise((r) => setTimeout(r, 800));
    const produced = Boolean(app.vault.getAbstractFileByPath(target));
    return { target, existedBefore, produced, captured };
  })()`);
  console.log('=== 真实调用 ===');
  console.log(JSON.stringify(call, null, 2));

  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
