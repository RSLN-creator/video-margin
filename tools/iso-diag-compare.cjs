'use strict';

/**
 * Final diagnosis of real-device versus Node differences: compare the real plugin output with the Node output **item by item**.
 *
 * Inputs on both sides have been confirmed identical (same file, same bytes, same bundle hash, and a restarted process).
 * Any remaining difference must come from an intermediate function actually called on the device. Ask the live plugin to return its
 * concept-name list, then compare it as a set with the result of the same logic in Node.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';

(async () => {
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  // Live plugin: ask the plugin to return its own concept and study-unit names.
  // The plugin does not expose these internal functions, so infer their output from the **observable result** of `makeReviewCards`:
  // Terms appearing in card questions are the study-unit names it derived.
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

  // Node: run the same logic from `dist`.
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
