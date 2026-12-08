'use strict';

/**
 * 定位"真机产出 10 张卡、Node 侧产出 0 张"的差异来源。
 *
 * 两边喂的是同一个文件、同一份 bundle，结果不同，只有两种可能：
 *   1. 真机读到的正文与磁盘上的不同（编辑器里未保存的缓冲区）；
 *   2. 真机调用的不是 `rebuildFromMarkdown` 那条路径。
 *
 * 这个脚本从真机里把"插件实际读到的那段正文"取回来，写到 _work 下，
 * 再用 Node 侧同一份 dist 重新跑一次，就能判断是 1 还是 2。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';
const OUT = path.join(__dirname, '..', '_work', 'iso-note-as-seen.md');

(async () => {
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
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
      // 编辑器与磁盘是否一致（不一致说明有未保存改动）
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

  // 用同一份 dist 逻辑对"插件实际看到的正文"重算一次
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
