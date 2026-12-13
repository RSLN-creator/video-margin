'use strict';

/**
 * Retrieve the `conceptUnit` / `formulaUnit` source actually used by the live plugin and compare it byte for byte with `dist`.
 *
 * This is the final diagnostic step for "new files, old behavior". If the function bodies differ,
 * the process loaded a different bundle from the one on disk (due to caching or another path).
 * If the function bodies match, the cause is elsewhere, such as the caller not using this path.
 *
 * The module scope is not directly accessible, but esbuild emits a single file,
 * and the functions are enclosed in a closure. Use **behavioral probing** instead: provide known inputs to `conceptUnit`
 * and compare its accept/reject results with the expectations from `dist`. This is more reliable than extracting source and is unaffected by minifier renaming.
 */

const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

(async () => {
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  // Behavioral probe: use observable results from `makeReviewCards` to infer whether the `study-units` criteria are active.
  // Create three boundary-case notes, then write each one, generate its cards, and read back the card count.
  const probe = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const out = [];

    const cases = [
      { name: 'A_容器名', body: '## 随堂笔记\\n\\n**例题1**：求点电荷的电场强度分布（这一句很长足够作为定义句）\\n' },
      { name: 'B_正常定义', body: '## 随堂笔记\\n\\n**电通量**：电场强度在某个面上的面积分，用于计算通过某面的电场总量。\\n' },
      { name: 'C_公式无符号', body: '## 随堂笔记\\n\\n$$\\nF = ma\\n$$\\n' },
    ];

    for (const c of cases) {
      const path = '课程/__probe_' + c.name + '.md';
      let f = app.vault.getAbstractFileByPath(path);
      if (f) await app.vault.modify(f, c.body);
      else f = await app.vault.create(path, c.body);
      await p.makeReviewCards(f);
      await new Promise((r) => setTimeout(r, 300));
      const cp = p.reviewCardsPath(f);
      const cf = app.vault.getAbstractFileByPath(cp);
      let marks = null;
      if (cf) marks = ((await app.vault.read(cf)).match(/<!-- vm-card:/g) || []).length;
      out.push({ case: c.name, cards: marks });
    }
    return out;
  })()`);
  console.log('=== 真机行为探测 ===');
  console.log(JSON.stringify(probe, null, 2));
  console.log('');
  console.log('期望（dist 当前逻辑）：A_容器名=0（例题不出概念卡） / B_正常定义>=1 / C_公式无符号=0');

  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
