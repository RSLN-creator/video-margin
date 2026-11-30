'use strict';
/*
 * Video Margin — 视频随堂笔记
 *
 * 底座（已实测，2026-11-30）：
 *   B 站视频在 Obsidian 里是 <webview>，其 webContents 可通过 @electron/remote 拿到，
 *   wc.capturePage() 能在 ~92ms 内截到 1381×1529 的画面，且不暂停播放。
 *   这绕开了 iframe 跨域与 shadow DOM，是唯一真正"应用内 + 不打断"的取帧方式。
 *   本地视频回落 canvas.drawImage。
 *
 * 分层：
 *   logic.js        纯函数（时间轴、条目解析、WAV 编码）— 可独立测
 *   adapters/       capture / media(MX) / model(DeepSeek) — 各管一件事
 *   main.js         插件壳：会话、UI、调度
 */

const { Plugin, PluginSettingTab, Setting, Notice, MarkdownView, TFile } = require('obsidian');

/* __GLASS_INLINE__ */
/* __LOGIC_INLINE__ */

/* ============================ 常量 ============================ */

const DEFAULT_PROMPT = `你是视频随堂笔记的记录者。输入是一个时间片段、该片段的字幕、以及按时间先后排列的画面截图。

只输出 Markdown 正文，不要解释、不要复述指令、不要加代码围栏、不要自己写时间戳标题。

格式规范（严格遵守）：
1. 第一行：一条要点，40 字以内，直接陈述结论。
2. 画面里有板书、推导、框图、表格或代码时，用无序列表逐条记录可见内容。看不清就写「画面不清」，不要编造。
3. 公式一律用行内 LaTeX：$E = mc^2$；独立公式用块级：
   $$
   \\nabla \\times \\mathbf{E} = -\\frac{\\partial \\mathbf{B}}{\\partial t}
   $$
4. 表格用标准 Markdown 表格，列数不超过 4：
   | 量 | 符号 | 单位 |
   | --- | --- | --- |
   | 电场强度 | $\\mathbf{E}$ | V/m |
5. 出现关键术语或结论时，最多补一条以「→」开头的推论；没有就省略。

禁止编造画面和字幕里不存在的内容。与上文重复的点不要再写。`;

const DETAILS = [
  { id: 'low', label: 'low — 512×512，最省' },
  { id: 'high', label: 'high — 原图（推荐）' },
  { id: 'original', label: 'original — 原图' },
  { id: 'auto', label: 'auto — 自动' },
];

const EFFORTS = [
  { id: 'none', label: 'none — 关闭思考（最快）' },
  { id: 'low', label: 'low — 轻' },
  { id: 'high', label: 'high — 标准（默认）' },
  { id: 'max', label: 'max — 最深' },
];

const MODELS = [
  { id: 'deepseek-flash', label: 'deepseek-flash（支持视觉）' },
  { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro（无视觉）' },
];

const STYLES = [
  { id: 'liquid', label: '液态玻璃' },
  { id: 'solid', label: '纯色' },
];

const TTS_VOICES = [
  { id: 'stella', label: 'Stella（女声）' },
  { id: 'tide', label: 'Tide（男声）' },
];

const DEFAULTS = {
  // 核心
  enabled: false,
  intervalSec: 45,
  model: 'deepseek-flash',
  detail: 'high',
  effort: 'none',
  // 截图
  captureFrames: 2,
  frameMaxWidth: 1280,
  imageQuality: 86,
  withImages: true,
  // 上下文
  contextEntries: 3,
  subtitleWindowSec: 120,
  useSubtitles: true,
  asrFallback: false,
  // 输出
  style: 'liquid',
  islandAutoCollapseMs: 5000,
  apiKey: '',
  prompt: DEFAULT_PROMPT,
  ttsEnabled: false,
  ttsVoice: 'stella',
  // 内部
  sampleTickMs: 1000,
  bufferMax: 1200,
};

const API_BASE = 'https://api.deepseek.com';

/* ============================ 适配器：截图 ============================ */

/**
 * 帧捕获。三条路，按优先级：
 *  1. webview 的 webContents.capturePage()  —— B 站/在线视频，不打断播放
 *  2. <video> + canvas                      —— 本地文件
 *  3. 放弃，返回空
 */
class CaptureAdapter {
  constructor(plugin) {
    this.plugin = plugin;
    this.remote = null;
    try {
      // eslint-disable-next-line global-require
      this.remote = require('@electron/remote');
    } catch (_) {
      this.remote = null;
    }
  }

  /** 找到当前视图对应的 webview webContents */
  webContentsFor(view) {
    if (!this.remote) return null;
    const root = view && view.containerEl;
    if (!root) return null;
    const wv = root.querySelector('webview');
    if (!wv) return null;
    try {
      const id = wv.getWebContentsId ? wv.getWebContentsId() : null;
      if (id == null) return null;
      return this.remote.webContents.fromId(id) || null;
    } catch (_) {
      return null;
    }
  }

  /** 截一帧，返回 { dataUrl, width, height, ms, via } 或 null */
  async grab(view, opts = {}) {
    const t0 = Date.now();
    const wc = this.webContentsFor(view);
    if (wc) {
      try {
        const img = await wc.capturePage();
        if (img && !img.isEmpty()) {
          const size = img.getSize();
          const scaled = this.fitImage(img, opts.maxWidth || 1280);
          const buf = scaled.toJPEG(opts.quality || 86);
          return {
            dataUrl: `data:image/jpeg;base64,${Buffer.from(buf).toString('base64')}`,
            width: scaled.getSize().width,
            height: scaled.getSize().height,
            rawWidth: size.width,
            rawHeight: size.height,
            bytes: buf.length,
            ms: Date.now() - t0,
            via: 'webview',
          };
        }
      } catch (e) {
        console.warn('[VM] capturePage 失败，回落', e);
      }
    }
    // 回落：本地 <video> + canvas
    const v = view && view.containerEl ? view.containerEl.querySelector('video') : null;
    if (v && v.videoWidth) {
      try {
        const maxW = opts.maxWidth || 1280;
        const scale = Math.min(1, maxW / v.videoWidth);
        const w = Math.max(2, Math.round(v.videoWidth * scale));
        const h = Math.max(2, Math.round(v.videoHeight * scale));
        const cv = document.createElement('canvas');
        cv.width = w;
        cv.height = h;
        cv.getContext('2d').drawImage(v, 0, 0, w, h);
        return {
          dataUrl: cv.toDataURL('image/jpeg', (opts.quality || 86) / 100),
          width: w,
          height: h,
          bytes: 0,
          ms: Date.now() - t0,
          via: 'canvas',
        };
      } catch (e) {
        console.warn('[VM] canvas 截帧失败', e);
      }
    }
    return null;
  }

  /** 裁掉浏览器边框：优先取视频区域（B 站播放器 16:9 居中） */
  fitImage(img, maxWidth) {
    const { width, height } = img.getSize();
    // 若高宽比异常（整页含侧栏），按 16:9 居中裁切
    const ratio = height / Math.max(1, width);
    let crop = img;
    if (ratio > 0.62 && ratio < 2.5) {
      // 整页截图，尝试居中裁 16:9
      const w = width;
      const h = Math.min(height, Math.round(width * 0.5625));
      const y = Math.max(0, Math.round((height - h) * 0.12));
      try {
        crop = img.crop({ x: 0, y, width: w, height: h });
      } catch (_) {
        crop = img;
      }
    }
    if (maxWidth && crop.getSize().width > maxWidth) {
      const r = maxWidth / crop.getSize().width;
      try {
        return crop.resize({ width: maxWidth, height: Math.round(crop.getSize().height * r), quality: 'good' });
      } catch (_) {
        return crop;
      }
    }
    return crop;
  }
}

/* ============================ 适配器：媒体信息 ============================ */

/** 从 MX 视图取时间轴、标题、来源 */
class MediaAdapter {
  constructor(plugin) {
    this.plugin = plugin;
  }

  isMediaView(view) {
    if (!view) return false;
    const type = typeof view.getViewType === 'function' ? view.getViewType() : '';
    // mx-url / mx-file：MX 媒体笔记视图（带 file，可写笔记）
    // webviewer：Obsidian 内建网页浏览器（有 url，需另建笔记）
    if (type === 'mx-url' || type === 'mx-file' || type === 'webviewer') return true;
    const root = view.containerEl;
    return Boolean(root && root.querySelector && (root.querySelector('webview') || root.querySelector('video')));
  }

  /** 时间点（秒）。优先 MX service，其次 webview 内 video，再次本地 video */
  async currentTime(view) {
    // 1) 本地 <video>（mx-file）
    const v = view.containerEl && view.containerEl.querySelector('video');
    if (v && Number.isFinite(v.currentTime) && v.readyState > 0) return v.currentTime;

    // 2) MX service
    try {
      const svc = view.service;
      if (svc && typeof svc.getCurrentTime === 'function') {
        const t = await svc.getCurrentTime();
        if (Number.isFinite(t)) return t;
      }
    } catch (_) {}

    // 3) webview 内取（B 站）
    const remote = this.plugin.capture.remote;
    if (remote) {
      const wc = this.plugin.capture.webContentsFor(view);
      if (wc) {
        try {
          const r = await wc.executeJavaScript(
            '(function(){var v=document.querySelector("video");return v&&isFinite(v.currentTime)?v.currentTime:-1})()',
          );
          if (Number.isFinite(r) && r >= 0) return r;
        } catch (_) {}
      }
    }
    return null;
  }

  /** 是否在播放 */
  async isPlaying(view) {
    const v = view.containerEl && view.containerEl.querySelector('video');
    if (v && v.readyState > 0) return !v.paused && !v.ended;
    const remote = this.plugin.capture.remote;
    if (remote) {
      const wc = this.plugin.capture.webContentsFor(view);
      if (wc) {
        try {
          const r = await wc.executeJavaScript(
            '(function(){var v=document.querySelector("video");return v?(v.paused?0:1):2})()',
          );
          if (r === 0) return false;
          if (r === 1) return true;
        } catch (_) {}
      }
    }
    return false;
  }

  /** 总时长（秒），用于顶部进度线 */
  async durationOf(view) {
    const v = view.containerEl && view.containerEl.querySelector('video');
    if (v && Number.isFinite(v.duration) && v.duration > 0) return v.duration;
    const remote = this.plugin.capture.remote;
    if (remote) {
      const wc = this.plugin.capture.webContentsFor(view);
      if (wc) {
        try {
          const d = await wc.executeJavaScript(
            '(function(){var v=document.querySelector("video");return v&&isFinite(v.duration)?v.duration:0})()',
          );
          if (Number.isFinite(d) && d > 0) return d;
        } catch (_) {}
      }
    }
    return 0;
  }

  meta(view) {
    const file = view.file || null;
    const fm = file ? this.plugin.app.metadataCache.getFileCache(file)?.frontmatter || {} : {};

    // 来源 URL 三级回落：frontmatter → webview 的 src → webviewer 视图的 url
    let src = fm.video || fm.media || fm.src || '';
    if (!src) {
      const wv = view.containerEl && view.containerEl.querySelector('webview');
      if (wv) src = wv.getAttribute('src') || wv.src || '';
    }
    if (!src && typeof view.url === 'string') src = view.url;

    // 标题三级回落
    let title = fm.title || '';
    if (!title && view.title) title = typeof view.title === 'string' ? view.title : '';
    if (!title && file) title = file.basename;
    if (!title) title = L.cleanSourceUrl(src) || '未命名视频';

    return {
      file,
      title: String(title).slice(0, 200),
      video: L.cleanSourceUrl(src),
      uid: fm['mx-uid'] || '',
      duration: Number(fm.duration) || 0,
    };
  }

  /**
   * 拿到可写的笔记文件。
   * mx-* 视图自带 file；webviewer 没有，需要按视频标题新建或复用。
   */
  async noteFileFor(view) {
    const m = this.meta(view);
    if (m.file) return m.file;

    const folder = this.plugin.settings.noteFolder || 'Media Notes';
    const safe = String(m.title || 'Video')
      .replace(/[\\/:*?"<>|#^[\]]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'Video';
    const path = `${folder}/${safe}.md`;

    const existing = this.plugin.app.vault.getAbstractFileByPath(path);
    if (existing) return existing;

    const body = [
      '---',
      `title: ${safe}`,
      `video: ${m.video}`,
      `created: ${new Date().toISOString().slice(0, 19).replace('T', ' ')}`,
      '---',
      '',
    ].join('\n');
    await this.plugin.app.vault.create(path, body);
    return this.plugin.app.vault.getAbstractFileByPath(path);
  }

  /** 字幕 cue：MX 渲染的 DOM -> <track> -> webview 内 textTracks */
  async cues(view) {
    const root = view.containerEl;
    const out = [];

    if (root) {
      root.querySelectorAll('[data-part="cue"][data-start]').forEach((el) => {
        const st = Number(el.getAttribute('data-start'));
        const tx = (el.textContent || '').trim();
        if (Number.isFinite(st) && tx) out.push({ start: st, text: tx });
      });
      if (out.length) return out;

      for (const el of root.querySelectorAll('track[kind="subtitles"],track[kind="captions"]')) {
        const tr = el.track;
        if (!tr) continue;
        try {
          if (tr.mode === 'disabled') tr.mode = 'hidden';
          const cs = tr.cues;
          if (!cs) continue;
          for (let i = 0; i < cs.length; i += 1) {
            if (cs[i] && cs[i].text) out.push({ start: cs[i].startTime, text: String(cs[i].text).replace(/<[^>]+>/g, '') });
          }
        } catch (_) {}
        if (out.length) return out;
      }
    }

    // B 站：在 webview 内读 textTracks
    const remote = this.plugin.capture.remote;
    if (remote) {
      const wc = this.plugin.capture.webContentsFor(view);
      if (wc) {
        try {
          const arr = await wc.executeJavaScript(`(function(){
            var v=document.querySelector('video'); if(!v) return [];
            var res=[];
            for(var i=0;i<v.textTracks.length;i++){
              var t=v.textTracks[i];
              if(!t.cues) continue;
              for(var j=0;j<t.cues.length;j++){ res.push({start:t.cues[j].startTime,text:t.cues[j].text.replace(/<[^>]+>/g,'')}) }
            }
            return res;
          })()`);
          if (Array.isArray(arr)) {
            arr.forEach((c) => {
              if (Number.isFinite(c.start) && c.text) out.push({ start: c.start, text: c.text });
            });
          }
        } catch (_) {}
      }
    }
    return out;
  }
}

/* ============================ 适配器：模型 ============================ */

class ModelAdapter {
  constructor(plugin) {
    this.plugin = plugin;
  }

  key() {
    return String(this.plugin.settings.apiKey || '').trim();
  }

  requireKey() {
    if (!this.key()) throw new Error('未填写 DeepSeek API Key（设置 → Video Margin）');
  }

  async post(path, body, timeoutMs = 90000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.key()}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${raw.slice(0, 160)}`);
      return JSON.parse(raw);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 生成一段笔记。
   * @param {{frames:Array, subtitle:string, from:number, at:number, context:string, title:string}} p
   */
  async generate(p) {
    this.requireKey();
    const s = this.plugin.settings;
    const withImages = s.withImages && p.frames.length > 0 && s.model !== 'deepseek-v4-pro';

    const text = [
      `视频：${p.title}`,
      `片段：${L.formatTime(p.from)} – ${L.formatTime(p.at)}`,
      p.context ? `上文已有笔记（不要重复）：\n${p.context}` : '上文没有笔记。',
      `字幕：${p.subtitle ? p.subtitle.slice(0, 6000) : '（本段无字幕）'}`,
      `截图：${withImages ? p.frames.length : 0} 张，按时间先后排列。`,
      '',
      '写这一段的随堂笔记。',
    ].join('\n');

    const content = [{ type: 'text', text }];
    if (withImages) {
      for (const f of p.frames) {
        content.push({ type: 'image_url', image_url: { url: f.dataUrl, detail: s.detail } });
      }
    }

    const body = {
      model: s.model,
      messages: [
        // 系统提示词恒定 → 命中磁盘上下文缓存
        { role: 'system', content: s.prompt },
        { role: 'user', content },
      ],
      max_tokens: 900,
      stream: false,
    };

    // 思考模式：none 表示关闭
    if (s.effort === 'none') body.thinking = { type: 'disabled' };
    else {
      body.thinking = { type: 'enabled' };
      body.reasoning_effort = s.effort;
    }
    if (s.effort === 'none') body.temperature = 0.3; // 关闭思考时才允许温度

    const data = await this.post('/chat/completions', body);
    this.plugin.lastUsage = data.usage || null;
    const out = data?.choices?.[0]?.message?.content || '';
    if (!out.trim()) throw new Error('模型返回为空');
    return L.sanitizeModelText(out);
  }

  async asr(wavBlob) {
    this.requireKey();
    const fd = new FormData();
    fd.append('file', wavBlob, 'seg.wav');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    try {
      const res = await fetch(`${API_BASE}/v1/tools/asr`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.key()}` },
        body: fd,
        signal: ctrl.signal,
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(`ASR ${res.status} ${raw.slice(0, 120)}`);
      return JSON.parse(raw).text || '';
    } finally {
      clearTimeout(timer);
    }
  }

  async tts(text, voice) {
    this.requireKey();
    const res = await fetch(`${API_BASE}/v1/tools/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.key()}` },
      body: JSON.stringify({ text, voice_id: voice || 'stella', format: 'wav' }),
    });
    if (!res.ok) throw new Error(`TTS ${res.status}`);
    return res.arrayBuffer();
  }

  async ping() {
    this.requireKey();
    const d = await this.post(
      '/chat/completions',
      { model: 'deepseek-flash', messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, thinking: { type: 'disabled' } },
      30000,
    );
    return d.usage || {};
  }
}

/* ============================ 插件 ============================ */

class VideoMarginPlugin extends Plugin {
  async onload() {
    const saved = await this.loadData();
    this.settings = Object.assign({}, DEFAULTS, saved || {});
    if (!saved) await this.saveData(this.settings);

    this.capture = new CaptureAdapter(this);
    this.media = new MediaAdapter(this);
    this.model = new ModelAdapter(this);
    this.sessions = new Map();
    this.audio = null;
    this.lastUsage = null;

    this.addSettingTab(new VMSettingTab(this));
    this.registerCommands();

    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.sync()));
    this.registerEvent(this.app.workspace.on('layout-change', () => this.sync()));
    this.registerInterval(window.setInterval(() => this.tick(), 1000));
    this.app.workspace.onLayoutReady(() => this.sync());
  }

  onunload() {
    for (const s of this.sessions.values()) this.destroy(s);
    this.sessions.clear();
    if (this.audio) this.audio.pause();
    document.querySelectorAll('.vm-dock,.vm-island,.vm-panel').forEach((e) => e.remove());
    document.querySelectorAll('.vm-host').forEach((e) => e.classList.remove('vm-host'));
  }

  /* ---------------- 命令 ---------------- */
  registerCommands() {
    const when = (fn) => (checking) => {
      const v = this.activeView();
      if (!v) return false;
      if (!checking) fn(this.sessionFor(v), v);
      return true;
    };

    this.addCommand({ id: 'toggle', name: '开关随堂笔记', checkCallback: when((s) => this.toggle(s)) });
    this.addCommand({ id: 'capture-once', name: '立即记一条', checkCallback: when((s) => this.step(s, { force: true })) });
    this.addCommand({ id: 'dump-subtitles', name: '写入整段字幕', checkCallback: when((s, v) => this.dumpSubtitles(v)) });
    this.addCommand({ id: 'tidy-note', name: '整理本篇笔记（去重、统一结构）', checkCallback: when((s) => this.tidy(s)) });
    this.addCommand({ id: 'test-connection', name: '测试 DeepSeek 连接', callback: () => this.ping() });
  }

  activeView() {
    const v = this.app.workspace.activeLeaf?.view;
    return this.media.isMediaView(v) ? v : null;
  }

  /* ---------------- 会话 ---------------- */
  sessionFor(view) {
    const id = view.leaf?.id || view.containerEl?.id || 'leaf';
    let s = this.sessions.get(id);
    if (!s) {
      s = {
        id,
        view,
        enabled: false,
        state: 'idle',
        label: '',
        lastAt: null,
        lastSample: -Infinity,
        pending: false,
        frames: [],
        cues: [],
        cuesAt: 0,
        retries: 0,
        dock: null,
        island: null,
        panel: null,
        collapsed: false,
        collapseTimer: null,
      };
      this.sessions.set(id, s);
    }
    s.view = view;
    return s;
  }

  destroy(s) {
    s.enabled = false;
    clearTimeout(s.collapseTimer);
    s.bar?.remove();
    try { s.ro?.disconnect() } catch (_) {}
    s.panel?.remove();
    s.view?.containerEl?.classList.remove('vm-host');
    s.frames = [];
  }

  /* ---------------- UI 同步 ---------------- */
  /** 扫描工作区里所有媒体视图（不只活动 leaf） */
  allMediaViews() {
    const out = [];
    for (const type of ['mx-url', 'mx-file', 'webviewer']) {
      let leaves = [];
      try {
        leaves = this.app.workspace.getLeavesOfType(type) || [];
      } catch (_) {}
      for (const leaf of leaves) {
        const v = leaf && leaf.view;
        if (v && this.media.isMediaView(v)) out.push(v);
      }
    }
    // 兜底：直接扫描 DOM，覆盖上面没枚举到的自定义视图
    document.querySelectorAll('.workspace-leaf-content').forEach((el) => {
      if (!el.querySelector('webview,video')) return;
      const leaf = this.app.workspace.getLeafById?.(el.dataset.id) || null;
      const v = el.__vmView || (leaf && leaf.view);
      if (v && !out.includes(v)) out.push(v);
    });
    return out;
  }

  sync() {
    const views = this.allMediaViews();
    const seen = new Set();
    for (const view of views) {
      const s = this.sessionFor(view);
      seen.add(s.id);
      if (!s.bar || !s.bar.isConnected) this.mount(s);
      this.paint(s);
    }
    for (const [id, s] of [...this.sessions]) {
      if (seen.has(id) || s.enabled) continue;
      this.destroy(s);
      this.sessions.delete(id);
    }
  }

  /**
   * 挂载 UI：全部控件合并成「顶部一行」。
   * 直接放进 .view-header-always-show（如果存在），否则浮在视图顶部。
   */
  mount(s) {
    const host = s.view.containerEl;
    host.classList.add('vm-host');

    // 顶部标题栏是 Obsidian 的固定区，把工具栏塞进去最稳
    const header = host.querySelector('.view-header');
    const bar = document.createElement('div');
    bar.className = 'vm-bar';
    bar.dataset.style = this.settings.style;
    bar.dataset.state = 'idle';

    /* 主开关 */
    const sw = document.createElement('button');
    sw.className = 'vm-switch';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', 'false');
    sw.setAttribute('aria-label', '跟随笔记开关');
    sw.onclick = (e) => {
      e.stopPropagation();
      this.toggle(s);
    };

    /* 状态文字 */
    const status = document.createElement('span');
    status.className = 'vm-status';
    status.textContent = '未开启';

    /* 时间轴进度点 */
    const orb = document.createElement('span');
    orb.className = 'vm-orb';

    /* 分隔线 */
    const sep = () => {
      const d = document.createElement('i');
      d.className = 'vm-sep';
      return d;
    };

    /* 分组容器 */
    const group = (...kids) => {
      const g = document.createElement('span');
      g.className = 'vm-group';
      g.append(...kids);
      return g;
    };

    /*
     * 图标：Lucide 线性图标（24×24 viewBox / stroke 2 / currentColor），
     * 与 Obsidian 自身图标体系一致，小尺寸渲染清晰。
     */
    const svgIcon = (paths) =>
      `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
    const ICONS = {
      capture: svgIcon('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>'),
      tidy: svgIcon('<path d="M4 7h16M4 12h10M4 17h13"/>'),
      settings: svgIcon('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
    };

    /* 图标按钮（44 高点击区 / 36 视觉尺寸） */
    const icon = (glyph, tip, fn) => {
      const b = document.createElement('button');
      b.className = 'vm-ibtn';
      b.innerHTML = glyph;
      b.title = tip;
      b.setAttribute('aria-label', tip);
      b.onclick = (e) => {
        e.stopPropagation();
        fn();
      };
      return b;
    };

    /* 行内数字（间隔） */
    const stepper = () => {
      const wrap = document.createElement('span');
      wrap.className = 'vm-step';
      const minus = document.createElement('button');
      minus.className = 'vm-ibtn vm-step-btn';
      minus.textContent = '−';
      minus.title = '减少间隔';
      const val = document.createElement('span');
      val.className = 'vm-step-val';
      val.textContent = `${this.settings.intervalSec}s`;
      val.title = '点数字循环预设';
      const plus = document.createElement('button');
      plus.className = 'vm-ibtn vm-step-btn';
      plus.textContent = '+';
      plus.title = '增加间隔';

      const apply = async (v) => {
        const next = GLASS.clamp(Math.round(v / 5) * 5, 15, 300);
        this.settings.intervalSec = next;
        val.textContent = `${next}s`;
        await this.saveData(this.settings);
      };
      minus.onclick = async (e) => {
        e.stopPropagation();
        await apply(this.settings.intervalSec - 5);
      };
      plus.onclick = async (e) => {
        e.stopPropagation();
        await apply(this.settings.intervalSec + 5);
      };
      val.onclick = async (e) => {
        e.stopPropagation();
        const presets = [15, 30, 45, 60, 90, 120, 180, 300];
        const i = presets.indexOf(this.settings.intervalSec);
        await apply(presets[(i + 1) % presets.length]);
      };
      wrap.append(minus, val, plus);
      return wrap;
    };

    bar.append(
      group(sw, orb, status),
      sep(),
      group(stepper()),
      sep(),
      group(
        icon(ICONS.capture, '立即记一条', () => this.step(s, { force: true })),
        icon(ICONS.tidy, '整理本篇（去重、统一结构）', () => this.tidy(s)),
        icon(ICONS.settings, '设置', () => this.togglePanel(s)),
      ),
    );

    s.bar = bar;
    s.stepperEl = bar.querySelector('.vm-step-val');

    /*
     * 关键：标题栏是纯色（浅色主题为白），玻璃叠在纯色上等于看不见。
     * 所以把工具栏「浮」到视频上方并居中——折射才有内容可折。
     */
    const overlay = this.settings.barOverlay !== false;
    this.applyLayout(s, overlay);
    s.overlay = overlay;

    /* 折射过滤器就绪后套上 */
    this.applyGlass(s);

    /* 鼠标跟随高光：光斑跟着指针在玻璃里移动（Apple 的动态响应） */
    bar.addEventListener('pointermove', (e) => {
      const r = bar.getBoundingClientRect();
      const x = ((e.clientX - r.left) / Math.max(1, r.width)) * 100;
      const y = ((e.clientY - r.top) / Math.max(1, r.height)) * 100;
      bar.style.setProperty('--vm-mx', `${x}%`);
      bar.style.setProperty('--vm-my', `${y}%`);
    });
    bar.addEventListener('pointerleave', () => {
      bar.style.setProperty('--vm-mx', '50%');
      bar.style.setProperty('--vm-my', '0%');
    });

    // 布局变化时重算位移图（宽高变化折射要重画）
    if (s.ro) s.ro.disconnect();
    try {
      s.ro = new ResizeObserver(() => this.applyGlass(s));
      s.ro.observe(bar);
    } catch (_) {}
  }

  /** 悬浮 / 嵌入标题栏 两种布局 */
  applyLayout(s, overlay) {
    const bar = s.bar;
    const host = s.view.containerEl;
    if (!bar || !host) return;

    if (overlay) {
      /*
       * 浮层必须进 .view-content（它是定位上下文且被视频填满），
       * 挂到 .workspace-leaf-content 会因为 contentEl 不是 offsetParent 而尺寸为 0。
       */
      const content = host.querySelector('.view-content') || host;
      if (bar.parentElement !== content) content.appendChild(bar);
      bar.classList.add('vm-bar-overlay');
      bar.classList.remove('vm-bar-inheader');
      // 确保容器是定位上下文
      try {
        if (getComputedStyle(content).position === 'static') content.style.position = 'relative';
      } catch (_) {}
    } else {
      const header = host.querySelector('.view-header');
      if (header) {
        header.appendChild(bar);
        bar.classList.add('vm-bar-inheader');
      }
      bar.classList.remove('vm-bar-overlay');
    }
  }

  /** 生成/更新该工具栏的折射位移图并套用 */
  applyGlass(s) {
    const bar = s.bar;
    if (!bar) return;
    if (this.settings.style !== 'liquid') {
      bar.style.backdropFilter = '';
      bar.style.webkitBackdropFilter = '';
      bar.style.removeProperty('--vm-specular');
      return;
    }
    const rect = bar.getBoundingClientRect();
    const w = Math.max(80, Math.round(rect.width));
    const h = Math.max(24, Math.round(rect.height));
    // 尺寸没变就跳过，避免每帧重画 canvas
    const key = `${w}x${h}`;
    if (s.glassKey === key) return;
    s.glassKey = key;

    const radius = Math.min(h / 2, 18);
    // SVG id 必须以字母开头，且只用安全字符
    const id = `vmg${String(s.id).replace(/[^a-zA-Z0-9]/g, '')}`;
    const map = GLASS.displacementMap(w, h, radius, 24, Math.min(h * 0.9, 22));
    const spec = GLASS.specularMap(w, h, radius);
    GLASS.ensureFilter(id, map, 34, 0.06);

    bar.style.backdropFilter = `url(#${id}) blur(3px) saturate(180%) brightness(1.06)`;
    bar.style.webkitBackdropFilter = `url(#${id}) blur(3px) saturate(180%) brightness(1.06)`;
    bar.style.setProperty('--vm-specular', `url(${spec})`);
    bar.classList.add('vm-glass-on');
  }

  paint(s) {
    const bar = s.bar;
    if (!bar) return;
    bar.dataset.style = this.settings.style;
    bar.dataset.state = s.enabled ? s.state : 'idle';
    bar.querySelector('.vm-switch')?.setAttribute('aria-checked', String(s.enabled));

    const st = bar.querySelector('.vm-status');
    if (st) {
      st.textContent = s.label || (s.enabled ? '已开启' : '未开启');
    }
    if (s.stepperEl) s.stepperEl.textContent = `${this.settings.intervalSec}s`;

    // 进度条：把当前播放进度画成底部细线
    const prog = bar.querySelector('.vm-progress');
    if (prog) {
      const d = s.duration || 0;
      const t = s.now || 0;
      prog.style.transform = `scaleX(${d > 0 ? Math.min(1, t / d) : 0})`;
    }
    if (s.panel) s.panel.dataset.style = this.settings.style;
  }
  toggle(s) {
    if (s.enabled) this.stop(s);
    else this.start(s);
  }

  start(s) {
    s.enabled = true;
    s.state = 'rec';
    s.retries = 0;
    s.frames = [];
    s.lastAt = null;
    s.lastSample = -Infinity;
    s.label = '已开启';
    new Notice(`Video Margin 已开启：每 ${this.settings.intervalSec} 秒一条`);
  }

  stop(s) {
    s.enabled = false;
    s.state = 'idle';
    s.label = '已停止';
    s.frames = [];
    clearTimeout(s.collapseTimer);
    this.paint(s);
    new Notice('Video Margin 已停止');
  }

  /* ---------------- 主循环 ---------------- */
  async tick() {
    for (const s of this.sessions.values()) {
      if (!s.enabled || s.pending) continue;
      const view = s.view;
      if (!view || !view.containerEl?.isConnected) continue;

      const playing = await this.media.isPlaying(view);
      if (!playing) {
        if (s.state !== 'paused') {
          s.state = 'paused';
          s.label = '播放已暂停';
          
          this.paint(s);
        }
        continue;
      }
      if (s.state === 'paused') {
        s.state = 'rec';
        s.label = '已恢复';
        this.paint(s);
      }

      const now = await this.media.currentTime(view);
      if (now == null) {
        s.label = '读不到时间轴';
        this.paint(s);
        continue;
      }

      // 采样（不 seek）
      if (now - s.lastSample >= this.settings.sampleTickMs / 1000) {
        s.lastSample = now;
        const shot = await this.capture.grab(view, {
          maxWidth: this.settings.frameMaxWidth,
          quality: this.settings.imageQuality,
        }).catch(() => null);
        if (shot) {
          s.frames.push({ t: now, dataUrl: shot.dataUrl });
          s.frames = L.keepLast(s.frames, this.settings.bufferMax);
          s.lastShot = shot;
        }
      }

      // 字幕
      if (this.settings.useSubtitles && Date.now() - s.cuesAt > 5000) {
        s.cuesAt = Date.now();
        this.media
          .cues(view)
          .then((c) => {
            if (c && c.length) s.cues = L.dedupeCues(c);
          })
          .catch(() => {});
      }

      // 到点
      if (s.lastAt == null) {
        s.lastAt = now;
        s.now = now;
        s.duration = await this.media.durationOf(view);
        s.label = `跟随中 · ${L.formatTime(now)}`;
        this.paint(s);
        continue;
      }
      s.now = now;
      if (now - s.lastAt >= this.settings.intervalSec) {
        this.step(s).catch((e) => console.error('[VM] step', e));
      }
    }
  }

  /* ---------------- 走一步 ---------------- */
  async step(s, { force = false } = {}) {
    if (s.pending) return;
    const view = s.view;
    const at = await this.media.currentTime(view);
    if (at == null) {
      new Notice('读不到播放时间');
      return;
    }
    if (!force && s.lastAt != null && at - s.lastAt < 3) return;

    const from = s.lastAt == null ? Math.max(0, at - this.settings.intervalSec) : s.lastAt;
    s.pending = true;
    s.lastAt = at;
    s.state = 'busy';
    s.label = `${L.formatTime(from)}–${L.formatTime(at)} 生成中`;
    this.paint(s);

    try {
      const frames = this.pickFrames(s, from, at);
      const subtitle = this.subtitleFor(s, from, at);
      const context = await this.contextOf(view, at);
      const text = await this.model.generate({
        frames,
        subtitle,
        from,
        at,
        context,
        title: this.media.meta(view).title,
      });
      await this.write(s, at, text);
      s.state = 'rec';
      s.retries = 0;
      s.label = `已记 ${L.formatTime(at)}`;
      this.speak(text).catch(() => {});
    } catch (e) {
      s.retries += 1;
      s.state = 'err';
      s.label = `失败：${this.short(e)}`;
      
      console.error('[VM]', e);
      if (s.retries === 1) new Notice(`生成失败：${this.short(e)}`, 7000);
    } finally {
      s.pending = false;
      this.paint(s);
    }
  }

  short(e) {
    const m = e instanceof Error ? e.message : String(e);
    return m.length > 40 ? `${m.slice(0, 40)}…` : m;
  }

  pickFrames(s, from, at) {
    const want = Math.max(1, Math.min(6, this.settings.captureFrames | 0));
    const inWin = s.frames.filter((f) => f.t >= from - 0.5 && f.t <= at + 0.5);
    const pool = inWin.length ? inWin : s.frames;
    if (!pool.length) return [];
    if (pool.length <= want) return pool.slice();
    const out = [];
    for (let i = 0; i < want; i += 1) out.push(pool[Math.round((i * (pool.length - 1)) / Math.max(1, want - 1))]);
    return out;
  }

  subtitleFor(s, from, at) {
    if (!this.settings.useSubtitles || !s.cues.length) return '';
    return L.sliceSubtitle(s.cues, from, at);
  }

  /** 取最近 N 条已有笔记作为上文，避免重复 */
  async contextOf(view, at) {
    const n = Math.max(0, Math.min(10, this.settings.contextEntries | 0));
    if (!n) return '';
    const file = await this.media.noteFileFor(view);
    if (!file) return '';
    const raw = await this.app.vault.read(file);
    const { blocks } = L.scanBlocks(raw);
    return blocks
      .filter((b) => b.sec < at - 1)
      .slice(-n)
      .map((b) => b.text.replace(/\n\s*/g, ' ').slice(0, 400))
      .join('\n');
  }

  /* ---------------- 写笔记 ---------------- */
  async write(s, atSec, markdown) {
    const view = s.view;
    const file = await this.media.noteFileFor(view);
    if (!file) throw new Error('无法确定目标笔记');

    const meta = this.media.meta(view);
    const link = meta.video ? L.timestampUrl(meta.video, atSec) : '';
    const head = link
      ? `- **${L.formatTime(atSec)}** [跳转](${link}) · ${L.VM_MARK}`
      : `- **${L.formatTime(atSec)}** ${L.VM_MARK}`;

    const editor = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
    if (editor && editor.file?.path === file.path) {
      const doc = editor.getValue();
      const r = L.upsertEntry(doc, atSec, markdown, { head });
      if (r.text !== doc) this.applyEditor(editor, r.text);
      return file;
    }
    const raw = await this.app.vault.read(file);
    const r = L.upsertEntry(raw, atSec, markdown, { head });
    if (r.text !== raw) await this.app.vault.modify(file, r.text);
    return file;
  }

  applyEditor(editor, text) {
    const cur = editor.getCursor();
    const off = editor.posToOffset(cur);
    try {
      editor.transaction({
        changes: [{ from: { line: 0, ch: 0 }, to: editor.offsetToPos(editor.getValue().length), text }],
        selection: { from: editor.offsetToPos(Math.min(off, text.length)) },
      });
    } catch (_) {
      editor.setValue(text);
    }
  }

  /** 整段字幕落盘 */
  async dumpSubtitles(view) {
    try {
      const cues = L.dedupeCues(await this.media.cues(view));
      if (!cues.length) {
        new Notice('没读到字幕：先在 MX 里启用该视频的字幕轨');
        return;
      }
      const file = await this.media.noteFileFor(view);
      if (!file) return;
      const lines = cues.sort((a, b) => a.start - b.start).map((c) => `- **${L.formatTime(c.start)}** ${c.text}`);
      const block = `\n## 全文\n\n${lines.join('\n')}\n`;
      const raw = await this.app.vault.read(file);
      const next = /^##\s*全文\s*$/m.test(raw)
        ? raw.replace(/##\s*全文[\s\S]*$/, block.trimStart())
        : `${raw.replace(/\s+$/, '')}\n${block}`;
      await this.app.vault.modify(file, next);
      new Notice(`已写入 ${cues.length} 条字幕`);
    } catch (e) {
      new Notice(`写字幕失败：${this.short(e)}`);
    }
  }

  /** 整理：让模型重写全部受管条目（去重、统一结构）。由用户手动触发。 */
  async tidy(s) {
    const view = s.view;
    const file = view ? await this.media.noteFileFor(view) : null;
    if (!file) return;
    const raw = await this.app.vault.read(file);
    const { blocks } = L.scanBlocks(raw);
    if (blocks.length < 2) {
      new Notice('条目太少，无需整理');
      return;
    }
    new Notice(`正在整理 ${blocks.length} 条…`);
    try {
      const meta = this.media.meta(view);
      const payload = blocks.map((b) => b.text).join('\n\n');
      const data = await this.model.post('/chat/completions', {
        model: this.pluginSafeModel(),
        messages: [
          { role: 'system', content: this.settings.prompt },
          {
            role: 'user',
            content: `下面是同一段视频的 ${blocks.length} 条随堂笔记。请合并去重、统一格式，保留全部时间戳与顺序。

要求：
- 保持 "- **mm:ss**" 开头的条目结构
- 删掉重复表述，合并同一知识点
- 公式用 $...$，表格用标准 Markdown
- 不要新增原文没有的内容

原文：
${payload}`,
          },
        ],
        max_tokens: 4000,
        thinking: { type: 'disabled' },
        temperature: 0.2,
      });
      const out = data?.choices?.[0]?.message?.content;
      if (!out || !out.trim()) throw new Error('整理结果为空');
      const cleaned = L.sanitizeModelText(out);
      await this.app.vault.modify(file, this.spliceTidy(raw, blocks, cleaned));
      new Notice('已整理本篇笔记');
    } catch (e) {
      new Notice(`整理失败：${this.short(e)}`, 7000);
    }
  }

  pluginSafeModel() {
    return this.settings.model === 'deepseek-v4-pro' ? 'deepseek-v4-pro' : 'deepseek-flash';
  }

  /** 用整理结果替换受管区段，保留前后手写内容 */
  spliceTidy(raw, blocks, cleaned) {
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    const before = lines.slice(0, blocks[0].start);
    const after = lines.slice(blocks[blocks.length - 1].end);
    return [...before, cleaned.trim(), ...after].join('\n');
  }

  /* ---------------- TTS ---------------- */
  async speak(text) {
    if (!this.settings.ttsEnabled || !text) return;
    const clean = text.replace(/[#*`>()[\]!|$\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 260);
    if (!clean) return;
    const buf = await this.model.tts(clean, this.settings.ttsVoice);
    const url = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    if (this.audio) {
      this.audio.pause();
      if (this.audio.src) URL.revokeObjectURL(this.audio.src);
    }
    this.audio = new Audio(url);
    this.audio.onended = () => URL.revokeObjectURL(url);
    await this.audio.play().catch(() => {});
  }

  /* ---------------- 测试 ---------------- */
  async ping() {
    try {
      const u = await this.model.ping();
      new Notice(`连接正常 · cache_hit=${u.prompt_cache_hit_tokens || 0}`, 6000);
    } catch (e) {
      new Notice(`连接失败：${this.short(e)}`, 8000);
    }
  }

  /* ---------------- 展开面板 ---------------- */
  togglePanel(s) {
    if (s.panel) {
      s.panel.remove();
      s.panel = null;
      return;
    }
    const p = document.createElement('div');
    p.className = 'vm-panel';
    p.dataset.style = this.settings.style;

    const hd = document.createElement('div');
    hd.className = 'vm-panel-title';
    hd.innerHTML = '<span>Video Margin</span>';
    const x = document.createElement('button');
    x.className = 'vm-icon-btn';
    x.textContent = '✕';
    x.onclick = () => this.togglePanel(s);
    hd.appendChild(x);
    p.appendChild(hd);

    const slider = (label, key, min, max, step, unit, fn) => {
      const row = document.createElement('div');
      row.className = 'vm-row';
      const l = document.createElement('label');
      l.textContent = label;
      const o = document.createElement('output');
      o.textContent = `${this.settings[key]}${unit || ''}`;
      row.append(l, o);
      const inp = document.createElement('input');
      inp.type = 'range';
      inp.className = 'vm-slider';
      inp.min = min;
      inp.max = max;
      inp.step = step;
      inp.value = this.settings[key];
      inp.oninput = () => {
        o.textContent = `${inp.value}${unit || ''}`;
      };
      inp.onchange = async () => {
        this.settings[key] = Number(inp.value);
        await this.saveData(this.settings);
        fn?.();
      };
      const wrap = document.createElement('div');
      wrap.append(row, inp);
      return wrap;
    };

    const select = (label, key, opts, fn) => {
      const row = document.createElement('div');
      row.className = 'vm-row';
      const l = document.createElement('label');
      l.textContent = label;
      const sel = document.createElement('select');
      sel.className = 'vm-select';
      for (const o of opts) {
        const e = document.createElement('option');
        e.value = o.id;
        e.textContent = o.label;
        if (this.settings[key] === o.id) e.selected = true;
        sel.appendChild(e);
      }
      sel.onchange = async () => {
        this.settings[key] = sel.value;
        await this.saveData(this.settings);
        fn?.();
      };
      row.append(l, sel);
      return row;
    };

    const toggle = (label, key) => {
      const row = document.createElement('div');
      row.className = 'vm-row';
      const l = document.createElement('label');
      l.textContent = label;
      const b = document.createElement('button');
      b.className = 'vm-switch';
      b.setAttribute('role', 'switch');
      b.setAttribute('aria-checked', String(!!this.settings[key]));
      b.onclick = async () => {
        this.settings[key] = !this.settings[key];
        b.setAttribute('aria-checked', String(!!this.settings[key]));
        await this.saveData(this.settings);
      };
      row.append(l, b);
      return row;
    };

    p.append(
      slider('间隔', 'intervalSec', 15, 300, 5, 's'),
      slider('截几张', 'captureFrames', 1, 4, 1, ''),
      select('视觉精度', 'detail', DETAILS),
      select('思考强度', 'effort', EFFORTS),
      toggle('带图片发送', 'withImages'),
      select('外观', 'style', STYLES, () => {
        p.dataset.style = this.settings.style;
        this.paint(s);
      }),
    );

    const row = document.createElement('div');
    row.className = 'vm-seg';
    const a = document.createElement('button');
    a.className = 'vm-btn';
    a.textContent = '立即记一条';
    a.onclick = () => this.step(s, { force: true });
    const b2 = document.createElement('button');
    b2.className = 'vm-btn';
    b2.textContent = '整理本篇';
    b2.onclick = () => this.tidy(s);
    row.append(a, b2);
    p.appendChild(row);

    const usage = document.createElement('div');
    usage.className = 'vm-note';
    const u = this.lastUsage;
    usage.textContent = u
      ? `上次：输入 ${u.prompt_tokens}（缓存命中 ${u.prompt_cache_hit_tokens}）/ 输出 ${u.completion_tokens}`
      : '截图取自 webview 的 capturePage，不打断播放。';
    p.appendChild(usage);

    s.view.containerEl.appendChild(p);
    s.panel = p;
  }
}

/* ============================ 设置页 ============================ */

class VMSettingTab extends PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  display() {
    const el = this.containerEl;
    el.empty();
    el.createEl('h2', { text: 'Video Margin' });
    el.createEl('p', {
      cls: 'setting-item-description',
      text: '截图走 webview 的 capturePage（应用内、不暂停播放）；正文由 DeepSeek 官方接口生成。',
    });

    new Setting(el)
      .setName('DeepSeek API Key')
      .setDesc('存在插件 data.json，仅本机。视觉 / ASR / TTS 共用。')
      .addText((t) => {
        t.inputEl.type = 'password';
        t.inputEl.style.width = '20em';
        t.setPlaceholder('sk-...')
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (v) => {
            this.plugin.settings.apiKey = v.trim();
            await this.plugin.saveData(this.plugin.settings);
          });
      })
      .addButton((b) => b.setButtonText('测试').onClick(() => this.plugin.ping()));

    /* ---- 发送时机 ---- */
    el.createEl('h3', { text: '发送' });

    new Setting(el)
      .setName('间隔（秒）')
      .setDesc('每多少秒生成一条笔记。')
      .addSlider((s) =>
        s.setLimits(15, 300, 5).setValue(this.plugin.settings.intervalSec).setDynamicTooltip().onChange(async (v) => {
          this.plugin.settings.intervalSec = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

    new Setting(el)
      .setName('每次截图数')
      .setDesc('一个间隔内送几帧。越多越慢越贵。')
      .addSlider((s) =>
        s.setLimits(1, 4, 1).setValue(this.plugin.settings.captureFrames).setDynamicTooltip().onChange(async (v) => {
          this.plugin.settings.captureFrames = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

    new Setting(el)
      .setName('发送图片')
      .setDesc('关闭后只依据字幕生成，省 token。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.withImages).onChange(async (v) => {
          this.plugin.settings.withImages = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

    /* ---- 模型 ---- */
    el.createEl('h3', { text: '模型' });

    new Setting(el)
      .setName('模型')
      .setDesc('只有 deepseek-flash 支持视觉；Pro 不支持图片。')
      .addDropdown((d) => {
        for (const m of MODELS) d.addOption(m.id, m.label);
        d.setValue(this.plugin.settings.model).onChange(async (v) => {
          this.plugin.settings.model = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    new Setting(el)
      .setName('视觉精度 detail')
      .setDesc('官方取值：low（缩到 512×512）/ high / original / auto。')
      .addDropdown((d) => {
        for (const x of DETAILS) d.addOption(x.id, x.label);
        d.setValue(this.plugin.settings.detail).onChange(async (v) => {
          this.plugin.settings.detail = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    new Setting(el)
      .setName('思考强度 reasoning_effort')
      .setDesc('官方取值：none（关闭）/ low / high / max。关闭最快，max 最准也最贵。')
      .addDropdown((d) => {
        for (const x of EFFORTS) d.addOption(x.id, x.label);
        d.setValue(this.plugin.settings.effort).onChange(async (v) => {
          this.plugin.settings.effort = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    /* ---- 上下文 ---- */
    el.createEl('h3', { text: '上下文' });

    new Setting(el)
      .setName('回传上文条目数')
      .setDesc('把最近几条笔记一起发给模型，避免重复。0 = 不回传（最省，但可能重复）。')
      .addSlider((s) =>
        s.setLimits(0, 10, 1).setValue(this.plugin.settings.contextEntries).setDynamicTooltip().onChange(async (v) => {
          this.plugin.settings.contextEntries = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

    new Setting(el)
      .setName('读取字幕')
      .setDesc('从 MX 已加载的字幕轨取文本。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.useSubtitles).onChange(async (v) => {
          this.plugin.settings.useSubtitles = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

    /* ---- 界面 ---- */
    el.createEl('h3', { text: '界面' });

    new Setting(el)
      .setName('外观')
      .setDesc('液态玻璃用 backdrop-filter；纯色更省性能。')
      .addDropdown((d) => {
        for (const s of STYLES) d.addOption(s.id, s.label);
        d.setValue(this.plugin.settings.style).onChange(async (v) => {
          this.plugin.settings.style = v;
          await this.plugin.saveData(this.plugin.settings);
          this.plugin.sync();
        });
      });

    new Setting(el)
      .setName('灵动岛自动收起（毫秒）')
      .setDesc('顶部栏显示这么多毫秒后缩成小球。')
      .addSlider((s) =>
        s
          .setLimits(1500, 15000, 500)
          .setValue(this.plugin.settings.islandAutoCollapseMs)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.islandAutoCollapseMs = v;
            await this.plugin.saveData(this.plugin.settings);
          }),
      );

    /* ---- 其它 ---- */
    el.createEl('h3', { text: '其它' });

    new Setting(el)
      .setName('写完朗读')
      .setDesc('用 DeepSeek TTS 念这一条要点。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.ttsEnabled).onChange(async (v) => {
          this.plugin.settings.ttsEnabled = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      )
      .addDropdown((d) => {
        for (const v of TTS_VOICES) d.addOption(v.id, v.label);
        d.setValue(this.plugin.settings.ttsVoice).onChange(async (v) => {
          this.plugin.settings.ttsVoice = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    new Setting(el)
      .setName('提示词')
      .setDesc('决定笔记结构与公式/表格格式。保持稳定有利于命中上下文缓存。')
      .addTextArea((t) => {
        t.inputEl.rows = 14;
        t.inputEl.style.width = '100%';
        t.inputEl.style.fontFamily = 'var(--font-monospace)';
        t.setValue(this.plugin.settings.prompt).onChange(async (v) => {
          this.plugin.settings.prompt = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    el.createEl('p', {
      cls: 'setting-item-description',
      text: '用法：在 MX 里打开视频 → 底部胶囊点开关 → 播放。「整理本篇」不会自动跑，只在点按钮时执行。',
    });
  }
}

module.exports = VideoMarginPlugin;
