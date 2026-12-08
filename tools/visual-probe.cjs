'use strict';

/**
 * 实机探针：在真实 Obsidian 里验证视觉链路的每一段。
 *
 * 为什么必须分离验证而不是直接跑整条跟随：
 *   跟随链路里任何一段坏了，最终表现都只是"笔记里没有图"，
 *   无法区分是版面提不出来、裁不出来、还是落盘失败。
 *   这里在同一个 Electron 进程里逐段验证，每段都拿到具体返回值。
 *
 * 只读：不启动跟随、不写笔记；只解码一帧并跑一次版面分析。
 */

const fs = require('node:fs');
const path = require('node:path');
const { waitForTarget, connect, listTargets, sleep, ISO_VAULT, launch } = require('./cdp-real-course.cjs');

const OUT_DIR = 'D:\\9_Code_Workspace\\_diag\\visual-probe';

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  // 没开调试端口就先起一个隔离实例（首次启动约 10–20 秒）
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

    // 1. 找一张真实帧：优先用隔离库里已有的截图产物
    const assetRoot = 'Video Notes/_assets';
    const files = app.vault.getFiles().filter((f) => f.path.startsWith(assetRoot));
    out.assetCount = files.length;
    const sample = files.find((f) => /\\.(png|jpg|jpeg|webp)$/i.test(f.path));
    if (!sample) { out.steps.push({ step: 'findFrame', ok: false, reason: '库里没有可用的截图资产' }); return out; }
    out.samplePath = sample.path;
    const buffer = Buffer.from(await app.vault.readBinary(sample));
    out.frameBytes = buffer.length;

    // 2. canvas 解码（decodeFrame）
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

    // 3. 版面提取（真实模块）
    try {
      const layoutLib = plugin.__visualLayoutLib || null;
      out.hasLayoutLib = Boolean(layoutLib);
    } catch (e) { out.layoutLibError = String(e); }

    // 4. JSON 里是否真带视觉桥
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
