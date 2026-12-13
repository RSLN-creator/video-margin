'use strict';

/**
 * Inspect the actual value returned by 'noteNameOptions()' on a real device.
 *
 * The implementations of 'noteNameFor' and 'notePathFor' in the bundle have been verified,
 * and calls from Node also work; only the real-device result fails to change after settings are updated.
 * Print the options actually seen by the plugin: if they are correct,
 * the problem is in the function; if they are stale, the problem is in settings retrieval.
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
    const meta = { video: 'https://www.bilibili.com/video/${BV}/?p=3', title: '诊断标题', duration: 0 };
    const before = s.noteGrouping;
    s.noteGrouping = 'per-course';
    const opts = p.media.noteNameOptions();
    const path = p.media.noteTargetPath(meta);
    s.noteGrouping = before;
    return {
      optsAfterSet: opts,
      pathAfterSet: path,
      // Inspect the actual settings value and 'noteKey' together.
      rawGrouping: s.noteGrouping,
      noteKey: p.media.noteKey(meta),
      hasNoteNameOptions: typeof p.media.noteNameOptions,
      hasNoteTargetPath: typeof p.media.noteTargetPath,
    };
  })()`);
  console.log(JSON.stringify(r, null, 2));
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
