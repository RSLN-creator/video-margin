'use strict';

/**
 * 真实答一张卡 → 再生 → 验证排期保持（#38 的最后一块真机证据）。
 *
 * 已确认的 SR 1.15.4 复习视图结构：
 *   .tree-item-inner[牌组名]  点进去
 *   .sr-response-button       "显示答案" / 评分按钮
 *   题目文本在 sr-card 区，含我们生成的问句
 */

const fs = require('node:fs');
const { listTargets, connect, pickMainTarget, sleep } = require('./cdp-real-course.cjs');

const RUN = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  const sr = app.plugins.plugins['obsidian-spaced-repetition'];
  const out = {};

  const notePath = '课程/SR验收.md';
  const file = app.vault.getAbstractFileByPath(notePath);
  if (!file) return { error: 'note missing' };
  const cardsPath = p.reviewCardsPath(file);
  const cardsFile = app.vault.getAbstractFileByPath(cardsPath);

  const readSr = async () => {
    const t = await app.vault.read(app.vault.getAbstractFileByPath(cardsPath));
    return { count: (t.match(/<!--SR:/g) || []).length, lines: (t.match(/<!--SR:[^>]*-->/g) || []) };
  };
  out.before = await readSr();

  // 1) 打开卡组面板，进 SR验收
  await sr._dataManager.sync();
  await new Promise((r) => setTimeout(r, 700));
  await app.commands.executeCommandById('obsidian-spaced-repetition:srs-review-flashcards');
  await new Promise((r) => setTimeout(r, 1600));
  const inner = [...document.querySelectorAll('.tree-item-inner')]
    .find((e) => (e.textContent || '').trim() === 'SR验收');
  if (!inner) return { ...out, error: 'deck not found' };
  inner.click();
  await new Promise((r) => setTimeout(r, 1600));

  // 2) 点"显示答案"
  const findBtn = (re) => [...document.querySelectorAll('button, .sr-response-button')]
    .filter((e) => e.offsetParent !== null)
    .find((e) => re.test((e.textContent || '').trim()));
  const show = findBtn(/显示答案|Show Answer/i);
  out.showFound = Boolean(show);
  if (show) { show.click(); await new Promise((r) => setTimeout(r, 1000)); }

  // 3) 点赞成/良好
  // SR 1.15.4 的真实按钮文案（真机抓取）：
  //   1mAgain - 1 min / 1天较难 - 1天 / 3天记得 - 3天 / 4天简单 - 4天
  // 取区间中段"记得"（SM-2 的 Good），不要取"简单"（Easy）——
  // Easy 会一次跳很长的间隔，不适合用来验证"排期是否被保留"。
  const good = findBtn(/记得/) || findBtn(/Good/i);
  out.goodFound = Boolean(good);
  if (good) { good.click(); await new Promise((r) => setTimeout(r, 1600)); }

  out.afterScore = await readSr();

  // 4) 重新生成，验证排期保持
  if (out.afterScore.count > 0) {
    await p.makeReviewCards(file);
    await new Promise((r) => setTimeout(r, 1200));
    out.afterRegen = await readSr();
  }
  return out;
})()`;

(async () => {
  const cdp = await connect(pickMainTarget(await listTargets()).webSocketDebuggerUrl);
  const r = await cdp.evaluate(RUN).catch((e) => ({ error: String(e?.message || e) }));
  console.log(JSON.stringify(r, null, 2));

  console.log('\n=== 判定 ===');
  if (r.error) console.log('❌ ' + r.error);
  else if (!r.afterScore || !r.afterScore.count) {
    console.log('⚠️ SR 没有写入 due 注释（未真正答成卡）');
    console.log(`   showFound=${r.showFound} goodFound=${r.goodFound}`);
  } else if (!r.afterRegen) console.log('⚠️ 未执行再生');
  else if (r.afterRegen.count >= r.afterScore.count) {
    console.log(`✅ 重新生成后排期保留：${r.afterScore.count} → ${r.afterRegen.count}`);
    console.log('   注释:', JSON.stringify(r.afterRegen.lines));
  } else {
    console.log(`❌ 排期被清掉：${r.afterScore.count} → ${r.afterRegen.count}`);
  }

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('D:/9_Code_Workspace/_diag/vm-shots/sr-answered.png', Buffer.from(shot.data, 'base64'));
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
