'use strict';

/**
 * 排期保持的真机验证（#38 的最后一块代码级证据）。
 *
 * 前几轮的排期验证都在本地构造的卡片文件上做。这次在真实 SR 插件里：
 *   1. 生成卡片 → 让 SR 收录；
 *   2. 用 SR 自己的评分入口给一张卡打分（产生真实 due 注释）；
 *   3. 重新生成卡片（产品命令）；
 *   4. 再让 SR 收录，确认 SR 仍认这张卡、且它的排期数据没被清掉。
 *
 * 不伪造：评分走 SR 的 API，due 注释由 SR 写进文件。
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

  // 1) 建笔记 + 生成卡片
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

  // 2) 用 SR 的评分入口给第一张卡打分
  //    SR 1.15 通过 _osrCore 的卡片对象与调度器打分；这里用它对外的 review 入口。
  let scored = null;
  try {
    // 找到本 deck 的第一张卡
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
      // SR 的调度器：core.scheduler / card.scheduleInfo / nextDue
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

  // 3) 重新生成（产品命令），看 SR 注释是否被保留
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

  // 4) 再同步 SR，确认仍收录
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
