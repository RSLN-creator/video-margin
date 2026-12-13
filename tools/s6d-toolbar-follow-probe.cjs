'use strict';

/**
 * S6-D: end-to-end follow-mode acceptance through the real toolbar.
 *
 * Key distinction from visual-e2e-probe:
 * visual-e2e-probe calls coordinator.enrichVisuals directly and verifies only that the visual-enrichment step in the commit path works.
 * This script clicks the actual toolbar control (.vm-rec switch) and then observes the workflow,
 * while capture -> enqueue -> model generation -> visual enhancement -> asset persistence -> commitDraft
 * -> Markdown embedding are all performed by the plugin itself.
 *
 * Why this matters: the previous two rounds failed because the modules were correct but the wiring was broken,
 * including planned/frames field names and externalImages injection. Calling internal functions directly
 * would bypass exactly those integration seams.
 *
 * Safety boundary: connect only to the isolated vault vm-isolated-vault; exit if the vault name does not match.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, pickMainTarget, connect, launch, waitForTarget, sleep, ISO_VAULT } = require('./cdp-real-course.cjs');

const OUT_DIR = 'D:\\9_Code_Workspace\\_diag\\s6d-follow';
const NOTE_PATH = '课程/工具栏跟随验收.md';

const INITIAL = [
  '---',
  'video: "s6d-follow"',
  '---',
  '',
  '## 随堂笔记',
  '',
  '  （手写基线：用户自己写的，AI 不得改动。）',
  '',
].join('\n');

/** Wait until a condition is met and return the latest observed value. */
async function waitUntil(cdp, expression, { timeoutMs = 120000, intervalMs = 1500, label = '' } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await cdp.evaluate(expression);
    } catch (error) {
      last = { error: String(error?.message || error) };
    }
    if (last && last.done) return { ok: true, elapsedMs: Date.now() - started, last };
    await sleep(intervalMs);
  }
  return { ok: false, elapsedMs: Date.now() - started, last, label };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const out = { startedAt: new Date().toISOString(), steps: [] };
  const step = (name, data) => {
    out.steps.push({ step: name, at: new Date().toISOString(), ...data });
    console.log(`[${name}]`, JSON.stringify(data));
  };

  // 1. Connect to or start the isolated vault instance.
  let page = pickMainTarget(await listTargets());
  if (!page) {
    console.log('没有实例，启动隔离库…');
    launch();
    page = await waitForTarget();
    if (!page) { console.error('连接超时'); process.exitCode = 1; return; }
  }
  const cdp = await connect(page.webSocketDebuggerUrl);

  // 2. Hard safety gate: require the isolated vault.
  const vaultName = await cdp.evaluate('app.vault.getName()');
  if (vaultName !== 'vm-isolated-vault') {
    console.error(`当前库 ${vaultName}，拒绝操作`);
    cdp.close();
    process.exitCode = 1;
    return;
  }
  step('vaultCheck', { vault: vaultName, ok: true });

  // 3. Preflight checks: plugin, pipeline2, visual bridge, and external-image provider.
  const pre = await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    if (!p) return { error: '插件未加载' };
    const c = p.pipeline2?.coordinator;
    return {
      pluginVersion: p.manifest?.version ?? null,
      pipeline2: p.settings?.pipeline2 === true,
      visualAssets: p.settings?.visualAssets === true,
      imageSearchText: p.settings?.imageSearchText === true,
      bridgePresent: Boolean(c?.visualBridge),
      bridgeEnabled: c?.visualBridge?.enabled ?? null,
      bridgeHasExternal: Boolean(c?.visualBridge?.externalImages),
      bridgeHasVideo: Boolean(c?.visualBridge?.visualCoordinator),
      sanitizerPresent: typeof c?.embedSanitizer?.sanitizeEmbeds === 'function',
      stripPresent: typeof c?.embedSanitizer?.stripEmbeds === 'function',
    };
  })()`);
  step('preflight', pre);
  if (pre.error) { cdp.close(); process.exitCode = 1; return; }

  // 4. Create a clean verification note and bind it as the target.
  await cdp.evaluate(`(async () => {
    const notePath = ${JSON.stringify(NOTE_PATH)};
    const initial = ${JSON.stringify(INITIAL)};
    let f = app.vault.getAbstractFileByPath(notePath);
    if (f) await app.vault.modify(f, initial);
    else await app.vault.create(notePath, initial);
    return true;
  })()`);
  step('prepareNote', { path: NOTE_PATH });

  // 5. Open the player view using a real ItemView rather than an injected fake view.
  //
  // Validate two media sources separately:
  // - Local video (default): no network dependency; verifies the core follow-and-commit path.
  // - Bilibili board-work lesson (S6D_BILI=1): contains substantial board content and verifies
  //   the visual path in which the model requests an image, the plugin crops and persists it, and the note embeds it.
  // The distinction matters: the local sample is a speech-only lesson with no subtitles, and under the updated prompt the model
  // determines that text is sufficient to reconstruct the information, so it should not request an image.
  const useBili = process.env.S6D_BILI === '1';
  const VIDEO_PATH = process.env.S6D_VIDEO || '课程/无字幕语音课.mp4';
  const BILI_URL = process.env.S6D_BILI_URL || 'https://www.bilibili.com/video/BV1Jc6TYoEzQ?p=7';
  const opened = await cdp.evaluate(useBili
    ? `(async () => {
        const leaf = app.workspace.getLeaf('tab');
        await leaf.setViewState({
          type: 'webviewer', active: true,
          state: { url: ${JSON.stringify(BILI_URL)}, title: 'p7', navigate: true },
        });
        await app.workspace.revealLeaf(leaf);
        return { opened: true, source: 'bilibili', url: ${JSON.stringify(BILI_URL)} };
      })()`
    : `(async () => {
        const leaf = app.workspace.getLeaf('tab');
        await leaf.setViewState({
          type: 'video-margin-player',
          active: true,
          state: { source: { kind: 'file', path: ${JSON.stringify(VIDEO_PATH)} } },
        });
        await app.workspace.revealLeaf(leaf);
        return { opened: true, source: 'vault', path: ${JSON.stringify(VIDEO_PATH)} };
      })()`).catch((e) => ({ error: String(e?.message || e) }));
  step('openPlayer', opened);
  // Wait for the Bilibili webview to load the video; local files become ready within seconds.
  await sleep(useBili ? 18000 : 5000);

  // 6. Ensure the video is actually playing; capture requires frame.playing.
  // - Local video: interact with the video element directly.
  // - Bilibili: video content lives in the webview guest, so the host document cannot query its video element.
  //   The guest is a separate webContents; use the plugin's capture path to confirm playback,
  //   by checking whether the snapshot reports playing rather than trying to click Play from the host document.
  const played = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const v = app.workspace.activeLeaf?.view;
    const el = v?.containerEl?.querySelector('video');
    if (el) {
      try {
        el.currentTime = Math.min(30, (el.duration || 60) / 2);
        el.muted = true;
        await el.play();
      } catch (e) {
        return { mode: 'video', error: String(e?.message || e), duration: el.duration ?? null };
      }
      await new Promise((r) => setTimeout(r, 1500));
      return { mode: 'video', playing: !el.paused, currentTime: el.currentTime, duration: el.duration };
    }
    // Webview path: use the plugin's own snapshot to determine whether the currently playing frame can be captured.
    const snap = await p.playerCapture.snapshot(v, {
      frame: true, force: true, audio: false, scene: false, maxWidth: 1280, quality: 86,
    }, p.capture.contentsForCapture(v)).catch((e) => ({ error: String(e?.message || e) }));
    return {
      mode: 'webview',
      error: snap?.error ?? null,
      playing: snap?.playing ?? null,
      t: snap?.t ?? null,
      duration: snap?.duration ?? null,
      hasFrame: Boolean(snap?.dataUrl),
      frameBytes: snap?.dataUrl ? snap.dataUrl.length : 0,
    };
  })()`);
  step('playVideo', played);

  // 7. Wait for the media view to become ready and verify that it is a real media view.
  const ready = await waitUntil(cdp, `(() => {
    const p = app.plugins.plugins['video-margin'];
    const v = app.workspace.activeLeaf?.view;
    const isMedia = p.media.isMediaView(v);
    return { done: Boolean(isMedia), isMedia, viewType: v?.getViewType?.() ?? null };
  })()`, { timeoutMs: 60000, label: 'mediaView' });
  step('mediaView', ready);

  // 8. Bind the target note.
  const bind = await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    const v = app.workspace.activeLeaf?.view;
    const meta = p.media.meta(v);
    const key = p.media.identity(meta);
    p.settings.noteBindings = { ...(p.settings.noteBindings || {}), [key]: ${JSON.stringify(NOTE_PATH)} };
    return { key, bound: ${JSON.stringify(NOTE_PATH)} };
  })()`);
  step('bindNote', bind);
  await cdp.evaluate('app.plugins.plugins["video-margin"].saveSettings?.() ?? null').catch(() => {});

  // 9. Click the real toolbar control; do not call toggle() directly.
  //   Capture the timestamp baseline before clicking. Only jobs created after that point belong to this run,
  //   otherwise a committed job left by a previous run could be mistaken for a result of this run.
  const sinceMs = Date.now() - 1000;
  out.sinceMs = sinceMs;
  const clicked = await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    const v = app.workspace.activeLeaf?.view;
    const s = p.sessionFor ? null : null;
    // Find the actual button element and simulate a user click.
    const host = v?.containerEl;
    const btn = host?.querySelector('.vm-rec');
    if (!btn) return { error: '工具栏按钮不存在', hostHtml: host ? host.className : null };
    btn.click();
    return { clicked: true, cls: btn.className, label: btn.getAttribute('aria-label') };
  })()`);
  step('clickToolbar', clicked);
  if (clicked.error) {
    // The toolbar may not have mounted yet; wait for another polling cycle.
    await sleep(5000);
    const retry = await cdp.evaluate(`(() => {
      const v = app.workspace.activeLeaf?.view;
      const btn = v?.containerEl?.querySelector('.vm-rec');
      if (!btn) return { error: '仍不存在' };
      btn.click();
      return { clicked: true };
    })()`);
    step('clickToolbarRetry', retry);
  }

  // 10. Observe whether follow mode actually starts and wait for the first note write.
  const followState = await waitUntil(cdp, `(() => {
    const p = app.plugins.plugins['video-margin'];
    const v = app.workspace.activeLeaf?.view;
    const s = p.sessionFor ? null : null;
    const sessions = [...(p.sessions?.values?.() ?? [])];
    const cur = sessions.find((x) => x.view === v) || sessions[0] || null;
    return {
      done: Boolean(cur?.enabled),
      enabled: cur?.enabled ?? null,
      phase: cur?.phase ?? null,
      label: cur?.label ?? null,
      hasFollow: Boolean(cur?.follow),
    };
  })()`, { timeoutMs: 90000, label: 'followStarted' });
  step('followStarted', followState);

  // 11. Wait for jobs to be enqueued and generated; count only jobs created after this run's baseline.
  //
  // Check during every poll that playback is still active; sampling requires frame.playing.
  // When playback pauses, follow mode remains armed and does not create another segment. Include this signal in the observation
  // so that no new job can be distinguished from a broken pipeline versus paused playback.
  const jobAppeared = await waitUntil(cdp, `(async () => {
    const p = app.plugins.plugins['video-margin'];
    const store = p.pipeline2?.jobStore;
    if (!store) return { done: false, error: '无 jobStore' };
    const v = app.workspace.activeLeaf?.view;
    const el = v?.containerEl?.querySelector('video');
    // Keep playback active during follow mode; this audio lesson is only 54 seconds long and pauses naturally at the end.
    // Loop back to zero so follow mode can produce at least two consecutive segments; otherwise the video ends after the first segment,
    // and the observation would indicate only that playback ended, not that the pipeline failed.
    if (el) {
      if (el.ended || el.currentTime >= (el.duration || 0) - 2) {
        el.currentTime = 5;
      }
      if (el.paused) el.play().catch(() => {});
    }
    const all = await store.all();
    const mine = all
      .filter((j) => j.targetPath === ${JSON.stringify(NOTE_PATH)})
      .filter((j) => (j.createdAtMs || 0) >= ${sinceMs});
    const latest = mine.sort((a, b) => (b.createdAtMs||0) - (a.createdAtMs||0))[0] || null;
    const sessions = [...(p.sessions?.values?.() ?? [])];
    const cur = sessions.find((x) => x.view === v) || sessions[0] || null;
    return {
      done: Boolean(latest),
      allJobs: all.length,
      freshCount: mine.length,
      video: el ? { paused: el.paused, t: Number(el.currentTime?.toFixed?.(1) ?? 0), ended: el.ended } : null,
      session: cur ? { enabled: cur.enabled, phase: cur.phase, label: cur.label } : null,
      latest: latest ? { jobId: latest.jobId, status: latest.status, createdAtMs: latest.createdAtMs } : null,
    };
  })()`, { timeoutMs: 300000, intervalMs: 3000, label: 'jobQueued' });
  step('jobQueued', jobAppeared);
  if (!jobAppeared.ok) { step('abort', { reason: '本轮没有产生新任务', last: jobAppeared.last }); }

  // 12. Wait for jobs created in this run to reach committed.
  const committed = await waitUntil(cdp, `(async () => {
    const p = app.plugins.plugins['video-margin'];
    const store = p.pipeline2?.jobStore;
    const all = await store.all();
    const mine = all
      .filter((j) => j.targetPath === ${JSON.stringify(NOTE_PATH)})
      .filter((j) => (j.createdAtMs || 0) >= ${sinceMs});
    if (!mine.length) return { done: false, freshCount: 0 };
    const settled = mine.filter((j) => ['committed', 'failed', 'blocked'].includes(j.status));
    const latest = settled.sort((a, b) => (b.createdAtMs||0) - (a.createdAtMs||0))[0] || null;
    return {
      done: Boolean(latest),
      freshCount: mine.length,
      settledCount: settled.length,
      statuses: mine.map((j) => j.status),
      latest: latest ? {
        jobId: latest.jobId,
        status: latest.status,
        attempts: latest.attempts,
        lastError: latest.lastError ?? null,
        courseAssetKey: latest.courseAssetKey ?? null,
        draftHasVisualRequests: Boolean(latest.draft && Object.hasOwn(latest.draft, 'visualRequests')),
        draftKeys: latest.draft ? Object.keys(latest.draft) : null,
      } : null,
    };
  })()`, { timeoutMs: 420000, intervalMs: 5000, label: 'jobCommitted' });
  step('jobCommitted', committed);

  // 13. Read the note and verify image embeds and persisted files.
  const finalState = await cdp.evaluate(`(async () => {
    const notePath = ${JSON.stringify(NOTE_PATH)};
    const f = app.vault.getAbstractFileByPath(notePath);
    if (!f) return { error: '笔记不存在' };
    const text = await app.vault.read(f);
    const embeds = [...text.matchAll(/!\\[\\[([^\\]]+)\\]\\]/g)].map((m) => m[1]);
    const exists = [];
    for (const p of embeds) exists.push({ path: p, exists: await app.vault.adapter.exists(p) });
    return {
      bytes: text.length,
      hasHandwritten: text.includes('手写基线'),
      embedCount: embeds.length,
      embeds,
      embedFiles: exists,
      tail: text.slice(-700),
    };
  })()`);
  step('noteAfter', finalState);

  // 14. Stop follow mode to avoid further quota usage.
  await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    const sessions = [...(p.sessions?.values?.() ?? [])];
    for (const s of sessions) { try { s.follow?.stop?.(); } catch {} }
    return true;
  })()`).catch(() => {});
  step('stopped', { ok: true });

  out.finishedAt = new Date().toISOString();
  const file = path.join(OUT_DIR, `follow-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log('\n结果文件：', file);
  console.log('笔记路径：', path.join(ISO_VAULT, NOTE_PATH));
  cdp.close();
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
