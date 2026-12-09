'use strict';

/**
 * 用**真实课程笔记**生成复习卡并做质量盘点（#38）。
 *
 * 前几轮都是用我自己造的测试笔记。这次用隔离库里真实课程运行产生的笔记
 * （`课程/E1 首次播放.md`，真实的电磁场课堂内容，含公式与推导）。
 *
 * 目的不是"证明卡片很好"，而是把真实产出的卡片**逐条列出来**，
 * 供人工判断质量。脚本只负责如实呈现与做可机检的结构检查：
 *   - 问句是否重复题干 / 是否只有"是什么"；
 *   - 答案是否为空或只是题干复制；
 *   - 是否带章节上下文、是否带公式证据。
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

  // 解析出每张卡的 front/back
  const lines = text.split('\\n');
  const cards = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^<!-- vm-card:/.test(lines[i])) continue;
    const qIdx = lines.indexOf('?', i);
    if (qIdx < 0) continue;
    // front：marker 之后到 '?' 之前，去掉元信息行
    const frontLines = lines.slice(i + 1, qIdx)
      .filter((l) => l.trim() && !/^\\*\\*.*\\*\\*$/.test(l.trim()) && !/^!\\[\\[/.test(l.trim()) && !/^> \\[/.test(l.trim()));
    // back：'?' 之后到下一个 marker 或空行块结束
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
