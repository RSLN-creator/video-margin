'use strict';

/**
 * S6-D：真实工具栏完整跟随验收。
 *
 * 与 visual-e2e-probe 的区别（这是本轮的核心区别）：
 *   visual-e2e-probe 直接调 coordinator.enrichVisuals，证明的是"提交路径那一步对"；
 *   本脚本**点真实工具栏按钮**（.vm-rec switch），随后只观察，
 *   采集 → 任务入队 → 模型生成 → 视觉增强 → 资产落盘 → commitDraft
 *   → Markdown 正文嵌入 全部由插件自己完成。
 *
 * 为什么必须这样：前两轮都栽在"模块对但接线断"上
 * （planned/frames 字段名、externalImages 注入）。直接调内部函数
 * 恰好会绕过这些接缝。
 *
 * 安全边界：只连隔离库 vm-isolated-vault；正式库名不匹配即退出。
 */

const fs = require('node:fs');
const path = require('node:path');
const { listTargets, connect, launch, waitForTarget, sleep, ISO_VAULT } = require('./cdp-real-course.cjs');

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

/** 等一个条件成立，返回最后一次观测值。 */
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

  // 1. 连接（或启动）隔离库实例
  let page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) {
    console.log('没有实例，启动隔离库…');
    launch();
    page = await waitForTarget();
    if (!page) { console.error('连接超时'); process.exitCode = 1; return; }
  }
  const cdp = await connect(page.webSocketDebuggerUrl);

  // 2. 硬边界：必须是隔离库
  const vaultName = await cdp.evaluate('app.vault.getName()');
  if (vaultName !== 'vm-isolated-vault') {
    console.error(`当前库 ${vaultName}，拒绝操作`);
    cdp.close();
    process.exitCode = 1;
    return;
  }
  step('vaultCheck', { vault: vaultName, ok: true });

  // 3. 前置检查：插件、pipeline2、视觉桥、外部来源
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

  // 4. 准备一篇干净的验证笔记 + 绑定
  await cdp.evaluate(`(async () => {
    const notePath = ${JSON.stringify(NOTE_PATH)};
    const initial = ${JSON.stringify(INITIAL)};
    let f = app.vault.getAbstractFileByPath(notePath);
    if (f) await app.vault.modify(f, initial);
    else await app.vault.create(notePath, initial);
    return true;
  })()`);
  step('prepareNote', { path: NOTE_PATH });

  // 5. 打开播放器视图（真实 ItemView，不是注入的假 view）
  //
  // 两种来源分别验证：
  //   - 本地视频（默认）：不依赖网络，用来证明"跟随 + 提交"这条主链；
  //   - B 站板书课（S6D_BILI=1）：画面里有成块板书，用来证明
  //     "模型会主动请求配图 → 裁图 → 落盘 → 进正文"这条视觉链。
  // 两者的区别很实质：本地那段是无字幕语音课，纯语音，模型按新提示词
  // 判定"文字已能还原信息"，本来就不该请求配图。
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
  // B 站要等 webview 加载完视频，本地文件几秒就绪
  await sleep(useBili ? 18000 : 5000);

  // 6. 让视频真的在播：采集的前提是 frame.playing。
  //    - 本地视频：直接操作 <video>
  //    - B 站：画面在 webview guest 里，主文档查不到 <video>。
  //      guest 是另一个 webContents，这里只能通过插件的采集能力确认，
  //      所以改成"检查 snapshot 是否拿到 playing"，而不是自己去点 play。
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
    // webview 路径：用插件自己的 snapshot 判定"能不能采到正在播的画面"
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

  // 7. 等媒体视图就绪并确认它是真实媒体视图
  const ready = await waitUntil(cdp, `(() => {
    const p = app.plugins.plugins['video-margin'];
    const v = app.workspace.activeLeaf?.view;
    const isMedia = p.media.isMediaView(v);
    return { done: Boolean(isMedia), isMedia, viewType: v?.getViewType?.() ?? null };
  })()`, { timeoutMs: 60000, label: 'mediaView' });
  step('mediaView', ready);

  // 8. 绑定目标笔记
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

  // 9. 点真实工具栏按钮（不是调 toggle()，是点 DOM 上的 switch）。
  //    时间基准必须在点击**之前**取：之后只认这轮新建的任务，
  //    否则账本里上一轮遗留的 committed 任务会被误判成本轮已完成。
  const sinceMs = Date.now() - 1000;
  out.sinceMs = sinceMs;
  const clicked = await cdp.evaluate(`(() => {
    const p = app.plugins.plugins['video-margin'];
    const v = app.workspace.activeLeaf?.view;
    const s = p.sessionFor ? null : null;
    // 找真实的按钮元素：模拟用户点击
    const host = v?.containerEl;
    const btn = host?.querySelector('.vm-rec');
    if (!btn) return { error: '工具栏按钮不存在', hostHtml: host ? host.className : null };
    btn.click();
    return { clicked: true, cls: btn.className, label: btn.getAttribute('aria-label') };
  })()`);
  step('clickToolbar', clicked);
  if (clicked.error) {
    // 工具栏可能尚未建立，再等一轮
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

  // 10. 观察跟随是否真的启动，等到第一次落笔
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

  // 11. 等任务真正入队并生成：只认**本轮之后新建**的任务
  //
  // 每次轮询都顺手确认视频还在播：采样的前提是 frame.playing，
  // 一旦暂停，跟随会停在 armed 而不切段。把这一项带进观测结果，
  // 才能在"没出任务"时区分"链路坏"与"视频停了"。
  const jobAppeared = await waitUntil(cdp, `(async () => {
    const p = app.plugins.plugins['video-margin'];
    const store = p.pipeline2?.jobStore;
    if (!store) return { done: false, error: '无 jobStore' };
    const v = app.workspace.activeLeaf?.view;
    const el = v?.containerEl?.querySelector('video');
    // 跟随期间保持播放：这段音频课只有 54 秒，播完会自然暂停。
    // 循环回 0 秒让跟随能连续切出至少两段——否则第一段切完视频就结束了，
    // 观察到的只是"播完了"，不是"链路不工作"。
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

  // 12. 等**本轮**任务走到 committed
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

  // 13. 读笔记，检查图片嵌入与文件存在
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

  // 14. 停止跟随，避免继续消耗额度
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
