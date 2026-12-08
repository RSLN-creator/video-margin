'use strict';

/**
 * 隔离库真实 Electron 端到端验收（G1 · Issue #15/#17/#16）。
 *
 * 在**真实 Obsidian 进程**里跑完「插件加载 → 设置可读 → 打开课程笔记 →
 * 生成复习卡 → 重复生成覆盖 → 打开复习卡」，并读回真实产生的文件内容。
 *
 * 为什么不能只靠单测：本项目已三次出现"单测全绿、功能坏掉"的接缝
 * （allMediaViews 挂错对象、采集与生成串成一条、上下文只取术语名）。
 * 假 vault 不会拒绝非法路径，也不会暴露 TFile 引用相等这类真实约束——
 * 本轮就靠它发现了两个单测测不出的缺陷：命令在"看笔记"时消失、
 * 以及对复习卡文件再生成卡片。
 *
 * 安全边界：只连隔离库（_work/vm-isolated-vault），不碰正式库；
 * 只调用插件自己的实现，不注入假数据。
 *
 * 用法：
 *   node tools/iso-e2e.cjs              # 启动隔离库并跑完整个流程
 *   node tools/iso-e2e.cjs --reuse      # 复用已开着的调试实例
 */

const path = require('node:path');
const fs = require('node:fs');
const { launch, waitForTarget, connect, listTargets, sleep } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';
/**
 * 第二篇笔记：**结构化**的课程笔记（术语 + 定义 + 公式），用来验证"能出卡"这条路径。
 *
 * 为什么需要两篇：P6 是讲解式笔记（老师说了什么、正在讲什么），
 * 从它身上确定性地提取定义本来就不可靠——当前逻辑会正确地**不出卡**。
 * 只测 P6 就会把"正确地不出卡"误判成"生成失败"。
 * 两篇一起测，才能同时验证"该出卡时出卡"与"不该出卡时不出"。
 */
const NOTE_REL_STRUCTURED = '课程/__e2e_结构化笔记.md';
const STRUCTURED_BODY = [
  '## 随堂笔记',
  '',
  '**电通量**：电场强度在某个面上的面积分，用来度量穿过该面的电场总量。适用条件：需明确面法向方向。',
  '',
  '**高斯定理**：闭合面的电通量等于面内净电荷除以真空介电常数，是麦克斯韦方程组之一。',
  '',
  '$$',
  '\\nabla \\cdot \\vec{E} = \\frac{\\rho}{\\varepsilon_0}',
  '$$',
  '',
].join('\n');

const results = [];

/** 记一条可核对的结果：做了什么、期望什么、实际什么。 */
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

async function run(cdp) {
  /* ---------- 1. 插件加载，且是这一版 ---------- */
  const loaded = await cdp.evaluate(`(() => {
    const id = 'video-margin';
    const p = app.plugins.plugins[id];
    const m = app.plugins.manifests?.[id];
    return {
      loaded: Boolean(p),
      version: m?.version ?? null,
      hasMakeCards: typeof p?.makeReviewCards === 'function',
      hasOpenCards: typeof p?.openReviewCards === 'function',
      hasTarget: typeof p?.reviewTargetFile === 'function',
      hasPersist: typeof p?.persistSegment === 'function',
      hasPump: typeof p?.pumpGeneration === 'function',
      link: p?.pipelineLink ?? null,
    };
  })()`);
  check('插件已加载', loaded?.loaded, `version=${loaded?.version} link=${JSON.stringify(loaded?.link)}`);
  check('运行的是本轮之后的代码（reviewTargetFile / persist / pump 都在）',
    loaded?.hasTarget && loaded?.hasPersist && loaded?.hasPump,
    JSON.stringify(loaded));

  /* ---------- 2. 命令真的注册到面板 ---------- */
  const cmds = await cdp.evaluate(`(() => {
    const all = app.commands.commands || {};
    const out = {};
    for (const key of ['make-review-cards', 'review-cards', 'pipeline2-drain']) {
      out[key] = Boolean(all['video-margin:' + key]);
    }
    out.total = Object.keys(all).filter((k) => k.startsWith('video-margin:')).length;
    return out;
  })()`);
  check('命令已注册到面板', cmds?.['make-review-cards'] && cmds?.['review-cards'], JSON.stringify(cmds));

  /* ---------- 3. 新设置字段在真实设置里存在 ---------- */
  const settings = await cdp.evaluate(`(() => {
    const s = app.plugins.plugins['video-margin']?.settings || {};
    return {
      visualAssets: s.visualAssets, imageSearchText: s.imageSearchText,
      imageSearchByImage: s.imageSearchByImage, imageSearchPersonalStudy: s.imageSearchPersonalStudy,
      noteGrouping: s.noteGrouping, noteNameTemplate: s.noteNameTemplate,
      autoCreateNotes: s.autoCreateNotes, noteFolder: s.noteFolder,
    };
  })()`);
  check('视觉四个字段在真实设置里存在（不是 undefined）',
    ['visualAssets', 'imageSearchText', 'imageSearchByImage', 'imageSearchPersonalStudy']
      .every((k) => typeof settings?.[k] === 'boolean'),
    JSON.stringify(settings));
  check('命名与归属字段在真实设置里存在',
    typeof settings?.noteGrouping === 'string' && typeof settings?.noteNameTemplate === 'string',
    `grouping=${settings?.noteGrouping} template=${JSON.stringify(settings?.noteNameTemplate)}`);

  /* ---------- 4. 真实课程笔记可读 ---------- */
  const note = await cdp.evaluate(`(async () => {
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    if (!f) return { exists: false };
    const raw = await app.vault.read(f);
    return { exists: true, bytes: raw.length };
  })()`);
  check('隔离库里有真实课程笔记（讲解式）', note?.exists, `bytes=${note?.bytes}`);

  /* ---------- 5. 用户路径：打开课程笔记 → 生成复习卡 ---------- */
  // 分支语义：讲解式笔记（P6）应当**不出卡**；结构化笔记应当**出卡**。
  // 两者都要验证，否则无法区分"正确地不出"与"生成坏了"。

  /* 5a. 讲解式笔记：不出卡，且清理过期卡 */
  const p6 = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    const cp = p.reviewCardsPath(f);
    // 先放一个过期卡，验证会被清理
    const stale = app.vault.getAbstractFileByPath(cp);
    if (!stale) await app.vault.create(cp, '#flashcards/stale\\n\\n过期的\\n?\\n旧答案\\n');
    await app.workspace.getLeaf('tab').openFile(f);
    await new Promise((r) => setTimeout(r, 500));
    await p.makeReviewCards(p.reviewTargetFile());
    await new Promise((r) => setTimeout(r, 600));
    return { cardsFileExists: Boolean(app.vault.getAbstractFileByPath(cp)) };
  })()`);
  check('讲解式笔记不出卡（无法可靠提取定义时宁可不给）', p6?.cardsFileExists === false,
    `cardsFileExists=${p6?.cardsFileExists}`);

  /* 5b. 结构化笔记：出卡，格式正确，无空答案 */
  const structuredPath = await cdp.evaluate(`(async () => {
    const path = ${JSON.stringify(NOTE_REL_STRUCTURED)};
    const body = ${JSON.stringify(STRUCTURED_BODY)};
    const existing = app.vault.getAbstractFileByPath(path);
    if (existing) await app.vault.modify(existing, body);
    else await app.vault.create(path, body);
    const f = app.vault.getAbstractFileByPath(path);
    await app.workspace.getLeaf('tab').openFile(f);
    await new Promise((r) => setTimeout(r, 500));
    const p = app.plugins.plugins['video-margin'];
    await p.makeReviewCards(p.reviewTargetFile());
    await new Promise((r) => setTimeout(r, 600));
    return p.reviewCardsPath(f);
  })()`);

  const target = structuredPath;
  const structuredBytes = STRUCTURED_BODY.replace(/\r\n/g, '').length;
  const cards = await cdp.evaluate(`(async () => {
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(structuredPath)});
    if (!f) return { created: false };
    const raw = await app.vault.read(f);
    const lines = raw.split(String.fromCharCode(10));
    const seps = lines.filter((l) => l.trim() === '?').length;
    const marks = (raw.match(/<!-- vm-card:/g) || []).length;
    const chunks = raw.split('?');
    let emptyAnswers = 0;
    for (let i = 1; i < chunks.length; i += 1) {
      if (!chunks[i].split('<!-- vm-card')[0].trim()) emptyAnswers += 1;
    }
    return { created: true, bytes: raw.length, hasDeck: /^#flashcards/m.test(raw), seps, marks, emptyAnswers };
  })()`);
  check('结构化笔记能出卡（该出时必须出）', cards?.created && cards?.marks > 0, `marks=${cards?.marks}`);
  check('卡片被复习插件识别（#flashcards + 分隔符数=卡数）',
    cards?.hasDeck && cards?.seps === cards?.marks,
    `deck=${cards?.hasDeck} seps=${cards?.seps} marks=${cards?.marks}`);
  check('没有空答案卡', cards?.emptyAnswers === 0, `emptyAnswers=${cards?.emptyAnswers}`);

  /* ---------- 6. 课程笔记一字未动 ---------- */
  const after = await cdp.evaluate(`(async () => {
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL_STRUCTURED)});
    return { bytes: (await app.vault.read(f)).length };
  })()`);
  check('课程笔记一字未动（卡片不写进正文）', after?.bytes === structuredBytes, `${structuredBytes} → ${after?.bytes}`);

  /* ---------- 7. 重复生成是覆盖（先把课程笔记切回活动文件） ---------- */
  await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const note = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    await app.workspace.getLeaf(false).openFile(note);
    await new Promise((r) => setTimeout(r, 400));
    await p.makeReviewCards(p.reviewTargetFile());
    return true;
  })()`);
  await sleep(900);
  const again = await cdp.evaluate(`(async () => {
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(target)});
    if (!f) return { exists: false };
    const raw = await app.vault.read(f);
    return { exists: true, marks: (raw.match(/<!-- vm-card:/g) || []).length };
  })()`);
  check('重复生成是覆盖（卡数不变，不是翻倍）',
    again?.marks === cards?.marks, `第一次 ${cards?.marks} → 第二次 ${again?.marks}`);

  /* ---------- 8. 活动文件是复习卡时，不生成"卡 · 复习卡" ---------- */
  const nested = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const cardsFile = app.vault.getAbstractFileByPath(${JSON.stringify(target)});
    await app.workspace.getLeaf(false).openFile(cardsFile);
    await new Promise((r) => setTimeout(r, 400));
    const resolved = p.reviewTargetFile();
    return { resolved: resolved?.path ?? null };
  })()`);
  check('看复习卡时命令仍指向源笔记（不生成卡 · 复习卡）',
    nested?.resolved === NOTE_REL_STRUCTURED, `resolved=${nested?.resolved}`);

  /* ---------- 9. 打开复习卡 ---------- */
  await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    await p.openReviewCards(app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)}));
    return true;
  })()`);
  await sleep(900);
  const active = await cdp.evaluate('(() => app.workspace.getActiveFile?.()?.path ?? null)()');
  check('打开复习卡后它成为当前文件',
    String(active || '') === target, `active=${active}`);

  return { loaded, cmds, settings, note, cards, again, nested, active };
}

(async () => {
  const reuse = process.argv.includes('--reuse');
  let cdp;
  if (reuse) {
    const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!page) { console.error('没有可复用实例'); process.exitCode = 2; return; }
    cdp = await connect(page.webSocketDebuggerUrl);
  } else {
    launch();
    const page = await waitForTarget({ timeoutMs: 120000 });
    if (!page) { console.error('启动超时：无法连接隔离库实例'); process.exitCode = 2; return; }
    cdp = await connect(page.webSocketDebuggerUrl);
    await sleep(6000);
  }

  try {
    const out = await run(cdp);
    const failed = results.filter((r) => !r.ok);
    console.log('');
    console.log(`=== 结果：${results.length - failed.length}/${results.length} 通过 ===`);
    if (failed.length) {
      console.log('失败项：');
      for (const f of failed) console.log(` - ${f.name}${f.detail ? `：${f.detail}` : ''}`);
    }
    const outPath = path.join(__dirname, '..', '_work', 'iso-e2e-result.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), results, out }, null, 2));
    console.log(`明细：${outPath}`);
    if (failed.length) process.exitCode = 1;
  } finally {
    cdp.close();
  }
})().catch((e) => {
  console.error(String(e && e.stack ? e.stack : e));
  process.exitCode = 1;
});
