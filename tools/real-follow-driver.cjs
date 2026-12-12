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
const { spawn } = require('node:child_process');
const {
  listTargets,
  waitForTarget,
  pickMainTarget,
  connect,
  sleep,
  PORT,
} = require('./cdp-real-course.cjs');

const OBSIDIAN_EXE = 'D:\\2_Download_Main\\1_Obsidian_efficiency\\Obsidian.exe';
const DEFAULT_VAULT = 'D:\\10_Study\\0-Obsidian';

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

function launchObsidian(vault) {
  const child = spawn(OBSIDIAN_EXE, [
    `--remote-debugging-port=${PORT}`,
    `--vault=${vault}`,
  ], { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

async function ensureTarget() {
  let targets = await listTargets();
  let page = pickMainTarget(targets);
  if (!page) {
    launchObsidian(arg('vault', DEFAULT_VAULT));
    page = await waitForTarget({ timeoutMs: 90000 });
  }
  if (!page) throw new Error(`Obsidian debug port ${PORT} did not expose a page target`);
  return page;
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
      const state = await guest.executeJavaScript(
        "(()=>{const v=document.querySelector('video');return v?{ok:true,ready:Number.isFinite(v.duration),duration:v.duration,current:v.currentTime,paused:v.paused,url:location.href}:{ok:false,url:location.href}})()",
        true,
      ).catch((error) => ({ ok: false, error: error.message }));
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

async function prepareRun({ url, note, interval, at, startAt }) {
  const p = app.plugins.plugins['video-margin'];
  if (!p) throw new Error('video-margin 未加载');
  if (!await app.plugins.isEnabled?.('video-margin')) {
    await app.plugins.enablePlugin('video-margin');
  }

  const view = await openCourse(app, url);
  const video = await waitForVideo(app, view);
  const meta = p.media.meta(view);
  const key = p.media.identity(meta);
  if (!key) throw new Error('无法识别当前视频');

  const previousInterval = p.settings.recordIntervalSec;
  if (Number.isFinite(interval) && interval > 0) {
    p.settings.recordIntervalSec = Math.max(5, Math.round(interval));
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
    `(async()=>{const v=document.querySelector('video');if(!v)return {ok:false};v.muted=true;${Number.isFinite(startAt) && startAt >= 0 ? `v.currentTime=${startAt};` : ''}await v.play();return {ok:true,current:v.currentTime,duration:v.duration,paused:v.paused}})()`,
    true,
  );
  return {
    leafId: leaf.id,
    key,
    noteKey: p.media.noteKey(meta),
    targetPath,
    previousInterval,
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
      attempts: job.attempts ?? null,
      reason: job.blockReason?.message || job.lastError?.reason || null,
    })),
    note: {
      path: targetPath,
      bytes: new TextEncoder().encode(note).length,
      text: note,
    },
    diagnostic,
  };
}

async function stopRun({ leafId, previousInterval }) {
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
}

(async () => {
  const vaultArg = arg('vault', DEFAULT_VAULT);
  const url = arg('url', '');
  const note = arg('note', '');
  const interval = numberArg('interval', NaN);
  const startAt = numberArg('at', NaN);
  const segments = Math.max(1, numberArg('segments', 2));
  const timeoutMs = Math.max(10000, numberArg('timeout', 180000));
  const screenshotPath = arg('screenshot', '');
  const page = await ensureTarget();
  const cdp = await connect(page.webSocketDebuggerUrl);
  const vault = await cdp.evaluate(`app.vault.getName()`);
  if (path.resolve(vaultArg) !== path.resolve(DEFAULT_VAULT) && vault !== path.basename(vaultArg)) {
    throw new Error(`调试端口连接的是 ${vault}，不是请求的 ${vaultArg}`);
  }

  let prepared = null;
  let finalState = null;
  const observations = [];
  try {
    const prepareSource = [openCourse, waitForVideo, ensureFolder, prepareRun]
      .map((fn) => fn.toString())
      .join('\n');
    prepared = await cdp.evaluate(`(()=>{const sleep=(ms)=>new Promise((resolve)=>setTimeout(resolve,ms));${prepareSource};return prepareRun(${JSON.stringify({ url, note, interval, startAt })})})()`);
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
      if (committed >= segments || terminalFailure) break;
      await sleep(2000);
    }

    if (screenshotPath) {
      const capture = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
      fs.writeFileSync(screenshotPath, Buffer.from(capture.data, 'base64'));
    }
  } finally {
    if (prepared) {
      await cdp.evaluate(`(${stopRun.toString()})(${JSON.stringify({
        leafId: prepared.leafId,
        previousInterval: prepared.previousInterval,
      })})`).catch(() => null);
      finalState = await cdp.evaluate(`(${readRunState.toString()})(${JSON.stringify({
        leafId: prepared.leafId,
        beforeJobs: prepared.beforeJobs,
        targetPath: prepared.targetPath,
      })})`).catch(() => finalState);
    }
    cdp.close();
  }

  finalState ??= {
    jobs: [],
    note: { path: prepared?.targetPath || null, bytes: 0, sha256: null, text: '' },
    diagnostic: null,
    session: null,
  };
  const committed = finalState.jobs.filter((job) => job.status === 'committed').length;
  const result = {
    ok: committed >= segments,
    vault,
    url,
    notePath: prepared?.targetPath || null,
    mediaKey: prepared?.key || null,
    noteKey: prepared?.noteKey || null,
    play: prepared?.play || null,
    startAttempts: prepared?.startAttempts || [],
    expectedSegments: segments,
    committed,
    beforeBytes: Buffer.byteLength(prepared?.beforeText || '', 'utf8'),
    afterBytes: finalState.note.bytes,
    afterSha256: sha256(finalState.note.text || ''),
    session: finalState.session,
    observations,
    diagnostic: finalState.diagnostic,
    jobs: finalState.jobs,
    noteTail: finalState.note.text.slice(-4000),
    screenshot: screenshotPath || null,
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.ok ? 0 : 2);
})().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
