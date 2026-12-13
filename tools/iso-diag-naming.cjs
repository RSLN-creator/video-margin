'use strict';

/**
 * Diagnose why `noteTargetPath` does not change after settings are updated.
 *
 * Two likely causes:
 *   1. The `noteGrouping` value does not match the expected domain (for example, the plugin stores a localized or otherwise unexpected string).
 *   2. The `per-course` branch is not active, so the course identifier is not included.
 *
 * Print the actual field values seen by the plugin alongside the calculated paths for both grouping modes.
 */

const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

const BV = 'BV1Jc6TYoEzQ';

(async () => {
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const r = await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    const s = p.settings;
    const meta = { video: 'https://www.bilibili.com/video/${BV}/?p=3', title: '3. 高斯定理', duration: 0 };
    const before = { grouping: s.noteGrouping, template: s.noteNameTemplate, folder: s.noteFolder };
    const out = { before, noteKey: p.media.noteKey(meta) };
    out.defaultPath = p.media.noteTargetPath(meta);

    s.noteGrouping = 'per-course';
    out.afterSetGrouping = s.noteGrouping;
    out.perCoursePath = p.media.noteTargetPath(meta);

    s.noteNameTemplate = '{{title}} · {{part}}';
    out.afterSetTemplate = s.noteNameTemplate;
    out.templatePath = p.media.noteTargetPath(meta);

    // Restore the previous state.
    s.noteGrouping = before.grouping; s.noteNameTemplate = before.template;
    return out;
  })()`);
  console.log(JSON.stringify(r, null, 2));

  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
