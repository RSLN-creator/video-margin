'use strict';

/**
 * Locate the cause of the discrepancy where the real device produces 10 cards but Node produces none.
 *
 * Both sides use the same file and bundle but produce different results. Only two explanations remain:
 *   1. The body read by the live plugin differs from the file on disk (unsaved editor buffer).
 *   2. The live plugin is not calling the `rebuildFromMarkdown` path.
 *
 * This script retrieves the exact body read by the live plugin, writes it under `_work`,
 * and reruns the same `dist` code in Node to distinguish between the two causes.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';
const OUT = path.join(__dirname, '..', '_work', 'iso-note-as-seen.md');

(async () => {
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const seen = await cdp.evaluate(`(async () => {
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    const viaVault = await app.vault.read(f);
    const leaf = app.workspace.getLeaf('tab');
    await leaf.openFile(f);
    await new Promise((r) => setTimeout(r, 500));
    const view = app.workspace.activeLeaf?.view;
    const viaEditor = view?.editor?.getValue?.() ?? null;
    const p = app.plugins.plugins['video-margin'];
    const viaPlugin = p.editorFor ? (p.editorFor(f)?.getValue() ?? null) : null;
    return {
      vaultBytes: viaVault.length,
      editorBytes: viaEditor ? viaEditor.length : null,
      pluginEditorBytes: viaPlugin ? viaPlugin.length : null,
      // Check whether the editor buffer matches the file on disk; a mismatch indicates unsaved changes.
      editorMatchesVault: viaEditor === null ? null : viaEditor === viaVault,
      vault: viaVault,
      editor: viaEditor,
    };
  })()`);

  console.log('=== 三种读法的字节数 ===');
  console.log(JSON.stringify({
    vaultBytes: seen.vaultBytes,
    editorBytes: seen.editorBytes,
    pluginEditorBytes: seen.pluginEditorBytes,
    editorMatchesVault: seen.editorMatchesVault,
  }, null, 2));

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, seen.vault, 'utf8');
  if (seen.editor && seen.editor !== seen.vault) {
    fs.writeFileSync(OUT.replace('.md', '.editor.md'), seen.editor, 'utf8');
    console.log(`编辑器内容另存：${OUT.replace('.md', '.editor.md')}`);
  }
  console.log(`磁盘内容已存：${OUT}`);

  // Recompute the result with the same `dist` logic using the body actually seen by the plugin.
  const { rebuildFromMarkdown } = require('../domain/course-context');
  const studyUnits = require('../note/study-units');
  const cards = require('../note/cards');

  for (const [label, text] of [['vault', seen.vault], ['editor', seen.editor]]) {
    if (!text) continue;
    const ctx = rebuildFromMarkdown(text);
    const units = studyUnits.toStudyUnits(ctx);
    const built = cards.renderCards(units, { deck: 't' });
    console.log(`--- ${label}: 概念 ${ctx.concepts.length} / 单元 ${units.length} / 卡 ${built.cards.length}`);
    for (const c of built.cards.slice(0, 4)) {
      console.log(`    Q: ${c.front.slice(0, 44)} | A: ${(c.back || '').slice(0, 34).replace(/\n/g, ' ')}`);
    }
  }

  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
