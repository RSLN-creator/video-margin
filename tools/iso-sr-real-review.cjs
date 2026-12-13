'use strict';

/**
 * Review a real card → regenerate it → verify that its schedule is preserved (the final real-device evidence for #38).
 *
 * Verified review-view structure in SR 1.15.4:
 *   `.tree-item-inner` containing the deck name — open it.
 *   `.sr-response-button` — reveal-answer and rating buttons.
 *   The question text is in the `sr-card` area and contains the generated prompt.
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

  // 1) Open the deck pane and enter the SR acceptance deck.
  await sr._dataManager.sync();
  await new Promise((r) => setTimeout(r, 700));
  await app.commands.executeCommandById('obsidian-spaced-repetition:srs-review-flashcards');
  await new Promise((r) => setTimeout(r, 1600));
  const inner = [...document.querySelectorAll('.tree-item-inner')]
    .find((e) => (e.textContent || '').trim() === 'SR验收');
  if (!inner) return { ...out, error: 'deck not found' };
  inner.click();
  await new Promise((r) => setTimeout(r, 1600));

  // 2) Click "Show answer".
  const findBtn = (re) => [...document.querySelectorAll('button, .sr-response-button')]
    .filter((e) => e.offsetParent !== null)
    .find((e) => re.test((e.textContent || '').trim()));
  const show = findBtn(/显示答案|Show Answer/i);
  out.showFound = Boolean(show);
  if (show) { show.click(); await new Promise((r) => setTimeout(r, 1000)); }

  // 3) Select the positive/Good rating.
  // Actual button labels captured from SR 1.15.4:
  //   1m Again — 1 min / 1-day Hard — 1 day / 3-day Good — 3 days / 4-day Easy — 4 days.
  // Choose the middle "Good" rating (SM-2 Good), not "Easy".
  // Easy produces a much longer interval and is unsuitable for verifying that the existing schedule is preserved.
  const good = findBtn(/记得/) || findBtn(/Good/i);
  out.goodFound = Boolean(good);
  if (good) { good.click(); await new Promise((r) => setTimeout(r, 1600)); }

  out.afterScore = await readSr();

  // 4) Regenerate the cards and verify that scheduling data remains.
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
