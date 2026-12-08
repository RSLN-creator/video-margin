'use strict';

/**
 * 真实 Spaced Repetition 插件验收（Issue #16 的硬证据）。
 *
 * 这个脚本要回答一个问题：**我们写的卡片文件，真插件到底认不认？**
 *
 * 摸索过程（写在注释里，避免下次再踩）：
 *   - SR 1.15.4 不暴露 `inst.parser` / `inst.store` / `store.deckTree`；
 *   - 真实数据入口是 `inst._dataManager._osrCore`；
 *   - 卡片树在 `core.fullDeckTree`，节点字段是
 *     `deckName` / `newRepItems` / `dueRepItems` / `subdecks` / `parent`；
 *   - 新卡落在 `newRepItems`（不是 `cards`），到期卡在 `dueRepItems`。
 *
 * 判据（不依赖任何内部方法调用，只读它自己承认的数据）：
 *   1. 我们的 deck 出现在 `fullDeckTree` 里；
 *   2. 卡数与我们写入的分隔符数一致；
 *   3. 卡片的问题面与答案面都非空，且答案里带得出 LaTeX 公式。
 *
 * 只读：不触发评分、不改 SR 数据。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect, sleep } = require('./cdp-real-course.cjs');

const OUT_DIR = path.join(__dirname, '..', '_diag', 'sr-verify');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const NOTE = '课程/__sr_accept.md';
const BODY = [
  '## 随堂笔记',
  '',
  '**特征阻抗**：传输线上行波电压与电流之比，等于 $\\sqrt{L/C}$，用于判断反射。',
  '',
  '**驻波比**：沿线电压最大值与最小值之比，等于 $(1+|\\Gamma|)/(1-|\\Gamma|)$。',
  '',
].join('\n');

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  /* ---------- 1. SR 已加载且是真实版本 ---------- */
  const srVersion = await cdp.evaluate(`(() => {
    const id = 'obsidian-spaced-repetition';
    return {
      version: app.plugins.manifests?.[id]?.version ?? null,
      loaded: Boolean(app.plugins.plugins[id]),
      hasCore: Boolean(app.plugins.plugins[id]?._dataManager?._osrCore),
    };
  })()`);
  check('Spaced Repetition 已加载且数据核心可用',
    srVersion?.loaded && srVersion?.hasCore, `version=${srVersion?.version}`);

  /* ---------- 2. Video Margin 生成并发布卡片 ---------- */
  const made = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const existing = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
    if (existing) await app.vault.modify(existing, ${JSON.stringify(BODY)});
    else await app.vault.create(${JSON.stringify(NOTE)}, ${JSON.stringify(BODY)});
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
    // 先删旧卡，保证测的是这次生成
    if (p.isReviewCardsFile?.(f)) return { error: '笔记路径不该是卡片文件' };
    const cardsPath = p.reviewCardsPath(f);
    const old = app.vault.getAbstractFileByPath(cardsPath);
    if (old) await app.vault.delete(old);
    await p.makeReviewCards(f);
    await new Promise((r) => setTimeout(r, 900));
    const cf = app.vault.getAbstractFileByPath(cardsPath);
    if (!cf) return { created: false, cardsPath };
    const raw = await app.vault.read(cf);
    return {
      created: true,
      cardsPath,
      deckLine: raw.split(String.fromCharCode(10)).find((l) => l.startsWith('#flashcards')) || null,
      written: (raw.match(/<!-- vm-card:/g) || []).length,
      seps: raw.split(String.fromCharCode(10)).filter((l) => l.trim() === '?').length,
    };
  })()`);
  check('Video Margin 生成了卡片文件',
    made?.created && made?.written > 0,
    `${made?.cardsPath}（写入 ${made?.written} 张，分隔符 ${made?.seps}）`);

  /* ---------- 3. 让 SR 同步（它的数据未必实时跟上文件变化）---------- */
  const sync = await cdp.evaluate(`(async () => {
    const inst = app.plugins.plugins['obsidian-spaced-repetition'];
    const core = inst?._dataManager?._osrCore;
    const out = { tried: [] };
    // 1.15.4 的同步入口挂在 core 上
    for (const m of ['sync', 'syncVault', 'fullSync', 'rebuildDeckTree', 'updateDeckTree']) {
      if (typeof core?.[m] === 'function') {
        try { await core[m](); out.tried.push(m + ':ok'); } catch (e) { out.tried.push(m + ':' + String(e && e.message ? e.message : e)); }
        break;
      }
    }
    // 也试试 dataManager 层
    if (!out.tried.length) {
      for (const m of ['sync', 'loadData']) {
        if (typeof inst?._dataManager?.[m] === 'function') {
          try { await inst._dataManager[m](); out.tried.push('dm.' + m + ':ok'); } catch (e) { out.tried.push('dm.' + m + ':' + String(e && e.message ? e.message : e)); }
          break;
        }
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
    return out;
  })()`);
  console.log(`同步尝试：${JSON.stringify(sync?.tried)}`);
  await sleep(1200);

  /* ---------- 4. 读 SR 的卡片树，找我们的 deck ---------- */
  const tree = await cdp.evaluate(`(() => {
    const core = app.plugins.plugins['obsidian-spaced-repetition']?._dataManager?._osrCore;
    const root = core?.fullDeckTree;
    if (!root) return { error: '拿不到 fullDeckTree' };
    const out = { decks: [], totalCards: 0 };
    const walk = (node, depth) => {
      if (!node || depth > 8) return;
      const name = String(node.deckName ?? node.name ?? '');
      const cards = (node.newRepItems || []).concat(node.dueRepItems || []).concat(node.cards || []);
      if (cards.length) {
        out.decks.push({
          name,
          newCards: (node.newRepItems || []).length,
          dueCards: (node.dueRepItems || []).length,
          total: cards.length,
          sample: cards.slice(0, 3).map((c) => ({
            front: String(c.front ?? c.question ?? '').slice(0, 70),
            backLen: String(c.back ?? c.answer ?? '').length,
            backHead: String(c.back ?? c.answer ?? '').slice(0, 60),
            hasLatex: /\\$[^$]+\\$|\\\\[a-z]+/.test(String(c.back ?? c.answer ?? '')),
          })),
        });
      }
      out.totalCards += cards.length;
      for (const s of (node.subdecks || node.subDecks || [])) walk(s, depth + 1);
    };
    walk(root, 0);
    return out;
  })()`);

  const deckName = '__sr_accept';
  const ourDeck = (tree?.decks || []).find((d) => d.name === deckName);
  console.log('');
  console.log(`SR 卡片树：共 ${tree?.totalCards ?? 0} 张，deck ${(tree?.decks || []).length} 个`);
  for (const d of tree?.decks || []) console.log(`  · ${d.name}: ${d.total}（新 ${d.newCards} / 到期 ${d.dueCards}）`);

  check('SR 里出现了我们新建的 deck',
    Boolean(ourDeck), ourDeck ? `${ourDeck.name} 共 ${ourDeck.total} 张` : `未找到 ${deckName}`);
  check('SR 解析出的卡数 = 我们写入的卡数',
    ourDeck?.total === made?.written,
    `SR=${ourDeck?.total} 写入=${made?.written}`);
  check('卡片问题面与答案面都非空',
    (ourDeck?.sample || []).every((c) => c.front.length > 0 && c.backLen > 0),
    JSON.stringify((ourDeck?.sample || []).map((c) => ({ f: c.front, backLen: c.backLen }))));
  check('答案里的 LaTeX 公式被完整保留',
    (ourDeck?.sample || []).some((c) => c.hasLatex),
    `含公式的样本数=${(ourDeck?.sample || []).filter((c) => c.hasLatex).length}`);

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`=== 结果：${results.length - failed.length}/${results.length} 通过 ===`);
  const outPath = path.join(OUT_DIR, `accept-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({
    at: new Date().toISOString(), srVersion, made, sync, tree, results,
  }, null, 2));
  console.log(`明细：${outPath}`);

  cdp.close();
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error(String(e && e.stack ? e.stack : e)); process.exitCode = 1; });
