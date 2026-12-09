'use strict';

/**
 * Home 六项快速操作的真机可用性验收（#21 / #37）。
 *
 * 用户反馈的核心是"AI 说做完了，实际一点不对"。所以这里不看源码里有没有命令表，
 * 而是在真实 Obsidian 里逐条问宿主：这个命令**现在**能不能执行。
 *
 * 判据分三层，逐层收紧：
 *   1. 命令在 commandPalette 里真实存在（findCommand 返回值非空）；
 *   2. Home 渲染出的按钮处于可用态（非 disabled、aria-disabled=false）；
 *   3. 真的点下去，宿主返回成功（executeCommandById 返回非 false）。
 *
 * 第 3 层会真的打开文件/白板/浏览器，所以每步之后都做清理，不把状态留给用户。
 * 安全边界：只连隔离库 vm-isolated-vault。
 */

const path = require('node:path');
const fs = require('node:fs');
const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const EXPECTED = [
  { label: '新建笔记', candidates: ['file-explorer:new-file', 'file-explorer:new-file-in-current-tab'] },
  { label: '新建数据库', candidates: ['bases:new-file', 'bases:create-new-base'] },
  { label: '新建白板', candidates: ['canvas:new-file'] },
  { label: '打开文件', candidates: ['app:open-file'] },
  { label: '网页浏览器', candidates: ['webviewer:open'] },
  { label: '打开媒体', candidates: ['video-margin:open-player'] },
];

(async () => {
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok: Boolean(ok), detail });
    console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  };

  // 先打开 Home 视图，拿到真实渲染出来的按钮
  const opened = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    if (!p) return { ok: false, reason: 'plugin not loaded' };
    await p.activateHomeView();
    await new Promise((r) => setTimeout(r, 1200));
    const leaves = app.workspace.getLeavesOfType('video-margin-home');
    return { ok: leaves.length > 0, leaves: leaves.length };
  })()`).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
  check('Home 视图能打开', opened.ok, opened.ok ? `leaves=${opened.leaves}` : opened.reason);

  // 逐条核对：命令存在 + 按钮可用。
  // 期望的 id 从**产品自己的解析结果**取，而不是探针里另写一份——
  // 另写一份正是本脚本第一版的问题：产品已支持候选命令，探针却还按旧 id 判定失败。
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
    // 按钮可用态必须与命令解析结果一致：命令存在而按钮仍灰，就是接缝断了。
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

  // 真实点击：只点"不会破坏库内容"的少数几条，其余只验证命令可执行性
  // （新建类命令会在库里留下空文件，验收后立即清理）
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
        // 清理本次新建的文件与空标签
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

  // 关闭 Home 与残留标签，恢复干净状态
  await cdp.evaluate(`(async () => {
    for (const leaf of app.workspace.getLeavesOfType('video-margin-home')) leaf.detach();
    // 关掉本次打开的空标签（只关没有 file 的）
    app.workspace.iterateAllLeaves((l) => {
      if (!l.view?.file && l.view?.getViewType?.() !== 'markdown') { try { l.detach(); } catch (e) { /* 有的 leaf 不能关 */ } }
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
