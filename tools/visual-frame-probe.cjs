'use strict';
// Probe: why the visual bridge read 0 frames - inspect readFrameBytes layer by layer.
const { listTargets, pickMainTarget, connect } = require('./cdp-real-course.cjs');

const CODE = `(async () => {
  const plugin = app.plugins.plugins['video-margin'];
  const bridge = plugin.pipeline2.coordinator.visualBridge;
  const store = plugin.pipeline2.assetStore;
  const p = 'Video Notes/_assets/bilibili_BV1Jc6TYoEzQ_p3/sha256-ef9e492816c00c24.jpg';
  const out = {
    hasReadBytes: typeof store.readBytes,
    hasHas: typeof store.has,
    hasLayoutExtractor: typeof bridge.layoutExtractor,
  };
  out.exists = await store.has(p).catch((e) => 'ERR ' + e.message);
  const b = await store.readBytes(p).catch((e) => 'ERR ' + e.message);
  out.readBytesType = typeof b;
  out.readBytesIsBuffer = Buffer.isBuffer(b);
  out.readBytesLen = b && b.length ? b.length : null;

  const fake = { evidenceId: 'e1', atMs: 0, path: p, sha256: null };
  const got = await bridge.readFrameBytes(fake).catch((e) => 'ERR ' + e.message);
  out.readFrameBytesIsBuffer = Buffer.isBuffer(got);
  out.readFrameBytesLen = got && got.length ? got.length : null;

  // Call extractLayouts directly and inspect the notes it returns.
  const res = await bridge.extractLayouts({ frames: [fake] }).catch((e) => ({ error: String(e) }));
  out.layoutKeys = res.layouts ? Object.keys(res.layouts) : null;
  out.notes = res.notes ?? null;
  return out;
})()`;

(async () => {
  const target = pickMainTarget(await listTargets());
  if (!target) { console.log('无实例'); process.exitCode = 2; return; }
  const cdp = await connect(target.webSocketDebuggerUrl);
  console.log(JSON.stringify(await cdp.evaluate(CODE), null, 2));
  cdp.close();
})().catch((e) => { console.error(e); process.exitCode = 1; });
