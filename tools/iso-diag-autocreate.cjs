'use strict';

/**
 * 只验证一件事：`noteFileFor(choose:true)` 在没有匹配笔记时会不会自动建。
 *
 * 为什么单独测：这是 #15「一键跟随」的核心行为，而它受三个条件共同影响——
 *   - `autoCreateNotes`（用户开关）；
 *   - 目标目录是否存在（createMediaNote 要先建目录）；
 *   - 目标文件名是否撞车（撞车会走选择器，表现为"卡住"）。
 * 三个条件里任何一个不满足，用户看到的就是"点了开始跟随，没反应"或"弹出选择器"。
 *
 * 这里逐步打印判定链上每一步的真实值，失败时能直接看出是哪个条件没满足。
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

const BV = 'BV1Jc6TYoEzQ';

(async () => {
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const r = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const s = p.settings;
    const save = { folder: s.noteFolder, template: s.noteNameTemplate, grouping: s.noteGrouping, auto: s.autoCreateNotes };
    const out = { steps: {} };
    try {
      s.noteFolder = 'Video Notes';
      s.noteNameTemplate = '';
      s.noteGrouping = 'per-part';
      s.autoCreateNotes = true;

      const meta = { video: 'https://www.bilibili.com/video/${BV}/?p=3', title: '__probe_自动建', duration: 0 };
      const key = p.media.noteKey(meta);
      const target = p.media.noteTargetPath(meta) + '.md';
      out.steps = {
        autoCreateNotes: s.autoCreateNotes,
        key,
        target,
        folderExists: Boolean(app.vault.getFolderByPath('Video Notes')),
        targetExists: Boolean(app.vault.getAbstractFileByPath(target)),
        hasExplicit: Object.hasOwn(s.noteBindings || {}, key),
        exactCandidates: app.vault.getMarkdownFiles().filter((f) => {
          const fm = app.metadataCache.getFileCache(f)?.frontmatter;
          return p.media.noteKey({ video: fm?.video || fm?.media || fm?.src }) === key;
        }).length,
        wouldCollide: p.media.notePathCollision(meta),
      };
      // 清理残留
      delete s.noteBindings[key];
      const old = app.vault.getAbstractFileByPath(target);
      if (old) await app.vault.delete(old);

      // 不直接 await：若它弹了选择器会永久挂住，CDP 只能超时。
      // 用竞速把'挂住'变成可观察结果。
      const racePromise = p.media.noteFileFor(null, { choose: true, meta });
      const timeoutPromise = new Promise((res) => setTimeout(() => res('__TIMEOUT__'), 8000));
      const got = await Promise.race([racePromise, timeoutPromise]);
      out.steps.hungOnPicker = got === '__TIMEOUT__';
      const file = got === '__TIMEOUT__' ? null : got;
      out.steps.resultPath = file?.path ?? null;
      out.steps.boundAfter = s.noteBindings[key] ?? null;
      out.steps.created = Boolean(file);

      // 清理
      if (file) {
        const node = app.vault.getAbstractFileByPath(file.path);
        if (node) await app.vault.delete(node);
      }
      delete s.noteBindings[key];
    } finally {
      s.noteFolder = save.folder; s.noteNameTemplate = save.template;
      s.noteGrouping = save.grouping; s.autoCreateNotes = save.auto;
    }
    return out.steps;
  })()`);
  console.log(JSON.stringify(r, null, 2));
  console.log('');
  console.log(r?.created ? '✅ 自动建笔记路径工作正常' : '❌ 没有自动建，需检查上面各步骤的值');
  cdp.close();
  if (!r?.created) process.exitCode = 1;
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
