'use strict';

/**
 * 隔离库真实播放闭环驱动（CDP）。
 *
 * 这个脚本是什么：通过 Obsidian 的 --remote-debugging-port 连进真实 Electron，
 * 在**真实播放器**里打开 B 站课程、点真实工具栏按钮启动跟随，
 * 然后只观察，不做任何注入。采集 → settle → ingest → 模型 → Markdown
 * 全部由插件自己完成。
 *
 * 为什么必须这样做：直接调 coordinator.ingest 构造输入只能证明"管道能跑"，
 * 不能证明"真实播放器触发时管道能跑"——上一轮明确要求过这个区别。
 *
 * 安全边界：
 *   - 只连隔离库（vm-isolated-vault），不碰正式库；
 *   - 不修改正式库文件；
 *   - 播放器静音；窗口不抢焦点（用 --user-data-dir 独立实例）。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const EXE = 'D:\\2_Download_Main\\1_Obsidian_efficiency\\Obsidian.exe';
const ISO_VAULT = 'D:\\9_Code_Workspace\\_work\\vm-isolated-vault';
const ISO_USERDATA = 'D:\\9_Code_Workspace\\_work\\vm-isolated-userdata';
const PORT = 9333;

/* ---------------- 极简 CDP 客户端 ---------------- */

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
 * 选出**主窗口**的 page 目标。
 *
 * 为什么不能直接用「第一个 type === 'page'」：设置窗口是独立目标（title 以「设置」
 * 开头、url 为 about:blank），它的上下文里没有 `app`。一旦用户打开过设置，
 * 「第一个 page」就可能是它，于是所有依赖 `app.*` 的工具都会报
 * `app is not defined` —— 这个坑已经在两个工具里各踩过一次。
 *
 * 判据按可靠性排序：app:// 的页面 → 标题不像设置窗口的 → 兜底第一个。
 */
function pickMainTarget(targets) {
  const pages = (targets || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  return pages.find((t) => /^app:\/\//.test(t.url || ''))
    || pages.find((t) => !/^设置/.test(t.title || ''))
    || pages[0]
    || null;
}

/** 选出设置窗口的目标（没有则 null）。 */
function pickSettingsTarget(targets) {
  return (targets || []).find((t) => t.type === 'page' && /^设置/.test(t.title || '')) || null;
}

/** 用 Node 内置 WebSocket 连 CDP。 */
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
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    id += 1;
    const myId = id;
    pending.set(myId, { resolve, reject });
    ws.send(JSON.stringify({ id: myId, method, params }));
    setTimeout(() => {
      if (pending.has(myId)) { pending.delete(myId); reject(new Error(`timeout: ${method}`)); }
    }, 30000);
  });
  /** 求值并返回 JS 值（awaitPromise + 结构化返回）。 */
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

/* ---------------- 启动与连接 ---------------- */

function launch() {
  const args = [
    `--user-data-dir=${ISO_USERDATA}`,
    '--no-sandbox',
    // 真机播放验收必须在后台持续播放：默认节能策略会把隐藏窗口的
    // setTimeout 压到每分钟一次，视频也会被暂停/降频，导致探针假超时。
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--autoplay-policy=no-user-gesture-required',
    `--vault=${ISO_VAULT}`,
    `--remote-debugging-port=${PORT}`,
  ];
  const child = spawn(EXE, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

async function waitForTarget({ timeoutMs = 90000 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const targets = await listTargets();
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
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
