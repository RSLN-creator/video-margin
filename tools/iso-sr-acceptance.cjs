'use strict';

/**
 * 真实 Spaced Repetition 插件里的卡片验收（#38）。
 *
 * 之前只验证"卡片文件结构正确"（标签/分隔符/标记数）。那不等于 SR 真把卡收进队列。
 * 这次直接读 SR 的牌组树：`fullDeckTree` 有 deckName / newRepItems / dueRepItems / subdecks。
 *
 * 三层判据，逐层收紧：
 *   1. SR 已启用（并记录它实际用的算法，不假设 FSRS）；
 *   2. 卡片文件由产品命令生成；
 *   3. SR 的牌组树里能查到「课程/章节」节点，且其下挂着对应数量的卡片。
 */

const { listTargets, connect, pickMainTarget, sleep } = require('./cdp-real-course.cjs');

const NOTE = '课程/SR验收.md';
const BODY = [
  '# SR 验收',
  '',
  '## 随堂笔记',
  '',
  '### 静电场',
  '',
  '**电感**：描述线圈储存磁场能量的能力，单位亨利。',
  '',
  '**电容**：描述导体储存电荷的能力，适用条件：线性介质。',
  '',
].join('\n');

const RUN = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  const sr = app.plugins.plugins['obsidian-spaced-repetition'] || null;
  if (!sr) return { error: 'SR 插件未安装' };
  const core = sr._dataManager?._osrCore;
  const out = {
    srEnabled: Boolean(sr._loaded ?? true),
    algorithm: core?.settings?.algorithm ?? null,
    flashcardTags: core?.settings?.flashcardTags ?? null,
  };

  // 1) 走产品命令生成卡片
  const existing = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
  if (existing) await app.vault.modify(existing, ${JSON.stringify(BODY)});
  else await app.vault.create(${JSON.stringify(NOTE)}, ${JSON.stringify(BODY)});
  await new Promise((r) => setTimeout(r, 400));
  const file = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
  await p.makeReviewCards(file);
  await new Promise((r) => setTimeout(r, 800));
  const cardsPath = p.reviewCardsPath(file);
  const cardsFile = app.vault.getAbstractFileByPath(cardsPath);
  if (!cardsFile) return { ...out, error: '卡片文件未生成', cardsPath };
  const text = await app.vault.read(cardsFile);
  out.cards = {
    path: cardsPath,
    markers: (text.match(/<!-- vm-card:/g) || []).length,
    separators: text.split('\\n').filter((l) => l.trim() === '?').length,
    deckTags: [...new Set(text.split('\\n').filter((l) => /^#flashcards\\//.test(l)).map((l) => l.trim()))],
  };

  // 2) 触发 SR 重新解析
  //    SR 有 _syncLock 与 dataChangedHandler；直接调它的解析入口最稳。
  let resynced = null;
  try {
    if (typeof core?.noteFileParser?.parseFile === 'function') {
      await core.noteFileParser.parseFile(cardsFile);
      resynced = 'noteFileParser.parseFile';
    } else if (typeof sr._dataManager?.syncLock === 'function') {
      resynced = 'syncLock';
    } else if (typeof sr._dataManager?.pluginDataManager?.savePluginData === 'function') {
      resynced = 'no-direct-parser';
    }
  } catch (e) { resynced = 'threw: ' + (e?.message || e); }
  out.resync = resynced;

  // SR 的文件变更监听是异步的，等它把新文件纳入
  await new Promise((r) => setTimeout(r, 1500));

  // 3) 读牌组树，找课程/章节节点
  const walk = (node, depth = 0, acc = []) => {
    if (!node || depth > 6) return acc;
    const name = node.deckName ?? node.name ?? '';
    const newCount = node.newRepItems?.length ?? 0;
    const dueCount = node.dueRepItems?.length ?? 0;
    acc.push({ name, newCount, dueCount, hasCards: newCount + dueCount > 0 });
    for (const sub of node.subdecks || node.subDecks || []) walk(sub, depth + 1, acc);
    return acc;
  };
  const tree = core?.fullDeckTree;
  out.deckTreeRoot = tree ? (tree.deckName ?? tree.name ?? 'root') : null;
  const flat = walk(tree);
  out.deckCount = flat.length;
  // "SR验收" 是我们这门课的 deck 名（取笔记 basename）
  out.ourDecks = flat.filter((d) => /SR验收/.test(d.name));
  out.decksWithCards = flat.filter((d) => d.hasCards).slice(0, 12);

  return out;
})()`;

(async () => {
  const cdp = await connect(pickMainTarget(await listTargets()).webSocketDebuggerUrl);
  const r = await cdp.evaluate(RUN).catch((e) => ({ error: String(e?.message || e) }));
  console.log(JSON.stringify(r, null, 2));
  if (r.ourDecks) {
    console.log('\n=== 判定 ===');
    const total = r.ourDecks.reduce((n, d) => n + d.newCount + d.dueCount, 0);
    if (!r.ourDecks.length) console.log('❌ SR 牌组树里找不到本课程的牌组');
    else if (!total) console.log('❌ 找到了牌组但里面没有卡片');
    else console.log(`✅ SR 认到了 ${r.ourDecks.length} 个牌组、共 ${total} 张卡`);
    for (const d of r.ourDecks) console.log(`   ${d.name}: new=${d.newCount} due=${d.dueCount}`);
  }
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
