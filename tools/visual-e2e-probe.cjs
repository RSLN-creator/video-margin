'use strict';

/**
 * End-to-end pipeline verification: real visual bridge → real frame → real crop → real persistence → real note body.
 *
 * Difference from 'visual-chain-probe':
 *   The probe calls 'layoutExtractor', 'plan', and 'cropper' manually and verifies each stage separately.
 *   This script calls **'coordinator.commitDraft'** and exercises the complete 'enrichVisuals' path,
 *   then checks whether the target note's Markdown actually contains an image reference.
 *
 * Why this evidence is necessary: individual stages working does not prove that the integrated pipeline works.
 * The previous version had exactly this defect: each stage worked independently, but 'layouts' never reached 'plan', so the pipeline always fell back to the full frame.
 *
 * Safety boundary: operate only in the isolated vault and write to a dedicated verification note; never touch the production vault.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { listTargets, pickMainTarget, connect, ISO_VAULT } = require('./cdp-real-course.cjs');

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
  const page = pickMainTarget(await listTargets());
  if (!page) { console.log('无实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  // Allow only the isolated vault; this is a hard guardrail, not a reminder for the caller.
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

    // 1. Prepare a clean verification note.
    const notePath = ${JSON.stringify(NOTE_PATH)};
    const initial = ${JSON.stringify(INITIAL)};
    let file = app.vault.getAbstractFileByPath(notePath);
    if (file) await app.vault.modify(file, initial);
    else file = await app.vault.create(notePath, initial);
    OUT.noteBefore = { bytes: (await app.vault.read(file)).length };
    OUT.steps.push({ step: 'prepareNote', ok: true, path: notePath });

    // 2. Select a real course frame and register it in the visible scope of 'assetStore'.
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

    // 3. Construct a job using the newly derived identity for 'courseAssetKey' and the verification note for 'targetPath'.
    const atMs = 120000;
    const evidenceId = 'evidence-frame-' + atMs;
    const sha = require('node:crypto').createHash('sha256').update(frameBytes).digest('hex');
    // Use a new 'jobId' for each probe because 'committed' is terminal ('JOB_TRANSITIONS.committed = []').
    // Reusing an ID would make the second run stop at "cannot transition to generated".
    // This does not bypass the state machine; each probe run represents a new task.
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

    // 4. Construct a draft in which the model requests visual evidence; match the real frame by 'evidenceId'.
    const raw = await app.vault.read(file);
    const draft = {
      section: { action: 'continue', sectionId: 'sec-1' },
      markdown: '高斯定律的积分形式把封闭面上的通量与包围的总电荷联系起来：'
        + '$\\\\oint_S \\\\vec{E}\\\\cdot d\\\\vec{S} = q/\\\\varepsilon_0$。',
      evidenceRefs: [evidenceId],
      visualRequests: [{
        sourceEvidenceRefs: [evidenceId],
        // The topic key determines the image-attempt quota. Include a timestamp so the probe can be rerun.
        // Sharing the quota for a knowledge point across segments is a product requirement; switching segments must not reset the limit.
        // However, reusing the same topic across probe runs would exhaust the quota and make the visual feature appear broken.
        relatedTopic: '高斯定律板书 ' + Date.now(),
        alt: '高斯定律板书',
        kind: 'equation',
      }],
    };

    // 5. Run 'enrichVisuals' for real; this is the step used by the commit path.
    const enriched = await coordinator.enrichVisuals(job, draft, { bundle: job.evidence.bundle, signal: null });
    OUT.visual = coordinator.visualBridge.last ? JSON.parse(JSON.stringify(coordinator.visualBridge.last)) : null;
    OUT.enrichedChanged = enriched.markdown !== draft.markdown;
    OUT.enrichedTail = enriched.markdown.slice(-420);
    OUT.steps.push({ step: 'enrichVisuals', ok: OUT.enrichedChanged });

    // 6. Write the enhanced body into the note through the actual commit path.
    //    The task must first exist in the ledger: 'commitDraft' performs state transitions,
    //    and the ledger rejects an invented 'jobId'; that is its responsibility, not a defect.
    //    Advance states strictly according to 'JOB_TRANSITIONS': 'captured' → 'persisted' → 'queued'
    //    → 'generating' → 'generated'; otherwise the transition to 'committing' is rejected.
    const existing = await coordinator.jobStore.get(job.jobId);
    const target = 'generated';
    // The ledger may contain a task left by a previous run (still in 'generating').
    // Follow 'JOB_TRANSITIONS' one valid step at a time. If no valid path exists, clear and rebuild the ledger first,
    // rather than forcing a state change; bypassing the state machine also bypasses the invariants it protects.
    let ready = existing?.status === target;
    if (!ready) {
      if (existing) {
        const { canTransition } = require('./contracts');
        const path = [];
        let cursor = existing.status;
        // Use a simple BFS to find a valid path to 'generated'; the graph is small enough that depth four is sufficient.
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

    // 7. Verify that the embedded image actually exists on disk.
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
