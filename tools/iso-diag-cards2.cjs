'use strict';

/**
 * Diagnosis (2): step through the internal `makeReviewCards` flow in real Obsidian
 * to identify the exact step where it returns.
 *
 * Passing unit tests with a mock vault suggests the issue is not in pure logic, but in an assumption about the real `TFile` or note body.
 * Evaluating the flow step by step is faster than guessing from source code.
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

const NOTE_REL = '课程/最终验证 P6.md';

(async () => {
  const targets = await listTargets();
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  // Modules inside the plugin bundle cannot be required directly, so probe through behavior exposed by the plugin instance:
  // Capture Notice messages and console output around the `makeReviewCards` call.
  const probe = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const f = app.vault.getAbstractFileByPath(${JSON.stringify(NOTE_REL)});
    const raw = await app.vault.read(f);

    // Reproduce the key `makeReviewCards` checks using the real note body.
    const notices = [];
    const OrigNotice = window.Notice;
    let noticePatched = false;
    if (OrigNotice) { window.Notice = function (m) { notices.push(String(m)); }; noticePatched = true; }

    const before = { hasFile: Boolean(f), bytes: raw.length };

    // 1) Is there study-worthy content? Inspect bold terms and formula blocks in the note body.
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

  // Check whether the body contains bold terms that can actually be extracted as concepts.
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
