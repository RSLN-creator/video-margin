'use strict';

/**
 * Verify one behavior only: whether `noteFileFor(choose: true)` creates a note automatically when no matching note exists.
 *
 * Why this has a dedicated probe: this is the core behavior of #15 (one-click follow), and it depends on three conditions:
 *   - `autoCreateNotes` (the user setting).
 *   - Whether the target directory exists (`createMediaNote` must create it first).
 *   - Whether the target filename collides (a collision opens the selector and can look like a hang).
 * If any condition is not met, users see either no response after clicking Start Follow or an unexpected selector.
 *
 * Print the actual value at each decision point so a failure reveals exactly which condition was not met.
 */

const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

const BV = 'BV1Jc6TYoEzQ';

(async () => {
  const page = pickMainTarget(await listTargets());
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
      // Remove leftovers.
      delete s.noteBindings[key];
      const old = app.vault.getAbstractFileByPath(target);
      if (old) await app.vault.delete(old);

      // Do not await directly: if a selector opens, the call may remain pending until CDP times out.
      // Use a race so a hang becomes an observable result.
      const racePromise = p.media.noteFileFor(null, { choose: true, meta });
      const timeoutPromise = new Promise((res) => setTimeout(() => res('__TIMEOUT__'), 8000));
      const got = await Promise.race([racePromise, timeoutPromise]);
      out.steps.hungOnPicker = got === '__TIMEOUT__';
      const file = got === '__TIMEOUT__' ? null : got;
      out.steps.resultPath = file?.path ?? null;
      out.steps.boundAfter = s.noteBindings[key] ?? null;
      out.steps.created = Boolean(file);

      // Cleanup.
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
