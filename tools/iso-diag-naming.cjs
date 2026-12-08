'use strict';

/**
 * 诊断：为什么改了 settings 之后 noteTargetPath 不跟着变。
 *
 * 两个可疑点：
 *   1. `noteGrouping` 的值域没对上（比如插件里存的是中文或别的字符串）；
 *   2. `per-course` 分支没生效（课程号没拼进去）。
 *
 * 直接把插件看到的真实字段值与两种归属下的计算结果一起打出来。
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

    // 还原
    s.noteGrouping = before.grouping; s.noteNameTemplate = before.template;
    return out;
  })()`);
  console.log(JSON.stringify(r, null, 2));

  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
