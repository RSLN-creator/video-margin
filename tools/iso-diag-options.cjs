'use strict';

/**
 * 定位：真机上 `noteNameOptions()` 到底返回什么。
 *
 * 已确认 bundle 里的 `noteNameFor` / `notePathFor` 都是正确实现，
 * Node 侧调用也正确，唯独真机里改 settings 后结果不变。
 * 那就把"插件自己看到的 options"打出来——如果 options 是对的，
 * 问题就在函数；如果 options 是旧的，问题在读取。
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

const BV = 'BV1Jc6TYoEzQ';

(async () => {
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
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
      // 同时看 settings 的真实值与 noteKey
      rawGrouping: s.noteGrouping,
      noteKey: p.media.noteKey(meta),
      hasNoteNameOptions: typeof p.media.noteNameOptions,
      hasNoteTargetPath: typeof p.media.noteTargetPath,
    };
  })()`);
  console.log(JSON.stringify(r, null, 2));
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
