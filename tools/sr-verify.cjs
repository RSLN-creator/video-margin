'use strict';

/**
 * 用**真实的 Spaced Repetition 插件**验证复习卡格式（Issue #16 的核心验收项）。
 *
 * 这一条之前一直没做，因为需要真机 + 真插件。现在隔离库里装了
 * obsidian-spaced-repetition 1.15.4（真实 release，见 manifest.json）。
 *
 * 为什么必须用真插件验：Video Margin 生成的卡片是
 *   `#flashcards/<deck>` + 多行 `?` 分隔符
 * 这套格式是**照着 SR 的约定写的**，但"照约定写"和"插件真的吃了"是两件事。
 * 单测只能证明字符串符合约定；只有让真插件解析一次，才能确认
 *   - 分隔符被认成问答边界；
 *   - 牌组标签被认成 deck；
 *   - 卡片数量与文件里的一致。
 *
 * 失败时的价值同样大：如果 SR 解析出的卡片数与我们写入的不一致，
 * 说明格式假设错了（例如它不接受多行问题、或 `?` 前后需要空行）。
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

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例（先启动隔离库）'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  /* ---------- 1. 插件是否被 Obsidian 识别并加载 ---------- */
  const pluginState = await cdp.evaluate(`(async () => {
    const id = 'obsidian-spaced-repetition';
    const manifests = app.plugins.manifests || {};
    const before = Boolean(app.plugins.plugins[id]);
    if (!before) {
      try { await app.plugins.enablePlugin(id); } catch (e) { /* 下面统一读状态 */ }
      await new Promise((r) => setTimeout(r, 2500));
    }
    const inst = app.plugins.plugins[id];
    return {
      manifestVersion: manifests[id]?.version ?? null,
      loaded: Boolean(inst),
      // SR 的关键内部能力：解析整个 vault 的卡片、按 deck 分组
      hasStore: Boolean(inst?.store),
      hasParser: Boolean(inst?.parser),
      hasReviewQueue: Boolean(inst?.reviewQueue),
      storeMethods: inst?.store ? Object.getOwnPropertyNames(Object.getPrototypeOf(inst.store)).slice(0, 20) : [],
    };
  })()`);
  check('Spaced Repetition 插件已加载',
    pluginState?.loaded,
    `version=${pluginState?.manifestVersion}`);
  check('插件内部解析能力可用（store / parser）',
    pluginState?.hasParser || pluginState?.hasStore,
    JSON.stringify({ store: pluginState?.hasStore, parser: pluginState?.hasParser }));

  /* ---------- 2. 让 Video Margin 生成一张真实的复习卡文件 ---------- */
  const NOTE = '课程/__sr_verify_结构化.md';
  const BODY = [
    '## 随堂笔记',
    '',
    '**电通量**：电场强度在某个面上的面积分，用来度量穿过该面的电场总量。适用条件：需明确面法向方向。',
    '',
    '**高斯定理**：闭合面的电通量等于面内净电荷除以真空介电常数，是麦克斯韦方程组之一。',
    '',
    '**电位移矢量**：辅助物理量，定义为 $\\vec{D}=\\varepsilon_0\\vec{E}+\\vec{P}$，用于消去极化电荷。',
    '',
  ].join('\n');

  const generated = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const path = ${JSON.stringify(NOTE)};
    const existing = app.vault.getAbstractFileByPath(path);
    if (existing) await app.vault.modify(existing, ${JSON.stringify(BODY)});
    else await app.vault.create(path, ${JSON.stringify(BODY)});
    const f = app.vault.getAbstractFileByPath(path);
    await p.makeReviewCards(f);
    await new Promise((r) => setTimeout(r, 800));
    const cardsPath = p.reviewCardsPath(f);
    const cf = app.vault.getAbstractFileByPath(cardsPath);
    if (!cf) return { created: false, cardsPath };
    const raw = await app.vault.read(cf);
    const lines = raw.split(String.fromCharCode(10));
    return {
      created: true,
      cardsPath,
      bytes: raw.length,
      writtenCards: (raw.match(/<!-- vm-card:/g) || []).length,
      separators: lines.filter((l) => l.trim() === '?').length,
      deckLine: lines.find((l) => l.startsWith('#flashcards')) || null,
    };
  })()`);
  check('Video Margin 生成了复习卡文件', generated?.created, generated?.cardsPath);
  check('写入的卡数与分隔符一致',
    generated?.writtenCards === generated?.separators && generated?.writtenCards > 0,
    `cards=${generated?.writtenCards} seps=${generated?.separators} deck=${generated?.deckLine}`);

  /* ---------- 3. 让真实的 SR 插件重新解析整个 vault ---------- */
  const srParsed = await cdp.evaluate(`(async () => {
    const inst = app.plugins.plugins['obsidian-spaced-repetition'];
    if (!inst) return { error: 'SR 未加载' };
    const out = { steps: [] };
    try {
      // SR 的公开入口：同步整个 vault 的卡片
      if (typeof inst.sync === 'function') {
        await inst.sync();
        out.steps.push('inst.sync()');
      } else if (inst.store && typeof inst.store.sync === 'function') {
        await inst.store.sync();
        out.steps.push('inst.store.sync()');
      } else if (inst.reviewQueue && typeof inst.reviewQueue.fill === 'function') {
        await inst.reviewQueue.fill();
        out.steps.push('inst.reviewQueue.fill()');
      } else {
        out.steps.push('没有找到公开的 sync 入口');
      }
    } catch (e) { out.syncError = String(e && e.message ? e.message : e); }

    // 从 store 里读出所有卡片，按文件路径过滤到我们这张卡
    try {
      const store = inst.store;
      const deckTree = store?.deckTree?.root ?? store?.deckTree ?? null;
      out.hasDeckTree = Boolean(deckTree);
      // 新版 SR 把卡片挂在 deck 上；这里遍历收集
      const collected = [];
      const walk = (node, depth) => {
        if (!node || depth > 6) return;
        const cards = node.cards || [];
        for (const c of cards) {
          collected.push({
            deck: node.name || node.deckName || null,
            front: String(c.front ?? c.question ?? '').slice(0, 80),
            hasBack: Boolean(String(c.back ?? c.answer ?? '').trim()),
            path: c.note?.path ?? c.filePath ?? null,
          });
        }
        const subs = node.subDecks || node.children || [];
        for (const s of subs) walk(s, depth + 1);
      };
      walk(deckTree, 0);
      out.collected = collected.length;
      out.sample = collected.slice(0, 6);
      out.fromOurFile = collected.filter((c) => String(c.path || '').includes('__sr_verify')).length;
    } catch (e) { out.storeError = String(e && e.message ? e.message : e); }
    return out;
  })()`);

  console.log('');
  console.log('SR 解析细节：' + JSON.stringify(srParsed, null, 2));
  check('SR 的 deck 树可用', srParsed?.hasDeckTree !== false, `hasDeckTree=${srParsed?.hasDeckTree}`);

  /* ---------- 4. 用 SR 自己的解析器直接验这张卡（最硬的判据）---------- */
  const directParse = await cdp.evaluate(`(async () => {
    const inst = app.plugins.plugins['obsidian-spaced-repetition'];
    const p = app.plugins.plugins['video-margin'];
    const note = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
    const cardsPath = p.reviewCardsPath(note);
    const cf = app.vault.getAbstractFileByPath(cardsPath);
    if (!cf) return { error: '卡片文件不存在' };
    const text = await app.vault.read(cf);
    const parser = inst?.parser;
    if (!parser) return { error: 'SR 没有暴露 parser' };
    const method = ['parse', 'parseCards', 'parseText'].find((m) => typeof parser[m] === 'function');
    if (!method) return { error: '找不到解析方法', available: Object.getOwnPropertyNames(Object.getPrototypeOf(parser)) };
    let parsed;
    try {
      parsed = await parser[method](text, cf);
    } catch (e) {
      return { error: '解析抛错：' + String(e && e.message ? e.message : e), method };
    }
    return {
      method,
      cards: Array.isArray(parsed) ? parsed.length : (parsed?.cards?.length ?? null),
      decks: Array.isArray(parsed?.decks) ? parsed.decks.length : null,
      sample: (Array.isArray(parsed) ? parsed : (parsed?.cards || [])).slice(0, 4).map((c) => ({
        front: String(c.front ?? c.question ?? '').slice(0, 60),
        backLen: String(c.back ?? c.answer ?? '').length,
      })),
    };
  })()`);

  console.log('');
  console.log('SR 解析器直接解析：' + JSON.stringify(directParse, null, 2));

  const parsedCount = directParse?.cards;
  check('SR 解析出的卡数 = 我们写入的卡数',
    typeof parsedCount === 'number' && parsedCount === generated?.writtenCards,
    `SR=${parsedCount} 写入=${generated?.writtenCards}`);

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`=== 结果：${results.length - failed.length}/${results.length} 通过 ===`);
  const outPath = path.join(OUT_DIR, `sr-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({
    at: new Date().toISOString(), pluginState, generated, srParsed, directParse, results,
  }, null, 2));
  console.log(`明细：${outPath}`);

  cdp.close();
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error(String(e && e.stack ? e.stack : e)); process.exitCode = 1; });
