'use strict';

/**
 * Real-device probe 3: run layout extraction on the same real frame with two downsampling methods and locate any differences.
 *
 * Why compare them: offline nearest-neighbor downsampling can detect text blocks, while the Electron canvas uses
 * higher-quality bilinear/bicubic interpolation, which produces a different edge-strength distribution.
 * If the result depends on the interpolation method, the criteria are not robust enough. This must be investigated,
 * not dismissed by switching to another sample.
 */

const fs = require('node:fs');
const path = require('node:path');
const { waitForTarget, connect, listTargets } = require('./cdp-real-course.cjs');

const OUT_DIR = 'D:\\9_Code_Workspace\\_diag\\visual-probe';

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const targets = await listTargets();
  const target = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    || await waitForTarget({ timeoutMs: 30000 });
  if (!target) { console.log('无实例'); process.exitCode = 2; return; }
  const cdp = await connect(target.webSocketDebuggerUrl);

  const result = await cdp.evaluate(`(async () => {
    const plugin = app.plugins.plugins['video-margin'];
    const bridge = plugin.pipeline2?.coordinator?.visualBridge;
    const files = app.vault.getFiles().filter((f) => f.path.startsWith('Video Notes/_assets')
      && f.path.includes('bilibili_BV1Jc6TYoEzQ_p3') && /\\.(png|jpg|jpeg)$/i.test(f.path));
    let chosen = null, buffer = null;
    for (const f of files.slice(0, 60)) {
      const b = Buffer.from(await app.vault.readBinary(f));
      if (b.length > 40000) { chosen = f; buffer = b; break; }
    }
    if (!chosen) return { error: '没有找到样本' };

    const out = { sample: chosen.path, bytes: buffer.length, runs: [] };

    // Run each of the three downsampling methods and check whether the layout result remains stable.
    const modes = ['low', 'medium', 'high'];
    for (const mode of modes) {
      const blob = new Blob([buffer], { type: 'image/' + chosen.extension });
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = 192;
      canvas.height = Math.round(192 * bitmap.height / bitmap.width);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = mode !== 'low';
      ctx.imageSmoothingQuality = mode;
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const data = new Uint8ClampedArray(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
      bitmap.close?.();

      // Run the real extractor in the page by passing the pixel data back to it.
      const res = await bridge.layoutExtractor({
        buffer: Buffer.from(new Uint8Array(canvas.toDataURL('image/png').split(',')[1], 'base64')),
        mime: 'image/png',
        evidenceId: 'probe-' + mode,
        atMs: 0,
      }).catch((e) => ({ ok: false, reason: String(e) }));
      out.runs.push({
        mode,
        ok: res?.ok ?? false,
        code: res?.code,
        reason: res?.reason,
        textBlocks: res?.layout?.textBlocks?.length ?? null,
        figureBlocks: res?.layout?.figureBlocks?.length ?? null,
        exclusions: res?.layout?.exclusions?.length ?? null,
        contentBox: res?.layout?.contentBox ?? null,
        grid: res?.layout?.diagnostic ? [res.layout.diagnostic.gridWidth, res.layout.diagnostic.gridHeight] : null,
      });
    }

    // Measure row-fill ratios on a 192-pixel-wide grid to assess whether the thresholds are appropriate.
    const blob = new Blob([buffer], { type: 'image/' + chosen.extension });
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = 192;
    canvas.height = Math.round(192 * bitmap.height / bitmap.width);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const W = canvas.width, H = canvas.height;
    const luma = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) luma[i] = (px[i*4]*77 + px[i*4+1]*150 + px[i*4+2]*29) >> 8;
    const edge = new Float32Array(W * H);
    for (let y = 1; y < H-1; y++) for (let x = 1; x < W-1; x++) {
      const i = y*W+x;
      edge[i] = Math.min(1, Math.abs(4*luma[i]-luma[i-1]-luma[i+1]-luma[i-W]-luma[i+W])/255);
    }
    const rowFill = [];
    for (let y = 0; y < H; y++) {
      let hits = 0;
      for (let x = 0; x < W; x++) if (edge[y*W+x] > 0.16) hits++;
      rowFill.push(hits / W);
    }
    out.rowFillMax = Math.max(...rowFill);
    out.rowFillAboveThreshold = rowFill.filter((v) => v >= 0.06).length;
    out.rowFillTop = rowFill.map((v, y) => ({ y, v })).sort((a,b)=>b.v-a.v).slice(0, 10);
    bitmap.close?.();
    return out;
  })()`).catch((e) => ({ error: String(e) }));
  cdp.close();

  const file = path.join(OUT_DIR, `smoothing-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2).slice(0, 4000));
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
