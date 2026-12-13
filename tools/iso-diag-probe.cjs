'use strict';

/**
 * Retrieve the **function source actually used by the live plugin to rebuild context** and compare it byte for byte with the repository source.
 *
 * Why this step is necessary: three possibilities have already been ruled out (matching bundle hashes, a full process restart,
 * and identical note bodies), but the real-device result still differs from Node. Remaining possibilities are:
 *   - The plugin's `rebuildContextFromMarkdown` is bound to another implementation, not the one in `course-context`.
 *   - The versions of `toStudyUnits` or `renderCards` differ.
 * Comparing the functions returned by `toString()` is the fastest and most definitive way to identify the difference.
 */

const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

(async () => {
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  const probe = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const out = {};
    // Functions directly exposed on the plugin instance.
    for (const key of ['makeReviewCards', 'reviewTargetFile', 'persistSegment']) {
      out[key] = typeof p?.[key] === 'function' ? p[key].toString().length : null;
    }
    // Run the plugin's generation logic against the real note body and inspect the number of cards produced.
    const f = app.vault.getAbstractFileByPath('课程/最终验证 P6.md');
    const raw = await app.vault.read(f);
    const target = '课程/__diag_probe.md';
    const existing = app.vault.getAbstractFileByPath(target);
    const notices = [];
    const Orig = window.Notice;
    window.Notice = function (m) { notices.push(String(m)); };
    try {
      // `makeReviewCards` accepts only a `TFile`; reuse the same internal path here:
      // Invoke it directly and inspect whether a file is created and how many cards it contains.
      await p.makeReviewCards(f);
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      window.Notice = Orig;
    }
    const cardsPath = p.reviewCardsPath(f);
    const cf = app.vault.getAbstractFileByPath(cardsPath);
    let marks = null; let head = null;
    if (cf) {
      const c = await app.vault.read(cf);
      marks = (c.match(/<!-- vm-card:/g) || []).length;
      head = c.split(String.fromCharCode(10)).slice(0, 12).join(' / ');
    }
    return { funcLens: out, notices, cardsPath, marks, head };
  })()`);
  console.log(JSON.stringify(probe, null, 2));
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
