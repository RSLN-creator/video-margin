'use strict';

/**
 * Drive an isolated real-playback acceptance run through the Chrome DevTools Protocol.
 *
 * The tool connects to a real Obsidian Electron instance, opens a Bilibili course,
 * starts follow through the plugin UI, and observes the resulting pipeline.
 * Capture, settling, ingestion, model requests, and Markdown writes remain owned
 * by the plugin; this helper does not inject pipeline data.
 *
 * Keep the run isolated from the user's normal vault and profile. Configure
 * executable, vault, user-data directory, and debug port through environment
 * variables or command-line options rather than machine-specific paths.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const EXE = process.env.VIDEO_MARGIN_OBSIDIAN_EXE || '';
const ISO_VAULT = process.env.VIDEO_MARGIN_TEST_VAULT || '';
const ISO_USERDATA = process.env.VIDEO_MARGIN_TEST_USER_DATA_DIR || '';
const configuredPort = Number(process.env.VIDEO_MARGIN_CDP_PORT || 9333);
const PORT = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535
  ? configuredPort
  : 9333;

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')
    ? process.argv[index + 1]
    : fallback;
}

/* ---------------- CDP client ---------------- */

function httpJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

async function listTargets() {
  try { return await httpJson(`http://127.0.0.1:${PORT}/json/list`); } catch { return []; }
}

/**
 * Select the main Obsidian page target.
 *
 * Settings windows are separate page targets and do not expose the Obsidian
 * application object. Prefer the app:// window, then a non-settings page, and
 * only then fall back to the first page target.
 */
function pickMainTarget(targets) {
  const pages = (targets || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  return pages.find((t) => /^app:\/\//.test(t.url || ''))
    || pages.find((t) => !/^设置/.test(t.title || ''))
    || null;
}

/** Return the settings window target, or null when it is not open. */
function pickSettingsTarget(targets) {
  return (targets || []).find((t) => t.type === 'page' && /^设置/.test(t.title || '')) || null;
}

/** Connect to the debugging endpoint using Node's built-in WebSocket client. */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    id += 1;
    const myId = id;
    const call = { resolve, reject, timer: null };
    pending.set(myId, call);
    call.timer = setTimeout(() => {
      if (pending.has(myId)) { pending.delete(myId); reject(new Error(`timeout: ${method}`)); }
    }, 30000);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  /** Evaluate an expression and return its structured value. */
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (r?.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed');
    }
    return r?.result?.value;
  };
  return { send, evaluate, close: () => ws.close() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- Launch and connection ---------------- */

function launch() {
  const executable = option('obsidian', EXE);
  const vault = option('vault', ISO_VAULT);
  const userDataDir = option('user-data-dir', ISO_USERDATA);
  if (!executable || !path.isAbsolute(executable) || !fs.existsSync(executable)) {
    throw new Error('Set VIDEO_MARGIN_OBSIDIAN_EXE or pass --obsidian with an existing executable path.');
  }
  if (!vault || !path.isAbsolute(vault) || !fs.existsSync(vault) || !fs.statSync(vault).isDirectory()) {
    throw new Error('Set VIDEO_MARGIN_TEST_VAULT or pass --vault with an existing absolute test-vault path.');
  }
  if (!userDataDir || !path.isAbsolute(userDataDir)) {
    throw new Error('Set VIDEO_MARGIN_TEST_USER_DATA_DIR or pass --user-data-dir with an absolute isolated profile path.');
  }

  const args = [
    `--user-data-dir=${userDataDir}`,
    '--no-sandbox',
    `--vault=${vault}`,
    `--remote-debugging-port=${PORT}`,
  ];
  const child = spawn(executable, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

async function waitForTarget({ timeoutMs = 90000 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const targets = await listTargets();
    const page = pickMainTarget(targets);
    if (page) return page;
    await sleep(1000);
  }
  return null;
}

module.exports = { launch, waitForTarget, connect, listTargets, pickMainTarget, pickSettingsTarget, sleep, PORT, ISO_VAULT };

if (require.main === module) {
  (async () => {
    const existing = await listTargets();
    if (existing.length) {
      console.log('已有实例在调试端口上：');
      for (const t of existing) console.log(`  [${t.type}] ${t.title}`);
      process.exit(0);
    }
    console.log('启动隔离库实例…');
    launch();
    const page = await waitForTarget();
    if (!page) { console.error('连接超时：调试端口没有可用的 page target'); process.exitCode = 1; return; }
    console.log(`已连接：${page.title}`);
    const cdp = await connect(page.webSocketDebuggerUrl);
    const info = await cdp.evaluate(`JSON.stringify({
      vault: app.vault.getName(),
      version: app.plugins.plugins['video-margin']?.manifest?.version ?? null,
      enabled: !!app.plugins.enabledPlugins?.has('video-margin'),
      pipeline2: app.plugins.plugins['video-margin']?.settings?.pipeline2 ?? null,
      interval: app.plugins.plugins['video-margin']?.settings?.recordIntervalSec ?? null
    })`);
    console.log('实例状态：', info);
    cdp.close();
  })().catch((e) => { console.error(e); process.exitCode = 1; });
}
