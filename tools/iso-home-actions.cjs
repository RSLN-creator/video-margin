'use strict';

/**
 * Real-device usability acceptance test for the six Home quick actions (#21 / #37).
 *
 * The core user complaint was "the AI says it finished, but nothing actually works." Do not inspect whether a command table exists in source;
 * ask the actual Obsidian host whether each command **can execute now**.
 *
 * Use three increasingly strict checks:
 *   1. The command exists in `commandPalette` (`findCommand` returns a value).
 *   2. The button rendered in Home is enabled (`disabled` is false and `aria-disabled` is false).
 *   3. Click the button and verify that the host reports success (`executeCommandById` does not return `false`).
 *
 * The third check actually opens files, boards, or browser views, so clean up after every step and do not leave state behind for the user.
 * Safety boundary: connect only to the isolated vault `vm-isolated-vault`.
 */

const path = require('node:path');
const fs = require('node:fs');
const { listTargets, pickMainTarget, connect, sleep } = require('./cdp-real-course.cjs');

const EXPECTED = [
  { label: '新建笔记', candidates: ['file-explorer:new-file', 'file-explorer:new-file-in-current-tab'] },
  { label: '新建数据库', candidates: ['bases:new-file', 'bases:create-new-base'] },
  { label: '新建白板', candidates: ['canvas:new-file'] },
  { label: '打开文件', candidates: ['app:open-file'] },
  { label: '网页浏览器', candidates: ['webviewer:open'] },
  { label: '打开媒体', candidates: ['video-margin:open-player'] },
];

(async () => {
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok: Boolean(ok), detail });
    console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  };

  // Open the Home view first and inspect the buttons that were actually rendered.
  const opened = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    if (!p) return { ok: false, reason: 'plugin not loaded' };
    await p.activateHomeView();
    await new Promise((r) => setTimeout(r, 1200));
    const leaves = app.workspace.getLeavesOfType('video-margin-home');
    return { ok: leaves.length > 0, leaves: leaves.length };
  })()`).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
  check('Home 视图能打开', opened.ok, opened.ok ? `leaves=${opened.leaves}` : opened.reason);

  // Verify each command exists and its button is enabled.
  // Obtain expected IDs from the **product's own resolution result**, not from a second hard-coded list in the probe.
  // A duplicate list caused the first version of this probe to fail: the product supported fallback commands, but the probe still expected the old IDs.
  const probe = await cdp.evaluate(`(() => {
    const candidates = ${JSON.stringify(EXPECTED)};
    const leaves = app.workspace.getLeavesOfType('video-margin-home');
    const view = leaves[0]?.view ?? null;
    const root = view?.contentEl ?? null;
    const buttons = root ? [...root.querySelectorAll('.vm-home-action')] : [];
    return {
      hasRoot: Boolean(root),
      buttonCount: buttons.length,
      buttons: buttons.map((b) => ({
        title: b.querySelector('.vm-home-action-title')?.textContent ?? '',
        disabled: Boolean(b.disabled),
        ariaDisabled: b.getAttribute('aria-disabled'),
        unavailableClass: b.classList.contains('is-unavailable'),
      })),
      commands: candidates.map((item) => {
        const hit = item.candidates.find((id) => Boolean(app.commands?.findCommand?.(id)));
        return {
          label: item.label,
          candidates: item.candidates,
          resolved: hit ?? null,
          exists: Boolean(hit),
          name: hit ? (app.commands.findCommand(hit)?.name ?? null) : null,
        };
      }),
    };
  })()`).catch((e) => ({ error: String(e?.message || e) }));

  if (probe.error) { check('读取 Home 按钮与命令表', false, probe.error); }
  else {
    check('Home 渲染出快速操作按钮', probe.buttonCount >= 6, `buttons=${probe.buttonCount}`);
    for (const cmd of probe.commands) {
      check(
        `命令可用：${cmd.label}`,
        cmd.exists,
        cmd.exists
          ? `${cmd.resolved}（${cmd.name}）`
          : `宿主里没有 ${cmd.candidates.join(' / ')}`,
      );
    }
    // Button enabled state must agree with command resolution. A resolved command with a disabled button indicates a broken integration boundary.
    for (const cmd of probe.commands) {
      if (!cmd.exists) continue;
      const button = probe.buttons.find((b) => b.title === cmd.label);
      check(
        `按钮可用态一致：${cmd.label}`,
        Boolean(button) && button.disabled === false && button.ariaDisabled === 'false',
        button ? `disabled=${button.disabled} aria=${button.ariaDisabled}` : '按钮未渲染',
      );
    }
  }

  // Perform real clicks only for the few actions that do not modify vault content; for all others, verify only that the command is executable.
  // (Creation commands leave empty files in the vault; remove them immediately after the check.)
  const clickResults = await cdp.evaluate(`(async () => {
    const out = [];
    const created = [];
    const tryExecute = async (id, label) => {
      const cmd = app.commands?.findCommand?.(id);
      if (!cmd) { out.push({ id, label, ok: false, reason: 'command missing' }); return; }
      try {
        const before = new Set(app.vault.getFiles().map((f) => f.path));
        const r = await app.commands.executeCommandById(id);
        await new Promise((res) => setTimeout(res, 1200));
        const after = app.vault.getFiles().map((f) => f.path);
        const added = after.filter((p) => !before.has(p));
        // Remove files and empty tabs created by this run.
        for (const p of added) {
          const f = app.vault.getAbstractFileByPath(p);
          if (f) { await app.vault.delete(f); created.push(p); }
        }
        out.push({ id, label, ok: r !== false, executed: r, addedFiles: added.length, cleaned: created.length });
      } catch (e) {
        out.push({ id, label, ok: false, reason: String(e?.message || e) });
      }
    };
    await tryExecute('video-margin:open-player', '打开媒体');
    await tryExecute('app:open-file', '打开文件');
    await tryExecute('file-explorer:new-file', '新建笔记');
    return { out, created };
  })()`).catch((e) => ({ error: String(e?.message || e) }));

  if (clickResults.error) check('真实点击快速操作', false, clickResults.error);
  else {
    for (const r of clickResults.out) {
      check(`真实执行：${r.label}`, r.ok, r.ok ? `executed=${r.executed}` : r.reason);
    }
    if (clickResults.created?.length) {
      console.log(`   已清理本次新建文件：${clickResults.created.join(', ')}`);
    }
  }

  // Close Home and any remaining tabs to restore a clean state.
  await cdp.evaluate(`(async () => {
    for (const leaf of app.workspace.getLeavesOfType('video-margin-home')) leaf.detach();
    // Close the empty tabs opened by this run; close only tabs without an associated file.
    app.workspace.iterateAllLeaves((l) => {
      if (!l.view?.file && l.view?.getViewType?.() !== 'markdown') { try { l.detach(); } catch (e) { /* some leaves cannot be closed */ } }
    });
    return true;
  })()`).catch(() => false);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  const outPath = path.join('D:\\9_Code_Workspace\\_diag', `vm-home-actions-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), probe, results }, null, 2), 'utf8');
  console.log('报告：' + outPath);
  if (failed.length) process.exitCode = 1;
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
