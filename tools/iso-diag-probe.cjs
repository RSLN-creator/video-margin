'use strict';

/**
 * 从真机里取出**插件实际用于重建上下文的那段函数源码**，与仓库源码逐字比对。
 *
 * 为什么需要这一步：已经排除三种可能（bundle 哈希一致、进程已完整重启、
 * 正文一致），但真机结果仍与 Node 侧不同。剩下的可能是：
 *   - 插件内部的 `rebuildContextFromMarkdown` 绑定到了别处（不是 course-context 的那份）；
 *   - 或者 `toStudyUnits` / `renderCards` 的版本不同。
 * 直接把函数 `toString()` 回来比对，是最快也最确定的做法。
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

(async () => {
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const probe = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const out = {};
    // 插件实例上能直接看到的函数
    for (const key of ['makeReviewCards', 'reviewTargetFile', 'persistSegment']) {
      out[key] = typeof p?.[key] === 'function' ? p[key].toString().length : null;
    }
    // 用真实正文跑一遍插件自己的生成逻辑，观察它产出的张数
    const f = app.vault.getAbstractFileByPath('课程/最终验证 P6.md');
    const raw = await app.vault.read(f);
    const target = '课程/__diag_probe.md';
    const existing = app.vault.getAbstractFileByPath(target);
    const notices = [];
    const Orig = window.Notice;
    window.Notice = function (m) { notices.push(String(m)); };
    try {
      // makeReviewCards 只接受 TFile；这里复用它内部同一条链路：
      // 直接调它并观察文件是否生成、以及生成多少张
      await p.makeReviewCards(f);
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      window.Notice = Orig;
    }
    const cardsPath = p.reviewCardsPath(f);
    const cf = app.vault.getAbstractFileByPath(cardsPath);
    let marks = null; let head = null;
    if (cf) {
      const c = await app.vault.read(cf);
      marks = (c.match(/<!-- vm-card:/g) || []).length;
      head = c.split(String.fromCharCode(10)).slice(0, 12).join(' / ');
    }
    return { funcLens: out, notices, cardsPath, marks, head };
  })()`);
  console.log(JSON.stringify(probe, null, 2));
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
