'use strict';

/**
 * Real-device probe 2: run the full visual chain (layout -> planning -> cropping -> persist to disk) in real Obsidian.
 *
 * Division of labour with probe 1: probe 1 only proves the canvas can decode;
 * here the **real modules** (frame-layout / visual-region-planner / frame-cropper) are wired
 * together and run against real screenshot assets from the vault.
 *
 * Read-only: no follow session, no note edits; produced crops go to the diagnostics directory, never into the vault.
 */

const fs = require('node:fs');
const path = require('node:path');
const { waitForTarget, connect, listTargets, ISO_VAULT } = require('./cdp-real-course.cjs');

const OUT_DIR = 'D:\\9_Code_Workspace\\_diag\\visual-probe';

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const targets = await listTargets();
  const target = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    || await waitForTarget({ timeoutMs: 30000 });
  if (!target) {
    console.log(JSON.stringify({ ok: false, reason: '没有可调试实例' }));
    process.exitCode = 2;
    return;
  }
  const cdp = await connect(target.webSocketDebuggerUrl);

  const result = await cdp.evaluate(`(async () => {
    const out = { steps: [], notes: [] };
    const plugin = app.plugins.plugins['video-margin'];
    if (!plugin) return { error: '插件未加载' };

    // Pull the visual bridge from the coordinator the plugin actually holds: proves we are wired to the real object.
    const bridge = plugin.pipeline2?.coordinator?.visualBridge;
    out.bridgeEnabled = bridge?.enabled ?? null;
    out.hasLayoutExtractor = typeof bridge?.layoutExtractor === 'function';

    // Take a real course whiteboard frame: prefer p3 (the electromagnetics course), which is guaranteed to have text.
    const files = app.vault.getFiles().filter((f) => f.path.startsWith('Video Notes/_assets')
      && /\\.(png|jpg|jpeg|webp)$/i.test(f.path));
    out.candidates = files.length;
    const preferred = files.filter((f) => f.path.includes('bilibili_BV1Jc6TYoEzQ_p3'));
    const pool = preferred.length ? preferred : files;
    let chosen = null; let buffer = null;
    for (const f of pool.slice(0, 60)) {
      const b = Buffer.from(await app.vault.readBinary(f));
      if (b.length > 40000) { chosen = f; buffer = b; break; }
    }
    if (!chosen) { out.steps.push({ step: 'pickFrame', ok: false, reason: '没有足够大的真实截图' }); return out; }
    out.samplePath = chosen.path;
    out.frameBytes = buffer.length;

    // ---- 1. Layout extraction (through the extractor the plugin itself injects, including canvas decoding) ----
    let layout = null;
    try {
      const extracted = await bridge.layoutExtractor({ buffer, mime: 'image/' + chosen.extension, evidenceId: 'probe', atMs: 0 });
      out.extract = { ok: extracted?.ok ?? false, code: extracted?.code, reason: extracted?.reason };
      if (extracted?.ok) {
        layout = extracted.layout;
        out.layout = {
          frameWidth: layout.frameWidth,
          frameHeight: layout.frameHeight,
          textBlocks: layout.textBlocks.length,
          figureBlocks: layout.figureBlocks.length,
          exclusions: layout.exclusions.length,
          contentBox: layout.contentBox,
          diagnostic: layout.diagnostic,
        };
        out.steps.push({ step: 'extractLayout', ok: true });
      } else {
        out.steps.push({ step: 'extractLayout', ok: false, reason: extracted?.reason });
      }
    } catch (e) {
      out.steps.push({ step: 'extractLayout', ok: false, reason: String(e) });
    }

    // ---- 2. Planning (the real planner) ----
    let planInfo = null;
    if (layout) {
      try {
        const coord = plugin.pipeline2.coordinator.visualBridge.visualCoordinator;
        planInfo = await coord.plan({}, { frames: [{
          evidenceId: 'probe', atMs: 0, path: chosen.path, sha256: null,
        }] }, { layouts: { probe: layout }, evidence: { probe: {
          frameWidth: layout.frameWidth, frameHeight: layout.frameHeight,
        } } });
        out.plan = {
          frames: planInfo.frames.length,
          skipped: planInfo.skipped.length,
          planned0: planInfo.frames[0] ? {
            candidates: planInfo.frames[0].candidates.length,
            fallback: planInfo.frames[0].fallback,
            topKinds: planInfo.frames[0].candidates.slice(0, 4).map((c) => ({
              kind: c.kind, score: c.score,
            })),
          } : null,
        };
        out.steps.push({ step: 'plan', ok: planInfo.frames.length > 0 });
      } catch (e) {
        out.steps.push({ step: 'plan', ok: false, reason: String(e) });
      }
    }

    // ---- 3. Cropping (the real cropper, including canvas decode/encode) ----
    if (planInfo?.frames?.[0]?.candidates?.length) {
      try {
        const coord = plugin.pipeline2.coordinator.visualBridge.visualCoordinator;
        const cand = planInfo.frames[0].candidates[0];
        const region = cand.region;
        const rect = region ? {
          x: Math.round(region.x * region.frameWidth),
          y: Math.round(region.y * region.frameHeight),
          width: Math.round(region.w * region.frameWidth),
          height: Math.round(region.h * region.frameHeight),
        } : null;
        out.cropRect = rect;
        if (!rect) {
          out.steps.push({ step: 'crop', ok: false, reason: '候选没有 region' });
        } else {
          const real = await coord.cropper.crop({ buffer, rect, mime: 'image/' + chosen.extension });
          out.crop = { ok: true, mime: real.mime, bytes: real.buffer.length, size: real.crop };
          out.cropHeadHex = real.buffer.subarray(0, 8).toString('hex');
          window.__vmProbeCrop = real.buffer.toString('base64');
          out.steps.push({ step: 'crop', ok: true });
        }
      } catch (e) {
        out.steps.push({ step: 'crop', ok: false, reason: String(e) });
      }
    }

    return out;
  })()`).catch((e) => ({ error: String(e) }));

  // pull the cropped PNGs out to disk so a human can check whether the crop is right
  if (result && !result.error) {
    const b64 = await cdp.evaluate('window.__vmProbeCrop || null').catch(() => null);
    if (b64) {
      const file = path.join(OUT_DIR, `crop-${Date.now()}.png`);
      fs.writeFileSync(file, Buffer.from(b64, 'base64'));
      result.cropFile = file;
    }
  }
  cdp.close();

  const file = path.join(OUT_DIR, `chain-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
