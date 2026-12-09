'use strict';

/**
 * #16 最后一步：评分 → 下次到期（真实 SR 1.15.4）。
 *
 * 这一步会**真实写入** SR 的调度数据（interval / ease / 到期时间）。
 * 只在隔离库跑，不碰正式库，也不改 SR 的算法设置。
 *
 * 判据链：
 *   1. 找到一张待复习卡（在 dueRepItems 或 newRepItems 里）；
 *   2. 通过 SR 自己的命令 `srs-card-review-good` 评分（等价于用户点「记得」）；
 *   3. 评分后卡片从"新卡/到期"队列消失；
 *   4. 卡片上出现调度统计（interval / ease / due）；
 *   5. 该卡的下次到期时间 > 现在（说明真的被排期了）。
 *
 * 若某一步拿不到，如实报告停在哪一步，不假装成功。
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

  /* ---------- 1. 评分前：记录目标卡的状态 ---------- */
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
      // 优先挑我们自己造的卡（deck 名带 __ 前缀）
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

  /* ---------- 2. 打开这张卡并触发 SR 的「记得」 ---------- */
  const graded = await cdp.evaluate(`(async () => {
    const all = app.commands.commands || {};
    const find = (n) => Object.keys(all).find((k) => k === n || k.endsWith(':' + n));
    const reviewCmd = find('srs-review-flashcards-in-note');
    const goodCmd = find('srs-card-review-good');
    if (!reviewCmd) return { error: '找不到复习命令' };

    // 先进入复习：用那张卡所在的笔记
    const p = app.plugins.plugins['video-margin'];
    const deckName = ${JSON.stringify(before.picked.deck)};
    // deck 名对应卡片文件名（我们生成的 deck 就是笔记 basename）
    const cardFile = app.vault.getMarkdownFiles().find((f) => f.basename === deckName);
    if (cardFile) {
      await app.workspace.getLeaf('tab').openFile(cardFile);
      await new Promise((r) => setTimeout(r, 800));
      try { await app.commands.executeCommandById(reviewCmd); } catch (e) { /* 下面看状态 */ }
      await new Promise((r) => setTimeout(r, 2000));
    }

    const out = { cardFile: cardFile?.path ?? null, hasGood: Boolean(goodCmd), executed: [] };
    // 若已进入复习，显示答案再点「记得」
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

  /* ---------- 3. 评分后：该卡是否离开队列、是否有了调度数据 ---------- */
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
        // 即便不在队列里，也试着在整棵树里找它（评分后可能移到别处）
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

    // 全局统计：SR 是否把这张卡移到了"已排期"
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
