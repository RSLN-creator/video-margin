'use strict';
const { listTargets, connect, pickMainTarget, sleep } = require('./cdp-real-course.cjs');

const PROBE = `(async () => {
  const p = app.plugins.plugins['video-margin'];
  await p.activateHomeView();
  await new Promise((r) => setTimeout(r, 1000));
  const root = document.querySelector('.vm-home');
  if (!root) return { error: 'no home' };
  const actions = root.querySelector('.vm-home-actions');
  const buttons = [...root.querySelectorAll('.vm-home-action')];
  const cs = actions ? getComputedStyle(actions) : null;
  const rect = (e) => { const r = e?.getBoundingClientRect(); return r ? { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top) } : null; };
  return {
    containerWidth: rect(root)?.w ?? null,
    actionsGrid: cs ? {
      display: cs.display,
      template: cs.gridTemplateColumns,
      gap: cs.gap,
    } : null,
    buttonCount: buttons.length,
    buttonSize: rect(buttons[0]),
    // 六项是否能在首屏看完：算出最后一项的 bottom 与视口高
    lastButtonBottom: rect(buttons[buttons.length - 1])?.top ?? null,
    viewportHeight: window.innerHeight,
    // 卡片下方的区块（最近课程等）从哪里开始
    sections: [...root.querySelectorAll('.vm-home-section')].map((s) => ({
      head: s.querySelector('h3')?.textContent ?? null,
      top: rect(s)?.top ?? null,
    })),
  };
})()`;

(async () => {
  const cdp = await connect(pickMainTarget(await listTargets()).webSocketDebuggerUrl);
  console.log(JSON.stringify(await cdp.evaluate(PROBE).catch((e) => ({ error: String(e?.message || e) })), null, 2));
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
