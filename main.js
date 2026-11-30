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

const { Plugin, PluginSettingTab, Setting, Notice, MarkdownView } = require('obsidian');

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
  apiKey: '',
  prompt: DEFAULT_PROMPT,
  ttsEnabled: false,
  ttsVoice: 'stella',
  // 内部
  sampleTickMs: 1000,
  bufferMax: 1200,
};

const API_BASE = 'https://api.deepseek.com';

/**
 * Fairy H.D.D 眼睛图标（绝区零）。
 *
 * 素材：dsh-fairy-zzz-for-jediliu（MIT, Copyright 2026 Chengzhibense），
 *       https://github.com/jediliu005/dsh-fairy-zzz-for-jediliu/blob/main/icon.svg
 * 上游 Fairy-DSH 为 Apache-2.0；Fairy / 绝区零 的角色与商标归原权利人。
 * 这里只保留眼睛几何与配色，去掉背景矩形与光晕，交给 CSS 控制开合。
 *
 * 同一页可能有多个工具栏，gradient id 必须带后缀，否则互相覆盖。
 */
function fairyEye(suffix) {
  const sfx = String(suffix || 'x');
  const g = (n) => `vmf-${n}-${sfx}`;
  return `<svg class="vm-eye" viewBox="0 0 64 64" width="22" height="22" aria-hidden="true">
  <defs>
    <linearGradient id="${g('disc')}" x1="0.5" y1="0" x2="0.5" y2="1">
      <stop offset="0" stop-color="#3248d6"/>
      <stop offset="0.55" stop-color="#2938c0"/>
      <stop offset="1" stop-color="#222f9d"/>
    </linearGradient>
    <linearGradient id="${g('plate')}" x1="0.3" y1="0.15" x2="0.7" y2="1">
      <stop offset="0" stop-color="#363a86"/>
      <stop offset="1" stop-color="#2a2d70"/>
    </linearGradient>
    <radialGradient id="${g('white')}" cx="0.5" cy="0.35" r="0.75">
      <stop offset="0" stop-color="#fbfcff"/>
      <stop offset="0.6" stop-color="#eef0f6"/>
      <stop offset="1" stop-color="#e3e7f3"/>
    </radialGradient>
    <radialGradient id="${g('iris')}" cx="0.5" cy="0.34" r="0.72">
      <stop offset="0" stop-color="#5494d8"/>
      <stop offset="0.45" stop-color="#2f74c9"/>
      <stop offset="1" stop-color="#3f84cf"/>
    </radialGradient>
    <radialGradient id="${g('pupil')}" cx="0.42" cy="0.3" r="0.85">
      <stop offset="0" stop-color="#34357f"/>
      <stop offset="1" stop-color="#292a6d"/>
    </radialGradient>
  </defs>
  <g transform="translate(32 32)">
    <circle class="vm-eye-halo" r="30.5" fill="none" stroke="currentColor" stroke-opacity="0.55" stroke-width="2.4"/>
    <circle r="25.5" fill="url(#${g('disc')})" stroke="#eef4ff" stroke-width="0.9"/>
    <g transform="rotate(45)">
      <rect x="-18.4" y="-18.4" width="36.8" height="36.8" rx="13" fill="url(#${g('plate')})" opacity="0.95"/>
    </g>
    <g class="vm-eye-lid">
      <circle r="17" fill="url(#${g('white')})"/>
      <circle r="11.5" fill="url(#${g('iris')})" stroke="#7fb0dd" stroke-opacity="0.5" stroke-width="0.6"/>
      <circle r="6.2" fill="url(#${g('pupil')})"/>
      <circle cx="4.6" cy="5.2" r="3.1" fill="#ffffff"/>
    </g>
  </g>
</svg>`;
}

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
          // 留住原始 NativeImage：UI 采样背景亮度要用真实像素，不是容器色
          this.lastImg = scaled;
          return {
            img: scaled,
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
   * 拿到可写的笔记文件 —— 必须和 Media Extended 用同一篇。
   *
   * 匹配顺序（先准后宽）：
   *   1. 视图自带 file（mx-url / mx-file 视图）
   *   2. 全库按 frontmatter 的 video / media / src 匹配同一个视频（B 站按 BV 号）
   *   3. 全库按 mx-uid 匹配
   *   4. 同名文件
   *   5. 都没有才新建，且落在已有媒体笔记最密集的目录里
   */
  async noteFileFor(view) {
    const m = this.meta(view);
    if (m.file) return m.file;

    const key = L.videoKey(m.video);
    const cached = this._noteCache && this._noteCache.get(key);
    if (cached && this.plugin.app.vault.getAbstractFileByPath(cached)) {
      return this.plugin.app.vault.getAbstractFileByPath(cached);
    }

    const found = this.findMediaNote(key, m);
    if (found) {
      this.remember(key, found.path);
      return found;
    }

    const file = await this.createMediaNote(view, m);
    if (file) this.remember(key, file.path);
    return file;
  }

  remember(key, path) {
    if (!key) return;
    if (!this._noteCache) this._noteCache = new Map();
    this._noteCache.set(key, path);
  }

  /**
   * 在库里找同一个视频的既有媒体笔记。
   *
   * 匹配用宽松 key（忽略分 P），这样同一门课的各 P 能落到相近位置；
   * 但**必须有媒体笔记的凭据**才允许写入 —— 光凭 frontmatter 里提到同一个
   * 视频 URL 就当成目标，会把条目插进"待看清单""课程表"这类普通笔记。
   *
   * 凭据二选一：有 mx-uid，或正文里有能被识别的条目。
   */
  findMediaNote(key, m) {
    const app = this.plugin.app;
    const files = app.vault.getMarkdownFiles();
    const uid = m.uid;
    const loose = L.videoKeyLoose(m.video);
    let best = null;

    for (const f of files) {
      const cache = app.metadataCache.getFileCache(f);
      const fm = cache?.frontmatter;
      if (!fm) continue;

      const isMedia = Boolean(fm['mx-uid']) || Number(fm.duration) > 0;
      if (!isMedia) continue; // 普通笔记即便提到同一个视频也不碰

      let score = 0;
      if (uid && fm['mx-uid'] === uid) score = 3;
      else if (loose && L.videoKeyLoose(fm.video || fm.media || fm.src || '') === loose) score = 2;
      if (score > 0) {
        // 同一分 P 优先（完整 key 相等再加一分）
        if (key && L.videoKey(fm.video || fm.media || fm.src || '') === key) score += 1;
        if (Number(fm.duration) > 0) score += 0.5;
        if (!best || score > best.score) best = { file: f, score };
      }
    }
    return best ? best.file : null;
  }

  /**
   * 新建媒体笔记。放在已有媒体笔记最多的目录里，
   * 而不是插件自己拍一个固定目录 —— 否则又会和 MX 分家。
   */
  async createMediaNote(view, m) {
    const folder = this.pickNoteFolder();
    const safe =
      String(m.title || 'Video')
        .replace(/[\\/:*?"<>|#^[\]]/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80) || 'Video';

    let path = `${folder}/${safe}.md`;
    const exists = this.plugin.app.vault.getAbstractFileByPath(path);
    if (exists) return exists;

    const body = [
      '---',
      `title: ${safe}`,
      `video: ${m.video}`,
      ...(m.duration ? [`duration: ${m.duration}`] : []),
      `created: ${new Date().toISOString().slice(0, 19).replace('T', ' ')}`,
      '---',
      '',
    ].join('\n');

    try {
      if (folder && !this.plugin.app.vault.getAbstractFileByPath(folder)) {
        await this.plugin.app.vault.createFolder(folder);
      }
    } catch (_) {}
    await this.plugin.app.vault.create(path, body);
    return this.plugin.app.vault.getAbstractFileByPath(path);
  }

  /** 选出放媒体笔记的目录：优先已存在的媒体笔记聚集地 */
  pickNoteFolder() {
    const configured = String(this.plugin.settings.noteFolder || '').trim();
    if (configured) return configured.replace(/^\/+|\/+$/g, '');

    const app = this.plugin.app;
    const tally = new Map();
    for (const f of app.vault.getMarkdownFiles()) {
      const fm = app.metadataCache.getFileCache(f)?.frontmatter;
      if (!fm) continue;
      if (!(fm['mx-uid'] || fm.video || fm.media)) continue;
      const dir = f.parent && f.parent.path !== '/' ? f.parent.path : '';
      tally.set(dir, (tally.get(dir) || 0) + 1);
    }
    let bestDir = 'Media Notes';
    let bestN = 0;
    for (const [dir, n] of tally) {
      if (n > bestN) {
        bestN = n;
        bestDir = dir || '';
      }
    }
    return bestDir;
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

/* ============================ 适配器：密钥库 ============================ */

/**
 * Obsidian 官方密钥库（app.secretStorage，落盘加密）。
 *
 * 为什么不用 data.json：
 *   data.json 是明文，任何插件、同步工具、备份都能读到。
 *   secretStorage.isEncryptionAvailable() 为 true 时由系统级加密保护。
 *
 * 降级策略（必须让人看见，不能假装加密）：
 *   本机不提供加密 → 回落 data.json 明文，并由 Settings.encrypted 标记，
 *   设置页据此显示明确警告。
 */
const SECRET_ID = 'video-margin-api-key';

class Secrets {
  constructor(plugin) {
    this.plugin = plugin;
    this.cached = '';
  }

  get store() {
    const ss = this.plugin.app?.secretStorage;
    return ss && typeof ss.getSecret === 'function' ? ss : null;
  }

  available() {
    return Boolean(this.store);
  }

  encrypted() {
    try {
      return Boolean(this.store && this.store.isEncryptionAvailable && this.store.isEncryptionAvailable());
    } catch (_) {
      return false;
    }
  }

  /** 读密钥库；结果缓存，供同步调用（fetch 头需要同步值） */
  load() {
    let v = '';
    try {
      v = String(this.store?.getSecret(SECRET_ID) || '').trim();
    } catch (_) {
      v = '';
    }
    this.cached = v;
    return v;
  }

  /** 当前生效的密钥：密钥库 → 明文回落 */
  current() {
    const secret = this.cached || this.load();
    return L.resolveKey({ secret, legacy: this.plugin.settings?.apiKey }) || '';
  }

  /**
   * 写入并回读校验。
   * 不校验的话，写失败会静默变成「填了却用不了」，等于把问题推迟到运行期。
   * @returns {{ok:boolean, error?:string}}
   */
  async set(value) {
    const v = String(value || '').trim();
    if (!v) return { ok: false, error: '空密钥' };
    const ss = this.store;
    if (!ss) return { ok: false, error: '本版本 Obsidian 未提供密钥库' };
    try {
      ss.setSecret(SECRET_ID, v);
    } catch (e) {
      return { ok: false, error: `写入密钥库失败：${e.message || e}` };
    }
    const back = this.load();
    if (back !== v) return { ok: false, error: '写入后回读不一致' };
    return { ok: true };
  }

  async clear() {
    try {
      this.store?.deleteSecret(SECRET_ID);
    } catch (_) {}
    this.cached = '';
  }
}

/* ============================ 适配器：模型 ============================ */

class ModelAdapter {
  constructor(plugin) {
    this.plugin = plugin;
  }

  key() {
    // 密钥库优先；data.json 明文只在未迁移时作为回落
    const v = this.plugin.secrets?.current?.();
    return String(v || '').trim();
  }

  requireKey() {
    if (!this.key()) throw new Error('未配置 API Key：设置 → Video Margin → 密钥');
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
      15000,
    );
    return d.usage || {};
  }

  /**
   * 快速连通性探针：比 ping 更短超时，用于「点开始前」的即时预检。
   * @returns {{ok:boolean, code:string, message:string}}
   */
  async probe() {
    try {
      if (!this.key()) return { ok: false, code: 'nokey', message: '未配置 API Key' };
      await this.post(
        '/chat/completions',
        { model: 'deepseek-flash', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, thinking: { type: 'disabled' } },
        5000,
      );
      return { ok: true, code: 'ok', message: '' };
    } catch (e) {
      const code = L.errorCode(e);
      const text =
        code === 'auth'
          ? 'API Key 被拒绝（401）'
          : code === 'quota'
            ? '额度或频率受限（429）'
            : code === 'timeout'
              ? '连接超时（5s）'
              : code === 'network'
                ? '网络不可达'
                : code === 'server'
                  ? '服务端错误'
                  : '连接失败';
      return { ok: false, code, message: text };
    }
  }
}

/* ============================ 插件 ============================ */

class VideoMarginPlugin extends Plugin {
  async onload() {
    const saved = await this.loadData();
    this.settings = Object.assign({}, DEFAULTS, saved || {});
    // 开关是运行时状态，不持久化：重载插件不该自己开始烧 API
    delete this.settings.enabled;
    this.secrets = new Secrets(this);
    await this.migrateKey();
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

  /**
   * 像 Media Extended 那样打开同一个视频的笔记：
   * 在右侧新建一个 Markdown 叶子（不动当前视频页），已有就切过去。
   */
  async openNoteFor(view, { focus = false } = {}) {
    let file = null;
    try {
      file = await this.media.noteFileFor(view);
    } catch (e) {
      console.warn('[VM] 打开笔记失败', e);
      return null;
    }
    if (!file) return null;

    const ws = this.app.workspace;
    // 这个文件已经在某个叶子开着 → 直接激活它
    const open = ws.getLeavesOfType('markdown').find((l) => l.view?.file?.path === file.path);
    if (open) {
      if (focus) ws.setActiveLeaf(open, { focus: true });
      return file;
    }

    try {
      const leaf = ws.getLeaf('split', 'vertical');
      await leaf.openFile(file, { active: focus });
      return file;
    } catch (e) {
      console.warn('[VM] 打开笔记叶子失败', e);
      return file;
    }
  }

  /**
   * 把旧的明文 apiKey 搬进密钥库，成功就抹掉明文。
   * 明文只在这个函数里短暂停留；失败则保留原值并记录，让用户能在设置页看到。
   */
  async migrateKey() {
    const legacy = String(this.settings.apiKey || '').trim();
    this.secrets.load();
    const inStore = this.secrets.cached;

    if (inStore) {
      // 密钥库已有值：明文是冗余副本，直接删
      if (legacy) {
        this.settings.apiKey = '';
        await this.saveData(this.settings);
      }
      return;
    }
    if (!legacy) return;

    const r = await this.secrets.set(legacy);
    if (r.ok) {
      this.settings.apiKey = '';
      await this.saveData(this.settings);
      console.log('[VM] 明文密钥已迁入密钥库并清除');
    } else {
      console.warn('[VM] 密钥迁移失败，暂留明文：', r.error);
    }
  }

  onunload() {
    for (const s of this.sessions.values()) this.destroy(s);
    this.sessions.clear();
    if (this.audio) this.audio.pause();
    document.querySelectorAll('.vm-panel').forEach((e) => e.remove());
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
      };
      this.sessions.set(id, s);
    }
    s.view = view;
    return s;
  }

  destroy(s) {
    s.runToken = (s.runToken || 0) + 1; // 作废在途的 start / step
    s.enabled = false;
    s.pending = false;
    clearTimeout(s.tweenRaf);
    if (s.tweenRaf) cancelAnimationFrame(s.tweenRaf);
    try { s.ro?.disconnect() } catch (_) {}
    s.bar?.remove();
    s.panel?.remove();
    s.view?.containerEl?.classList.remove('vm-host');
    // 释放帧缓冲：每帧是一张 JPEG dataURL，不清会一直驻留
    s.frames = [];
    s.lastShot = null;
    s.cues = [];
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
      if (seen.has(id)) continue;
      // 视图没了就回收，即使它还标记着 enabled。
      // 之前跳过 enabled 会话，会永久留下一条会话并让 1200 帧缓冲常驻内存。
      if (s.enabled) {
        new Notice('视频页已关闭，跟随笔记已停止', 3000);
      }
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

    /* 主开关：Fairy H.D.D 眼睛（绝区零）
       素材见 assets/fairy-eye.svg，来源 dsh-fairy-zzz-for-jediliu（MIT）。
       关闭时眼睛合上（只有一圈外环 + 一道眼线），开启时睁开并有呼吸光圈。 */
    const sw = document.createElement('button');
    sw.className = 'vm-rec';
    sw.type = 'button';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', 'false');
    sw.setAttribute('aria-label', '跟随笔记开关');
    sw.innerHTML = fairyEye(String(s.id || 'x').replace(/[^a-zA-Z0-9]/g, ''));
    sw.onclick = (e) => {
      e.stopPropagation();
      this.toggle(s);
    };

    /* 状态文字 */
    const status = document.createElement('span');
    status.className = 'vm-status';
    status.textContent = '未开启';

    /* 副标题（倒计时 / 上次记录），弱化显示 */
    const sub = document.createElement('span');
    sub.className = 'vm-sub';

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
      group(sw, orb, status, sub),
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
    s.statusEl = status;
    s.subEl = sub;
    s.recEl = sw;

    // 玻璃交互：指针进入变厚 / 按下更厚 / 松开弹回（真渲染变化，不只是 CSS scale）
    this.bindGlassPointer(s);

    /*
     * 关键：标题栏是纯色（浅色主题为白），玻璃叠在纯色上等于看不见。
     * 所以把工具栏「浮」到视频上方并居中——折射才有内容可折。
     */
    const overlay = this.settings.barOverlay !== false;
    this.applyLayout(s, overlay);
    s.overlay = overlay;

    /* 折射过滤器就绪后套上 */
    this.applyGlass(s);

    /* 鼠标跟随高光 + 轻微视差倾斜：玻璃跟着指针动，不是一块贴纸 */
    bar.addEventListener('pointermove', (e) => {
      const r = bar.getBoundingClientRect();
      const px = (e.clientX - r.left) / Math.max(1, r.width);
      const py = (e.clientY - r.top) / Math.max(1, r.height);
      bar.style.setProperty('--vm-mx', `${px * 100}%`);
      bar.style.setProperty('--vm-my', `${py * 100}%`);
      if (this.settings.style === 'liquid') {
        // ±1.2° —— 比这更大会像廉价 3D 卡片
        const rx = (0.5 - py) * 2.4;
        const ry = (px - 0.5) * 2.4;
        bar.style.setProperty('--vm-rx', `${rx.toFixed(2)}deg`);
        bar.style.setProperty('--vm-ry', `${ry.toFixed(2)}deg`);
      }
    });
    bar.addEventListener('pointerleave', () => {
      bar.style.setProperty('--vm-mx', '50%');
      bar.style.setProperty('--vm-my', '0%');
      bar.style.setProperty('--vm-rx', '0deg');
      bar.style.setProperty('--vm-ry', '0deg');
    });

    // 布局变化时重算折射位移图（宽高变化要重画），并重新判断要收多少内容
    if (s.ro) s.ro.disconnect();
    try {
      s.ro = new ResizeObserver(() => {
        // fitBar 会改 data-fit 从而改变自身尺寸，直接在回调里同步改会触发
        // "ResizeObserver loop completed with undelivered notifications"。
        // 推到下一帧再量，且同一帧内只排一次。
        if (s.fitRaf) return;
        s.fitRaf = requestAnimationFrame(() => {
          s.fitRaf = null;
          this.fitBar(s);
          this.applyGlass(s);
        });
      });
      s.ro.observe(bar);
      // 父容器变窄（分栏/侧边栏展开）时工具栏也要跟着收
      const parentEl = bar.parentElement;
      if (parentEl) s.ro.observe(parentEl);
    } catch (_) {}
  }

  /**
   * 玻璃的交互形变。
   * 关键点：改的是 feDisplacementMap 的 scale —— 背景真的被重新弯折，
   * 而不只是把盒子放大缩小。这是「有交互」和「没交互」的分界。
   */
  bindGlassPointer(s) {
    const bar = s.bar;
    if (!bar) return;

    const animate = (to, ms) => {
      if (this.settings.style !== 'liquid') return;
      const id = s.glassId;
      if (!id) return;
      const from = s.glassScale == null ? 24 : s.glassScale;
      s.glassScale = to;
      if (s.tweenRaf) cancelAnimationFrame(s.tweenRaf);
      const t0 = performance.now();
      const tickFn = () => {
        const p = ms <= 0 ? 1 : Math.min(1, (performance.now() - t0) / ms);
        // easeOutQuad 让起点快、收尾稳，接近 Apple 的 interactive spring 观感
        const eased = 1 - (1 - p) * (1 - p);
        GLASS.setScale(id, L.tweenScale(from, to, eased, { min: 0, max: 80 }), 0.9);
        if (p < 1) s.tweenRaf = requestAnimationFrame(tickFn);
        else s.tweenRaf = null;
      };
      s.tweenRaf = requestAnimationFrame(tickFn);
    };

    bar.addEventListener('pointerenter', () => animate(34, 200));
    bar.addEventListener('pointerdown', () => animate(44, 90));
    bar.addEventListener('pointerup', () => animate(30, 320));
    bar.addEventListener('pointercancel', () => animate(24, 320));
    bar.addEventListener('pointerleave', () => animate(24, 320));
    // 键盘可达：聚焦时同样给出光学反馈
    bar.addEventListener('focusin', () => animate(32, 200));
    bar.addEventListener('focusout', () => animate(24, 260));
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
    this.fitBar(s);
  }

  /** 外观切换后重建玻璃（sync 只挂载与重绘，不会重跑 applyGlass） */
  reapplyStyle() {
    for (const s of this.sessions.values()) {
      if (!s.bar || !s.bar.isConnected) continue;
      this.fitBar(s);
      this.applyGlass(s);
      this.paint(s);
    }
  }

  /**
   * 工具栏宽度自适应。
   *
   * 分栏后视频面板可能只有 290px，而完整工具栏要 350px —— 溢出的部分会被
   * .view-content 的 overflow 裁掉，看起来就像"左边被切了"。
   *
   * 逐级往下收，直到实际宽度装得进容器为止（不是三个独立阈值）：
   * 阈值写法在收窄后仍按完整宽度比较，会导致降到某一级就再也不回升。
   */
  fitBar(s) {
    const bar = s.bar;
    if (!bar) return;
    const parent = bar.parentElement;
    if (!parent) return;
    const avail = parent.clientWidth || parent.getBoundingClientRect().width || 0;
    if (!avail) return;

    const steps = ['full', 'compact', 'tight', 'mini', 'micro'];
    const budget = avail - 12; // 留出两侧呼吸位
    let chosen = 'micro';
    for (const step of steps) {
      bar.dataset.fit = step;
      // 读布局属性会强制 reflow，这里就是要它立刻反映当前级的真实宽度
      const w = bar.getBoundingClientRect().width;
      if (w <= budget) {
        chosen = step;
        break;
      }
    }
    bar.dataset.fit = chosen;
    s.fit = chosen;
  }

  /** 生成/更新该工具栏的折射位移图并套用 */
  applyGlass(s) {
    const bar = s.bar;
    if (!bar) return;
    if (this.settings.style !== 'liquid') {
      bar.style.backdropFilter = '';
      bar.style.webkitBackdropFilter = '';
      bar.style.removeProperty('--vm-specular');
      bar.classList.remove('vm-glass-on');
      s.glassId = null;
      // 必须清掉尺寸缓存：否则切回液态时 `glassKey === key` 会直接早退，
      // 折射永远不恢复，只能靠改窗口宽度救回来。
      s.glassKey = null;
      return;
    }
    if (!GLASS.supportsFilter()) {
      // 不支持就老实退成模糊，不假装有折射
      bar.style.backdropFilter = 'blur(14px) saturate(180%)';
      bar.style.webkitBackdropFilter = 'blur(14px) saturate(180%)';
      s.glassId = null;
      if (!this._glassWarned) {
        this._glassWarned = true;
        console.warn('[VM] 当前环境不支持 backdrop-filter: url(#svg)，折射已关闭');
      }
      return;
    }

    const rect = bar.getBoundingClientRect();
    const w = Math.max(80, Math.round(rect.width));
    const h = Math.max(24, Math.round(rect.height));
    // 尺寸没变就不重画 canvas（每帧重画会掉帧）
    const key = `${w}x${h}`;
    if (s.glassKey === key) return;
    s.glassKey = key;

    const radius = Math.min(h / 2, 22);
    // SVG id 必须以字母开头，且只用安全字符
    const id = `vmg${String(s.id).replace(/[^a-zA-Z0-9]/g, '')}`;

    /*
     * 浮层压在视频上，背后是什么颜色完全不可控 —— 白板书、黑场景、彩色画面都可能。
     * 之前靠「采样背景亮度」决定深浅玻璃，实测会把深色视频误判成浅色，
     * 结果深字压深底，等于看不见。
     *
     * 现在固定深色玻璃 + 白字（Apple 在内容上方悬浮工具栏也是这个做法）：
     * 对比度恒定，不随画面变化跳色，也不会出现灰板。
     * overLight 只作为「是否处于亮色主题」的记录，供 CSS 微调，不参与文字配色。
     */
    const overLight = GLASS.luminanceOf(bar) > 0.62;
    bar.dataset.overLight = overLight ? '1' : '0';
    bar.style.setProperty('--vm-fg', 'rgba(255,255,255,0.97)');
    bar.style.setProperty('--vm-fg-dim', 'rgba(255,255,255,0.72)');

    const band = Math.min(Math.max(h * 0.72, 14), 26);
    const map = GLASS.displacementMap(w, h, radius, 32, band);
    // 玻璃恒为深色，高光贴图也按深色底生成（白线 + 白反射）
    const spec = GLASS.specularMap(w, h, radius, false);
    GLASS.ensureFilter(id, map, 26, 1.1);

    bar.style.backdropFilter = `url(#${id}) blur(3px) saturate(180%) brightness(0.62)`;
    bar.style.webkitBackdropFilter = `url(#${id}) blur(3px) saturate(180%) brightness(0.62)`;
    bar.style.setProperty('--vm-specular', `url(${spec})`);
    bar.classList.add('vm-glass-on');
    s.glassId = id;
    s.glassScale = 26;
  }

  /** 只刷状态文字（1Hz 倒计时用，避免整块重排） */
  paintStatus(s) {
    const bar = s.bar;
    if (!bar) return;
    if (s.statusEl) {
      s.statusEl.textContent = s.label || (s.enabled ? '跟随中' : '未开启');
    }
    if (s.subEl) {
      const bits = [];
      if (s.enabled && s.phase === 'armed' && Number.isFinite(s.nextIn)) bits.push(`${s.nextIn}s 后记`);
      if (Number.isFinite(s.lastWriteAt)) bits.push(`上次 ${L.formatTime(s.lastWriteAt)}`);
      s.subEl.textContent = bits.join(' · ');
    }
  }

  paint(s) {
    const bar = s.bar;
    if (!bar) return;
    bar.dataset.style = this.settings.style;
    bar.dataset.phase = s.phase || 'idle';

    const on = Boolean(s.enabled);
    if (s.recEl) {
      s.recEl.setAttribute('aria-checked', String(on));
      s.recEl.dataset.on = on ? '1' : '0';
      s.recEl.title = on ? '停止跟随' : '开始跟随';
    }

    if (s.stepperEl) s.stepperEl.textContent = `${this.settings.intervalSec}s`;
    this.paintStatus(s);
    if (s.panel) s.panel.dataset.style = this.settings.style;
  }
  toggle(s) {
    if (s.enabled) this.stop(s);
    else this.start(s);
  }

  /**
   * 开始前的预检。不通过就当场拒绝，绝不「先跑再报错」。
   * @returns {Promise<{ok:boolean, code:string, message:string}>}
   */
  async preflight(s) {
    const view = s?.view;
    const hasView = Boolean(view && view.containerEl?.isConnected);
    let hasFile = true;
    if (hasView) {
      try {
        hasFile = Boolean(await this.media.noteFileFor(view));
      } catch (_) {
        hasFile = false;
      }
    }
    const base = L.preflightReason({
      hasKey: Boolean(this.model.key()),
      model: this.settings.model,
      withImages: Boolean(this.settings.withImages),
      hasFile,
      hasView,
    });
    if (!base.ok) return base;

    // 有密钥还不够：可能是过期/错误的密钥。开跑前花最多 5s 验一次。
    const probe = await this.model.probe();
    if (!probe.ok) return probe;
    return { ok: true, code: 'ok', message: '' };
  }

  /** 预检失败：工具栏进入对应状态并弹一次提示，不启动循环 */
  rejectStart(s, r) {
    s.enabled = false;
    s.phase = r.code === 'nokey' ? 'nokey' : 'error';
    s.detail = r.code;
    s.label = r.message;
    this.paint(s);
    new Notice(r.message, 9000);
  }

  /**
   * 开始跟随。
   *
   * 这是异步流（预检 + 5s 探针 + 打开笔记），期间用户可能点停止、
   * 连点两次、或视图被关闭销毁。用单调递增的 runToken 判定：
   * 回调回来发现令牌变了，直接作废，不再改任何状态。
   * 没有这个守卫会出现「点了停止反而变成开启」和重复计费。
   */
  start(s) {
    // 已经在检查/已开启就直接忽略，避免连点触发两次真实 API 探针
    if (s.phase === 'checking' || s.enabled) return;

    const tk = (s.runToken = (s.runToken || 0) + 1);
    s.phase = 'checking';
    s.label = '检查中…';
    this.paint(s);

    this.preflight(s)
      .then(async (r) => {
        if (tk !== s.runToken) return; // 期间被停止/销毁/重新开始
        if (!r.ok) {
          this.rejectStart(s, r);
          return;
        }
        s.enabled = true;
        s.phase = 'armed';
        s.retries = 0;
        s.frames = [];
        s.lastAt = null;
        s.lastSample = -Infinity;
        s.label = '跟随中';
        this.paint(s);
        // 和 MX 一样把笔记摆到旁边，边看边记
        const file = await this.openNoteFor(s.view);
        if (tk !== s.runToken) return;
        new Notice(
          file
            ? `已开启：每 ${this.settings.intervalSec} 秒一条 · 写入 ${file.basename}`
            : `已开启：每 ${this.settings.intervalSec} 秒一条`,
          4000,
        );
      })
      .catch((e) => {
        if (tk !== s.runToken) return;
        this.rejectStart(s, { code: L.errorCode(e), message: `启动失败：${this.short(e)}` });
      });
  }

  stop(s) {
    s.runToken = (s.runToken || 0) + 1; // 作废在途的 start
    s.enabled = false;
    s.phase = 'idle';
    s.label = '已停止';
    s.frames = [];
    s.pending = false;
    this.paint(s);
    new Notice('Video Margin 已停止', 2500);
  }

  /* ---------------- 主循环 ---------------- */
  async tick() {
    for (const s of this.sessions.values()) {
      if (!s.enabled || s.pending) continue;
      const view = s.view;
      if (!view || !view.containerEl?.isConnected) continue;

      const playing = await this.media.isPlaying(view);
      if (!playing) {
        if (s.phase !== 'paused') {
          s.phase = 'paused';
          s.label = '播放已暂停';
          this.paint(s);
        }
        continue;
      }
      if (s.phase === 'paused') {
        s.phase = 'armed';
        s.label = '跟随中';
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
        s.nextIn = this.settings.intervalSec;
        this.paint(s);
        continue;
      }
      s.now = now;
      s.nextIn = Math.max(0, Math.ceil(this.settings.intervalSec - (now - s.lastAt)));
      if (now - s.lastAt >= this.settings.intervalSec) {
        this.step(s).catch((e) => console.error('[VM] step', e));
      } else {
        this.paintStatus(s);
      }
    }
  }

  /* ---------------- 走一步 ---------------- */
  async step(s, { force = false } = {}) {
    // 守卫必须在任何 await 之前：currentTime 走跨进程 executeJavaScript，
    // 几十毫秒足够让 tick 和「立即记一条」同时穿过去，导致并发生成 + 同秒覆盖。
    if (s.pending) return;
    s.pending = true;

    const view = s.view;
    const token = s.runToken || 0;
    const prevLastAt = s.lastAt;
    let at;
    try {
      at = await this.media.currentTime(view);
    } catch (_) {
      at = null;
    }
    if (at == null) {
      s.pending = false;
      new Notice('读不到播放时间');
      return;
    }
    if (!force && s.lastAt != null && at - s.lastAt < 3) {
      s.pending = false;
      return;
    }

    const from = s.lastAt == null ? Math.max(0, at - this.settings.intervalSec) : s.lastAt;
    s.lastAt = at;
    s.phase = 'sending';
    s.label = '生成中…';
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
      // 生成期间可能已停止/销毁：不再写盘
      if (token !== (s.runToken || 0) || !s.enabled) {
        s.lastAt = prevLastAt;
        return;
      }
      await this.write(s, at, text);
      s.phase = 'armed';
      s.retries = 0;
      s.lastWriteAt = at;
      s.detail = '';
      s.label = `已记 ${L.formatTime(at)}`;
      this.speak(text).catch(() => {});
    } catch (e) {
      s.retries += 1;
      s.phase = 'error';
      s.detail = L.errorCode(e);
      // 界面上只放短码，绝不出现 API Key 字样或服务端原文
      s.label = this.shortCode(s.detail);
      console.error('[VM]', e);
      if (s.retries === 1) new Notice(`生成失败：${this.short(e)}`, 7000);
    } finally {
      s.pending = false;
      this.paint(s);
    }
  }

  /** 错误码 → 界面短语（不含任何密钥字样） */
  shortCode(code) {
    return (
      {
        nokey: '需要配置密钥',
        auth: '密钥无效',
        quota: '额度受限',
        timeout: '连接超时',
        network: '网络不可达',
        server: '服务端错误',
        empty: '返回为空',
        novision: '模型不支持图片',
        nofile: '笔记文件异常',
        noview: '不是视频页',
        error: '生成失败',
      }[code] || '生成失败'
    );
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
  /**
   * 整理：让模型合并去重「本插件自己写的」条目。
   *
   * 安全边界（这是最容易静默毁数据的操作，所以规则写死）：
   *   - 只处理 kind==='bold' 且带 VM_MARK 的块，也就是插件自己写的
   *   - MX 手动截图块、任何手写段落、标题、frontmatter 一律不动
   *   - 先把受管块摘掉，再把整理结果按时间插回，而不是整段替换
   *   - 改之前备份到插件目录，失败可回滚
   */
  async tidy(s) {
    const view = s.view;
    const file = view ? await this.media.noteFileFor(view) : null;
    if (!file) return;
    const raw = await this.app.vault.read(file);
    const { blocks } = L.scanBlocks(raw);

    const managed = blocks.filter((b) => b.managed && b.text.includes(L.VM_MARK));
    if (managed.length < 2) {
      new Notice(`只有 ${managed.length} 条本插件笔记，无需整理（手动截图与手写内容不参与）`, 5000);
      return;
    }
    new Notice(`正在整理 ${managed.length} 条…`);
    try {
      const payload = managed
        .map((b) => {
          const { head, body } = L.splitBlockText(b.text);
          return `${head}\n${body}`;
        })
        .join('\n\n');

      const data = await this.model.post('/chat/completions', {
        model: this.pluginSafeModel(),
        messages: [
          { role: 'system', content: this.settings.prompt },
          {
            role: 'user',
            content: `下面是同一段视频的 ${managed.length} 条随堂笔记。请合并去重、统一格式，保留全部时间戳与顺序。

要求：
- 每条必须以 "- **mm:ss**" 开头（保留原时间戳）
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

      const next = this.applyTidy(raw, managed, L.sanitizeModelText(out));
      if (next === raw) {
        new Notice('整理结果与原文一致，未改动');
        return;
      }
      await this.backupNote(file, raw);
      await this.app.vault.modify(file, next);
      new Notice('已整理本篇笔记（可 Ctrl+Z 撤销）');
    } catch (e) {
      new Notice(`整理失败：${this.short(e)}`, 7000);
    }
  }

  /** 原文备份到插件目录，整理出问题时能捞回来 */
  async backupNote(file, raw) {
    try {
      const dir = `${this.app.vault.configDir}/plugins/video-margin/_backup`;
      if (!(await this.app.vault.adapter.exists(dir))) await this.app.vault.adapter.mkdir(dir);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await this.app.vault.adapter.write(`${dir}/${stamp}-${file.basename}.md`, raw);
    } catch (e) {
      console.warn('[VM] 备份失败', e);
    }
  }

  /**
   * 把整理结果写回：先摘掉原受管块，再把新内容按时间逐条插回。
   * 中间的手写内容、MX 截图、标题全部原地保留。
   */
  applyTidy(raw, managed, cleaned) {
    // 摘掉受管块（只删这些块自己的行）
    let text = L.removeBlocks(raw, managed.map((b) => ({ start: b.start, bodyEnd: b.bodyEnd })));

    // 把模型输出拆成条，逐条按时间插入
    const pieces = [];
    const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
    let cur = null;
    for (const line of lines) {
      const m = /^\s*-\s+\*\*((?:\d+:)?\d{1,2}:\d{2})\*\*(.*)$/.exec(line);
      if (m) {
        if (cur) pieces.push(cur);
        cur = { sec: L.parseTime(m[1]), head: `- **${m[1]}**${m[2]}`, body: [] };
      } else if (cur && line.trim()) {
        cur.body.push(line.replace(/^\s{2}/, ''));
      }
    }
    if (cur) pieces.push(cur);

    // 没有时间戳就放弃结构化，退化成把结果整体补在文末，绝不吞原文
    if (!pieces.length) {
      return `${text.replace(/\s+$/, '')}\n\n${cleaned.trim()}\n`;
    }

    for (const p of pieces.sort((a, b) => a.sec - b.sec)) {
      const head = p.head.includes(L.VM_MARK) ? p.head : `${p.head} · ${L.VM_MARK}`;
      text = L.upsertEntry(text, p.sec, p.body.join('\n'), { head }).text;
    }
    return text;
  }

  pluginSafeModel() {
    return this.settings.model === 'deepseek-v4-pro' ? 'deepseek-v4-pro' : 'deepseek-flash';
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

  /* ---------------- 密钥 ---------------- */
  /** 保存密钥：成功才回读校验；任何失败都如实返回原因 */
  async saveKey(value) {
    const r = await this.secrets.set(value);
    if (r.ok) {
      // 明文路径上的旧值一并清掉
      if (this.settings.apiKey) {
        this.settings.apiKey = '';
        await this.saveData(this.settings);
      }
    }
    return r;
  }

  async clearKey() {
    await this.secrets.clear();
    this.settings.apiKey = '';
    await this.saveData(this.settings);
  }

  /* ---------------- 测试 ---------------- */
  async ping() {
    try {
      const u = await this.model.ping();
      new Notice(`连接正常 · cache_hit=${u.prompt_cache_hit_tokens || 0}`, 6000);
      return { ok: true, usage: u };
    } catch (e) {
      const code = L.errorCode(e);
      new Notice(`连接失败：${this.shortCode(code)}`, 8000);
      return { ok: false, code, message: this.short(e) };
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
      b.className = 'vm-mini-switch';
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

    /* ---- 密钥：只显示状态，不显示明文 ---- */
    el.createEl('h3', { text: 'DeepSeek 密钥' });

    const keyBox = el.createDiv({ cls: 'vm-keybox' });
    const renderKey = () => {
      keyBox.empty();
      const cur = this.plugin.model.key();
      const encrypted = this.plugin.secrets.encrypted();
      const available = this.plugin.secrets.available();

      const line = keyBox.createDiv({ cls: 'vm-key-line' });
      if (cur) {
        line.createSpan({ cls: 'vm-key-dot vm-key-ok' });
        line.createSpan({ text: '已保存 · ' });
        line.createSpan({ cls: 'vm-key-mask', text: L.maskKey(cur) });
        line.createSpan({
          cls: 'vm-key-where',
          text: available && encrypted ? '已存入系统密钥库（加密）' : '明文保存于 data.json',
        });
      } else {
        line.createSpan({ cls: 'vm-key-dot vm-key-bad' });
        line.createSpan({ text: '未配置 —— 没有密钥无法生成笔记' });
      }

      if (available && !encrypted) {
        keyBox.createDiv({
          cls: 'vm-key-warn',
          text: '本机未提供加密密钥库，密钥以明文保存于 data.json。请自行确认备份与同步范围。',
        });
      }

      const btns = keyBox.createDiv({ cls: 'vm-key-btns' });
      const mkBtn = (label, fn, cls) => {
        const b = btns.createEl('button', { text: label, cls: `vm-btn ${cls || ''}`.trim() });
        b.onclick = async (e) => {
          e.preventDefault();
          await fn(b);
        };
        return b;
      };

      mkBtn(cur ? '更换' : '填写密钥', async () => {
        keyBox.empty();
        const editor = keyBox.createDiv({ cls: 'vm-key-editor' });
        const inp = editor.createEl('input', { type: 'password', cls: 'vm-key-input' });
        inp.placeholder = 'sk-...';
        inp.style.width = '100%';
        const row = editor.createDiv({ cls: 'vm-key-btns' });
        const save = row.createEl('button', { text: '保存', cls: 'vm-btn vm-btn-primary' });
        const cancel = row.createEl('button', { text: '取消', cls: 'vm-btn' });
        cancel.onclick = (e) => {
          e.preventDefault();
          renderKey();
        };
        save.onclick = async (e) => {
          e.preventDefault();
          const v = inp.value.trim();
          if (!v) {
            new Notice('密钥为空');
            return;
          }
          const r = await this.plugin.saveKey(v);
          inp.value = ''; // 立刻清掉 DOM 里的明文
          if (r.ok) {
            new Notice(`密钥已保存 · ${L.maskKey(v)}`, 4000);
            renderKey();
          } else {
            new Notice(`保存失败：${r.error}`, 9000);
          }
        };
        inp.focus();
      });

      if (cur) {
        mkBtn('测试', async () => {
          await this.plugin.ping();
        });
        mkBtn(
          '清除',
          async () => {
            await this.plugin.clearKey();
            new Notice('密钥已清除');
            renderKey();
          },
          'vm-btn-danger',
        );
      }
    };
    renderKey();

    el.createEl('p', {
      cls: 'setting-item-description',
      text: '密钥存入 Obsidian 官方密钥库（app.secretStorage，系统级加密），不再写进 data.json 明文。视觉 / ASR / TTS 共用同一把。',
    });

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
          this.plugin.reapplyStyle();
        });
      });

    new Setting(el)
      .setName('工具栏浮在视频上方')
      .setDesc('关闭后工具栏改为嵌进标题栏（不遮挡画面，但玻璃折射会弱很多）。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.barOverlay !== false).onChange(async (v) => {
          this.plugin.settings.barOverlay = v;
          await this.plugin.saveData(this.plugin.settings);
          this.plugin.reapplyStyle();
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
