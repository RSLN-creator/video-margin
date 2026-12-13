'use strict';

/**
 * Delete the old review-card files, regenerate, then read back the real artifacts.
 *
 * Purpose: confirm that "stale card files" were not the source of a false impression. If
 * deleting and regenerating yields clean output, the 10 old cards seen earlier were just **old
 * files nobody overwrote**, not output of the current logic. The two must be told apart or the code will be misjudged as broken.
 */

const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';

(async () => {
  const page = pickMainTarget(await listTargets());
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
