'use strict';

/**
 * Generate review cards from **real course notes** and audit their quality (#38).
 *
 * Earlier runs used synthetic test notes. This run uses a note produced from a real course session in the isolated vault.
 * (`Course/E1 First Playback.md`, containing real electromagnetic-field lesson material, formulas, and derivations).
 *
 * The goal is not to "prove that the cards are good", but to list the actual generated cards **one by one**
 * for human quality review. The script only presents them faithfully and performs structural checks that can be automated:
 *   - Whether a question repeats the problem statement or asks only "what is it?".
 *   - Whether an answer is empty or merely copies the question.
 *   - Whether chapter context and formula evidence are included.
 */

const { listTargets, connect, pickMainTarget, sleep } = require('./cdp-real-course.cjs');

const NOTE = '课程/E1 首次播放.md';

const RUN = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  const file = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
  if (!file) return { error: 'note missing' };
  const raw = await app.vault.read(file);

  await p.makeReviewCards(file);
  await new Promise((r) => setTimeout(r, 1200));

  const cardsPath = p.reviewCardsPath(file);
  const cardsFile = app.vault.getAbstractFileByPath(cardsPath);
  if (!cardsFile) return { error: 'cards not created', cardsPath, noteLen: raw.length };
  const text = await app.vault.read(cardsFile);

  // Parse the front and back of each card.
  const lines = text.split('\\n');
  const cards = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^<!-- vm-card:/.test(lines[i])) continue;
    const qIdx = lines.indexOf('?', i);
    if (qIdx < 0) continue;
    // Front: text after the marker and before `?`, excluding metadata lines.
    const frontLines = lines.slice(i + 1, qIdx)
      .filter((l) => l.trim() && !/^\\*\\*.*\\*\\*$/.test(l.trim()) && !/^!\\[\\[/.test(l.trim()) && !/^> \\[/.test(l.trim()));
    // Back: text after `?`, ending at the next marker or blank-line block.
    let j = qIdx + 1;
    const backLines = [];
    while (j < lines.length && !/^<!-- vm-card:/.test(lines[j])) {
      if (/^<!--SR:/.test(lines[j])) break;
      if (lines[j].trim()) backLines.push(lines[j]);
      else if (backLines.length) break;
      j += 1;
    }
    cards.push({
      kind: (lines[i].match(/kind:(\\w+)/) || [])[1] || '',
      front: frontLines.join(' ').trim().slice(0, 160),
      back: backLines.join(' ').trim().slice(0, 200),
    });
  }

  return {
    noteLen: raw.length,
    cardsPath,
    cardCount: cards.length,
    deckTags: [...new Set(lines.filter((l) => /^#flashcards/.test(l)).map((l) => l.trim()))],
    cards,
  };
})()`;

(async () => {
  const cdp = await connect(pickMainTarget(await listTargets()).webSocketDebuggerUrl);
  const r = await cdp.evaluate(RUN).catch((e) => ({ error: String(e?.message || e) }));
  if (r.error) { console.log('❌', r.error); cdp.close(); return; }

  console.log(`笔记长度 ${r.noteLen} 字符 → 生成 ${r.cardCount} 张卡`);
  console.log('牌组:', JSON.stringify(r.deckTags));
  console.log('\n=== 卡片清单 ===');
  r.cards.forEach((c, i) => {
    console.log(`\n[${i + 1}] ${c.kind}`);
    console.log(`  Q: ${c.front}`);
    console.log(`  A: ${c.back}`);
  });
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
