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

function sponsorRanges(chapters) {
  return (Array.isArray(chapters) ? chapters : [])
    .filter((chapter) => /^(?:广告(?:时间)?|赞助(?:片段)?|商业推广|本期赞助|sponsored segment)$/iu.test(String(chapter?.content || '').trim()))
    .map((chapter) => [Number(chapter.from), Number(chapter.to)])
    .filter(([from, to]) => Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to > from);
}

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
 * Maximum wait before a sample when Bilibili part identity is temporarily unstable.
 *
 * Real playback showed a part-switch window of about 1.5 seconds: the video changes
 * before the page state catches up. With a 500 ms sampling interval, a short wait
 * usually yields a consistent identity. If identity does not stabilize, the caller
 * treats it as untrusted and skips the sample rather than misattributing evidence.
 *
 * The 1,200 ms limit is below 2.5 sampling intervals, avoiding a delay into the next
 * sample while covering most observed part-switch windows.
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

const NAMED_HTML_ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  middot: '·', hellip: '…', mdash: '—', ndash: '–',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
});

/** Decode the small HTML entity set that appears in Bilibili titles without a DOM. */
function decodeHtmlEntities(value) {
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
    const lower = String(body).toLowerCase();
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return Object.hasOwn(NAMED_HTML_ENTITIES, lower) ? NAMED_HTML_ENTITIES[lower] : whole;
  });
}

/** Normalize API/page titles: decode entities, drop invisible controls, collapse whitespace and site suffixes. */
function normalizeDisplayTitle(value) {
  return decodeHtmlEntities(value)
    .replace(/[\u200B-\u200D\u2060\uFEFF\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[_|｜]\s*哔哩哔哩.*$/i, '')
    .replace(/\s*-\s*bilibili.*$/i, '')
    .trim()
    .slice(0, 200);
}

/**
 * Resolve human titles from one Bilibili view API response.
 *
 * Course folder uses the collection title when the video belongs to a multi-entry
 * collection/season; note filename uses the part title only for real multi-part videos.
 */
function resolveBvTitles(data, part = 1) {
  const videoTitle = normalizeDisplayTitle(data?.title);
  const pages = Array.isArray(data?.pages) ? data.pages : [];
  const page = pages.find((item) => Number(item?.page) === Number(part)) || null;
  const partTitle = normalizeDisplayTitle(page?.part);
  const seasonTitle = normalizeDisplayTitle(data?.ugc_season?.title);
  const multiPart = pages.length > 1 || Number(data?.videos) > 1 || Number(data?.ugc_season?.ep_count) > 1;
  const courseTitle = multiPart && seasonTitle ? seasonTitle : (videoTitle || seasonTitle);
  const noteTitle = multiPart && partTitle ? partTitle : (videoTitle || partTitle);
  return { videoTitle, partTitle, seasonTitle, courseTitle, noteTitle };
}

/** Resolve paid-course season and episode titles from the pugv season response. */
function resolveCheeseTitles(seasonData, episode) {
  const episodeTitle = normalizeDisplayTitle(episode?.title);
  const courseTitle = normalizeDisplayTitle(seasonData?.title) || episodeTitle;
  return { courseTitle, noteTitle: episodeTitle || courseTitle };
}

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
 * Reduce an exception to a safe diagnostic category without storing its raw message or stack.
 *
 * The exported `_vm-debug.json` is user-shareable. Raw messages may contain full URLs,
 * subtitle endpoints, or cookie names. Diagnostics should distinguish network and
 * permission failures without exposing private addresses or session details.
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
    // mx-url / mx-file: MX media-note views with a file that can receive notes.
    // webviewer: Obsidian's built-in browser; it has a URL and requires a separate note.
    if (type === VIEW_TYPE || type === 'mx-url' || type === 'mx-file') return true;
    if (type === 'webviewer') {
      const guest = view.containerEl?.querySelector('webview');
      if (!guest) return false;
      // In production the surface tracker proves a visible HTML5 video exists; this
      // replaces a Bilibili-only whitelist and avoids mounting on pages without video.
      if (this.plugin.guestSurfaces?.isVisible) return this.plugin.guestSurfaces.isVisible(guest);
      return Boolean(this.plugin.playerCapture?.trustedGuest?.(guest));
    }
    const root = view.containerEl;
    return Boolean(root?.querySelector?.('video'));
  }

  /**
   * Find all media views in the workspace, not only the active leaf.
   *
   * viewOfBinding() uses this method to locate the view associated with a binding during
   * subtitle retrieval. Keep one authoritative implementation here; the plugin facade
   * should only forward to it rather than maintain a duplicate implementation.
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
   * Refresh the cache for the currently playing Bilibili part.
   *
   * meta() is synchronous, while reading cid through executeJavaScript is asynchronous.
   * Follow refreshes this cache before each sample and meta() reads only the cached value.
   * This preserves meta()'s synchronous contract while exposing the actual part identity.
   * Entries are keyed by the webview element and replaced naturally after a part switch.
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
    // When page state disagrees with actual playback, wait briefly and read it again.
    // Observed part-switch windows are about 1.5 seconds; a short wait usually stabilizes the media identity.
    // This is safer than recording a sample with a stale identity.
    const deadline = Date.now() + PART_STABLE_WAIT_MS;
    while (info && info.stale && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      const next = await this.biliPlayedCid(view);
      if (next) info = next;
    }

    if (info) this.biliPlayedCidCache.set(webview, info);
    else this.biliPlayedCidCache.delete(webview);
    const bvid = /^bilibili:(BV[0-9A-Za-z]{10})(?:#p\d+)?$/.exec(sourceKey)?.[1];
    const ranges = bvid && info && !info.stale && this.biliSponsorChapters?.get(`${bvid}+${info.cid}`);
    if (ranges?.length) {
      const skipped = await webview.executeJavaScript(`(() => {
        const video = document.querySelector('video');
        const page = window.__INITIAL_STATE__;
        if (!video || video.paused || video.seeking || location.hostname !== 'www.bilibili.com'
          || !location.pathname.split('/').includes(${JSON.stringify(bvid)})
          || Number(page?.cid) !== ${JSON.stringify(info.cid)}) return null;
        const range = ${JSON.stringify(ranges)}.find(([from, to]) =>
          from <= video.currentTime && video.currentTime < to && to < video.duration);
        if (!range) return null;
        video.currentTime = range[1];
        return range;
      })()`);
      if (skipped) return { ...info, sponsorSkipped: true };
    }
    return info;
  }

  /**
   * Return the actual currently playing Bilibili part.
   *
   * Do not trust the URL alone. Bilibili is a single-page application: during automatic
   * part changes, the video changes before the URL. Measurements at 100 ms intervals
   * showed a roughly 1.5-second window in which the frame and duration belonged to the
   * new part while the URL still named the previous part. Sampling then would attach
   * the new part's evidence to the previous part.
   *
   * Prefer identity exposed by the media page itself: each part has a unique cid
   * available through __INITIAL_STATE__.cid or the part-list data-cid. Use the URL only
   * as a fallback when cid is unavailable.
   *
   * @returns {Promise<{cid:number, part:number|null}|null>} Null means identity could not be verified.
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

        // Cross-check the reported part against video.duration; a mismatch means page state has not caught up.
        // During this part-switch window, the reported identity is untrusted.
        //
        // This check uses only page-provided pages[].duration and video.duration.
        // It requires neither an external request nor a guessed identity.
        if (st.p !== undefined && st.videoData && st.videoData.pages && v && v.duration > 0) {
          var cur = null;
          for (var i = 0; i < st.videoData.pages.length; i++) {
            if (st.videoData.pages[i].page === st.p) { cur = st.videoData.pages[i]; break; }
          }
          if (cur && cur.duration > 0) {
            var gap = Math.abs(Math.round(v.duration) - cur.duration);
            // Allow a two-second tolerance for minor duration differences between quality levels.
            // Different parts normally differ by much more.
            if (gap > 2) { out.stale = true; out.why = 'duration-mismatch:' + Math.round(v.duration) + 'vs' + cur.duration; }
          }
        }

        // 1) Player-owned state
        if (st.cid) { out.cid = Number(st.cid); if (st.p !== undefined) out.part = Number(st.p); return JSON.stringify(out); }
        // 2) Player global object (available in some versions)
        var idx = NaN;
        try {
          if (window.player && typeof window.player.getCurrentPlayIndex === 'function') {
            idx = Number(window.player.getCurrentPlayIndex());
            if (Number.isFinite(idx)) out.part = idx + 1;
          }
        } catch (e) { out.playerError = String((e && e.message) || e); }
        // 3) data-cid on the currently highlighted part-list item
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
      // Return null when identity cannot be read; callers must treat it as unverifiable rather than guess.
      return null;
    }
  }

  meta(view) {
    // Without a media view, return empty metadata rather than throwing.
    // Commands and scripts may run outside a media pane and can handle { title: '', video: '' } explicitly.
    // This avoids throwing and does not interrupt the broader workflow.
    if (!view) return { title: '', video: '', duration: 0 };
    const type = typeof view.getViewType === 'function' ? view.getViewType() : '';
    const isWebviewer = type === 'webviewer' || type === VIEW_TYPE;
    const mediaFile = view.mediaFile || (type === 'mx-file' && view.file);
    if (mediaFile?.extension && mediaFile.extension !== 'md') {
      return { title: mediaFile.basename, video: `vault:${mediaFile.path}`, duration: 0 };
    }
    // A webviewer view.file may refer to an open Markdown note, not the video source.
    // Trust view.file for mx-url and mx-file views only.
    const file = !isWebviewer && ['mx-file', 'mx-url'].includes(type) ? view.file || null : null;
    const fm = file ? this.plugin.app.metadataCache.getFileCache(file)?.frontmatter || {} : {};
    const wv = view.containerEl && view.containerEl.querySelector('webview');

    // Source URL precedence: frontmatter -> current webview URL -> legacy src attribute.
    let src = isWebviewer ? '' : fm.video || fm.media || fm.src || '';
    if (wv) {
      // Bilibili navigation is an SPA transition. The webview src attribute may remain stale after selecting another part.
      // getURL() reflects the current page and prevents a new video from being bound to the previous part's note.
      try {
        if (typeof wv.getURL === 'function') src = wv.getURL() || src;
      } catch (error) {
        // getURL() may throw during navigation. Fall back to src but retain the diagnostic reason.
        // This helps distinguish an identity mismatch from an unexpected title change.
        this.recordDiagnostic('metaWarnings', { field: 'url', error });
      }
      if (!src) src = wv.getAttribute('src') || wv.src || '';
    }
    if (!src && typeof view.url === 'string') src = view.url;

    // Bilibili's URL may lag behind playback by about 1.5 seconds during part changes.
    // Correct the part number with the currently playing cid to avoid misattribution.
    //
    // Rewrite the URL-derived part only when it conflicts with the verified cid.
    // Leave the identity untouched when both values agree.
    let playedCid = null;
    let partUnstable = false;
    if (wv && /bilibili\.com/.test(src)) {
      playedCid = this.biliPlayedCidCache?.get(wv) ?? null;
      // This synchronous path cannot await; refreshPlayedPart() performs the asynchronous read.
      // Follow refreshes the value before each sample through FollowSession.onBeforeSample.
      // Use the cache here and never guess when no cached value is available.
      if (playedCid?.part && playedCid.hrefP && playedCid.part !== playedCid.hrefP) {
        try {
          const u = new URL(src);
          u.searchParams.set('p', String(playedCid.part));
          src = u.href;
        } catch (error) {
          // Keep the original value when the URL is invalid; identity correction requires a parseable address.
          // Constructing a malformed URL is worse than leaving one sample uncorrected; retain the reason.
          this.recordDiagnostic('metaWarnings', { field: 'part-rewrite', error });
        }
      }
      // Mark unstable identity for the caller to handle explicitly.
      // Do not silently persist evidence with a questionable identity.
      partUnstable = Boolean(playedCid?.stale);
    }

    // Prefer the webview document.title; view.title may reflect an adjacent note in split panes.
    let title = isWebviewer ? '' : fm.title || '';
    if (!title && wv && typeof wv.getTitle === 'function') {
      try {
        title = wv.getTitle() || '';
      } catch (error) {
        // Continue to the next title source when this read fails; retain diagnostics to distinguish a genuinely missing title from a metadata-read failure.
        // a failed read, which may indicate a host-version compatibility issue.
        this.recordDiagnostic('metaWarnings', { field: 'title', error });
      }
    }
    if (!title && view.title) title = typeof view.title === 'string' ? view.title : '';
    if (!title && file) title = file.basename;
    if (!title) title = L.cleanSourceUrl(src) || '未命名视频';
    // document.title may include a site suffix such as _bilibili.
    title = normalizeDisplayTitle(title);

    return {
      file,
      title: String(title).slice(0, 200),
      video: L.cleanSourceUrl(src),
      uid: fm['mx-uid'] || '',
      duration: Number(fm.duration) || 0,
      // Lets callers determine whether the current part identity is trusted. Undefined means the check does not apply.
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
   * Derive the note identity used to select the destination note. Keep it separate
   * from the media identity that identifies the video itself.
   *
   * In per-part mode, note identity equals video identity (one note per part). In
   * per-course mode, the part suffix is removed (one note for the whole course).
   *
   * noteBindings are keyed by note identity. Reusing video identity in per-course mode
   * would cause each later part to miss the existing course-note binding and create
   * another file, silently breaking the one-note-per-course setting.
   */
  noteKey(meta) {
    const key = this.identity(meta);
    if (!key) return '';
    return this.plugin.settings.noteGrouping === L.NOTE_GROUPING.PER_COURSE ? L.courseGroupKey(key) : key;
  }

  /**
   * Authoritative note identity recorded in a note's frontmatter.
   *
   * Prefer plugin-owned `video-margin-note`; a raw season URL in `video` is mutable
   * because the same season page plays every episode. Resolving that URL through
   * the live episode cache made one old note claim every later episode.
   */
  noteIdentityFromFrontmatter(file) {
    const fm = this.plugin?.app?.metadataCache?.getFileCache?.(file)?.frontmatter || {};
    const stored = typeof fm['video-margin-note'] === 'string' ? fm['video-margin-note'].trim() : '';
    const source = typeof fm['video-margin-source'] === 'string' ? fm['video-margin-source'].trim() : '';
    const rawKey = stored || source;
    if (rawKey) {
      return this.plugin.settings.noteGrouping === L.NOTE_GROUPING.PER_COURSE
        ? L.courseGroupKey(rawKey)
        : rawKey;
    }
    const raw = fm.video || fm.media || fm.src;
    if (!raw) return '';
    const fromUrl = this.noteKey({ video: raw });
    return this.plugin.settings.noteGrouping === L.NOTE_GROUPING.PER_COURSE
      ? L.courseGroupKey(fromUrl)
      : fromUrl;
  }

  /** Reject unresolved template folders or blank paths as binding targets. */
  isUsableNotePath(value) {
    const raw = typeof value === 'string' ? value.trim() : '';
    return Boolean(raw) && !/\{\{|\}\}/.test(raw);
  }

  // Return current note-naming rules; defaults and the settings preview share this source.
  noteNameOptions() {
    return {
      template: this.plugin.settings.noteNameTemplate || '',
      grouping: this.plugin.settings.noteGrouping || L.NOTE_GROUPING.PER_PART,
    };
  }

  /**
   * Find or create the destination note for the current video.
   *
   * Infer meta from view when possible, but return null when both are unavailable.
   * Do not call this.meta(null) through a default parameter: commands, batch scripts,
   * and review-card actions may run without a media view.
   *
   * @param {object|null} view Media view; may be absent when meta is supplied explicitly
   */
  async noteFileFor(view, { choose = false, meta = null, force = false } = {}) {
    const resolved = meta || (view ? this.meta(view) : null);
    if (!resolved) return null;
    // Keep media identity (identification/deduplication) separate from note identity (binding/naming).
    // They differ in per-course mode; see noteKey().
    const videoKey = this.identity(resolved);
    if (!videoKey) return null;
    const key = this.noteKey(resolved);
    meta = resolved;
    const app = this.plugin.app;
    const bindings = this.plugin.settings.noteBindings;
    const explicitCandidate = Object.hasOwn(bindings, key) && typeof bindings[key] === 'string'
      ? bindings[key].trim()
      : '';
    const explicitPath = this.isUsableNotePath(explicitCandidate) ? explicitCandidate : '';
    const hasExplicit = Boolean(explicitPath);
    const explicit = hasExplicit && app.vault.getFileByPath(bindings[key] || '');
    if (!force && explicit?.extension === 'md') return explicit;
    if (!choose && (hasExplicit || force)) return null;
    this.noteBindings ||= new Map();
    const bound = this.noteBindings.get(key);
    if (!force && !hasExplicit && bound && this.isUsableNotePath(bound.path) && app.vault.getFileByPath(bound.path) === bound) return bound;
    const files = app.vault.getMarkdownFiles();
    const exact = files.filter((file) => this.isUsableNotePath(file.path)
      && this.noteIdentityFromFrontmatter(file) === key);
    let file = !force && !hasExplicit && exact.length === 1 ? exact[0] : null;
    // Ask about naming collisions as well as multiple candidates.
    // Silently appending (2) can split one course across indistinguishable note files.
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

  // Resolve the canonical path for a note under current naming rules, without collision suffixes.
  noteTargetPath(meta) {
    // The folder template supports {{course}}: paid courses use the season title,
    // BV multi-part courses use the video title.
    const folder = L.resolveNoteFolderPath(
      this.plugin.settings.noteFolder,
      meta?.courseTitle || '',
    );
    // Name from the media identity so the #pN suffix remains available, not from noteKey.
    //
    // noteKey() removes the part suffix in per-course mode for binding,
    // but noteNameFor() needs the part identity to recognize multi-part courses.
    // Passing noteKey would prevent the per-course naming branch from recognizing the part.
    // Keep binding on noteKey and naming on media identity; the two have different responsibilities.
    return L.notePathFor({ folder, key: this.identity(meta), title: meta.title }, this.noteNameOptions());
  }

  /**
   * Check whether the target path belongs to a different course.
   *
   * Different parts of the same Bilibili course may share a title. Treating that as a
   * collision would prompt the user on every part switch. Ask only when the path
   * belongs to another course; createMediaNote() distinguishes same-course parts
   * with the part number.
   */
  notePathCollision(meta) {
    try {
      const path = `${this.noteTargetPath(meta)}.md`;
      const occupied = this.plugin.app.vault.getAbstractFileByPath(path);
      if (!occupied) return false;
      // A note for another part of the same course is not a collision; part-aware naming handles it.
      const occupiedKey = this.noteIdentityFromFrontmatter(occupied);
      if (!occupiedKey) return true;   // Treat an unknown owner as a collision to avoid overwriting a possibly user-owned file.
      const currentKey = this.noteKey(meta);
      return L.courseGroupKey(occupiedKey) !== L.courseGroupKey(currentKey);
    } catch (_) {
      // Directory configuration errors are reported by createMediaNote(), which owns path creation.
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
    // Resolve the folder template the same way noteTargetPath() does.
    // Using noteFolderPath() here left `{{course}}` literal, so the note landed in a folder literally named
    // "{{course}}" while the collision check looked at the expanded path. Both paths must use one resolver.
    const folder = L.resolveNoteFolderPath(
      this.plugin.settings.noteFolder,
      meta?.courseTitle || '',
    );
    // Use logic.notePathFor as the single naming implementation shared by defaults and the settings preview.
    // Do not duplicate filename normalization here or the preview and created filename may diverge.
    //
    // key is the note identity stored in frontmatter; in per-course mode it has no part suffix.
    // Use media identity for naming so per-course mode can still recognize a part of a multi-part course.
    const base = L.notePathFor({ folder, key: this.identity(meta), title: meta.title }, this.noteNameOptions());
    const prefix = folder ? `${folder}/` : '';
    // Different parts of one course may share a title.
    // On a real collision, append the part number instead of a generic (2) suffix.
    // Add the suffix only on collision; existing note paths remain unchanged.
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
    // Store both media identity (the exact part) and note identity (the destination note) in frontmatter.
    // Media identity identifies the part that produced the segment; note identity selects the destination note.
    const sourceKey = this.identity(meta);
    const episodeId = /^bilibili:cheese:ep(\d+)$/.exec(sourceKey)?.[1];
    const storedVideo = episodeId
      ? `https://www.bilibili.com/cheese/play/ep${episodeId}`
      : meta.video;
    return vault.create(path, `---\nvideo: ${JSON.stringify(storedVideo)}\nvideo-margin-source: ${JSON.stringify(sourceKey)}\nvideo-margin-note: ${JSON.stringify(key)}\n---\n\n`);
  }

  /**
   * Retrieve Bilibili subtitles.
   *
   * Bilibili renders subtitles in its own overlay rather than native <track> elements,
   * so video.textTracks is empty. The supported source is x/player/v2
   * subtitle.subtitles[].subtitle_url, followed by a JSON request using the webview
   * session cookie. This preserves the user's login state. An empty response means
   * subtitles were not retrieved; it does not prove the video has none.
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
   * Retrieve highly liked comments as audience context.
   *
   * Record-style videos may contain only lyrics, short spoken fragments, or narration.
   * Comments can clarify track names, versions, plot points, and community references.
   * Use them only for interpretation, never as facts about what happened in the video.
   * If comments are unavailable, omit them without blocking note generation.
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
   * Retrieve video metadata: category, uploader, description, and highly liked comments.
   *
   * Metadata helps the model choose an organization appropriate to the medium: knowledge
   * and technology videos often benefit from explanatory notes, while music, games,
   * lifestyle, and film may be better represented as timelines, versions, events, or
   * viewpoints. Return null when unavailable; follow must continue without it.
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
        // Paid-course fallback: use the single episode title as the lesson title instead of an empty value.
        partTitle: params.partTitle || params.cheese?.title || '',
        comments: copyComments(),
        hotComments: copyComments(),
      };
    } catch (error) {
      this.recordDiagnostic('metaWarnings', { field: 'video-meta', error });
      return null;
    }
  }

  /**
   * Prefer the API title over the page DOM title when creating a note.
   *
   * During in-site navigation, the DOM title may still belong to the previous video.
   * Use the API title when available and fall back to the DOM title without blocking.
   */
  async noteTitleFor(view, meta = this.meta(view)) {
    const fallback = normalizeDisplayTitle(meta?.title);
    // Paid courses are named per episode: a whole-course title collides in this vault and gains a (2)
    // suffix, and users cannot tell which lecture a note covers. The episode title is the lesson title.
    const cheeseKey = this.identity(meta);
    if (cheeseKey.startsWith('bilibili:cheese:')) {
      try {
        const params = await this.cheeseParams(view, meta, cheeseKey);
        const episodeTitle = normalizeDisplayTitle(params?.cheese?.title || params?.title || '');
        if (episodeTitle) return episodeTitle;
      } catch (error) {
        this.recordDiagnostic('metaWarnings', { field: 'cheese-note-title', error });
      }
      return fallback;
    }
    const bvid = /(BV[0-9A-Za-z]{10})/.exec(meta?.video || '')?.[1];
    if (!bvid) return fallback;
    const part = (() => {
      try { return Number(new URL(meta.video).searchParams.get('p')) || 1; } catch { return 1; }
    })();
    const cacheKey = `${bvid}#p${part}`;
    this.titleCache ||= new Map();
    const cached = this.titleCache.get(cacheKey);
    if (cached && Date.now() < cached.until && cached.title) return cached.title;
    try {
      const params = await this.biliParams(view, meta);
      const title = normalizeDisplayTitle(params?.noteTitle || params?.partTitle || params?.title || '');
      if (!title) return fallback;
      this.titleCache.set(cacheKey, { title, until: Date.now() + 10 * 60 * 1000 });
      return title || fallback;
    } catch (error) {
      this.recordDiagnostic('metaWarnings', { field: 'note-title', error });
      return fallback;
    }
  }

  /**
   * Course name, used for the `Video Notes/{{course}}/…` folder.
   *
   * Paid courses use the season title; a multi-part BV video uses the video title.
   * When neither is available this falls back to the page title, so notes never land in an unnamed
   * course.
   */
  async courseTitleFor(view, meta = this.meta(view)) {
    const fallback = normalizeDisplayTitle(meta?.title);
    const key = this.identity(meta);
    if (!key) return fallback;
    this.courseTitleCache ||= new Map();
    const bvid = /(BV[0-9A-Za-z]{10})/.exec(meta?.video || '')?.[1] || '';
    const cacheKey = key.startsWith('bilibili:cheese:')
      ? key
      : (bvid ? `course:${bvid}` : key);
    const cached = this.courseTitleCache.get(cacheKey);
    if (cached && Date.now() < cached.until && cached.title) return cached.title;
    let title = '';
    try {
      if (key.startsWith('bilibili:cheese:')) {
        const params = await this.cheeseParams(view, meta, key);
        title = normalizeDisplayTitle(params?.cheese?.seasonTitle || params?.courseTitle || '');
      } else if (key.startsWith('bilibili:')) {
        const params = await this.biliParams(view, meta);
        title = normalizeDisplayTitle(params?.courseTitle || params?.title || '');
      }
    } catch (error) {
      this.recordDiagnostic('metaWarnings', { field: 'course-title', error });
    }
    if (!title) return fallback;
    this.courseTitleCache.set(cacheKey, { title, until: Date.now() + 10 * 60 * 1000 });
    return title;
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
    const titles = resolveBvTitles(info.data, part);
    return cid ? {
      bvid,
      part,
      cid,
      title: titles.videoTitle,
      partTitle: titles.partTitle,
      courseTitle: titles.courseTitle,
      noteTitle: titles.noteTitle,
      seasonTitle: titles.seasonTitle,
      durationSeconds: Number(page?.duration || info.data.duration) || 0,
      // Category, uploader, and description help distinguish explanatory notes from record-style notes.
      // A music video should not be treated as lacking subject knowledge merely because its subtitles contain no formulas.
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

    // Resolve the current episode: a single-episode URL is explicit; a season URL requires player state.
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
      // Do not silently fall back to episode one when an explicit episode ID is absent from the season list.
      // Returning another episode's subtitles is worse than returning no result.
      if (!episode) return null;
    }
    if (!episode && seasonId) {
      const bySeason = await this.fetchJson(wc, `https://api.bilibili.com/pugv/view/web/season?season_id=${seasonId}`, webview, { preferWebview: true });
      if (bySeason?.code === 0 && bySeason.data) {
        seasonData = bySeason.data;
        // A season URL does not identify the currently playing episode.
        //
        // Prefer the server-side resume value user_status.progress.last_ep_id.
        // The Bilibili frontend also uses this value when calling setCurrentEp().
        // If unavailable, a fallback to episode one must be marked degraded so callers know
        // the episode identity is guessed and must not be used to write notes.
        // Mismatched episode content is more damaging than missing subtitles.
        const episodes = seasonData.episodes || [];
        // Prefer the cid reported by the actual player; it identifies the current episode without guessing.
        // This avoids rejecting follow when the player can identify an episode but the season URL cannot.
        // The season URL contains no episode number; the previous fallback relied on duration and resume state.
        // A cid maps directly to an episode in the list, so no guess is needed when it is available.
        // If cid is unavailable, retain the existing duration/resume fallback.
        try {
          const played = await this.biliPlayedCid(view);
          const byCid = played?.cid
            ? episodes.find((item) => Number(item.cid) === Number(played.cid))
            : null;
          if (byCid) episode = byCid;
        } catch (error) {
          // Missing player state is not necessarily an error; Cheese pages often expose no data-cid.
          // Continue with duration and resume-position fallbacks, and distinguish an absent cid from
          // Distinguish an absent player field from a failed read, which may indicate a host-version compatibility issue.
          this.recordDiagnostic('metaWarnings', { field: 'cheese-cid', error });
        }
        let playingDuration = 0;
        if (!episode) {
          // A season page may rewrite its URL to a concrete episode after playback starts.
          // This page-provided episode identity is authoritative rather than inferred.
          // The start guard must allow the player to complete this navigation before deciding identity.
          //
          // Wait at most once and apply a cooldown because cheeseParams runs for every subtitle request.
          // During the cooldown, continue with duration and resume-position fallbacks.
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
    // Cache the season ID so identity() can compose an episode identity such as ep…@ss….
    // Do not change the current return value; identity() is synchronous and reads this cache only.
    if (seasonId && episode.__guessed) this.cheeseEpisodeBySeason?.delete(`bilibili:cheese:ss${seasonId}`);
    if (episode.id && seasonId && !episode.__guessed) {
      this.cheeseEpisodeBySeason ||= new Map();
      this.cheeseEpisodeBySeason.set(`bilibili:cheese:ss${seasonId}`, Number(episode.id));
    }
    const titles = resolveCheeseTitles(seasonData, episode);
    return {
      bvid: episode.bvid || '',
      aid,
      cid,
      part: Number(episode.page) || 1,
      // Paid courses have no part title; the episode title is the lesson title (typically a numbered
      // lecture name). Previously this returned only cheese.title, so params.partTitle and
      // params.title were both empty upstream and the note fell back to the course name, colliding
      // across episodes of one course and adding a (2) suffix.
      title: titles.noteTitle,
      partTitle: titles.noteTitle,
      courseTitle: titles.courseTitle,
      cheese: {
        seasonId: seasonId ? Number(seasonId) : null,
        epId: Number(episode.id) || (epId ? Number(epId) : null),
        title: titles.noteTitle,
        seasonTitle: normalizeDisplayTitle(seasonData?.title) || '',
        duration: Number(episode.duration) || 0,
        index: Number(episode.index) || null,
        // Determine purchase state from season.user_status.payed; do not rely on playable or episode_can_view.
        // Both flags may be true for an unpurchased preview, where only the preview segment is available.
        // Use label and preview_toast only as secondary indicators.
        // They may contain text indicating a preview or purchase requirement.
        purchase: cheesePurchaseState(seasonData, episode),
        previewToast: episode.preview_toast || '',
        // Report whether the episode identity is verified or guessed when a season URL has no resume position.
        // A fallback to episode one may expose a cid, subtitle track, and duration from another episode.
        // Callers must reject note persistence rather than write episode-one content into another episode's note.
        guessed: episode.__guessed === true,
      },
      wc,
      webview,
    };
  }

  /**
   * Return the current video duration in seconds for subtitle-span validation.
   *
   * Local video duration comes from the view's video element. Bilibili video elements
   * live inside the webview, so query the part API for its duration. Return zero when
   * neither source is available; callers must treat zero as unverifiable, not a mismatch.
   */
  async videoDurationSeconds(view, meta) {
    try {
      const el = view?.containerEl?.querySelector?.('video');
      const local = Number(el?.duration);
      if (Number.isFinite(local) && local > 0) return local;
    } catch (error) {
      // The local video element may be absent or its metadata may not be ready.
      // Record the reason and continue with the API fallback rather than aborting.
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
      // Prevent cross-part contamination. If the URL carries a cid it must match the
      // selected part. Bilibili AI subtitles (aisubtitle.hdslb.com) carry no cid in
      // path or query; that is unverifiable, not mismatched. Treating it as a mismatch
      // would disable every AI subtitle and silently reduce note quality.
      const verifiedTrackUrl = (value) => {
        const url = new URL(value, 'https://www.bilibili.com');
        if (url.searchParams.has('cid') && Number(url.searchParams.get('cid')) !== cid) return null;
        return url.protocol === 'https:' && /(^|\.)(bilibili\.com|hdslb\.com|bilivideo\.com)$/.test(url.hostname)
          ? url.href : null;
      };
      // Validate subtitle ownership; real CDN responses have sometimes belonged to other videos.
      // Some sampled responses contained unrelated content rather than the requested course subtitles.
      // The other samples contained unrelated news and award-description text.
      // The URL may not expose a cid, and a shared auth_key can still return unrelated content.
      // Use duration and title overlap to detect mismatches; prefer no subtitles
      // over writing another video's speech into the user's course notes.
      // If title or duration metadata is unavailable, treat ownership as unverifiable rather than falsely rejecting the candidate.
      const titleCandidates = [
        info.partTitle,
        info.cheese?.title,
        info.title,
        info.cheese?.seasonTitle,
      ].filter((value) => typeof value === 'string' && value.trim());
      let durationSeconds = Number(info.cheese?.duration || info.durationSeconds) || null;
      const verifyCues = (list) => subtitleVerify.subtitleBelongsToVideo(list, {
        titles: titleCandidates,
        durationSeconds,
      });
      // player/v2 can momentarily list no track, the AI CDN can return HTML or another
      // video's music track, and the next fresh auth_key may be correct again. Retry the
      // entire player/v2 -> subtitle_url -> body -> ownership pipeline with backoff.
      let cues = [];
      let failure = 'error';
      for (let attempt = 0; attempt < 8 && !cues.length; attempt += 1) {
        if (attempt > 0) {
          const delay = Math.min(1500, 250 * (2 ** Math.min(attempt - 1, 3)));
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
        const result = await this.fetchJson(wc, `https://api.bilibili.com/x/player/v2?${query}&cid=${cid}`, webview, { preferWebview: true });
        if (result?.code !== 0) { failure = 'error'; continue; }
        if (bvid && !info.cheese) {
          this.biliSponsorChapters ||= new Map();
          this.biliSponsorChapters.set(`${bvid}+${cid}`, sponsorRanges(result.data?.view_points));
          if (this.biliSponsorChapters.size > 32) this.biliSponsorChapters.delete(this.biliSponsorChapters.keys().next().value);
        }
        const tracks = result.data?.subtitle?.subtitles || [];
        const track = tracks.find((item) => /zh/i.test(item.lan)) || tracks[0];
        if (!track?.subtitle_url) {
          if (info.cheese && info.cheese.purchase === 'preview-only') return status('locked');
          if (result.data?.need_login_subtitle) return status('login');
          failure = 'empty';
          continue;
        }
        const url = verifiedTrackUrl(track.subtitle_url);
        if (!url) return status('error');
        const body = await this.fetchJson(wc, url, webview, { preferWebview: true });
        if (!Array.isArray(body?.body)) { failure = 'error'; continue; }
        const parsed = body.body.map((cue) => ({ start: Number(cue.from), end: Number(cue.to), text: String(cue.content || '').trim() }))
          .filter((cue) => Number.isFinite(cue.start) && cue.text);
        if (!parsed.length) { failure = 'empty'; continue; }
        if (durationSeconds === null) durationSeconds = await this.videoDurationSeconds(view, meta);
        const verdict = verifyCues(parsed);
        if (verdict.ok) { cues = parsed; failure = ''; break; }
        if (verdict.reason.includes('缺少可信的视频标题')) {
          // Without a verifiable source title, matching duration alone is not proof.
          return status('error');
        }
        failure = 'error';
      }
      if (!cues.length) return status(failure || 'error');
      entry.until = Date.now() + 10 * 60 * 1000;
      return cues;
    })().catch(() => status('error')).then((result) => {
      // Never pin an error in the 15 s in-flight cache: the next call should retry immediately.
      if (result && result.status === 'error') entry.until = 0;
      return result;
    });
    this.subtitleRequests.set(key, entry);
    if (this.subtitleRequests.size > 32) this.subtitleRequests.delete(this.subtitleRequests.keys().next().value);
    return entry.promise;
  }


  // Retrieve Bilibili subtitles by part; other players may expose DOM subtitles or media tracks.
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
          // A subtitle-track read failure is recoverable and should not crash the segment.
          // Record the reason and try the next source rather than silently degrading to screenshots only.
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
          // Record guest-injection failures, such as navigation or a destroyed webContents.
          // Do not misreport a retrieval failure as a video with no subtitles.
          this.recordDiagnostic('cueErrors', { source: 'guest', error });
        }
      }
    }
    return out.length ? out : bili;
  }
}

module.exports = {
  MediaAdapter,
  cheesePurchaseState,
  normalizeHotComments,
  decodeHtmlEntities,
  normalizeDisplayTitle,
  resolveBvTitles,
  resolveCheeseTitles,
};
