'use strict';

/**
 * 卡片里的板书图在真实 Obsidian 里能不能渲染出来（#38 / #17）。
 *
 * 之前几轮只验证到"图片路径进了卡片数据"。路径写对了不等于图片显示得出来：
 *   - 附件可能不在 Vault 里（路径指向不存在的文件）；
 *   - SR 复习视图可能不渲染嵌入（它是纯文本解析）。
 *
 * 这里做三件事：
 *   1. 造一张真实的 PNG 附件放进库；
 *   2. 生成带图的卡片；
 *   3. 打开该卡片文件，数渲染出来的 <img> 数量与 naturalWidth。
 */

const fs = require('node:fs');
const { listTargets, connect, pickMainTarget, sleep } = require('./cdp-real-course.cjs');

const NOTE = '课程/图片验收.md';
const IMG = 'assets/vm-test-board.png';
const BODY = [
  '# 图片验收',
  '',
  '## 随堂笔记',
  '',
  '### 静电场',
  '',
  '**电场强度**：单位正电荷所受的力。',
  '',
  '![[vm-test-board.png]]',
  '',
  '**电势**：单位正电荷的电势能。',
  '',
].join('\n');

const RUN = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  const out = {};

  // 1) 造一个真实 PNG（1×1 也能验证"能否加载"，但要 non-empty 才说明文件存在）
  const png = Uint8Array.from(atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  ), (c) => c.charCodeAt(0));
  const imgPath = ${JSON.stringify(IMG)};
  const folder = 'assets';
  if (!app.vault.getAbstractFileByPath(folder)) { try { await app.vault.createFolder(folder); } catch (e) { /* 已存在 */ } }
  const existingImg = app.vault.getAbstractFileByPath(imgPath);
  if (existingImg) await app.vault.modifyBinary(existingImg, png.buffer);
  else await app.vault.createBinary(imgPath, png.buffer);
  out.imageCreated = Boolean(app.vault.getAbstractFileByPath(imgPath));

  // 2) 写笔记 + 生成卡片
  const ex = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
  if (ex) await app.vault.modify(ex, ${JSON.stringify(BODY)});
  else await app.vault.create(${JSON.stringify(NOTE)}, ${JSON.stringify(BODY)});
  await new Promise((r) => setTimeout(r, 500));
  const file = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE)});
  await p.makeReviewCards(file);
  await new Promise((r) => setTimeout(r, 900));

  const cardsPath = p.reviewCardsPath(file);
  const cardsFile = app.vault.getAbstractFileByPath(cardsPath);
  if (!cardsFile) return { ...out, error: 'cards not created' };
  const text = await app.vault.read(cardsFile);
  out.cardFile = {
    path: cardsPath,
    embedLines: text.split('\\n').filter((l) => /^!\\[\\[/.test(l.trim())),
    markerCount: (text.match(/<!-- vm-card:/g) || []).length,
  };

  // 3) 在真实视图里打开卡片文件，数渲染出来的图片
  const leaf = app.workspace.getLeaf('tab');
  await leaf.openFile(cardsFile);
  await new Promise((r) => setTimeout(r, 2000));

  const imgs = [...leaf.view.containerEl.querySelectorAll('img')];
  out.rendered = imgs.map((i) => ({
    src: String(i.getAttribute('src') || '').slice(0, 60),
    cls: String(i.className || '').slice(0, 30),
    loaded: i.complete && i.naturalWidth > 0,
    naturalWidth: i.naturalWidth,
    visible: i.offsetParent !== null || i.getBoundingClientRect().width > 0,
  }));
  out.imgCount = imgs.length;
  out.loadedCount = out.rendered.filter((i) => i.loaded).length;
  // 缺图占位：Obsidian 对不存在的附件会渲染带 .is-missing 或 alt 提示的元素
  out.missingMarkers = leaf.view.containerEl.querySelectorAll('.is-missing, [class*="missing"]').length;
  out.leafReady = true;
  return out;
})()`;

(async () => {
  const cdp = await connect(pickMainTarget(await listTargets()).webSocketDebuggerUrl);
  const r = await cdp.evaluate(RUN).catch((e) => ({ error: String(e?.message || e) }));
  console.log(JSON.stringify(r, null, 2));

  if (r.cardFile) {
    console.log('\n=== 判定 ===');
    if (!r.cardFile.embedLines.length) console.log('❌ 卡片文件里没有图片嵌入');
    else if (r.loadedCount > 0) console.log(`✅ 卡片里的图片真实渲染出来了（${r.loadedCount} 张加载成功）`);
    else console.log(`⚠️ 有 ${r.cardFile.embedLines.length} 条嵌入，但 ${r.imgCount} 张图没加载成功`);
    if (r.missingMarkers) console.log(`   缺图标记：${r.missingMarkers}`);
  }
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
