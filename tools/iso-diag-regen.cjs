'use strict';

/**
 * 清掉旧的复习卡文件后重新生成，读回真实产物。
 *
 * 用途：确认"陈旧卡片文件"不是假象来源。若删除后重新生成得到的是
 * 干净结果，说明之前看到的 10 张旧卡只是**没被覆盖的旧文件**，
 * 而非当前逻辑产出——这两件事必须分清，否则会误判代码有问题。
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';

(async () => {
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const r = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    const cardsPath = p.reviewCardsPath(f);
    const old = app.vault.getAbstractFileByPath(cardsPath);
    let deleted = false;
    if (old) { await app.vault.delete(old); deleted = true; }
    await p.makeReviewCards(f);
    await new Promise((res) => setTimeout(res, 800));
    const cf = app.vault.getAbstractFileByPath(cardsPath);
    if (!cf) return { deletedOld: deleted, regenerated: false };
    const raw = await app.vault.read(cf);
    const lines = raw.split(String.fromCharCode(10));
    const names = [];
    for (const line of lines) {
      const m = /^(.*?) 是什么？$/.exec(line.trim());
      if (m) names.push(m[1]);
    }
    return {
      deletedOld: deleted,
      regenerated: true,
      bytes: raw.length,
      marks: (raw.match(/<!-- vm-card:/g) || []).length,
      seps: lines.filter((l) => l.trim() === '?').length,
      names,
    };
  })()`);
  console.log(JSON.stringify(r, null, 2));
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
