'use strict';

/**
 * 诊断（二）：在真实 Obsidian 里逐步跑 `makeReviewCards` 的内部链路，
 * 找出它到底在哪一步返回。
 *
 * 单测能用假 vault 通过，说明问题不在纯逻辑，而在"真实 TFile / 真实正文"
 * 这一层的某个假设。逐段求值比读代码猜更快。
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';

(async () => {
  const targets = await listTargets();
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  // 插件 bundle 里的模块无法直接 require，因此用插件实例已有的行为做探测：
  // 调 makeReviewCards 前后收集 Notice 与 console 输出。
  const probe = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    const raw = await app.vault.read(f);

    // 直接复刻 makeReviewCards 的关键判断，用真实正文验证
    const notices = [];
    const OrigNotice = window.Notice;
    let noticePatched = false;
    if (OrigNotice) { window.Notice = function (m) { notices.push(String(m)); }; noticePatched = true; }

    const before = { hasFile: Boolean(f), bytes: raw.length };

    // 1) 有没有可考内容？看正文里的加粗术语与公式块
    const bolds = (raw.match(/\\*\\*[^*\\n]{2,24}\\*\\*/g) || []).slice(0, 8);
    const formulas = (raw.match(/\\$\\$[\\s\\S]*?\\$\\$/g) || []).length;

    await p.makeReviewCards({ view: app.workspace.activeLeaf?.view ?? null });
    await new Promise((r) => setTimeout(r, 600));

    if (noticePatched) window.Notice = OrigNotice;

    return {
      before, bolds, formulaBlocks: formulas, notices,
      hasInternalHook: {
        rebuild: typeof p.rebuildFromMarkdown,
        cards: typeof p.cards,
      },
    };
  })()`);
  console.log('=== 探测 ===');
  console.log(JSON.stringify(probe, null, 2));

  // 检查正文里到底有没有"能被提取为概念"的加粗术语
  const content = await cdp.evaluate(`(async () => {
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    const raw = await app.vault.read(f);
    const bolds = [];
    const re = /\\*\\*([^*\\n]{2,24})\\*\\*/g;
    let m;
    while ((m = re.exec(raw)) !== null) bolds.push(m[1]);
    return { count: bolds.length, sample: bolds.slice(0, 15) };
  })()`);
  console.log('=== 正文里的加粗术语 ===');
  console.log(JSON.stringify(content, null, 2));

  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
