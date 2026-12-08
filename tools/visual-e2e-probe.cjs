'use strict';

/**
 * 链路级端到端验证：真实视觉桥 → 真实帧 → 真实裁剪 → 真实落盘 → 真实正文。
 *
 * 与 visual-chain-probe 的区别：
 *   probe 手动调用 layoutExtractor / plan / cropper，逐段验证；
 *   本脚本调用 **coordinator.commitDraft**，走完整的 enrichVisuals 路径，
 *   最后检查目标笔记的 Markdown 里是否真的出现了图片引用。
 *
 * 为什么这是必要的证据：逐段能跑不代表接起来能跑。
 * 上一版就是"每段都正常，但 layouts 从来没传进 plan，于是永远整帧回退"。
 *
 * 安全边界：只在隔离库操作，写进专门的验证笔记；不碰正式库。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { listTargets, connect, ISO_VAULT } = require('./cdp-real-course.cjs');

const NOTE_PATH = '课程/视觉链路验证.md';
const OUT_DIR = 'D:\\9_Code_Workspace\\_diag\\visual-probe';

const INITIAL = [
  '---',
  'video: "probe"',
  '---',
  '',
  '## 随堂笔记',
  '',
  '  （手写基线：这是用户自己写的内容，AI 不得改动。）',
  '',
].join('\n');

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.log('无实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  // 只允许隔离库：这一步是硬边界，不靠调用方记得
  const vaultName = await cdp.evaluate('app.vault.getName()');
  if (vaultName !== 'vm-isolated-vault') {
    console.log(JSON.stringify({ ok: false, reason: `当前库是 ${vaultName}，拒绝操作` }));
    process.exitCode = 1;
    cdp.close();
    return;
  }

  const script = `(async () => {
    const OUT = { steps: [] };
    const plugin = app.plugins.plugins['video-margin'];
    if (!plugin) return { error: '插件未加载' };

    // 1. 准备一篇干净的验证笔记
    const notePath = ${JSON.stringify(NOTE_PATH)};
    const initial = ${JSON.stringify(INITIAL)};
    let file = app.vault.getAbstractFileByPath(notePath);
    if (file) await app.vault.modify(file, initial);
    else file = await app.vault.create(notePath, initial);
    OUT.noteBefore = { bytes: (await app.vault.read(file)).length };
    OUT.steps.push({ step: 'prepareNote', ok: true, path: notePath });

    // 2. 挑一张真实课程帧，登记进 assetStore 的可见范围
    const files = app.vault.getFiles().filter((f) => f.path.startsWith('Video Notes/_assets')
      && f.path.includes('bilibili_BV1Jc6TYoEzQ_p3') && /\\.(png|jpg|jpeg)$/i.test(f.path));
    let frameFile = null, frameBytes = null;
    for (const f of files.slice(0, 60)) {
      const b = Buffer.from(await app.vault.readBinary(f));
      if (b.length > 40000) { frameFile = f; frameBytes = b; break; }
    }
    if (!frameFile) return { error: '没有可用的真实课程帧' };
    OUT.frame = { path: frameFile.path, bytes: frameBytes.length };
    OUT.steps.push({ step: 'pickFrame', ok: true });

    const coordinator = plugin.pipeline2.coordinator;
    const bridge = coordinator.visualBridge;
    OUT.bridgeEnabled = bridge?.enabled ?? null;
    OUT.steps.push({ step: 'bridgeReady', ok: OUT.bridgeEnabled === true });

    // 3. 构造 job：courseAssetKey 用新推导出的身份，targetPath 指向验证笔记
    const atMs = 120000;
    const evidenceId = 'evidence-frame-' + atMs;
    const sha = require('node:crypto').createHash('sha256').update(frameBytes).digest('hex');
    // 每次探针用新的 jobId：committed 是终态（JOB_TRANSITIONS.committed = []），
    // 复用同一个 id 会让第二次跑直接卡在"无法推进到 generated"。
    // 这不是绕过状态机，而是每轮探针本来就是一段新的任务。
    const probeId = String(Date.now());
    const job = {
      schemaVersion: 2,
      jobId: 'job:probe:' + probeId,
      courseId: 'bilibili:BV1Jc6TYoEzQ#p3',
      courseAssetKey: 'bilibili_BV1Jc6TYoEzQ_p3',
      sessionId: 'sess:probe:' + probeId,
      segmentId: 'seg:probe:' + probeId,
      media: { provider: 'bilibili', sourceKey: 'bilibili:BV1Jc6TYoEzQ#p3', videoId: 'BV1Jc6TYoEzQ', pageId: 'p3', durationMs: 1143000 },
      range: { startMs: atMs - 30000, endMs: atMs },
      targetPath: notePath,
      evidence: { bundle: {
        segmentId: 'seg:probe:' + probeId,
        range: { startMs: atMs - 30000, endMs: atMs },
        subtitles: [],
        frames: [{ evidenceId, assetId: 'sha256-' + sha.slice(0,16), atMs, path: frameFile.path, sha256: sha }],
        transcripts: [],
        sourceFingerprint: 'bilibili:BV1Jc6TYoEzQ#p3',
      } },
      status: 'generating',
      attempts: 1,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      lastError: null,
      promptVersion: null,
      model: null,
      noteBaseDigest: null,
    };

    // 4. 构造草稿：模型"提出视觉需求"，靠 evidenceId 命中真实帧
    const raw = await app.vault.read(file);
    const draft = {
      section: { action: 'continue', sectionId: 'sec-1' },
      markdown: '高斯定律的积分形式把封闭面上的通量与包围的总电荷联系起来：'
        + '$\\\\oint_S \\\\vec{E}\\\\cdot d\\\\vec{S} = q/\\\\varepsilon_0$。',
      evidenceRefs: [evidenceId],
      visualRequests: [{
        sourceEvidenceRefs: [evidenceId],
        // 主题键决定配图配额。探针要能重复跑，所以带上时间戳：
        // 配额按知识点跨片段共享是产品要求（防止换段就重置上限），
        // 但探针重复用同一个主题会把额度用光，看起来像"视觉不工作"。
        relatedTopic: '高斯定律板书 ' + Date.now(),
        alt: '高斯定律板书',
        kind: 'equation',
      }],
    };

    // 5. 真跑 enrichVisuals（这是提交路径上的那一步）
    const enriched = await coordinator.enrichVisuals(job, draft, { bundle: job.evidence.bundle, signal: null });
    OUT.visual = coordinator.visualBridge.last ? JSON.parse(JSON.stringify(coordinator.visualBridge.last)) : null;
    OUT.enrichedChanged = enriched.markdown !== draft.markdown;
    OUT.enrichedTail = enriched.markdown.slice(-420);
    OUT.steps.push({ step: 'enrichVisuals', ok: OUT.enrichedChanged });

    // 6. 把增强后的正文按真实提交路径写进笔记。
    //    必须先让任务真实存在于账本里：commitDraft 会对状态做迁移，
    //    凭空造一个 jobId 会被账本拒绝（这是账本的职责，不是缺陷）。
    //    状态推进严格按 JOB_TRANSITIONS：captured → persisted → queued
    //    → generating → generated，否则 committing 会被拒绝。
    const existing = await coordinator.jobStore.get(job.jobId);
    const target = 'generated';
    // 台账里可能已有上一轮留下的任务（状态停在 generating）。
    // 按 JOB_TRANSITIONS 能一步走到的就一步；走不到就先把账本清掉重建，
    // 而不是硬改状态——绕过状态机等于绕过了它守的那些不变量。
    let ready = existing?.status === target;
    if (!ready) {
      if (existing) {
        const { canTransition } = require('./contracts');
        const path = [];
        let cursor = existing.status;
        // 简单 BFS：寻找一条到 generated 的合法路径（非常短，深度 4 足够）
        const queue = [[cursor]];
        const seen = new Set([cursor]);
        let found = null;
        while (queue.length && !found) {
          const chain = queue.shift();
          if (chain.length > 4) continue;
          const last = chain[chain.length - 1];
          for (const next of ['persisted', 'queued', 'generating', 'generated', 'failed', 'blocked']) {
            if (!canTransition(last, next).ok) continue;
            if (next === target) { found = [...chain, next]; break; }
            if (seen.has(next)) continue;
            seen.add(next);
            queue.push([...chain, next]);
          }
        }
        if (found) {
          for (const step of found.slice(1)) {
            await coordinator.jobStore.transition(job.jobId, step, { updatedAtMs: Date.now() });
          }
          ready = true;
          OUT.jobPath = found.join(' → ');
        }
      } else {
        await coordinator.jobStore.enqueue({ ...job, status: 'captured' });
        for (const next of ['persisted', 'queued', 'generating', 'generated']) {
          await coordinator.jobStore.transition(job.jobId, next, { updatedAtMs: Date.now() });
        }
        ready = true;
        OUT.jobPath = 'captured → persisted → queued → generating → generated';
      }
    }
    OUT.jobReady = ready;
    if (!ready) return { error: '无法把探针任务推进到 generated', existingStatus: existing?.status ?? null };
    const result = await coordinator.commitDraft(
      { ...job, status: 'generated', targetPath: notePath },
      enriched,
      { rawSnapshot: raw },
    );
    OUT.commit = { ok: result?.ok ?? false, status: result?.status ?? null };
    OUT.steps.push({ step: 'commitDraft', ok: OUT.commit.ok });

    const after = await app.vault.read(file);
    OUT.noteAfter = { bytes: after.length, hasEmbed: /!\\[\\[/.test(after) };
    OUT.noteTail = after.slice(-600);

    // 7. 嵌入的图片是否真的在磁盘上
    const embedMatch = /!\\[\\[([^\\]]+)\\]\\]/.exec(after);
    OUT.embedPath = embedMatch ? embedMatch[1] : null;
    if (OUT.embedPath) {
      OUT.embedExists = await app.vault.adapter.exists(OUT.embedPath);
      OUT.steps.push({ step: 'embedFileExists', ok: OUT.embedExists });
    }
    return OUT;
  })()`;

  const result = await cdp.evaluate(script).catch((e) => ({ error: String(e) }));
  cdp.close();

  const file = path.join(OUT_DIR, `e2e-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  console.log('\n结果文件：', file);
  console.log('笔记路径：', path.join(ISO_VAULT, NOTE_PATH));
  void crypto;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
