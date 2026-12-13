'use strict';

/**
 * Acceptance test against the real Spaced Repetition plugin (hard evidence for Issue #16).
 *
 * This script answers one question: **Does the real plugin recognize the card files we generate?**
 *
 * Implementation findings (documented here to avoid repeating the investigation):
 *   - SR 1.15.4 does not expose 'inst.parser', 'inst.store', or 'store.deckTree'.
 *   - The actual data entry point is 'inst._dataManager._osrCore'.
 *   - The deck tree is in 'core.fullDeckTree'; node fields are
 *     'deckName' / 'newRepItems' / 'dueRepItems' / 'subdecks' / 'parent'；
 *   - New cards are stored in 'newRepItems' (not 'cards'), and due cards are in 'dueRepItems'.
 *
 * Acceptance criteria (read only data exposed by the plugin; do not depend on internal method calls):
 *   1. Our deck appears in 'fullDeckTree'.
 *   2. The card count matches the number of separators written by our generator.
 *   3. Both the question and answer sides are non-empty, and the answer preserves LaTeX formulas.
 *
 * Read-only: do not submit ratings or modify SR data.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, pickMainTarget, connect, sleep } = require('./cdp-real-course.cjs');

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
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  /* ---------- 1. SR is loaded and is the expected real version ---------- */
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

  /* ---------- 2. Video Margin generates and publishes cards ---------- */
  const made = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const existing = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
    if (existing) await app.vault.modify(existing, ${JSON.stringify(BODY)});
    else await app.vault.create(${JSON.stringify(NOTE)}, ${JSON.stringify(BODY)});
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
    // Remove old cards first so the test covers only this generation.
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

  /* ---------- 3. Synchronize SR (its data may not immediately reflect file changes) ---------- */
  const sync = await cdp.evaluate(`(async () => {
    const inst = app.plugins.plugins['obsidian-spaced-repetition'];
    const core = inst?._dataManager?._osrCore;
    const out = { tried: [] };
    // In version 1.15.4, the synchronization entry point is attached to 'core'.
    for (const m of ['sync', 'syncVault', 'fullSync', 'rebuildDeckTree', 'updateDeckTree']) {
      if (typeof core?.[m] === 'function') {
        try { await core[m](); out.tried.push(m + ':ok'); } catch (e) { out.tried.push(m + ':' + String(e && e.message ? e.message : e)); }
        break;
      }
    }
    // Also check the 'dataManager' layer.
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

  /* ---------- 4. Read the SR deck tree and locate our deck ---------- */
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
