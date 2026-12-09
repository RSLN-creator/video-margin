'use strict';

/**
 * 真实答题后再生，验证排期不被清掉（#38）。
 *
 * 前几次尝试直接调 SR 内部调度器，字段名没对上（scheduleInfo 为 null，
 * 读到的是包装对象）。这次改用**公开路径**：
 *   1. 让 SR 打开某个 deck 的复习视图（它自己的 UI 命令）；
 *   2. 通过它的 DOM 点"显示答案 → 评分"；
 *   3. 读文件确认 SR 写入了 <!--SR:...--> 注释；
 *   4. 产品命令重新生成；
 *   5. 确认注释仍在。
 *
 * 这样验的是用户真实路径，而不是我对内部 API 的猜测。
 */

const { listTargets, connect, pickMainTarget, sleep } = require('./cdp-real-course.cjs');

const RUN = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  const sr = app.plugins.plugins['obsidian-spaced-repetition'];
  const dm = sr._dataManager;
  const core = dm._osrCore;
  const out = {};

  const notePath = '课程/SR验收.md';
  const file = app.vault.getAbstractFileByPath(notePath);
  if (!file) return { error: 'note missing' };
  const cardsPath = p.reviewCardsPath(file);
  const cardsFile = app.vault.getAbstractFileByPath(cardsPath);
  if (!cardsFile) return { error: 'cards missing' };

  out.before = {
    srComments: ((await app.vault.read(cardsFile)).match(/<!--SR:/g) || []).length,
  };

  // 1) 打开 SR 对这个 deck 的复习视图
  const deckName = 'SR验收';
  let opened = null;
  try {
    if (typeof sr.openDeck === 'function') { await sr.openDeck(deckName); opened = 'openDeck'; }
    else if (typeof core.openDeck === 'function') { await core.openDeck(deckName); opened = 'core.openDeck'; }
    else {
      // 通用入口：SR 的命令
      const cmds = app.commands.listCommands().filter((c) => /spaced-repetition/i.test(c.id));
      out.srCommands = cmds.map((c) => c.id).slice(0, 10);
      // srs-review-flashcards 才是卡片复习；srs-note-review-open-note 是整篇笔记复习。
      const reviewCmd = cmds.find((c) => /review-flashcards/i.test(c.id)) || cmds.find((c) => /review/i.test(c.id));
      if (reviewCmd) { await app.commands.executeCommandById(reviewCmd.id); opened = 'command:' + reviewCmd.id; }
    }
  } catch (e) { out.openError = String(e?.message || e); }
  out.opened = opened;

  await new Promise((r) => setTimeout(r, 1500));

  // 2) 在复习视图里：显示答案 → 评分
  const clickByText = (re) => {
    const els = [...document.querySelectorAll('button, .sr-response-button, .sr-show-answer, [class*="response"]')];
    const hit = els.find((e) => re.test((e.textContent || '').trim()) && e.offsetParent !== null);
    if (!hit) return false;
    hit.click();
    return true;
  };
  const clickedShow = clickByText(/显示答案|Show Answer/i);
  await new Promise((r) => setTimeout(r, 900));
  const clickedGood = clickByText(/^(良好|Good|记得|容易)$/i);
  await new Promise((r) => setTimeout(r, 1200));
  out.dom = { clickedShow, clickedGood };

  // 3) 读注释
  await new Promise((r) => setTimeout(r, 800));
  const afterScore = await app.vault.read(cardsFile);
  out.afterScore = {
    srComments: (afterScore.match(/<!--SR:/g) || []).length,
    lines: (afterScore.match(/<!--SR:[^>]*-->/g) || []).slice(0, 4),
  };

  // 4) 重新生成
  if (out.afterScore.srComments > 0) {
    await p.makeReviewCards(file);
    await new Promise((r) => setTimeout(r, 1000));
    const afterRegen = await app.vault.read(cardsFile);
    out.afterRegen = {
      srComments: (afterRegen.match(/<!--SR:/g) || []).length,
      lines: (afterRegen.match(/<!--SR:[^>]*-->/g) || []).slice(0, 4),
    };
  }
  return out;
})()`;

(async () => {
  const cdp = await connect(pickMainTarget(await listTargets()).webSocketDebuggerUrl);
  const r = await cdp.evaluate(RUN).catch((e) => ({ error: String(e?.message || e) }));
  console.log(JSON.stringify(r, null, 2));
  if (r.afterScore && r.afterRegen) {
    console.log('\n=== 判定 ===');
    if (!r.afterScore.srComments) console.log('⚠️ SR 没有写 due 注释（未真正答卡）');
    else if (r.afterRegen.srComments >= r.afterScore.srComments) {
      console.log(`✅ 重新生成后排期保留：${r.afterScore.srComments} → ${r.afterRegen.srComments}`);
    } else console.log(`❌ 排期被清掉：${r.afterScore.srComments} → ${r.afterRegen.srComments}`);
  }
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
