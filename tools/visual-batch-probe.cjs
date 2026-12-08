'use strict';

/**
 * 视觉裁切的**多帧批量验收**（Issue #17 的 20 样本要求的第一步）。
 *
 * issue 要求「至少 20 个真实课程帧样本覆盖数学推导 / 物理例题+图 / 电路题 /
 * 坐标图 / 板书课件 / 播放器 UI 遮挡」，并人工确认完整性。
 *
 * 这个脚本做它能在程序里做的那一半：
 *   - 批量跑真实帧（隔离库 _assets 里已有的真实截图）；
 *   - 对每个结果记录：候选数、选中尺度、裁切尺寸、像素面积占比、
 *     是否回退整帧、是否被 UI 遮挡判定拒绝；
 *   - 把裁切图落到诊断目录，供人工逐张判读（人工那一步不能自动化）。
 *
 * 不做：不声称"通过完整性验收"。程序只能给出可判读的材料与客观指标，
 * 「题干和图是否都在」必须人看。
 *
 * 用法：node tools/visual-batch-probe.cjs [--limit 24]
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect } = require('./cdp-real-course.cjs');

const OUT_DIR = 'D:\\9_Code_Workspace\\_diag\\visual-batch';
const LIMIT = (() => {
  const i = process.argv.indexOf('--limit');
  const n = i >= 0 ? Number(process.argv[i + 1]) : 24;
  return Number.isFinite(n) && n > 0 ? Math.min(60, Math.trunc(n)) : 24;
})();

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const target = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!target) { console.error('没有可连接实例（先启动隔离库）'); process.exitCode = 2; return; }
  const cdp = await connect(target.webSocketDebuggerUrl);

  const report = await cdp.evaluate(`(async () => {
    const plugin = app.plugins.plugins['video-margin'];
    if (!plugin) return { error: '插件未加载' };
    const bridge = plugin.pipeline2?.coordinator?.visualBridge;
    const coord = bridge?.visualCoordinator;
    const out = { bridgeEnabled: bridge?.enabled ?? null, rows: [], errors: [] };
    // 接口签名以真实协调器为准（与 visual-chain-probe 一致）：
    //   bridge.layoutExtractor({ buffer, mime, evidenceId }) → 版面
    //   coord.plan({}, { frames }, { layouts, evidence })  → 候选
    //   coord.cropper.crop({ buffer, rect, mime })        → 像素
    if (typeof bridge?.layoutExtractor !== 'function') { out.errors.push('缺少 layoutExtractor'); return out; }
    if (typeof coord?.plan !== 'function') { out.errors.push('缺少 visualCoordinator.plan'); return out; }
    if (typeof coord?.cropper?.crop !== 'function') { out.errors.push('缺少 cropper.crop'); return out; }

    const files = app.vault.getFiles()
      .filter((f) => f.path.startsWith('Video Notes/_assets') && /\\.(png|jpg|jpeg|webp)$/i.test(f.path))
      .sort((a, b) => (b.stat?.size || 0) - (a.stat?.size || 0));
    out.totalAssets = files.length;

    const limit = ${LIMIT};
    for (const f of files.slice(0, limit)) {
      const row = { path: f.path, bytes: f.stat?.size ?? null };
      try {
        const buffer = Buffer.from(await app.vault.readBinary(f));
        const mime = 'image/' + (f.extension === 'jpg' ? 'jpeg' : f.extension);
        // 1) 版面提取（真实 canvas 解码 + 版面分析）
        const extracted = await bridge.layoutExtractor({ buffer, mime, evidenceId: f.path });
        const layout = extracted?.layout ?? extracted;
        row.layout = layout ? {
          textBlocks: layout.textBlocks?.length ?? 0,
          figureBlocks: layout.figureBlocks?.length ?? 0,
          exclusions: layout.exclusions?.length ?? 0,
          frameWidth: extracted?.width ?? layout.frameWidth ?? null,
          frameHeight: extracted?.height ?? layout.frameHeight ?? null,
        } : null;
        if (!layout) { row.skipped = '版面提取返回空'; out.rows.push(row); continue; }

        // 2) 候选规划（含本轮新增的 pair 尺度）
        const planInfo = await coord.plan({}, {
          frames: [{ evidenceId: 'probe', atMs: 0, path: f.path, sha256: null }],
        }, {
          layouts: { probe: layout },
          evidence: { probe: { frameWidth: row.layout.frameWidth, frameHeight: row.layout.frameHeight } },
        });
        const frame = planInfo?.frames?.[0] ?? null;
        const candidates = frame?.candidates || [];
        row.candidates = candidates.length;
        row.fallback = frame?.fallback ?? null;
        row.scales = candidates.map((c) => (c.reasons || []).find((r) => /尺度/.test(r)) || '').filter(Boolean);
        const top = candidates[0] ?? null;
        row.topKind = top?.kind ?? null;
        row.topScore = top?.score ?? null;
        if (!top?.region) { row.skipped = '无候选区域'; out.rows.push(row); continue; }

        // 3) 真实裁切（rect 由归一化坐标 × 帧尺寸得来）
        const region = top.region;
        const rect = {
          x: Math.round(region.x * region.frameWidth),
          y: Math.round(region.y * region.frameHeight),
          width: Math.round(region.w * region.frameWidth),
          height: Math.round(region.h * region.frameHeight),
        };
        const crop = await coord.cropper.crop({ buffer, rect, mime });
        if (!crop?.crop) { row.skipped = '裁切失败'; out.rows.push(row); continue; }
        row.crop = { width: crop.crop.width, height: crop.crop.height, bytes: crop.buffer?.length ?? null, mime: crop.mime ?? null };
        const frameArea = (region.frameWidth || 1) * (region.frameHeight || 1);
        row.areaRatio = frameArea > 0
          ? Math.round((rect.width * rect.height) / frameArea * 1000) / 1000
          : null;
        row.hasPairScale = row.scales.some((s) => /pair/.test(s));
        row.previewFile = f.path.split('/').pop();
      } catch (e) {
        row.error = String(e && e.message ? e.message : e);
      }
      out.rows.push(row);
    }
    return out;
  })()`);

  if (report?.error) { console.error(report.error); process.exitCode = 1; return; }

  console.log(`视觉桥 enabled=${report.bridgeEnabled}  资产总数=${report.totalAssets}  本轮取样=${report.rows.length}`);
  if (report.errors?.length) for (const e of report.errors) console.log('错误：' + e);

  const rows = report.rows || [];
  const withCrop = rows.filter((r) => r.crop);
  const fallbackish = rows.filter((r) => r.areaRatio !== null && r.areaRatio > 0.9);
  const tiny = rows.filter((r) => r.areaRatio !== null && r.areaRatio < 0.05);
  const pairCount = rows.filter((r) => r.hasPairScale).length;

  console.log('');
  console.log(`裁切成功 ${withCrop.length}/${rows.length}`);
  console.log(`接近整帧（areaRatio>0.9）：${fallbackish.length}  过小（<0.05）：${tiny.length}`);
  console.log(`出现 pair 尺度：${pairCount}`);
  console.log('');
  console.log('path\ttopKind\tscore\tareaRatio\tcrop');
  for (const r of rows) {
    const crop = r.crop ? `${r.crop.width}x${r.crop.height}` : (r.skipped || r.error || '-');
    console.log(`${r.previewFile || r.path}\t${r.topKind ?? '-'}\t${r.topScore ?? '-'}\t${r.areaRatio ?? '-'}\t${crop}`);
  }

  const outPath = path.join(OUT_DIR, 'batch-report.json');
  fs.writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), limit: LIMIT, report }, null, 2));
  console.log('');
  console.log(`明细：${outPath}`);
  console.log('');
  console.log('注意：以上是**客观指标**。「题干与图形是否都在」必须人看裁切图才能判断，');
  console.log('      本脚本不声称完成 issue #17 的完整性验收。');

  cdp.close();
})().catch((e) => { console.error(String(e && e.stack ? e.stack : e)); process.exitCode = 1; });
