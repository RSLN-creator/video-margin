'use strict';

/**
 * Drive one real Video Margin follow run in a real Obsidian vault.
 *
 * The driver uses the plugin's normal start path; it does not call the
 * coordinator directly. It exists to make the user-observable loop repeatable:
 * active webview -> bound note -> play -> persisted/committed jobs -> note diff.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  listTargets,
  pickMainTarget,
  connect,
  sleep,
  PORT,
} = require('./cdp-real-course.cjs');
const noteQuality = require('../ai/note-quality-rubric');


function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')
    ? process.argv[index + 1]
    : fallback;
}

function boolArg(name, fallback = false) {
  if (process.argv.includes(`--${name}`)) return true;
  if (process.argv.includes(`--no-${name}`)) return false;
  return fallback;
}

function numberArg(name, fallback) {
  const value = Number(arg(name, fallback));
  return Number.isFinite(value) ? value : fallback;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex').toUpperCase();
}

function fileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').toUpperCase();
}

function imageEmbeds(markdown) {
  const paths = [];
  const wiki = /!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
  const markdownImage = /!\[[^\]]*\]\(([^)]+)\)/g;
  for (const pattern of [wiki, markdownImage]) {
    let match;
    while ((match = pattern.exec(String(markdown || '')))) {
      const value = String(match[1] || '').trim();
      if (value) paths.push(value);
    }
  }
  return [...new Set(paths)];
}

function manifestPathFor(pathArg, screenshotPath) {
  const explicit = String(pathArg || '').trim();
  if (explicit) return path.resolve(explicit);
  if (screenshotPath) return path.resolve(path.dirname(screenshotPath), 'manifest.json');
  return null;
}

async function ensureTarget() {
  const targets = await listTargets();
  const page = pickMainTarget(targets);
  if (!page) {
    throw new Error(`No Obsidian page is available on CDP port ${PORT}. Start Obsidian with --remote-debugging-port=${PORT} and open the requested vault.`);
  }
  return page;
}

function canonicalVaultPath(value) {
  const input = String(value || '').trim();
  if (!input) throw new Error('The active Obsidian vault path is unavailable.');
  const resolved = path.resolve(input);
  if (!path.isAbsolute(resolved) || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error('The requested vault path must be an existing absolute directory.');
  }
  const canonical = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

async function openCourse(app, url) {
  if (!url) {
    const existing = app.workspace.getLeavesOfType('webviewer')[0]?.view || null;
    if (!existing) throw new Error('没有现成的 webview，请传 --url');
    await app.workspace.setActiveLeaf(existing.leaf, { focus: false });
    return existing;
  }

  const normalize = (value) => String(value || '').replace(/[?#].*$/, '').replace(/\/$/, '');
  let leaf = app.workspace.getLeavesOfType('webviewer').find((item) => {
    const guest = item.view?.containerEl?.querySelector?.('webview');
    return normalize(guest?.getURL?.()) === normalize(url);
  });
  if (!leaf) {
    leaf = app.workspace.getLeaf('tab');
    await leaf.setViewState({
      type: 'webviewer',
      state: { url, title: 'Video Margin 自动化', mode: 'webview' },
      active: true,
    });
  }
  await app.workspace.setActiveLeaf(leaf, { focus: false });
  return leaf.view;
}

async function waitForVideo(app, view, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const guest = view?.containerEl?.querySelector?.('webview');
    if (guest?.isConnected) {
      const state = await Promise.resolve().then(() => guest.executeJavaScript(
        "(()=>{const v=document.querySelector('video');return v?{ok:true,ready:Number.isFinite(v.duration),duration:v.duration,current:v.currentTime,paused:v.paused,url:location.href}:{ok:false,url:location.href}})()",
        true,
      )).catch((error) => ({ ok: false, error: error.message }));
      if (state?.ok && state.ready) return state;
    }
    await sleep(1000);
  }
  throw new Error('webview 中没有可播放视频');
}

async function ensureFolder(app, folder) {
  const parts = folder.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(current)) {
      await app.vault.createFolder(current);
    }
  }
}

async function prepareRun({ url, note, interval, at, startAt, rate, adaptive }) {
  const p = app.plugins.plugins['video-margin'];
  if (!p) throw new Error('video-margin 未加载');
  if (!await app.plugins.isEnabled?.('video-margin')) {
    await app.plugins.enablePlugin('video-margin');
  }

  const view = await openCourse(app, url);
  const video = await waitForVideo(app, view);
  const meta = p.media.meta(view);
  const richMeta = typeof p.media.videoMeta === 'function'
    ? await p.media.videoMeta(view, meta).catch(() => null)
    : null;
  const key = p.media.identity(meta);
  if (!key) throw new Error('无法识别当前视频');

  const previousInterval = p.settings.recordIntervalSec;
  const previousAdaptive = p.settings.adaptiveInterval;
  if (Number.isFinite(interval) && interval > 0) {
    p.settings.recordIntervalSec = Math.max(5, Math.round(interval));
    await p.saveData(p.settings);
  }
  if (typeof adaptive === 'boolean' && p.settings.adaptiveInterval !== adaptive) {
    p.settings.adaptiveInterval = adaptive;
    await p.saveData(p.settings);
  }

  let targetPath = note || p.settings.noteBindings?.[key] || null;
  if (targetPath) {
    const slash = targetPath.lastIndexOf('/');
    if (slash > 0) await ensureFolder(app, targetPath.slice(0, slash));
    if (!app.vault.getAbstractFileByPath(targetPath)) {
      await app.vault.create(targetPath, `---\nvideo: ${meta.video || video.url}\n---\n\n## 随堂笔记\n\n`);
    }
    p.settings.noteBindings = p.settings.noteBindings || {};
    p.settings.noteBindings[key] = targetPath;
    await p.saveData(p.settings);
  }

  const leaf = view.leaf;
  await app.workspace.setActiveLeaf(leaf, { focus: false });
  const session = p.sessionFor(view);
  if (session.enabled) p.stop(session);
  const beforeJobs = new Set((await p.pipeline2.jobStore.all()).map((job) => job.jobId));
  const beforeFile = targetPath ? app.vault.getAbstractFileByPath(targetPath) : null;
  const beforeText = beforeFile ? await app.vault.read(beforeFile) : '';
  const startAttempts = [];
  await p.start(session);
  startAttempts.push({ ok: session.enabled, label: session.label });
  // The model probe is a network operation. Retry once so a transient
  // connection failure does not turn into an automation-level false negative.
  if (!session.enabled && /连接失败/.test(String(session.label || ''))) {
    await sleep(1500);
    await p.start(session);
    startAttempts.push({ ok: session.enabled, label: session.label });
  }
  if (!session.enabled) {
    throw new Error(session.label || '跟随启动失败');
  }

  const guest = view.containerEl.querySelector('webview');
  const play = await guest.executeJavaScript(
    `(async()=>{const v=document.querySelector('video');if(!v)return {ok:false};v.muted=true;${Number.isFinite(rate) && rate > 0 ? `v.playbackRate=${rate};` : ''}${Number.isFinite(startAt) && startAt >= 0 ? `v.currentTime=${startAt};` : ''}await v.play();return {ok:true,current:v.currentTime,duration:v.duration,paused:v.paused,rate:v.playbackRate}})()`,
    true,
  );
  return {
    leafId: leaf.id,
    key,
    noteKey: p.media.noteKey(meta),
    video: {
      url: video.url || String(meta.video || meta.url || url || ''),
      title: String(meta.title || richMeta?.title || ''),
      partition: String(richMeta?.partition || ''),
      uploader: String(richMeta?.uploader || ''),
      description: String(richMeta?.description || ''),
      partTitle: String(richMeta?.partTitle || ''),
      durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : null,
      hotComments: Array.isArray(richMeta?.hotComments) ? richMeta.hotComments : [],
    },
    targetPath,
    previousInterval,
    previousAdaptive,
    beforeJobs: [...beforeJobs],
    beforeText,
    play,
    at: Number.isFinite(at) ? at : null,
    startAttempts,
  };
}

async function readRunState({ leafId, beforeJobs, targetPath }) {
  const p = app.plugins.plugins['video-margin'];
  const view = app.workspace.getLeavesOfType('webviewer').find((leaf) => leaf.id === leafId)?.view;
  const session = p.sessions.get(leafId) || null;
  const jobs = await p.pipeline2.jobStore.all();
  const fresh = jobs.filter((job) => !beforeJobs.includes(job.jobId));
  const noteFile = targetPath ? app.vault.getAbstractFileByPath(targetPath) : null;
  const note = noteFile ? await app.vault.read(noteFile) : '';
  const coordinator = p.pipeline2?.coordinator || null;
  const planKeys = new Set();
  for (const job of fresh) {
    const courseId = job.media?.provider === 'bilibili' && job.media?.videoId
      ? `bilibili:${job.media.videoId}`
      : job.courseId;
    if (courseId) planKeys.add(String(courseId).split('#')[0]);
  }
  const notePlans = [...planKeys].map((key) => ({
    courseId: key,
    text: coordinator?.outlineCache?.get(key) || '',
  }));
  const diagnostic = typeof p.followDiagnostic === 'function'
    ? await p.followDiagnostic(view)
    : null;
  return {
    session: session ? {
      enabled: session.enabled,
      phase: session.phase,
      label: session.label,
      lastPlaying: session.lastPlaying,
      lastPersistAt: session.lastPersistAt,
      lastSampleAttemptAt: session.lastSampleAttemptAt,
    } : null,
    jobs: fresh.map((job) => ({
      id: job.jobId,
      status: job.status,
      startMs: job.range?.startMs ?? null,
      endMs: job.range?.endMs ?? null,
      targetPath: job.targetPath || null,
      promptVersion: job.promptVersion || null,
      notePlanMode: job.notePlanMode || null,
      outlinePresent: job.outlinePresent === true,
      contextStrategy: job.contextStrategy || null,
      contextStrategyEffective: job.contextStrategyEffective || null,
      contextPolicy: job.contextPolicy || null,
      model: job.model || null,
      maxTokens: job.maxTokens ?? null,
      outputBudgetTokens: job.outputBudgetTokens ?? null,
      actualUsage: job.actualUsage || null,
      visualDiagnostics: job.visualDiagnostics || null,
      attempts: job.attempts ?? null,
      reason: job.blockReason?.message || job.lastError?.reason || null,
    })),
    note: {
      path: targetPath,
      bytes: new TextEncoder().encode(note).length,
      text: note,
    },
    notePlans,
    assetRetention: {
      policy: p.settings.courseAssetRetention || 'cleanup',
      lastFinalization: p.lastCourseAssetRetention?.targetPath === targetPath
        ? p.lastCourseAssetRetention
        : null,
    },
    diagnostic,
  };
}

async function stopRun({ leafId, previousInterval, previousAdaptive }) {
  const plugin = app.plugins.plugins['video-margin'];
  const session = plugin.sessions.get(leafId);
  if (session?.enabled) plugin.stop(session);
  const view = app.workspace.getLeavesOfType('webviewer').find((leaf) => leaf.id === leafId)?.view;
  const guest = view?.containerEl?.querySelector?.('webview');
  if (guest?.isConnected) {
    await guest.executeJavaScript("(()=>{const v=document.querySelector('video');if(v)v.pause();return true})()", true)
      .catch(() => false);
  }
  await sleep(2000);
  if (plugin.settings.recordIntervalSec !== previousInterval) {
    plugin.settings.recordIntervalSec = previousInterval;
    await plugin.saveData(plugin.settings);
  }
  if (plugin.settings.adaptiveInterval !== previousAdaptive) {
    plugin.settings.adaptiveInterval = previousAdaptive;
    await plugin.saveData(plugin.settings);
  }
}

(async () => {
  const vaultArg = arg('vault', process.env.VIDEO_MARGIN_VAULT_PATH || '');
  if (!vaultArg || !path.isAbsolute(vaultArg)) {
    throw new Error('Specify the exact absolute vault path with --vault or VIDEO_MARGIN_VAULT_PATH.');
  }
  const expectedVaultPath = canonicalVaultPath(vaultArg);
  const url = arg('url', '');
  const note = arg('note', '');
  const interval = numberArg('interval', NaN);
  const startAt = numberArg('at', NaN);
  const rate = Math.max(0.25, Math.min(4, numberArg('rate', 1)));
  const adaptive = boolArg('adaptive', null);
  const segments = Math.max(1, numberArg('segments', 2));
  const timeoutMs = Math.max(10000, numberArg('timeout', 180000));
  const settleTimeoutMs = Math.max(10000, numberArg('settle-timeout', 90000));
  const screenshotPath = arg('screenshot', '');
  const manifestPath = manifestPathFor(arg('manifest', ''), screenshotPath);
  const startedAt = new Date().toISOString();
  const page = await ensureTarget();
  const cdp = await connect(page.webSocketDebuggerUrl);
  const vaultInfo = await cdp.evaluate(`(()=>({name:app.vault.getName(),path:app.vault.adapter?.basePath || ''}))()`);
  const actualVaultPath = canonicalVaultPath(vaultInfo?.path || '');
  if (actualVaultPath !== expectedVaultPath) {
    cdp.close();
    throw new Error(`The active Obsidian vault does not match --vault. Expected ${vaultArg}; connected to ${vaultInfo?.path || 'an unknown path'}.`);
  }
  const vault = String(vaultInfo.name || '');

  let prepared = null;
  let finalState = null;
  let settled = false;
  const observations = [];
  try {
    const prepareSource = [openCourse, waitForVideo, ensureFolder, prepareRun]
      .map((fn) => fn.toString())
      .join('\n');
    prepared = await cdp.evaluate(`(()=>{const sleep=(ms)=>new Promise((resolve)=>setTimeout(resolve,ms));${prepareSource};return prepareRun(${JSON.stringify({ url, note, interval, startAt, rate, adaptive })})})()`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      finalState = await cdp.evaluate(`(${readRunState.toString()})(${JSON.stringify({
        leafId: prepared.leafId,
        beforeJobs: prepared.beforeJobs,
        targetPath: prepared.targetPath,
      })})`);
      const committed = finalState.jobs.filter((job) => job.status === 'committed').length;
      const terminalFailure = finalState.jobs.some((job) => job.status === 'failed' || job.status === 'blocked');
      const observed = {
        at: new Date().toISOString(),
        phase: finalState.diagnostic?.follow?.phase || finalState.session?.phase || null,
        label: finalState.diagnostic?.follow?.label || finalState.session?.label || null,
        committed,
        jobs: finalState.jobs.map((job) => job.status),
      };
      if (observations.length < 8
        && (observations.length === 0
          || observations.at(-1).phase !== observed.phase
          || observations.at(-1).committed !== observed.committed)) {
        observations.push(observed);
      }
      // Stop capture once the requested number of jobs exists. Waiting for all
      // of them to commit lets playback queue extra segments, turning a 1/3
      // segment comparison into 2/4/9 segments.
      if (finalState.jobs.length >= segments || committed >= segments || terminalFailure) break;
      await sleep(1000);
    }
  } finally {
    if (prepared) {
      await cdp.evaluate(`(${stopRun.toString()})(${JSON.stringify({
        leafId: prepared.leafId,
        previousInterval: prepared.previousInterval,
        previousAdaptive: prepared.previousAdaptive,
      })})`).catch(() => null);
      const settleDeadline = Date.now() + settleTimeoutMs;
      while (true) {
        finalState = await cdp.evaluate(`(${readRunState.toString()})(${JSON.stringify({
          leafId: prepared.leafId,
          beforeJobs: prepared.beforeJobs,
          targetPath: prepared.targetPath,
        })})`).catch(() => finalState);
        const active = (finalState?.jobs || []).filter((job) => ![
          'committed', 'failed', 'blocked', 'cancelled',
        ].includes(job.status));
        if (!active.length) {
          settled = true;
          break;
        }
        if (Date.now() >= settleDeadline) break;
        await sleep(1000);
      }
    }
    if (screenshotPath && prepared) {
      const capture = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
      fs.writeFileSync(screenshotPath, Buffer.from(capture.data, 'base64'));
    }
    cdp.close();
  }

  finalState ??= {
    jobs: [],
    note: { path: prepared?.targetPath || null, bytes: 0, sha256: null, text: '' },
    notePlans: [],
    diagnostic: null,
    session: null,
    assetRetention: { policy: 'cleanup', lastFinalization: null },
  };
  const committed = finalState.jobs.filter((job) => job.status === 'committed').length;
  const pendingJobs = finalState.jobs.filter((job) => ![
    'committed', 'failed', 'blocked', 'cancelled',
  ].includes(job.status));
  const exactSegmentCount = finalState.jobs.length === segments;
  const screenshot = screenshotPath && fs.existsSync(screenshotPath)
    ? {
      path: path.resolve(screenshotPath),
      bytes: fs.statSync(screenshotPath).size,
      sha256: fileSha256(screenshotPath),
    }
    : null;
  const quality = noteQuality.evaluateNote(finalState.note.text || '');
  const result = {
    ok: committed >= segments && settled && exactSegmentCount,
    startedAt,
    finishedAt: new Date().toISOString(),
    vault,
    url,
    video: prepared?.video || null,
    notePath: prepared?.targetPath || null,
    mediaKey: prepared?.key || null,
    noteKey: prepared?.noteKey || null,
    play: prepared?.play || null,
    startAttempts: prepared?.startAttempts || [],
    playbackRate: rate,
    adaptiveInterval: adaptive,
    expectedSegments: segments,
    actualSegments: finalState.jobs.length,
    exactSegmentCount,
    committed,
    settled,
    settleTimeoutMs,
    pendingJobs,
    beforeBytes: Buffer.byteLength(prepared?.beforeText || '', 'utf8'),
    afterBytes: finalState.note.bytes,
    afterSha256: sha256(finalState.note.text || ''),
    session: finalState.session,
    observations,
    diagnostic: finalState.diagnostic,
    assetRetention: finalState.assetRetention,
    jobs: finalState.jobs,
    notePlans: finalState.notePlans,
    noteTail: finalState.note.text.slice(-4000),
    quality,
    screenshot,
  };
  const manifest = {
    schemaVersion: 1,
    product: 'video-margin',
    run: {
      ok: result.ok,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      vault,
      url,
      expectedSegments: segments,
      actualSegments: result.actualSegments,
      exactSegmentCount,
      committed,
      settled: result.settled,
      settleTimeoutMs,
      playbackRate: result.playbackRate,
      adaptiveInterval: result.adaptiveInterval,
      pendingJobIds: result.pendingJobs.map((job) => job.id),
    },
    video: result.video,
    notePlan: {
      modes: [...new Set(result.jobs.map((job) => job.notePlanMode).filter(Boolean))],
      outlinePresent: result.jobs.some((job) => job.outlinePresent),
      plans: result.notePlans,
    },
    context: result.jobs.map((job) => ({
      jobId: job.id,
      strategy: job.contextStrategy,
      effectiveStrategy: job.contextStrategyEffective,
      policy: job.contextPolicy,
    })),
    jobs: result.jobs,
    note: {
      path: result.notePath,
      beforeBytes: result.beforeBytes,
      bytes: result.afterBytes,
      sha256: result.afterSha256,
      text: finalState.note.text || '',
      imageEmbeds: imageEmbeds(finalState.note.text || ''),
    },
    visual: result.jobs.map((job) => ({
      jobId: job.id,
      diagnostics: job.visualDiagnostics,
    })),
    assetRetention: result.assetRetention,
    quality: result.quality,
    screenshot,
  };
  if (manifestPath) {
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    result.manifest = manifestPath;
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.ok ? 0 : 2);
})().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
