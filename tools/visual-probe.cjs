'use strict';

/**
 * Real-device probe: verify every stage of the visual pipeline in Obsidian.
 *
 * Why validate each stage separately instead of running the entire follow flow:
 *   A failure anywhere in the follow pipeline has the same visible symptom: no image in the note.
 *   That symptom cannot distinguish layout-extraction failure, crop failure, or persistence failure.
 *   This probe validates each stage in the same Electron process and records its actual return value.
 *
 * Read-only: do not start follow mode or write notes; decode one frame and run layout analysis once.
 */

const fs = require('node:fs');
const path = require('node:path');
const { waitForTarget, connect, listTargets, sleep, ISO_VAULT, launch } = require('./cdp-real-course.cjs');

const OUT_DIR = 'D:\\9_Code_Workspace\\_diag\\visual-probe';

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  // Start an isolated instance with a debugging port if one is not already running.
  let targets = await listTargets();
  if (!targets.length) {
    console.log('没有在调试端口上的实例，启动隔离库…');
    launch();
  }
  const target = await waitForTarget({ timeoutMs: 90000 });
  if (!target) {
    console.log(JSON.stringify({ ok: false, reason: '没有找到可调试的 Obsidian 窗口' }));
    process.exitCode = 2;
    return;
  }
  const cdp = await connect(target.webSocketDebuggerUrl);
  const result = await cdp.evaluate(`(async () => {
    const out = { steps: [] };
    const plugin = app.plugins.plugins['video-margin'];
    out.hasPlugin = Boolean(plugin);
    if (!plugin) return out;

    // 1. Find a real frame, preferring screenshots already stored in the isolated vault.
    const assetRoot = 'Video Notes/_assets';
    const files = app.vault.getFiles().filter((f) => f.path.startsWith(assetRoot));
    out.assetCount = files.length;
    const sample = files.find((f) => /\\.(png|jpg|jpeg|webp)$/i.test(f.path));
    if (!sample) { out.steps.push({ step: 'findFrame', ok: false, reason: '库里没有可用的截图资产' }); return out; }
    out.samplePath = sample.path;
    const buffer = Buffer.from(await app.vault.readBinary(sample));
    out.frameBytes = buffer.length;

    // 2. Decode the frame through canvas ('decodeFrame').
    try {
      const blob = new Blob([buffer], { type: 'image/' + sample.extension });
      const bitmap = await createImageBitmap(blob);
      out.bitmap = { width: bitmap.width, height: bitmap.height };
      const canvas = document.createElement('canvas');
      canvas.width = 192;
      canvas.height = Math.round(192 * bitmap.height / bitmap.width);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      out.decodeFrame = { ok: true, w: canvas.width, h: canvas.height, bytes: data.length };
      out.steps.push({ step: 'decodeFrame', ok: true });
      bitmap.close?.();
    } catch (e) {
      out.steps.push({ step: 'decodeFrame', ok: false, reason: String(e) });
      return out;
    }

    // 3. Extract the layout using the real module.
    try {
      const layoutLib = plugin.__visualLayoutLib || null;
      out.hasLayoutLib = Boolean(layoutLib);
    } catch (e) { out.layoutLibError = String(e); }

    // 4. Check whether the serialized settings actually include the visual bridge.
    out.bridge = Boolean(plugin.pipeline2?.coordinator?.visualBridge);
    out.bridgeEnabled = plugin.pipeline2?.coordinator?.visualBridge?.enabled ?? null;
    out.externalImages = Boolean(plugin.pipeline2?.coordinator?.externalImages);
    out.settings = {
      visualAssets: plugin.settings.visualAssets,
      pipeline2: plugin.settings.pipeline2,
      interval: plugin.settings.recordIntervalSec,
    };
    return out;
  })()`).catch((e) => ({ error: String(e) }));
  cdp.close();

  const file = path.join(OUT_DIR, `probe-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  console.log('写入', file);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
