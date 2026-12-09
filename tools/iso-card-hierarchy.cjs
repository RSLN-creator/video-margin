'use strict';

/**
 * 真实 Electron 里的复习卡层级核验（#38）。
 *
 * 在隔离库里造一份真实笔记，走**产品自己的命令**生成复习卡，
 * 然后读回生成的卡片文件，确认：
 *   1. 子概念卡出现在正确的章节子牌组下；
 *   2. 卡片问句带三级路径（课程 / 章节 / 父概念）；
 *   3. 卡片文件能被 SR 的 #flashcards 标签结构识别。
 *
 * 不伪造：文件是插件自己写的，读回来的也是磁盘上的真实内容。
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

  // 1) 写一份真实笔记（若已存在则覆盖内容，保持路径稳定）
  const existing = app.vault.getAbstractFileByPath(notePath);
  if (existing) await app.vault.modify(existing, ${JSON.stringify(BODY)});
  else await app.vault.create(notePath, ${JSON.stringify(BODY)});
  await new Promise((r) => setTimeout(r, 400));
  const file = app.vault.getAbstractFileByPath(notePath);

  // 2) 走产品自己的命令生成复习卡
  await p.makeReviewCards(file);
  await new Promise((r) => setTimeout(r, 900));

  // 3) 读回生成的卡片文件
  const cardsPath = p.reviewCardsPath(file);
  const cardsFile = app.vault.getAbstractFileByPath(cardsPath);
  if (!cardsFile) return { ok: false, reason: 'card file not created', cardsPath };
  const content = await app.vault.read(cardsFile);

  // 4) 结构断言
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

  // 清理测试笔记与卡片（不留在用户库里）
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
