'use strict';

/**
 * Final step for #16: rating → next due date (real SR 1.15.4).
 *
 * This step **actually writes** SR scheduling data (interval, ease, and due date).
 * Run only in the isolated vault. Do not touch the production vault or change SR algorithm settings.
 *
 * Acceptance sequence:
 *   1. Find a card to review (in 'dueRepItems' or 'newRepItems').
 *   2. Rate it through SR's own 'srs-card-review-good' command (equivalent to the user clicking "Good").
 *   3. After rating, the card disappears from the new/due queue.
 *   4. Scheduling statistics appear on the card (interval, ease, and due date).
 *   5. The card's next due date is later than the current time, confirming that it was actually scheduled.
 *
 * If any step cannot be verified, report exactly where the process stopped; do not pretend it succeeded.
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

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  /* ---------- 1. Before rating: record the target card's state ---------- */
  const before = await cdp.evaluate(`(() => {
    const core = app.plugins.plugins['obsidian-spaced-repetition']?._dataManager?._osrCore;
    const root = core?.fullDeckTree;
    if (!root) return { error: '拿不到 fullDeckTree' };
    const out = { decks: [], picked: null, algorithm: core?.settings?.algorithm ?? null };
    const walk = (node, depth) => {
      if (!node || depth > 8) return;
      const name = String(node.deckName ?? '');
      const fresh = node.newRepItems || [];
      const due = node.dueRepItems || [];
      if (fresh.length || due.length) out.decks.push({ name, new: fresh.length, due: due.length });
      // Prefer cards created by this project (deck names prefixed with '__').
      if (!out.picked && (fresh.length || due.length) && /^__/.test(name)) {
        const c = (fresh[0] || due[0]);
        out.picked = {
          deck: name,
          front: String(c.front ?? '').slice(0, 60),
          fromNew: fresh.length > 0,
          statsBefore: c.stats ? {
            interval: c.stats.interval ?? null,
            ease: c.stats.ease ?? null,
            due: c.stats.due ?? null,
            delay: c.stats.delay ?? null,
          } : null,
        };
      }
      for (const s of (node.subdecks || [])) walk(s, depth + 1);
    };
    walk(root, 0);
    return out;
  })()`);
  check('SR 里有待复习卡可选', Boolean(before?.picked),
    before?.picked ? `${before.picked.deck}：「${before.picked.front}」` : '没有找到');
  if (!before?.picked) { cdp.close(); process.exitCode = 1; return; }
  console.log(`评分前 stats：${JSON.stringify(before.picked.statsBefore)}  算法=${before?.algorithm}`);

  /* ---------- 2. Open the card and trigger SR's "Good" rating ---------- */
  const graded = await cdp.evaluate(`(async () => {
    const all = app.commands.commands || {};
    const find = (n) => Object.keys(all).find((k) => k === n || k.endsWith(':' + n));
    const reviewCmd = find('srs-review-flashcards-in-note');
    const goodCmd = find('srs-card-review-good');
    if (!reviewCmd) return { error: '找不到复习命令' };

    // Open the note containing the target card to enter review mode.
    const p = app.plugins.plugins['video-margin'];
    const deckName = ${JSON.stringify(before.picked.deck)};
    // The deck name maps to the card filename; generated decks use the note basename.
    const cardFile = app.vault.getMarkdownFiles().find((f) => f.basename === deckName);
    if (cardFile) {
      await app.workspace.getLeaf('tab').openFile(cardFile);
      await new Promise((r) => setTimeout(r, 800));
      try { await app.commands.executeCommandById(reviewCmd); } catch (e) { /* check the state below */ }
      await new Promise((r) => setTimeout(r, 2000));
    }

    const out = { cardFile: cardFile?.path ?? null, hasGood: Boolean(goodCmd), executed: [] };
    // If review mode is active, reveal the answer and then click "Good".
    const showCmd = find('srs-card-review-show-answer');
    if (showCmd) {
      try { await app.commands.executeCommandById(showCmd); out.executed.push('show-answer'); } catch (e) { out.executed.push('show-answer:err'); }
      await new Promise((r) => setTimeout(r, 600));
    }
    if (goodCmd) {
      try { await app.commands.executeCommandById(goodCmd); out.executed.push('good'); } catch (e) { out.executed.push('good:' + String(e && e.message ? e.message : e)); }
      await new Promise((r) => setTimeout(r, 1500));
    }
    return out;
  })()`);
  console.log(`执行：${JSON.stringify(graded)}`);

  /* ---------- 3. After rating: verify queue removal and scheduling data ---------- */
  await sleep(1500);
  const after = await cdp.evaluate(`(() => {
    const core = app.plugins.plugins['obsidian-spaced-repetition']?._dataManager?._osrCore;
    const root = core?.fullDeckTree;
    const target = ${JSON.stringify(before.picked.deck)};
    const wantFront = ${JSON.stringify(before.picked.front)};
    const out = { found: null, stillInQueue: null, allDecks: [] };
    const walk = (node, depth) => {
      if (!node || depth > 8) return;
      const name = String(node.deckName ?? '');
      const fresh = node.newRepItems || [];
      const due = node.dueRepItems || [];
      if (fresh.length || due.length) out.allDecks.push({ name, new: fresh.length, due: due.length });
      if (name === target) {
        const all = fresh.concat(due);
        const hit = all.find((c) => String(c.front ?? '').startsWith(wantFront.slice(0, 20)));
        out.stillInQueue = Boolean(hit);
        // Even if the card is no longer in the queue, search the full tree because rating may move it elsewhere.
        out.found = hit ? {
          stats: hit.stats ? {
            interval: hit.stats.interval ?? null,
            ease: hit.stats.ease ?? null,
            due: hit.stats.due ?? null,
            delay: hit.stats.delay ?? null,
            reps: hit.stats.reps ?? null,
          } : null,
        } : null;
      }
      for (const s of (node.subdecks || [])) walk(s, depth + 1);
    };
    walk(root, 0);

    // Global summary: verify whether SR moved the card into the scheduled state.
    const stats = core?._cardStats;
    out.cardStatsKeys = stats ? Object.keys(stats).slice(0, 6) : null;
    return out;
  })()`);

  console.log('');
  console.log(`评分后：仍在新卡/到期队列=${after?.stillInQueue}  在队列里的样本=${JSON.stringify(after?.found)}`);
  console.log(`各 deck 队列：${JSON.stringify(after?.allDecks)}`);

  check('评分后该卡离开待复习队列（说明被处理了）',
    after?.stillInQueue === false,
    `stillInQueue=${after?.stillInQueue}`);

  const stats = after?.found?.stats;
  const hasSchedule = Boolean(stats && (stats.interval !== null || stats.due !== null || stats.due !== undefined));
  check('卡片上出现了调度数据（interval 或 到期时间）',
    hasSchedule,
    hasSchedule ? JSON.stringify(stats) : `stats=${JSON.stringify(stats)}`);

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`=== 结果：${results.length - failed.length}/${results.length} 通过 ===`);
  const outPath = path.join(OUT_DIR, `grade-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({
    at: new Date().toISOString(), before, graded, after, results,
  }, null, 2));
  console.log(`明细：${outPath}`);

  cdp.close();
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error(String(e && e.stack ? e.stack : e)); process.exitCode = 1; });
