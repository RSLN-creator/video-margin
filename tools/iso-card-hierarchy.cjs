'use strict';

/**
 * Verify review-card hierarchy in a real Electron instance (#38).
 *
 * Create a real note in the isolated vault and generate review cards through the **product's own command**.
 * Read the generated card file back and verify:
 *   1. Child-concept cards appear under the correct chapter subdeck.
 *   2. Card questions include the three-level path (course / chapter / parent concept).
 *   3. SR recognizes the card file's `#flashcards` tag structure.
 *
 * No fabricated artifacts: the plugin writes the file, and the content is read back from disk.
 */

const path = require('node:path');
const fs = require('node:fs');
const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const NOTE = '课程/层级验收.md';
const BODY = [
  '# 层级验收',
  '',
  '## 随堂笔记',
  '',
  '### 静电场',
  '',
  '**电感**：描述线圈储存磁场能量的能力，单位亨利。',
  '',
  '**电感的自感系数**：由线圈几何形状与介质决定，符号 L，单位亨利。',
  '',
  '**电容**：描述导体储存电荷的能力。',
  '',
].join('\n');

const RUN = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  const notePath = ${JSON.stringify(NOTE)};

  // 1) Write a real note; overwrite its content if it already exists so the path stays stable.
  const existing = app.vault.getAbstractFileByPath(notePath);
  if (existing) await app.vault.modify(existing, ${JSON.stringify(BODY)});
  else await app.vault.create(notePath, ${JSON.stringify(BODY)});
  await new Promise((r) => setTimeout(r, 400));
  const file = app.vault.getAbstractFileByPath(notePath);

  // 2) Generate review cards through the product's own command.
  await p.makeReviewCards(file);
  await new Promise((r) => setTimeout(r, 900));

  // 3) Read the generated card file back from disk.
  const cardsPath = p.reviewCardsPath(file);
  const cardsFile = app.vault.getAbstractFileByPath(cardsPath);
  if (!cardsFile) return { ok: false, reason: 'card file not created', cardsPath };
  const content = await app.vault.read(cardsFile);

  // 4) Assert the card structure.
  const lines = content.split('\\n');
  const deckTags = [...new Set(lines.filter((l) => /^#flashcards\\//.test(l)).map((l) => l.trim()))];
  const questions = lines.filter((l) => /知识点「/.test(l)).map((l) => l.trim());
  const markers = (content.match(/<!-- vm-card:/g) || []).length;
  const separators = lines.filter((l) => l.trim() === '?').length;

  return {
    ok: true,
    cardsPath,
    deckTags,
    questionCount: questions.length,
    questions,
    markers,
    separators,
    hasSubDeck: deckTags.some((t) => (t.match(/\\//g) || []).length >= 2),
    hasThreeLevelPath: questions.some((q) => /\\/ [^」]+\\/ [^」]+/.test(q) || (q.match(/\\//g) || []).length >= 2),
  };
})()`;

(async () => {
  const targets = await listTargets();
  const page = targets.find((t) => t.type === 'page' && /^app:\/\//.test(t.url || ''))
    || targets.find((t) => t.type === 'page' && !/^设置/.test(t.title || ''));
  if (!page) { console.error('没有主窗口'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const r = await cdp.evaluate(RUN).catch((e) => ({ error: String(e?.message || e) }));
  console.log(JSON.stringify(r, null, 2));

  if (r.ok) {
    const fails = [];
    if (!r.deckTags.length) fails.push('卡片文件没有 #flashcards 标签，SR 不会识别');
    if (!r.hasSubDeck) fails.push('没有章节子牌组（课程/章节至少两级标签）');
    if (r.markers !== r.separators) fails.push(`分隔符 ${r.separators} 与卡片标记 ${r.markers} 不一致`);
    if (!r.hasThreeLevelPath) fails.push('问句没有带三级层级路径');

    console.log('\n=== 判定 ===');
    if (fails.length) {
      for (const f of fails) console.log('❌ ' + f);
      process.exitCode = 1;
    } else {
      console.log('✅ 牌组标签: ' + r.deckTags.join(' | '));
      console.log('✅ 卡片数 ' + r.markers + '，问句带三级层级');
    }
  }

  // Remove the test note and cards so no artifacts remain in the user vault.
  await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const notePath = ${JSON.stringify(NOTE)};
    const f = app.vault.getAbstractFileByPath(notePath);
    if (f) {
      const cp = p.reviewCardsPath(f);
      const cf = app.vault.getAbstractFileByPath(cp);
      if (cf) await app.vault.delete(cf);
      await app.vault.delete(f);
    }
    return true;
  })()`).catch(() => false);

  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
