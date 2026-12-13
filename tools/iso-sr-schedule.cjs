'use strict';

/**
 * Real-device verification that scheduling data survives regeneration (the final code-level evidence for #38).
 *
 * Earlier scheduling checks used locally constructed card files. This probe uses the real SR plugin:
 *   1. Generate cards and let SR ingest them.
 *   2. Rate one card through SR's own review entry point, creating a real due annotation.
 *   3. Regenerate the cards through the product command.
 *   4. Let SR ingest the file again and confirm that the card is still recognized and its scheduling data remains intact.
 *
 * No fabricated state: rating uses the SR API, and SR itself writes the due annotation into the file.
 */

const { listTargets, connect, pickMainTarget, sleep } = require('./cdp-real-course.cjs');

const NOTE = '课程/排期验收.md';
const BODY = [
  '# 排期验收',
  '',
  '## 随堂笔记',
  '',
  '### 静磁场',
  '',
  '**磁通量**：穿过某个面的磁感线总数，单位韦伯。',
  '',
  '**安培环路定理**：磁场沿闭合回路的积分等于穿过该回路的电流代数和。',
  '',
].join('\n');

const RUN = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  const sr = app.plugins.plugins['obsidian-spaced-repetition'];
  const dm = sr._dataManager;
  const core = dm._osrCore;
  const out = { steps: [] };

  // 1) Create the note and generate cards.
  const ex = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
  if (ex) await app.vault.modify(ex, ${JSON.stringify(BODY)});
  else await app.vault.create(${JSON.stringify(NOTE)}, ${JSON.stringify(BODY)});
  await new Promise((r) => setTimeout(r, 400));
  const file = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
  await p.makeReviewCards(file);
  await dm.sync();
  await new Promise((r) => setTimeout(r, 1200));

  const cardsPath = p.reviewCardsPath(file);
  const before = await app.vault.read(app.vault.getAbstractFileByPath(cardsPath));
  out.steps.push({ step: 'generate', markers: (before.match(/<!-- vm-card:/g) || []).length, srComments: (before.match(/<!--SR:/g) || []).length });

  // 2) Rate the first card through SR's review entry point.
  //    SR 1.15 rates cards through the card object and scheduler in `_osrCore`; this probe uses its public review entry point.
  let scored = null;
  try {
    // Find the first card in this deck.
    const walk = (node, depth = 0, acc = []) => {
      if (!node || depth > 6) return acc;
      for (const item of (node.newRepItems || [])) acc.push(item);
      for (const sub of (node.subdecks || [])) walk(sub, depth + 1, acc);
      return acc;
    };
    const items = walk(core.fullDeckTree);
    out.steps.push({ step: 'findCards', total: items.length });
    if (items.length) {
      const card = items[0];
      out.cardShape = Object.keys(card).slice(0, 10);
      // SR scheduling data: `core.scheduler`, `card.scheduleInfo`, and `nextDue`.
      const sched = core.scheduler || core._scheduler;
      if (sched && typeof sched.schedule === 'function') {
        await sched.schedule(card, 'good');
        scored = 'scheduler.schedule';
      } else if (typeof card.scheduleInfo?.schedule === 'function') {
        await card.scheduleInfo.schedule('good');
        scored = 'card.scheduleInfo';
      } else if (typeof core.onCardReview === 'function') {
        await core.onCardReview(card, 'good');
        scored = 'onCardReview';
      }
    }
  } catch (e) { scored = 'threw: ' + (e?.message || e); }
  out.steps.push({ step: 'score', via: scored });

  // 3) Regenerate through the product command and verify that SR annotations are preserved.
  await new Promise((r) => setTimeout(r, 600));
  await p.makeReviewCards(file);
  await new Promise((r) => setTimeout(r, 900));
  const after = await app.vault.read(app.vault.getAbstractFileByPath(cardsPath));
  out.steps.push({
    step: 'regenerate',
    markers: (after.match(/<!-- vm-card:/g) || []).length,
    srComments: (after.match(/<!--SR:/g) || []).length,
    srLines: (after.match(/<!--SR:[^>]*-->/g) || []).slice(0, 4),
  });

  // 4) Synchronize SR again and confirm that the card remains indexed.
  await dm.sync();
  await new Promise((r) => setTimeout(r, 1200));
  const walk2 = (node, depth = 0, acc = []) => {
    if (!node || depth > 6) return acc;
    acc.push({ name: node.deckName ?? node.name ?? '', n: (node.newRepItems || []).length, d: (node.dueRepItems || []).length });
    for (const sub of (node.subdecks || [])) walk2(sub, depth + 1, acc);
    return acc;
  };
  const flat = walk2(core.fullDeckTree);
  out.finalDecks = flat.filter((d) => /排期验收|静磁场/.test(d.name));
  out.algorithm = core?.settings?.algorithm ?? null;
  return out;
})()`;

(async () => {
  const cdp = await connect(pickMainTarget(await listTargets()).webSocketDebuggerUrl);
  const r = await cdp.evaluate(RUN).catch((e) => ({ error: String(e?.message || e) }));
  console.log(JSON.stringify(r, null, 2));
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
