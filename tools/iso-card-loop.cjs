'use strict';

/**
 * 完整闭环真机验证（#38）：
 *   卡片带图 → SR 收录 → 真实答题 → 再生 → 图片与排期都还在。
 *
 * 这是把前几轮分别验证过的三件事串起来跑一遍。
 */

const { listTargets, connect, pickMainTarget, sleep } = require('./cdp-real-course.cjs');

const NOTE = '课程/闭环验收.md';
const IMG = 'assets/vm-loop-board.png';
const BODY = [
  '# 闭环验收',
  '',
  '## 随堂笔记',
  '',
  '### 电路分析',
  '',
  '**基尔霍夫电压定律**：沿闭合回路电压降代数和为零。',
  '',
  '![[vm-loop-board.png]]',
  '',
  '**节点电流定律**：流入节点的电流和等于流出。',
  '',
].join('\n');

const RUN = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  const sr = app.plugins.plugins['obsidian-spaced-repetition'];
  const out = {};

  // 1) 真实 PNG 附件
  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
  const folder = 'assets';
  if (!app.vault.getAbstractFileByPath(folder)) { try { await app.vault.createFolder(folder); } catch (e) {} }
  const ex = app.vault.getAbstractFileByPath(${JSON.stringify(IMG)});
  if (ex) await app.vault.modifyBinary(ex, png.buffer); else await app.vault.createBinary(${JSON.stringify(IMG)}, png.buffer);

  // 2) 笔记 + 生成
  const n = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
  if (n) await app.vault.modify(n, ${JSON.stringify(BODY)}); else await app.vault.create(${JSON.stringify(NOTE)}, ${JSON.stringify(BODY)});
  await new Promise((r) => setTimeout(r, 500));
  const file = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
  await p.makeReviewCards(file);
  await sr._dataManager.sync();
  await new Promise((r) => setTimeout(r, 1200));

  const cardsPath = p.reviewCardsPath(file);
  const read = async () => {
    const t = await app.vault.read(app.vault.getAbstractFileByPath(cardsPath));
    return {
      embeds: t.split('\\n').filter((l) => /^!\\[\\[/.test(l.trim())),
      srCount: (t.match(/<!--SR:/g) || []).length,
      srLines: (t.match(/<!--SR:[^>]*-->/g) || []),
      markers: (t.match(/<!-- vm-card:/g) || []).length,
    };
  };
  out.afterGenerate = await read();

  // 3) 真实答题
  await app.commands.executeCommandById('obsidian-spaced-repetition:srs-review-flashcards');
  await new Promise((r) => setTimeout(r, 1600));
  const deck = [...document.querySelectorAll('.tree-item-inner')].find((e) => (e.textContent || '').trim() === '闭环验收');
  out.deckFound = Boolean(deck);
  if (deck) { deck.click(); await new Promise((r) => setTimeout(r, 1600)); }
  const btn = (re) => [...document.querySelectorAll('button, .sr-response-button')]
    .filter((e) => e.offsetParent !== null).find((e) => re.test((e.textContent || '').trim()));
  const show = btn(/显示答案|Show Answer/i);
  if (show) { show.click(); await new Promise((r) => setTimeout(r, 1000)); }
  const good = btn(/记得/) || btn(/Good/i);
  out.scored = Boolean(good);
  if (good) { good.click(); await new Promise((r) => setTimeout(r, 1600)); }
  out.afterScore = await read();

  // 4) 再生
  await p.makeReviewCards(file);
  await new Promise((r) => setTimeout(r, 1200));
  out.afterRegen = await read();

  // 5) SR 再收录，看还剩几张
  await sr._dataManager.sync();
  await new Promise((r) => setTimeout(r, 1000));
  const walk = (node, depth = 0, acc = []) => {
    if (!node || depth > 6) return acc;
    acc.push({ name: node.deckName, n: (node.newRepItems || []).length, d: (node.dueRepItems || []).length });
    for (const sub of (node.subdecks || [])) walk(sub, depth + 1, acc);
    return acc;
  };
  out.finalDecks = walk(sr._dataManager._osrCore.fullDeckTree).filter((d) => /闭环验收|电路分析/.test(d.name));
  return out;
})()`;

(async () => {
  const cdp = await connect(pickMainTarget(await listTargets()).webSocketDebuggerUrl);
  const r = await cdp.evaluate(RUN).catch((e) => ({ error: String(e?.message || e) }));
  console.log(JSON.stringify(r, null, 2));

  console.log('\n=== 闭环判定 ===');
  const ok = [];
  if (r.afterGenerate?.embeds?.length) ok.push(`生成时带图 ${r.afterGenerate.embeds.length} 张`);
  else console.log('❌ 生成时没有图片');
  if (r.scored) ok.push('真实答题成功');
  else console.log('❌ 没能答题');
  if (r.afterScore?.srCount > 0) ok.push(`SR 写入排期 ${r.afterScore.srCount} 条`);
  else console.log('❌ SR 没写排期');
  if (r.afterRegen?.embeds?.length) ok.push(`再生后图仍在 ${r.afterRegen.embeds.length} 张`);
  else console.log('❌ 再生后图片丢失');
  if (r.afterRegen?.srCount >= (r.afterScore?.srCount || 0)) ok.push(`再生后排期保留 ${r.afterRegen.srCount} 条`);
  else console.log('❌ 再生后排期丢失');
  console.log(ok.length ? '✅ ' + ok.join(' · ') : '');
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
