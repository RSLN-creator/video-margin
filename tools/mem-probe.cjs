'use strict';

/**
 * Real-device Electron memory baseline (the half of Issue #18 that Node cannot measure).
 *
 * Why this must be separate: 'tools/perf-baseline.cjs' measures only pure logic (queues, scanning, and encoding).
 * It explicitly lists Electron renderer RSS, V8 heap, and ArrayBuffer as 'notMeasured',
 * because Node's 'process.memoryUsage()' does not represent the renderer process. Reporting it as renderer usage would fabricate a measurement.
 *
 * This probe instead uses **metrics reported by the renderer process itself**:
 *   - CDP 'Performance.getMetrics'：JSHeapUsedSize / JSHeapTotalSize /
 *     Nodes, Documents, and other metrics from Chromium's actual heap.
 *   - CDP 'Runtime.getHeapUsage'：usedSize / totalSize / embedderHeapUsedSize；
 *   - Electron's 'process.getProcessMemoryInfo()': private, shared, and resident memory in KB.
 *   - 'process.memoryUsage()': ArrayBuffer and external memory, which are also valid in Electron.
 *
 * Sample deliberately after work has been performed, because the question is how much memory usage grows during actual use:
 *   Baseline → generate review cards → run the visual pipeline → collect both readings → trigger GC and collect readings again.
 *
 * Usage: 'node tools/mem-probe.cjs [--cycles 3]'
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, pickMainTarget, connect, sleep } = require('./cdp-real-course.cjs');

const OUT_DIR = path.join(__dirname, '..', '_diag', 'mem');
const CYCLES = (() => {
  const i = process.argv.indexOf('--cycles');
  const n = i >= 0 ? Number(process.argv[i + 1]) : 3;
  return Number.isFinite(n) && n > 0 ? Math.min(10, Math.trunc(n)) : 3;
})();

const round = (v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v);
const mb = (v) => (typeof v === 'number' ? Math.round(v / 1024 / 1024 * 10) / 10 : null);

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const page = pickMainTarget(await listTargets());
  if (!page) { console.error('没有可连接实例（先启动隔离库）'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  /* Raw metrics from CDP; enable the Performance domain first. */
  await cdp.send('Performance.enable', {}).catch(() => {});

  /** Collect one set of metrics from the actual renderer process. */
  async function sample(label) {
    const perf = await cdp.send('Performance.getMetrics', {}).catch(() => null);
    const heap = await cdp.send('Runtime.getHeapUsage', {}).catch(() => null);
    const js = await cdp.evaluate(`(async () => {
      // Convert bytes to MB and round to one decimal place. The function must be defined **on the side where the expression is evaluated**,
      // not injected from the host into a template string, where it would become '[object Object]'.
      const toMB = (v) => (typeof v === 'number' ? Math.round(v / 1024 / 1024 * 10) / 10 : null);
      const out = {};
      try {
        const m = process.memoryUsage();
        out.rssMB = toMB(m.rss);
        out.heapUsedMB = toMB(m.heapUsed);
        out.heapTotalMB = toMB(m.heapTotal);
        out.externalMB = toMB(m.external);
        out.arrayBuffersMB = m.arrayBuffers !== undefined ? toMB(m.arrayBuffers) : null;
      } catch (e) { out.memErr = String(e); }
      try {
        if (process.getProcessMemoryInfo) {
          const p = await process.getProcessMemoryInfo();
          out.electronPrivateMB = toMB(p.private);
          out.electronSharedMB = toMB(p.shared);
          out.electronResidentMB = toMB(p.resident);
        }
      } catch (e) { out.electronErr = String(e); }
      try {
        const p = app.plugins.plugins['video-margin'];
        out.vaultFiles = app.vault.getFiles().length;
        out.markdownFiles = app.vault.getMarkdownFiles().length;
        out.followers = p?.followers?.size ?? null;
        out.pipelinePending = p?.lastPipelineState?.pipeline?.pending ?? null;
      } catch (e) { out.appErr = String(e); }
      return out;
    })()`);

    const metrics = {};
    for (const m of perf?.metrics || []) {
      if (/JSHeap|Nodes|Documents|Frames|LayoutCount|RecalcStyleCount/.test(m.name)) {
        metrics[m.name] = round(m.value);
      }
    }

    return {
      label,
      at: new Date().toISOString(),
      cdpHeapUsedMB: heap ? mb(heap.usedSize) : null,
      cdpHeapTotalMB: heap ? mb(heap.totalSize) : null,
      cdpEmbedderHeapMB: heap ? mb(heap.embedderHeapUsedSize) : null,
      cdpMetrics: metrics,
      node: js,
    };
  }

  const rows = [];

  /* 1. Baseline (process has started but no substantial work has run) */
  rows.push(await sample('baseline'));

  /* 2. Repeated workload: generate review cards and run visual planning in each cycle */
  const work = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const out = { rounds: [], errors: [] };
    // Find a structured note that can actually produce review cards.
    const note = app.vault.getAbstractFileByPath('课程/__e2e_结构化笔记.md')
      || app.vault.getMarkdownFiles().find((f) => /结构化|P3/.test(f.basename));
    if (!note) { out.errors.push('没有可用于生成卡片的笔记'); return out; }
    out.notePath = note.path;

    const bridge = p.pipeline2?.coordinator?.visualBridge;
    const coord = bridge?.visualCoordinator;
    const assets = app.vault.getFiles().filter((f) => f.path.startsWith('Video Notes/_assets')
      && /\\.(png|jpg|jpeg|webp)$/i.test(f.path)).slice(0, 3);

    for (let i = 0; i < ${CYCLES}; i += 1) {
      const round = { i };
      try {
        await p.makeReviewCards(note);
        round.cards = 'ok';
      } catch (e) { round.cards = String(e && e.message ? e.message : e); }
      try {
        if (bridge?.layoutExtractor && coord?.plan) {
          for (const f of assets) {
            const buffer = Buffer.from(await app.vault.readBinary(f));
            const mime = 'image/' + (f.extension === 'jpg' ? 'jpeg' : f.extension);
            const extracted = await bridge.layoutExtractor({ buffer, mime, evidenceId: f.path });
            const layout = extracted?.layout ?? extracted;
            if (layout) {
              await coord.plan({}, { frames: [{ evidenceId: 'mem', atMs: 0, path: f.path, sha256: null }] },
                { layouts: { mem: layout }, evidence: { mem: { frameWidth: extracted?.width, frameHeight: extracted?.height } } });
            }
          }
          round.visual = 'ok';
        } else { round.visual = 'bridge 未装配'; }
      } catch (e) { round.visual = String(e && e.message ? e.message : e); }
      out.rounds.push(round);
    }
    return out;
  })()`);

  rows.push(await sample(`after-${CYCLES}-rounds`));

  /* 3. Sample again after GC to distinguish reclaimable peaks from real leaks */
  await cdp.send('HeapProfiler.enable', {}).catch(() => {});
  await cdp.send('HeapProfiler.collectGarbage', {}).catch(() => {});
  await sleep(800);
  rows.push(await sample('after-gc'));

  /* 4. Idle briefly and check whether memory continues to increase over time */
  await sleep(3000);
  rows.push(await sample('after-idle-3s'));

  /* Output */
  console.log('=== Electron 真机内存采样 ===');
  console.log(`轮次：${CYCLES}  样本：${rows.length}`);
  if (work?.errors?.length) for (const e of work.errors) console.log('负载错误：' + e);
  if (work?.notePath) console.log('负载笔记：' + work.notePath);
  console.log('');
  console.log('label\t\t\tRSS\theapUsed\texternal\tArrayBuf\tElectronPrivate\tCDPHeap');
  for (const r of rows) {
    const n = r.node || {};
    console.log([
      r.label.padEnd(20),
      `${n.rssMB ?? '-'}MB`,
      `${n.heapUsedMB ?? '-'}MB`,
      `${n.externalMB ?? '-'}MB`,
      `${n.arrayBuffersMB ?? '-'}MB`,
      `${n.electronPrivateMB ?? '-'}MB`,
      `${r.cdpHeapUsedMB ?? '-'}MB`,
    ].join('\t'));
  }

  const base = rows[0]?.node || {};
  const last = rows[rows.length - 1]?.node || {};
  const delta = (k) => (typeof base[k] === 'number' && typeof last[k] === 'number'
    ? round(last[k] - base[k]) : null);
  console.log('');
  console.log('=== 基线 → 最终 的增量 ===');
  for (const k of ['rssMB', 'heapUsedMB', 'externalMB', 'arrayBuffersMB', 'electronPrivateMB']) {
    const d = delta(k);
    if (d !== null) console.log(`  ${k}: ${d > 0 ? '+' : ''}${d} MB`);
  }
  const gcRow = rows.find((r) => r.label === 'after-gc')?.node || {};
  if (typeof last.heapUsedMB === 'number' && typeof gcRow.heapUsedMB === 'number') {
    const retained = round(last.heapUsedMB - gcRow.heapUsedMB);
    console.log(`  GC 后仍增长: ${retained > 0 ? '+' : ''}${retained} MB`
      + (retained > 5 ? '  ⚠ 可能是滞留而非峰值' : '  （在噪声范围内）'));
  }

  const outPath = path.join(OUT_DIR, `mem-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({ cycles: CYCLES, work, rows }, null, 2));
  console.log('');
  console.log(`明细：${outPath}`);
  console.log('');
  console.log('说明：这些是**渲染进程**的真实指标（CDP Performance + Electron process 信息）。');
  console.log('      单次运行不能当 P95；要看趋势需在真实长课（30 分钟）下重复。');

  cdp.close();
})().catch((e) => { console.error(String(e && e.stack ? e.stack : e)); process.exitCode = 1; });
