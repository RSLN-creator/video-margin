'use strict';

/**
 * 真机 vs Node 差异的最终定位：把真机 plugin 的产物与 Node 的产物**逐项对照**。
 *
 * 双方输入已确认完全一致（同文件、同字节、同 bundle 哈希、进程已重启）。
 * 那差异只能来自"真机实际调用的中间函数"。这里让真机直接回传它算出的
 * 概念名清单，与 Node 侧同一份逻辑的结果做集合比较——谁多出哪些词，一眼可见。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';

(async () => {
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  // 真机：让插件把它自己算出的概念名/单元名回传。
  // 插件没有暴露这些内部函数，因此用 makeReviewCards 的**可观察产物**推断：
  // 卡片问题里出现的术语就是它算出的单元名。
  const real = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    await p.makeReviewCards(f);
    await new Promise((r) => setTimeout(r, 500));
    const cardsPath = p.reviewCardsPath(f);
    const cf = app.vault.getAbstractFileByPath(cardsPath);
    if (!cf) return { cards: 0, names: [] };
    const raw = await app.vault.read(cf);
    const names = [];
    for (const line of raw.split(String.fromCharCode(10))) {
      const m = /^(.*?) 是什么？$/.exec(line.trim());
      if (m) names.push(m[1]);
    }
    const formulas = (raw.match(/中各项的含义是什么？/g) || []).length;
    return { cards: (raw.match(/<!-- vm-card:/g) || []).length, names, formulaAsks: formulas };
  })()`);

  // Node：同一份 dist 逻辑
  const distPath = path.join(__dirname, '..', 'dist.main.js');
  const raw = fs.readFileSync(path.join('D:\\9_Code_Workspace\\_work\\vm-isolated-vault', NOTE_REL), 'utf8');
  const { rebuildFromMarkdown } = require('../domain/course-context');
  const studyUnits = require('../note/study-units');
  const cards = require('../note/cards');
  const ctx = rebuildFromMarkdown(raw);
  const units = studyUnits.toStudyUnits(ctx);
  const built = cards.renderCards(units, { deck: 't' });
  const localNames = built.cards.map((c) => /^(.*?) 是什么？$/.exec(c.front)?.[1]).filter(Boolean);

  console.log('=== 真机 ===');
  console.log(JSON.stringify(real, null, 2));
  console.log('=== Node（同一份源码） ===');
  console.log(JSON.stringify({ cards: built.cards.length, names: localNames, concepts: ctx.concepts.map((c) => c.name) }, null, 2));
  console.log('=== dist 里是否含最新 study-units 判据 ===');
  const dist = fs.readFileSync(distPath, 'utf8');
  for (const marker of ['题目是', '容器名', '把|将|令|代入', '一共有|只有|如果']) {
    console.log(` ${marker} →`, dist.includes(marker));
  }

  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
