'use strict';

/**
 * Identify which plugin code is actually loaded in the current Obsidian process.
 *
 * Why this check is separate: 'app.plugins.disablePlugin()' followed by 'enablePlugin()' does not necessarily
 * reload 'main.js' from disk because Obsidian caches the loaded bundle. Therefore,
 * "the file was replaced and its hash matches" does not prove that the new code is running.
 *
 * This script checks for **symbols that exist only in the new code**:
 *   - 'reviewTargetFile' (added in this round; absent from the old version).
 *   - 'persistSegment' / 'pumpGeneration' (introduced by the P1 extraction; absent from earlier versions).
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

(async () => {
  const targets = await listTargets();
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);
  const r = await cdp.evaluate(`(() => {
    const id = 'video-margin';
    const p = app.plugins.plugins[id];
    if (!p) return { loaded: false };
    const marks = {
      reviewTargetFile: typeof p.reviewTargetFile,
      makeReviewCards: typeof p.makeReviewCards,
      openReviewCards: typeof p.openReviewCards,
      persistSegment: typeof p.persistSegment,
      pumpGeneration: typeof p.pumpGeneration,
      ingestIntoSegment: typeof p.ingestIntoSegment,
    };
    // 'reviewTargetFile' exists only in the new version, so its presence identifies a bundle built after this change.
    return {
      loaded: true,
      marks,
      isCurrentBuild: marks.reviewTargetFile === 'function' && marks.persistSegment === 'function',
    };
  })()`);
  console.log(JSON.stringify(r, null, 2));
  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
