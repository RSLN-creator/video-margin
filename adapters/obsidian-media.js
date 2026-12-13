'use strict';

/**
 * Obsidian media-view adapter. Read playback timing, titles, source identity, and
 * subtitles from player views.
 *
 * Data flow: view DOM/webview -> meta() -> identity()/noteKey() -> note path.
 * Bilibili subtitles are fetched through the player API and validated with
 * domain/subtitle-verify before they are accepted.
 *
 * Invariants:
 * - Return empty values or zero when metadata is unavailable; never invent titles or durations.
 * - When Bilibili part identity is unstable, skip the sample rather than attaching
 *   evidence to the wrong part (see PART_STABLE_WAIT_MS).
 * - This adapter is read-only: it does not write notes or mutate the job ledger.
 */

const L = require('../logic');
const subtitleVerify = require('../domain/subtitle-verify');
// Import the plugin-owned player view type from the contracts layer. This adapter
// must load in plain Node tests, while player.js requires Obsidian at module scope.

const { PLAYER_VIEW_TYPE: VIEW_TYPE } = require('../contracts');

/**
 * Resolve the Obsidian picker base from the host module. FuzzySuggestModal is not
 * a global; lazy loading keeps this adapter testable outside Obsidian.
 */
function suggestModalBase() {
  let failure = null;
  try {
    const obsidian = require('obsidian');
    if (typeof obsidian.FuzzySuggestModal === 'function') return obsidian.FuzzySuggestModal;
    if (typeof obsidian.Modal === 'function') return obsidian.Modal;
    failure = new Error('obsidian 模块未导出 FuzzySuggestModal 或 Modal');
  } catch (error) {
    failure = error;
  }
  suggestModalBase.lastError = failure;
  return class FallbackModal {
    constructor(app) { this.app = app; }
    setPlaceholder() { return this; }
    open() { return this; }
    close() { return this; }
    onClose() {}
  };
}

/**
 * 分P身份不稳定时，单次采样前最多等待多久去等它稳定。
 *
 * 实测跳集窗口约 1.5 秒（视频先换、页面状态后跟）。采样间隔 500ms，
 * 若这一拍正好落在窗口里，等一小会儿通常就能拿到一致的身份。
 * 等不到也不算失败——由调用方按"身份不可信"处理，宁可少记一拍，
 * 也不要把证据写进错的分P。
 *
 * 取值 1200ms：小于采样间隔的 2.5 倍，不会把采样拖到下一拍；
 * 同时足以跨过大部分窗口。
 */
const PART_STABLE_WAIT_MS = 1200;
const MAX_DIAGNOSTIC_ITEMS = 50;
const HOST_JSON_TIMEOUT_MS = 5000;
const MEDIA_DIAGNOSTIC_BUCKETS = Object.freeze([
  'fetchErrors',
  'cueErrors',
  'metaWarnings',
  'viewScanWarnings',
  'durationFallbacks',
]);

/**
 * Normalize Bilibili hot comments without trusting one response shape.
 *
 * `top_replies` and `replies` are independent lists. The uploader's pinned
 * resource comment is useful to a viewer but is not audience context, so omit
 * it. Like count is the only ordering signal available across both lists.
 */
function normalizeHotComments(payload, limit = 5) {
  const count = Math.max(1, Math.min(20, Math.trunc(Number(limit) || 5)));
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
  const upperMid = String(data?.upper?.mid || '');
  const rows = [
    ...(Array.isArray(data?.top_replies) ? data.top_replies : []),
    ...(Array.isArray(data?.replies) ? data.replies : []),
  ];
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    if (!row || row.invisible === true) continue;
    if (upperMid && String(row?.member?.mid || '') === upperMid) continue;
    const text = String(row?.content?.message || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length < 6 || seen.has(text)) continue;
    if (/完整版课程|领取方式|一键三连|主页课堂|加微信|公众号/.test(text)) continue;
    seen.add(text);
    out.push({ text: text.slice(0, 80), likes: Number(row?.like) || 0 });
  }
  return out
    .sort((a, b) => b.likes - a.likes)
    .slice(0, count);
}

function cheesePurchaseState(seasonData, episode) {
  const rawPayed = seasonData?.user_status?.payed;
  const payed = rawPayed === undefined || rawPayed === null ? null : Number(rawPayed);
  if (payed === 1) return 'purchased';
  const text = `${episode?.label || ''} ${episode?.preview_toast || ''}`;
  if (/试看|购买/.test(text)) return 'preview-only';
  if (payed === 0) return 'preview-only';
  return 'unknown';
}

function safeDiagnosticLabel(value, fallback = 'unknown') {
  const text = String(value ?? '').trim();
  return /^[A-Za-z0-9_.:-]{1,80}$/.test(text) ? text : fallback;
}

/** Keep only the hostname; raw URLs may contain course identifiers and authentication-bearing parameters. */
function diagnosticHost(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.hostname.toLowerCase().slice(0, 100) : '';
  } catch (_) {
    return '';
  }
}

/**
 * 把异常压成一个安全类别，不落原始 message 与 stack。
 *
 * 为什么必须这么做：`_vm-debug.json` 是给用户看的导出文件，原始 message
 * 里常常带着完整 URL、字幕地址甚至 cookie 名。诊断要能定位"是网络还是权限"，
 * 但不需要把私有地址一起交出去。
 */
function diagnosticError(error) {
  const message = String(error?.message || '').toLowerCase();
  let category = 'unknown';
  if (/abort|cancel|timeout/.test(message)) category = 'timeout';
  else if (/network|fetch|net::|connection|socket/.test(message)) category = 'network';
  else if (/permission|denied|forbidden/.test(message)) category = 'permission';
  else if (/not found|missing|cannot find/.test(message)) category = 'not-found';
  else if (/invalid|malformed|parse/.test(message)) category = 'invalid-data';
  return {
    errorName: safeDiagnosticLabel(error?.name, 'Error'),
    errorCode: safeDiagnosticLabel(error?.code, ''),
    category,
  };
}

/** Retain only the fields needed for diagnosis; discard all other bucket data. */
function sanitizedDiagnostic(bucket, detail = {}) {
  const failure = diagnosticError(detail.error);
  switch (bucket) {
    case 'fetchErrors':
      return { path: safeDiagnosticLabel(detail.path), host: diagnosticHost(detail.url), ...failure };
    case 'cueErrors':
      return { source: safeDiagnosticLabel(detail.source), ...failure };
    case 'metaWarnings':
      return { field: safeDiagnosticLabel(detail.field), ...failure };
    case 'viewScanWarnings':
      return { type: safeDiagnosticLabel(detail.type), ...failure };
    case 'durationFallbacks':
      return failure;
    default:
      return {};
  }
}

class MediaAdapter {
  constructor(plugin, { requestUrlImpl = null } = {}) {
    this.plugin = plugin;
    this.requestUrlImpl = requestUrlImpl;
  }

  recordDiagnostic(bucket, detail) {
    if (!MEDIA_DIAGNOSTIC_BUCKETS.includes(bucket)) return;
    const entries = this[bucket] || (this[bucket] = []);
    entries.push({ at: new Date().toISOString(), ...sanitizedDiagnostic(bucket, detail) });
    if (entries.length > MAX_DIAGNOSTIC_ITEMS) {
      entries.splice(0, entries.length - MAX_DIAGNOSTIC_ITEMS);
    }
  }

  diagnostics() {
    return Object.fromEntries(MEDIA_DIAGNOSTIC_BUCKETS.map((bucket) => [
      bucket,
      [...(this[bucket] || [])],
    ]));
  }

  isMediaView(view) {
    if (!view) return false;
    const type = typeof view.getViewType === 'function' ? view.getViewType() : '';
    // mx-url / mx-file：MX 媒体笔记视图（带 file，可写笔记）
    // webviewer：Obsidian 内建网页浏览器（有 url，需另建笔记）
    if (type === VIEW_TYPE || type === 'mx-url' || type === 'mx-file') return true;
    if (type === 'webviewer') {
      const guest = view.containerEl?.querySelector('webview');
      return Boolean(guest && this.plugin.playerCapture.trustedGuest(guest));
    }
    const root = view.containerEl;
    return Boolean(root?.querySelector?.('video'));
  }

  /**
   * 扫描工作区里所有媒体视图（不只活动 leaf）。
   *
   * 这个方法的归属很重要：它必须挂在 MediaAdapter 上。
   *
   * 曾经只在 Plugin 上实现，而真正需要它的调用方是
   * `viewOfBinding()`（字幕补取要按 binding 找到承载它的视图），
   * 那里写的是 `this.media.allMediaViews()`。结果 `this.media` 上没有这个方法，
   * 可选链让调用静默退化成空数组——补取永远找不到视图，
   * 字幕就一直取不到，而界面上只表现为"今天没字幕"。
   *
   * 唯一的权威实现在这里；Plugin 侧只做转发，避免两套逻辑漂移。
   */
  allMediaViews() {
    const out = [];
    const workspace = this.plugin?.app?.workspace;
    if (!workspace) return out;
    for (const type of [VIEW_TYPE, 'mx-url', 'mx-file', 'webviewer']) {
      let leaves = [];
      try {
        leaves = workspace.getLeavesOfType(type) || [];
      } catch (error) {
        // Skip an unsupported view type without aborting discovery of other views.
        // Record the reason so a missing view is not mistaken for unexplained lost capture.
        this.recordDiagnostic('viewScanWarnings', { type, error });
      }
      for (const leaf of leaves) {
        const v = leaf && leaf.view;
        if (v && this.isMediaView(v) && !out.includes(v)) out.push(v);
      }
    }
    // Fall back to a DOM scan for custom view types not enumerated above.
    // Require a video element so ordinary note panes are not treated as media views.
    const doc = this.plugin?.app?.workspace?.containerEl?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    doc?.querySelectorAll?.('.workspace-leaf-content')?.forEach?.((el) => {
      if (!el.querySelector('video')) return;
      const leaf = workspace.getLeafById?.(el.dataset.id) || null;
      const v = el.__vmView || (leaf && leaf.view);
      if (v && !out.includes(v)) out.push(v);
    });
    return out;
  }

  /**
   * 刷新"正在播放的分P"缓存。
   *
   * 为什么必须有这一步：`meta()` 是同步的，而读 cid 需要 executeJavaScript（异步）。
   * 所以用「异步刷新缓存 + 同步读缓存」的分工：follow 在每次采样前调本方法，
   * `meta()` 只读缓存。这样既不改动 meta() 的同步契约，又能拿到真实分P。
   *
   * 缓存按 webview 元素存，跳集后内容自然被覆盖，不需要显式失效。
   */
  async refreshPlayedPart(view) {
    const webview = view?.containerEl?.querySelector?.('webview');
    if (!webview) return null;
    const meta = this.meta(view);
    const sourceKey = L.videoKey(meta?.video || '');
    if (sourceKey.startsWith('bilibili:cheese:ss')) {
      const resolved = await this.cheeseParams(view, meta, sourceKey);
      return resolved && !resolved.cheese?.guessed
        ? { episodeId: resolved.cheese.epId, seasonId: resolved.cheese.seasonId, duration: resolved.cheese.duration }
        : null;
    }
    this.biliPlayedCidCache ||= new WeakMap();

    let info = await this.biliPlayedCid(view);
    // 身份不稳定（页面状态与实际播放内容对不上）时，先短暂等待再重读。
    // 跳集窗口实测约 1.5 秒，而采样间隔 500ms——等一会儿通常就稳定了，
    // 这比"用滞后身份记下这一拍"安全得多。
    const deadline = Date.now() + PART_STABLE_WAIT_MS;
    while (info && info.stale && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      const next = await this.biliPlayedCid(view);
      if (next) info = next;
    }

    if (info) this.biliPlayedCidCache.set(webview, info);
    else this.biliPlayedCidCache.delete(webview);
    return info;
  }

  /**
   * 当前真实播放的分P（B 站）。
   *
   * 为什么不能只信 URL：B 站是 SPA，自动跳集/点下一集时，
   * 视频先换、URL 后换。实测时序（100ms 采样）：
   *
   *   dt=1248ms  hrefP=7  stateP=7  cid=旧   duration 已是新分P的 1486s
   *   dt=1633ms  hrefP=8  stateP=8  cid=新
   *
   * 也就是有约 **1.5 秒窗口**：画面和时长已经是 P8，URL 还写着 p=7。
   * 插件若在这段时间采样，就会把 P8 的画面/字幕记到 P7 的身份下——
   * 这正是"P4 自动跳 P5、笔记仍绑 P4"的真实机制。
   *
   * 因此身份必须由**媒体本身**证明：B 站每个分P有唯一 cid，
   * 播放器页面里的 `__INITIAL_STATE__.cid`、分P列表的 `data-cid` 都能读到。
   * URL 只用来在拿不到 cid 时兜底。
   *
   * @returns {Promise<{cid:number, part:number|null}|null>} 取不到返回 null（调用方按"无法核对"处理）
   */
  async biliPlayedCid(view) {
    const webview = view?.containerEl?.querySelector?.('webview');
    if (!webview) return null;
    try {
      const raw = await webview.executeJavaScript(`(function(){
        var out = { cid: 0, part: null, hrefP: null, stale: false, why: '' };
        try { out.hrefP = Number(new URL(location.href).searchParams.get('p')) || null; } catch (e) { out.hrefP = null; out.hrefError = String((e && e.message) || e); }
        var st = window.__INITIAL_STATE__ || {};
        var v = document.querySelector('video');

        // 自洽判定：state.p 声称在放第几集，但 video.duration 与那一集的时长对不上
        // → 说明页面状态还没跟上实际播放内容（跳集窗口）。此时身份不可信。
        //
        // 这条判据只用页面自己给出的数据（pages[].duration 与 video.duration），
        // 不依赖外部接口、也不靠"猜"，因此跳集与正常播放都能用。
        if (st.p !== undefined && st.videoData && st.videoData.pages && v && v.duration > 0) {
          var cur = null;
          for (var i = 0; i < st.videoData.pages.length; i++) {
            if (st.videoData.pages[i].page === st.p) { cur = st.videoData.pages[i]; break; }
          }
          if (cur && cur.duration > 0) {
            var gap = Math.abs(Math.round(v.duration) - cur.duration);
            // 容差 2 秒：同一分P的 duration 在不同清晰度下可能有毫秒级差异，
            // 但不同分P的时长差距远大于它（实测 P7=2832 / P8=1486 / P10=1700）。
            if (gap > 2) { out.stale = true; out.why = 'duration-mismatch:' + Math.round(v.duration) + 'vs' + cur.duration; }
          }
        }

        // 1) 播放器自己的状态
        if (st.cid) { out.cid = Number(st.cid); if (st.p !== undefined) out.part = Number(st.p); return JSON.stringify(out); }
        // 2) 播放器全局对象（部分版本暴露）
        var idx = NaN;
        try {
          if (window.player && typeof window.player.getCurrentPlayIndex === 'function') {
            idx = Number(window.player.getCurrentPlayIndex());
            if (Number.isFinite(idx)) out.part = idx + 1;
          }
        } catch (e) { out.playerError = String((e && e.message) || e); }
        // 3) 分P列表里当前高亮项带 data-cid
        var act = document.querySelector('[class*="video-pod__item"].active[data-cid], [class*="active"][data-cid]');
        if (act) { var c = Number(act.getAttribute('data-cid')); if (c) { out.cid = c; return JSON.stringify(out); } }
        return JSON.stringify(out);
      })()`);
      const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const cid = Number(data?.cid) || 0;
      const part = Number.isFinite(Number(data?.part)) && Number(data.part) > 0 ? Number(data.part) : null;
      if (!cid) return null;
      return {
        cid,
        part,
        hrefP: Number(data?.hrefP) || null,
        stale: Boolean(data?.stale),
        staleWhy: String(data?.why || ''),
      };
    } catch (_) {
      // 取不到就返回 null：调用方必须按"无法核对"处理，不能猜。
      return null;
    }
  }

  meta(view) {
    // 没有视图就没有元信息。返回空对象而不是抛错：调用方（命令面板、脚本）
    // 未必有媒体视图，让它们拿到 `{ title:'', video:'' }` 再自己判断，
    // 比抛 `Cannot read properties of null` 更容易处理，也不会中断整条链路。
    if (!view) return { title: '', video: '', duration: 0 };
    const type = typeof view.getViewType === 'function' ? view.getViewType() : '';
    const isWebviewer = type === 'webviewer' || type === VIEW_TYPE;
    const mediaFile = view.mediaFile || (type === 'mx-file' && view.file);
    if (mediaFile?.extension && mediaFile.extension !== 'md') {
      return { title: mediaFile.basename, video: `vault:${mediaFile.path}`, duration: 0 };
    }
    // webviewer 的 view.file 可能指向当前打开的 Markdown 笔记（例如右侧的 2.2），
    // 不能拿它的 frontmatter 当视频来源；只有 mx-url / mx-file 才信 view.file。
    const file = !isWebviewer && ['mx-file', 'mx-url'].includes(type) ? view.file || null : null;
    const fm = file ? this.plugin.app.metadataCache.getFileCache(file)?.frontmatter || {} : {};
    const wv = view.containerEl && view.containerEl.querySelector('webview');

    // 来源 URL：frontmatter → 当前 webview URL → 旧 src 属性
    let src = isWebviewer ? '' : fm.video || fm.media || fm.src || '';
    if (wv) {
      // B 站是 SPA：从合集点进下一集时，webview 的 src 属性仍是旧地址，
      // getURL() 才是当前真实页面。用旧 src 会把新视频写进上一集的笔记。
      try {
        if (typeof wv.getURL === 'function') src = wv.getURL() || src;
      } catch (error) {
        // getURL 在导航中途可能抛错；此时退回 src 属性，但留下原因，
        // 否则"身份取错"会表现得像"标题莫名变了"。
        this.recordDiagnostic('metaWarnings', { field: 'url', error });
      }
      if (!src) src = wv.getAttribute('src') || wv.src || '';
    }
    if (!src && typeof view.url === 'string') src = view.url;

    // B 站：URL 可能比播放器滞后约 1.5 秒（自动跳集时先换视频、后换 URL）。
    // 这里用"正在播放的 cid"校正分P号，避免把新分P的内容记到旧分P身份下。
    //
    // 只在 URL 的 p 与真实 cid 明显不一致时才改写；两者一致（绝大多数情况）
    // 不做任何事，因此对正常播放零影响。
    let playedCid = null;
    let partUnstable = false;
    if (wv && /bilibili\.com/.test(src)) {
      playedCid = this.biliPlayedCidCache?.get(wv) ?? null;
      // 同步路径不能 await；读取交给 refreshPlayedPart()，
      // 由 follow 在每次采样前刷新（见 FollowSession.onBeforeSample）。
      // 这里只用已有缓存，拿不到就保持原样——绝不在同步处猜。
      if (playedCid?.part && playedCid.hrefP && playedCid.part !== playedCid.hrefP) {
        try {
          const u = new URL(src);
          u.searchParams.set('p', String(playedCid.part));
          src = u.href;
        } catch (error) {
          // URL 不合法时保持原样：改写身份必须基于可解析的地址，
          // 拼接一个坏 URL 比"这一拍没校正"危险得多。原因仍要留下。
          this.recordDiagnostic('metaWarnings', { field: 'part-rewrite', error });
        }
      }
      // 身份不稳定（页面状态与实际播放内容对不上）时标记出来，
      // 由调用方决定是否用这份证据——而不是让一份可疑身份悄悄写进笔记。
      partUnstable = Boolean(playedCid?.stale);
    }

    // 标题：webview 自己的 document.title 最准；view.title 在分栏时会被旁边的笔记带偏
    let title = isWebviewer ? '' : fm.title || '';
    if (!title && wv && typeof wv.getTitle === 'function') {
      try {
        title = wv.getTitle() || '';
      } catch (error) {
        // 标题读不到就继续走后面的来源；留痕是为了区分
        // "这个视频没有标题" 和 "读取本身失败"。
        this.recordDiagnostic('metaWarnings', { field: 'title', error });
      }
    }
    if (!title && view.title) title = typeof view.title === 'string' ? view.title : '';
    if (!title && file) title = file.basename;
    if (!title) title = L.cleanSourceUrl(src) || '未命名视频';
    // document.title 带站点后缀：..._哔哩哔哩_bilibili
    title = String(title)
      .replace(/[_|]\s*哔哩哔哩.*$/i, '')
      .replace(/\s*-\s*bilibili.*$/i, '')
      .trim();

    return {
      file,
      title: String(title).slice(0, 200),
      video: L.cleanSourceUrl(src),
      uid: fm['mx-uid'] || '',
      duration: Number(fm.duration) || 0,
      // 供上层判断"此刻的分P身份是否可信"。undefined 表示不适用（非 B 站/无缓存）。
      partUnstable: partUnstable || undefined,
    };
  }

  identity(meta) {
    const key = L.videoKey(meta.video);
    if (meta.video?.startsWith('vault:')) return meta.video;
    if (key.startsWith('bilibili:cheese:')) {
      if (key.startsWith('bilibili:cheese:ss')) {
        const episode = this.cheeseEpisodeBySeason?.get(key);
        return episode ? `bilibili:cheese:ep${episode}` : '';
      }
      return key;
    }
    return key.startsWith('bilibili:') && !key.includes('#p') ? `${key}#p1` : key;
  }

  /**
   * 笔记身份：决定"哪一段内容进哪一篇笔记"，与"是哪个视频"分开。
   *
   * per-part 时等于视频身份（每集一篇）；per-course 时抹掉分P（同课一篇）。
   *
   * 为什么必须分开：noteBindings 是按笔记身份存的。若沿用视频身份，
   * per-course 模式下 P1 写入总笔记后，P2 会因为查不到自己的绑定而再建一篇，
   * 于是"一个课程一篇"的规则在第二集就失效了——而且失败得很安静，
   * 用户只会看到一门课又多了几个文件。
   */
  noteKey(meta) {
    const key = this.identity(meta);
    if (!key) return '';
    return this.plugin.settings.noteGrouping === L.NOTE_GROUPING.PER_COURSE ? L.courseGroupKey(key) : key;
  }

  /** 当前设置下的笔记命名规则（单一来源：默认值与设置页都读这里）。 */
  noteNameOptions() {
    return {
      template: this.plugin.settings.noteNameTemplate || '',
      grouping: this.plugin.settings.noteGrouping || L.NOTE_GROUPING.PER_PART,
    };
  }

  /**
   * 找到（或按规则创建）这个视频该写的笔记。
   *
   * `meta` 缺省时从 `view` 推断；但**两者都没有时必须安全返回 null**，
   * 不能让默认参数在 `view === null` 时去调 `this.meta(null)`——
   * 那会在真机上抛 `Cannot read properties of null (reading 'getViewType')`。
   * 命令面板、批量脚本、复习卡这类调用方未必有媒体视图。
   *
   * @param {object|null} view 媒体视图；可以没有，此时必须显式传 meta
   * @param {{choose?:boolean, meta?:object, force?:boolean}} [options]
   */
  async noteFileFor(view, { choose = false, meta = null, force = false } = {}) {
    const resolved = meta || (view ? this.meta(view) : null);
    if (!resolved) return null;
    // 身份分两层：视频身份（identify/去重）与笔记身份（绑定/命名）。
    // per-course 模式下两者不同，见 noteKey 的注释。
    const videoKey = this.identity(resolved);
    if (!videoKey) return null;
    const key = this.noteKey(resolved);
    meta = resolved;
    const app = this.plugin.app;
    const bindings = this.plugin.settings.noteBindings;
    const hasExplicit = Object.hasOwn(bindings, key);
    const explicit = hasExplicit && app.vault.getFileByPath(bindings[key] || '');
    if (!force && explicit?.extension === 'md') return explicit;
    if (!choose && (hasExplicit || force)) return null;
    this.noteBindings ||= new Map();
    const bound = this.noteBindings.get(key);
    if (!force && !hasExplicit && bound && app.vault.getFileByPath(bound.path) === bound) return bound;
    const files = app.vault.getMarkdownFiles();
    // 候选按**笔记身份**匹配：per-course 下同课的其他分P笔记也算候选，
    // 否则用户在 P3 手工创建的总笔记永远无法被 P4 认领。
    const sameAsNote = (raw) => this.noteKey({ video: raw }) === key;
    const exact = files.filter((file) => {
      const fm = app.metadataCache.getFileCache(file)?.frontmatter;
      return sameAsNote(fm?.video || fm?.media || fm?.src);
    });
    let file = !force && !hasExplicit && exact.length === 1 ? exact[0] : null;
    // 除"有多篇候选"以外，**命名冲突**也要问：同目录已有同名文件时，
    // 静默加 (2) 会造出一篇看起来一样、实际内容分裂的笔记。
    const wouldCollide = !file && !exact.length && this.notePathCollision(meta);
    const select = choose && (force || hasExplicit
      || (!file && (exact.length || !this.plugin.settings.autoCreateNotes || wouldCollide)));
    if (select) {
      file = await this.pickNote(force || hasExplicit || !exact.length ? files : exact);
      if (file === undefined || this.identity(this.meta(view)) !== videoKey) return null;
      if (file && app.vault.getFileByPath(file.path) !== file) throw new Error('所选笔记已移走或删除');
    }
    if (!file && !choose) return null;
    if (!file || select) {
      file ??= await this.createMediaNote(meta, key);
      if (this.identity(this.meta(view)) !== videoKey && select) return null;
      const saved = this.plugin.settings.noteBindings;
      const previous = Object.getOwnPropertyDescriptor(saved, key);
      Object.defineProperty(saved, key, { value: file.path, configurable: true, enumerable: true, writable: true });
      try { await this.plugin.saveData(this.plugin.settings); }
      catch (error) {
        if (previous) Object.defineProperty(saved, key, previous);
        else delete saved[key];
        throw error;
      }
    }
    this.noteBindings.set(key, file);
    return file;
  }

  /** 按当前命名规则算出这篇笔记**应当**落在哪个路径（不含冲突序号）。 */
  noteTargetPath(meta) {
    const folder = L.noteFolderPath(this.plugin.settings.noteFolder);
    // 命名要用**视频身份**（保留 `#pN`），而不是 noteKey。
    //
    // 真机踩到的坑：noteKey 在 per-course 下会抹掉分P（因为绑定要用同一个身份），
    // 而 noteNameFor 判断"这是不是多分P课程的一个分P"恰好需要那个 `#pN`。
    // 传 noteKey 会让 per-course 分支永远不执行，两种归属算出同一个文件名。
    // 绑定仍用 noteKey，只有命名看视频身份——两者职责不同，不能混用。
    return L.notePathFor({ folder, key: this.identity(meta), title: meta.title }, this.noteNameOptions());
  }

  /**
   * 目标路径是否已被**别的课程**占用。
   *
   * 为什么不把"已被同一课程的另一分P占用"算成撞名：
   * B 站同一门课的分集标题常常一样（P3、P4 都叫"第三章 恒定电流"），
   * 于是 P4 的目标路径必然被 P3 占着。若把它当成撞名，用户每切换一集都会被弹窗问
   * "要写进哪篇" —— 那不是谨慎，是把命名规则的缺口推给用户。
   *
   * 真正需要问用户的是"这个名字属于另一门课"：那才会写坏别人的笔记。
   * 同一课程的分集由 createMediaNote 里的 P 号补位处理，不需要打扰用户。
   */
  notePathCollision(meta) {
    try {
      const path = `${this.noteTargetPath(meta)}.md`;
      const occupied = this.plugin.app.vault.getAbstractFileByPath(path);
      if (!occupied) return false;
      // 占用者就是本课程（含其它分P）的笔记 → 不算撞名，交给分集命名处理
      const fm = this.plugin.app.metadataCache.getFileCache(occupied)?.frontmatter || {};
      const occupiedVideo = fm.video || fm.media || fm.src;
      if (!occupiedVideo) return true;   // 不知道是谁的，保守地算撞名
      return L.courseGroupKey(this.identity({ video: occupiedVideo }))
        !== L.courseGroupKey(this.identity(meta));
    } catch (_) {
      // 目录配置非法不是这里的责任：交给 createMediaNote 报明确错误。
      return false;
    }
  }

  pickNote(files) {
    const app = this.plugin.app;
    return new Promise((resolve) => {
      let settled = false;
      const Base = suggestModalBase();
      class NotePicker extends Base {
        getItems() { return [null, ...files]; }
        getItemText(file) { return file?.path || '新建随堂笔记'; }
        onChooseItem(file) { settled = true; resolve(file); }
        onClose() { super.onClose(); setTimeout(() => { if (!settled) resolve(undefined); }, 0); }
      }
      const picker = new NotePicker(app);
      picker.setPlaceholder('选择随堂笔记或新建');
      picker.open();
    });
  }

  async createMediaNote(meta, key) {
    const { vault } = this.plugin.app;
    const folder = L.noteFolderPath(this.plugin.settings.noteFolder);
    // 命名走 logic.notePathFor 这一处规则：默认值与设置页预览都读它，
    // 不在本文件再写一遍字符清洗，否则"预览显示的名字"和"实际建出的文件"会漂移。
    //
    // key 参数是**笔记身份**（per-course 下已抹掉分P），只用于 frontmatter 记录；
    // 命名必须用视频身份，否则 per-course 无法识别"这是多分P课程的一员"。
    const base = L.notePathFor({ folder, key: this.identity(meta), title: meta.title }, this.noteNameOptions());
    const prefix = folder ? `${folder}/` : '';
    // 同一门课的分集标题常常一样（P3、P4 都叫"第三章 恒定电流"）：
    // 撞名时补 P 号，而不是静默加 (2)——后者用户分不清哪篇是哪一集。
    // 只在真的撞名时才补，既有笔记的文件名不受影响。
    const resolvedBase = L.disambiguatePartName(
      base,
      this.identity(meta),
      (p) => Boolean(vault.getAbstractFileByPath(p)),
    );
    const name = resolvedBase.slice(prefix.length);
    let suffix = 1;
    let path = `${resolvedBase}.md`;
    while (vault.getAbstractFileByPath(path)) path = `${prefix}${name} (${++suffix}).md`;
    let directory = '';
    for (const part of folder.split('/').filter(Boolean)) {
      directory = directory ? `${directory}/${part}` : part;
      if (vault.getFolderByPath(directory)) continue;
      try { await vault.createFolder(directory); }
      catch (error) { if (!vault.getFolderByPath(directory)) throw error; }
    }
    // frontmatter 同时记视频身份（精确到分P）与笔记身份（可能跨分P）：
    // 前者用于"这段是哪一集"，后者用于"应该写进哪一篇"。
    return vault.create(path, `---\nvideo: ${JSON.stringify(meta.video)}\nvideo-margin-source: ${JSON.stringify(this.identity(meta))}\nvideo-margin-note: ${JSON.stringify(key)}\n---\n\n`);
  }

  /**
   * B 站字幕。
   *
   * B 站播放器不用原生 <track>，字幕由它自己的图层渲染，所以读 `video.textTracks`
   * 永远是空的 —— 之前的「本段无字幕」就是这么来的。正确来源是
   * `x/player/v2` 的 `subtitle.subtitles[].subtitle_url`，再用会话 cookie 取 JSON。
   * 走 webview 的 session.fetch，cookie 与用户实际登录态一致；未登录时接口返回空，
   * 这时只能如实说“未取到”，不能冒充“没有字幕”。
   */
  async fetchJson(wc, url, webview, { preferWebview = false } = {}) {
    const fetchFromWebview = async () => {
      if (!webview) return null;
      try {
        return await webview.executeJavaScript(
          `fetch(${JSON.stringify(url)},{credentials:'include',signal:AbortSignal.timeout(5000)}).then(r=>r.ok?r.json():null)`,
        );
      } catch (error) {
        this.recordDiagnostic('fetchErrors', { path: 'webview', url, error });
        return null;
      }
    };

    // Purchase status and player/v2 subtitles belong to the signed-in page session.
    // A successful anonymous response from another Electron session must not mask it.
    if (preferWebview) {
      const pageData = await fetchFromWebview();
      if (pageData) return pageData;
    }

    if (wc?.session?.fetch) {
      try {
        let timer;
        try {
          const request = wc.session.fetch(url, { credentials: 'include' }).then((res) => res.ok ? res.json() : null);
          const data = await Promise.race([request, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 5000); })]);
          if (data) return data;
        } finally { clearTimeout(timer); }
      } catch (error) {
        this.recordDiagnostic('fetchErrors', { path: 'session', url, error });
      }
    }

    if (!preferWebview) {
      const pageData = await fetchFromWebview();
      if (pageData) return pageData;
    }

    // Obsidian's host request stack is the final fallback. One Electron
    // session/webview failure does not prove a public endpoint is empty.
    if (typeof this.requestUrlImpl === 'function') {
      let timer;
      try {
        const response = await Promise.race([
          this.requestUrlImpl({
            url,
            method: 'GET',
            headers: {
              accept: 'application/json',
              referer: 'https://www.bilibili.com/',
            },
            throw: false,
          }),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(null), HOST_JSON_TIMEOUT_MS);
          }),
        ]);
        const status = Number(response?.status);
        if (!response || status < 200 || status >= 300) {
          this.recordDiagnostic('fetchErrors', {
            path: 'host',
            url,
            error: new Error(`host request status ${Number.isFinite(status) ? status : 'unknown'}`),
          });
          return null;
        }
        if (typeof response.json === 'function') return await response.json();
        if (response.json && typeof response.json === 'object') return response.json;
        if (typeof response.text === 'string' && response.text) return JSON.parse(response.text);
      } catch (error) {
        this.recordDiagnostic('fetchErrors', { path: 'host', url, error });
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  /**
   * 高赞评论（观众语境）。
   *
   * 记录型视频的字幕常常只有歌词、口播碎片或解说，靠它写不出"这段在讲什么"。
   * 评论里常有曲目名、版本号、剧情节点、梗的解释。它只用于**理解与释义**，
   * 不能写成视频里发生的事实；拿不到就不注入，不影响生成。
   */
  async hotComments(view, meta = this.meta(view), { limit = 5, params = null } = {}) {
    try {
      const info = params || await this.biliParams(view, meta);
      const aid = Number(info?.aid) || 0;
      if (!aid) return [];
      this.hotCommentsCache ||= new Map();
      const cached = this.hotCommentsCache.get(aid);
      if (cached && Date.now() < cached.until) return cached.list;

      const payload = await this.fetchJson(info.wc, `https://api.bilibili.com/x/v2/reply/main?type=1&oid=${aid}&mode=3&ps=${limit}`, info.webview);
      const result = normalizeHotComments(payload, limit);
      this.hotCommentsCache.set(aid, { list: result, until: Date.now() + 10 * 60 * 1000 });
      return result;
    } catch (error) {
      this.recordDiagnostic('fetchErrors', { path: 'comments', error });
      return [];
    }
  }

  /**
   * 视频元信息：分区、UP 主、简介、高赞评论。
   *
   * 这些决定笔记该按哪种架构组织：知识区/科技区走知识笔记，
   * 音乐/游戏/生活/影视走记录（时间线、版本、事件、观点）。
   * 取不到时返回 null，不阻塞跟随——只是少了这层判断依据。
   */
  async videoMeta(view, meta = this.meta(view)) {
    try {
      const params = await this.biliParams(view, meta);
      if (!params) return null;
      let comments = [];
      try {
        comments = await this.hotComments(view, meta, { params });
      } catch (_) {
        comments = [];
      }
      // The job serializer rejects shared object references as circular data.
      // Keep the compatibility aliases independent by creating plain-data copies.
      const copyComments = () => comments.map((row) => ({
        text: String(row?.text || ''),
        likes: Number(row?.likes) || 0,
      }));
      return {
        partition: params.partition || '',
        uploader: params.uploader || '',
        description: params.description || '',
        partTitle: params.partTitle || '',
        comments: copyComments(),
        hotComments: copyComments(),
      };
    } catch (error) {
      this.recordDiagnostic('metaWarnings', { field: 'video-meta', error });
      return null;
    }
  }

  /**
   * 新建笔记时用接口标题，而不是页面 DOM 标题。
   *
   * 真机缺陷：站内跳到下一支视频后立刻开始跟随，DOM 标题还停在上一支，
   * 于是新视频被建成「上一支视频的名字 · P1」。接口标题才是权威。
   * 拿不到就退回 DOM 标题，不阻塞。
   */
  async noteTitleFor(view, meta = this.meta(view)) {
    const fallback = String(meta?.title || '').trim();
    const bvid = /(BV[0-9A-Za-z]{10})/.exec(meta?.video || '')?.[1];
    if (!bvid) return fallback;
    this.titleCache ||= new Map();
    const cached = this.titleCache.get(bvid);
    if (cached && Date.now() < cached.until) return cached.title || fallback;
    try {
      const params = await this.biliParams(view, meta);
      const title = String(params?.title || '').trim();
      this.titleCache.set(bvid, { title, until: Date.now() + 10 * 60 * 1000 });
      return title || fallback;
    } catch (error) {
      this.recordDiagnostic('metaWarnings', { field: 'note-title', error });
      return fallback;
    }
  }

  async biliParams(view, meta = this.meta(view)) {
    const cheeseKey = this.identity(meta);
    if (cheeseKey.startsWith('bilibili:cheese:')) return this.cheeseParams(view, meta, cheeseKey);
    const bvid = /(BV[0-9A-Za-z]{10})/.exec(meta.video || '')?.[1];
    if (!bvid) return null;
    const part = Number(new URL(meta.video).searchParams.get('p')) || 1;
    const wc = this.plugin.capture.webContentsFor(view);
    const webview = view.containerEl.querySelector('webview');
    const info = await this.fetchJson(wc, `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, webview);
    if (info?.code !== 0 || info.data?.bvid !== bvid) return null;
    const page = info.data.pages?.find((item) => Number(item.page) === part);
    const cid = Number(page?.cid || (part === 1 ? info.data.cid : 0) || 0);
    return cid ? {
      bvid,
      part,
      cid,
      title: String(info.data.title || ''),
      partTitle: String(page?.part || ''),
      durationSeconds: Number(page?.duration || info.data.duration) || 0,
      // 分区、UP 主与简介决定"这篇该按知识笔记还是记录笔记来组织"。
      // 音乐区视频不会因为字幕里没有公式就该被写成"暂无学科知识"。
      partition: String(info.data.tname || ''),
      uploader: String(info.data.owner?.name || ''),
      description: String(info.data.desc || '').slice(0, 400),
      wc,
      webview,
    } : null;
  }

  async cheeseParams(view, meta, key) {
    const wc = this.plugin?.capture?.webContentsFor?.(view);
    const webview = view?.containerEl?.querySelector?.('webview');
    const epId = /:ep(\d+)$/.exec(key)?.[1] || null;

    // 当前集：单集 URL 直接可查；整季 URL 必须问播放器，不能拿 URL 猜。
    let episode = null;
    let seasonData = null;
    let seasonId = /:ss(\d+)$/.exec(key)?.[1] || null;
    if (epId) {
      const byEp = await this.fetchJson(wc, `https://api.bilibili.com/pugv/view/web/season?ep_id=${epId}`, webview, { preferWebview: true });
      if (byEp?.code === 0 && byEp.data) {
        seasonData = byEp.data;
        seasonId = String(byEp.data.season_id || seasonId || '');
        episode = (byEp.data.episodes || []).find((item) => String(item.id) === String(epId)) || null;
      }
      // 单集 URL 但该 ep 不在 season 列表里：不能悄悄退回第一集。
      // 用户明确要这一集，给他另一集的字幕与时长，比"取不到"更糟。
      if (!episode) return null;
    }
    if (!episode && seasonId) {
      const bySeason = await this.fetchJson(wc, `https://api.bilibili.com/pugv/view/web/season?season_id=${seasonId}`, webview, { preferWebview: true });
      if (bySeason?.code === 0 && bySeason.data) {
        seasonData = bySeason.data;
        // 整季页面上"正在播哪一集"只有播放器知道，URL 不携带集号。
        //
        // 先看服务端记录的续播位置（`user_status.progress.last_ep_id`）：
        // B 站前端就是按它 `setCurrentEp` 的，用它比盲取第一集准确得多。
        // 拿不到才退回第一集——但**必须标记 degraded**，让上层知道这一集
        // 的身份是猜的，不能拿它去写笔记（第一集的字幕写进第 N 集的笔记，
        // 是"归属对、内容错"的数据错乱，比取不到字幕严重得多）。
        const episodes = seasonData.episodes || [];
        // 先用**播放器实际在放的 cid** 认集：这是唯一不靠猜的证据。
        // 真机反馈里最刺眼的一条是"明明能看，插件却说无法确认在放哪一集"——
        // 整季 URL 不携带集号，旧实现只能按时长猜，猜不出就退回续播记录并标记
        // guessed，上层因此拒绝跟随。cid 与剧集列表一一对应，能读到就不必猜。
        // 读不到时行为不变（继续走时长 / 续播记录），不会更差。
        try {
          const played = await this.biliPlayedCid(view);
          const byCid = played?.cid
            ? episodes.find((item) => Number(item.cid) === Number(played.cid))
            : null;
          if (byCid) episode = byCid;
        } catch (error) {
          // 读不到播放器状态不是错误（cheese 页通常没有 data-cid）：记录后
          // 按时长与续播记录的老路继续。记下来是为了区分"页面没有 cid"与
          // "读取本身失败"——后者会随播放器版本变化而出现。
          this.recordDiagnostic('metaWarnings', { field: 'cheese-cid', error });
        }
        let playingDuration = 0;
        if (!episode) {
          // 整季页会在播放开始后把地址栏改写成具体集（`/cheese/play/ep…`）。
          // 这是**页面自己给出的身份**，不是猜。真机症状是"明明能看，插件说
          // 无法确认在放哪一集"——因为启动守卫在播放器完成跳转前就下了结论。
          //
          // 只等一次、且有冷却：cheeseParams 每取一次字幕都会调用，不能每次
          // 都阻塞两秒。冷却窗口内拿不到就按老路（时长 / 续播记录）继续。
          const readPlayedEp = () => {
            const current = String(webview?.getURL?.() || '');
            const playedEpId = /\/cheese\/play\/ep(\d+)/.exec(current)?.[1];
            return playedEpId ? episodes.find((item) => String(item.id) === playedEpId) || null : null;
          };
          episode = readPlayedEp();
          const waitKey = `bilibili:cheese:ss${seasonId}`;
          this.cheeseSeasonWaitAt ||= new Map();
          const lastWait = Number(this.cheeseSeasonWaitAt.get(waitKey)) || 0;
          if (!episode && webview && Date.now() - lastWait > 60000) {
            this.cheeseSeasonWaitAt.set(waitKey, Date.now());
            for (let attempt = 0; attempt < 4 && !episode; attempt += 1) {
              await new Promise((resolve) => setTimeout(resolve, 300));
              episode = readPlayedEp();
            }
          }
        }
        if (!episode) {
          try {
            // Use the actual playing media duration to identify the current episode.
            // A season's last_ep_id is only a resume hint; it is not proof of what is playing now.
            const rawDuration = await webview?.executeJavaScript?.('Number(document.querySelector("video")?.duration || 0)');
            playingDuration = Number(rawDuration) || 0;
          } catch (_) {
            playingDuration = 0;
          }
        }
        if (!episode) {
          const durationMatches = playingDuration > 0
            ? episodes.filter((item) => Number(item.duration) > 0 && Math.abs(Number(item.duration) - playingDuration) <= 2)
            : [];
          episode = durationMatches.length === 1 ? durationMatches[0] : null;
        }
        if (!episode) {
          const lastEp = Number(seasonData?.user_status?.progress?.last_ep_id) || 0;
          episode = (lastEp && episodes.find((item) => Number(item.id) === lastEp)) || episodes[0] || null;
          if (episode) episode = { ...episode, __guessed: true };
        }
      }
    }
    if (!episode) return null;

    const aid = Number(episode.aid) || 0;
    const cid = Number(episode.cid) || 0;
    if (!cid || !aid) return null;
    // 记住"这一集属于哪一季"，供 identity() 把集身份合成 `ep…@ss…`。
    // 只缓存，不改变本次返回值；identity() 是同步的，只能读缓存。
    if (seasonId && episode.__guessed) this.cheeseEpisodeBySeason?.delete(`bilibili:cheese:ss${seasonId}`);
    if (episode.id && seasonId && !episode.__guessed) {
      this.cheeseEpisodeBySeason ||= new Map();
      this.cheeseEpisodeBySeason.set(`bilibili:cheese:ss${seasonId}`, Number(episode.id));
    }
    return {
      bvid: episode.bvid || '',
      aid,
      cid,
      part: Number(episode.page) || 1,
      cheese: {
        seasonId: seasonId ? Number(seasonId) : null,
        epId: Number(episode.id) || (epId ? Number(epId) : null),
        title: episode.title || '',
        seasonTitle: seasonData?.title || '',
        duration: Number(episode.duration) || 0,
        index: Number(episode.index) || null,
        // 是否已购买。**不能用 playable/episode_can_view 判**：真机实测
        // 未购买时这两项照样是 true（试看也算 "playable"），只有试看片段可看。
        // 可靠判据是 season 的 user_status.payed，其次是 label/preview_toast
        // 里"试看/购买"的字样。
        purchase: cheesePurchaseState(seasonData, episode),
        previewToast: episode.preview_toast || '',
        // 这一集的身份是"猜"的还是"确定"的。整季 URL 且服务端没记录续播位置时
        // 只能退回第一集，此刻 cid/字幕/时长都可能是别的集——上层必须据此
        // 拒绝写笔记，而不是把第一集的内容记进第 N 集。
        guessed: episode.__guessed === true,
      },
      wc,
      webview,
    };
  }

  /**
   * 当前视频的总时长（秒）。用于核对字幕跨度是否属于这个视频。
   *
   * 两个来源：库内播放器的 <video> 在视图 DOM 里；B 站在 webview 内部，外层查不到，
   * 此时问接口要该分 P 的 duration。都取不到时返回 0，
   * 调用方必须把 0 当作"无法核对"而不是"不匹配"。
   */
  async videoDurationSeconds(view, meta) {
    try {
      const el = view?.containerEl?.querySelector?.('video');
      const local = Number(el?.duration);
      if (Number.isFinite(local) && local > 0) return local;
    } catch (error) {
      // 本地 <video> 不存在或还没加载元数据：这不是错误，但不能让异常
      // 把整条逻辑打断——继续走接口取时长。记一行原因便于真机排查。
      this.recordDiagnostic('durationFallbacks', { error });
    }
    try {
      const key = this.identity(meta);
      if (key.startsWith('bilibili:cheese:')) {
        const params = await this.cheeseParams(view, meta, key);
        const seconds = Number(params?.cheese?.duration);
        return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      }
      const part = Number(new URL(meta?.video || '').searchParams.get('p')) || 1;
      const bvid = /(BV[0-9A-Za-z]{10})/.exec(meta?.video || '')?.[1];
      if (!bvid) return 0;
      const wc = this.plugin?.capture?.webContentsFor?.(view);
      const webview = view?.containerEl?.querySelector?.('webview');
      const info = await this.fetchJson(wc, `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, webview);
      const page = info?.data?.pages?.find((x) => Number(x.page) === part);
      const d = Number(page?.duration);
      return Number.isFinite(d) && d > 0 ? d : 0;
    } catch (_) {
      return 0;
    }
  }

  async biliSubtitle(view, meta = this.meta(view)) {
    const key = this.identity(meta);
    const status = (value) => Object.assign([], { status: value });
    if (!key.startsWith('bilibili:')) return status('empty');
    this.subtitleRequests ||= new Map();
    const cached = this.subtitleRequests.get(key);
    if (cached && Date.now() < cached.until) return cached.promise;
    const entry = { until: Date.now() + 15000 };
    entry.promise = (async () => {
      const info = await this.biliParams(view, meta);
      if (!info) return status('error');
      const { aid, bvid, cid, wc, webview } = info;
      if (info.cheese?.guessed) return status('unknown-episode');
      if (info.cheese && info.cheese.purchase === 'preview-only') return status('locked');
      const query = aid ? `aid=${aid}` : `bvid=${bvid}`;
      const result = await this.fetchJson(wc, `https://api.bilibili.com/x/player/v2?${query}&cid=${cid}`, webview, { preferWebview: true });
      if (result?.code !== 0) return status('error');
      const tracks = result.data?.subtitle?.subtitles || [];
      const track = tracks.find((item) => /zh/i.test(item.lan)) || tracks[0];
      if (!track?.subtitle_url) {
        if (info.cheese && info.cheese.purchase === 'preview-only') return status('locked');
        return status(result.data?.need_login_subtitle ? 'login' : 'empty');
      }
      const url = new URL(track.subtitle_url, 'https://www.bilibili.com');
      // 防串集：URL 明确带了 cid 就必须与所选分 P 一致，不一致直接拒绝。
      // B 站 AI 字幕（aisubtitle.hdslb.com）的路径与参数都不带 cid，
      // 这属于"无法核对"而不是"核对不一致"——若按错处理，所有 AI 字幕都取不到，
      // 课程会静默变成无字幕，笔记质量随之下降。
      const trackCid = Number(url.searchParams.get('cid'));
      if (trackCid && trackCid !== cid) return status('error');
      if (url.protocol !== 'https:' || !/(^|\.)(bilibili\.com|hdslb\.com|bilivideo\.com)$/.test(url.hostname)) return status('error');
      const body = await this.fetchJson(wc, url.href, webview, { preferWebview: true });
      if (!Array.isArray(body?.body)) return status('error');
      const cues = body.body.map((cue) => ({ start: Number(cue.from), end: Number(cue.to), text: String(cue.content || '').trim() }))
        .filter((cue) => Number.isFinite(cue.start) && cue.text);
      if (!cues.length) return status('empty');
      // 内容核验：B 站字幕 CDN 真机实测会返回**别的视频**的字幕。
      // 10 次采样里只有 2–3 次是正确内容，其余是"离谱投稿第七集""最近一周的行情"
      // "作为科学界小有分量的奖项"等完全无关的东西。
      // 这类错误 URL 里的 cid 查不出来（同一 auth_key 会命中错误内容），
      // 但可以按时长 + 标题共现两个维度拦住。宁可判为无字幕，
      // 也不能把别人的话写进用户的课程笔记。
      // 取不到标题/时长时属于"无法核对"，放行而不是误杀。
      const titleCandidates = [
        info.partTitle,
        info.cheese?.title,
        info.title,
        info.cheese?.seasonTitle,
        meta?.title,
      ].filter((value) => typeof value === 'string' && value.trim());
      const durationSeconds = Number(info.cheese?.duration || info.durationSeconds)
        || await this.videoDurationSeconds(view, meta);
      const verifyCues = (list) => subtitleVerify.subtitleBelongsToVideo(list, {
        titles: titleCandidates,
        durationSeconds,
      });
      let verdict = verifyCues(cues);
      if (!verdict.ok && verdict.reason.includes('缺少可信的视频标题')) {
        // Without a verifiable source title, matching duration alone is not proof.
        return status('error');
      }
      if (!verdict.ok) {
        // 错取或无 URL 都要重取：真机 8 次采样里只有 1 次拿到正确字幕
        // （2 次是别人视频的内容、5 次根本没给 URL），只试一次等于永远拿不到。
        // 每次重取都要重新要 player/v2，才能拿到新的 auth_key。
        // 直接放弃会把"偶发串台"变成"永久无字幕"，用户会觉得插件坏了。
        // 但也不能无限重试——最多 4 次，之后老实报 error 让上层降级为无字幕。
        for (let attempt = 0; attempt < 4 && !verdict.ok; attempt += 1) {
          const again = await this.fetchJson(wc, `https://api.bilibili.com/x/player/v2?${query}&cid=${cid}`, webview, { preferWebview: true });
          const trackAgain = (again?.data?.subtitle?.subtitles || []).find((item) => /zh/i.test(item.lan))
            || (again?.data?.subtitle?.subtitles || [])[0];
          if (!trackAgain?.subtitle_url) continue;
          const retryBody = await this.fetchJson(wc, new URL(trackAgain.subtitle_url, 'https://www.bilibili.com').href, webview, { preferWebview: true });
          const retryCues = (retryBody?.body || [])
            .map((cue) => ({ start: Number(cue.from), end: Number(cue.to), text: String(cue.content || '').trim() }))
            .filter((cue) => Number.isFinite(cue.start) && cue.text);
          if (!retryCues.length) continue;
          const retryVerdict = verifyCues(retryCues);
          if (retryVerdict.ok) {
            entry.until = Date.now() + 10 * 60 * 1000;
            return retryCues;
          }
          verdict = retryVerdict;
        }
        // 多次都不像本课程：明确报错，让上层降级为无字幕而不是写入错内容
        return status('error');
      }
      entry.until = Date.now() + 10 * 60 * 1000;
      return cues;
    })().catch(() => status('error'));
    this.subtitleRequests.set(key, entry);
    if (this.subtitleRequests.size > 32) this.subtitleRequests.delete(this.subtitleRequests.keys().next().value);
    return entry.promise;
  }


  /** B 站按分集取字幕。其他播放器可读取自身 DOM 或媒体轨。 */
  async cues(view, meta = this.meta(view)) {
    const root = view.containerEl;
    const out = [];

    // Generic tracks cannot prove which Bilibili episode supplied the cues.
    const key = this.identity(meta);
    const bili = await this.biliSubtitle(view, meta);
    const currentMeta = this.meta(view);
    // A season URL may resolve to a verified episode while the request is in flight.
    // Compare the underlying URL to detect a real media switch, not that cache enrichment.
    if (L.videoKey(meta?.video || '') !== L.videoKey(currentMeta?.video || '')) {
      return Object.assign([], { status: 'empty' });
    }
    if (key.startsWith('bilibili:') || bili.length) return bili;

    if (root) {
      root.querySelectorAll('[data-part="cue"][data-start]').forEach((el) => {
        const st = Number(el.getAttribute('data-start'));
        const tx = (el.textContent || '').trim();
        if (Number.isFinite(st) && tx) out.push({ start: st, text: tx });
      });
      if (out.length) return out.length ? out : bili;

      for (const el of root.querySelectorAll('track[kind="subtitles"],track[kind="captions"]')) {
        const tr = el.track;
        if (!tr) continue;
        try {
          if (tr.mode === 'disabled') tr.mode = 'hidden';
          const cs = tr.cues;
          if (!cs) continue;
          for (let i = 0; i < cs.length; i += 1) {
            if (cs[i] && cs[i].text) out.push({ start: cs[i].startTime, end: cs[i].endTime, text: String(cs[i].text).replace(/<[^>]+>/g, '') });
          }
        } catch (error) {
          // 字幕轨读取失败是"这段没有字幕"的一种情形，不是崩溃点：
          // 记下原因后继续走下一个来源，否则整段会静默退化成纯截图。
          this.recordDiagnostic('cueErrors', { source: 'track', error });
        }
        if (out.length) return out.length ? out : bili;
      }
    }

    // Read native text tracks for other webview-backed players.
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
              for(var j=0;j<t.cues.length;j++){ res.push({start:t.cues[j].startTime,end:t.cues[j].endTime,text:t.cues[j].text.replace(/<[^>]+>/g,'')}) }
            }
            return res;
          })()`);
          if (Array.isArray(arr)) {
            arr.forEach((c) => {
              if (Number.isFinite(c.start) && c.text) out.push({ start: c.start, text: c.text });
            });
          }
        } catch (error) {
          // guest 注入失败（页面已跳转、webContents 已销毁）时如实留痕，
          // 不把"没取到字幕"伪装成"这个视频没有字幕"。
          this.recordDiagnostic('cueErrors', { source: 'guest', error });
        }
      }
    }
    return out.length ? out : bili;
  }
}

module.exports = { MediaAdapter, cheesePurchaseState, normalizeHotComments };
