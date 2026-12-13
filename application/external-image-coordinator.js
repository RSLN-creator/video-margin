'use strict';

/**
 * Coordinate the external-image pipeline: search, license validation, download, persistence, and asset creation.
 *
 * This is the only Q3 entry point. It composes three capabilities:
 * - adapters/image-search-provider finds candidate images.
 * - domain/image-license decides whether a candidate can be used.
 * - adapters/image-download retrieves and validates trusted bytes.
 * It then persists the image through infrastructure/asset-store and creates an asset accepted by
 * contracts.createVisualAsset().
 *
 * Data flow:
 * resolve({ courseKey, topicKey, query, limit, signal })
 * -> searchProvider.search() (fail the whole request only when all query batches fail)
 * -> validate each candidate: license, usability, minimum size, and declared MIME
 * -> downloader.download() (candidate failures remain isolated)
 * -> assetStore.saveVisual() (continue only after bytes are persisted)
 * -> createVisualAsset({ source: 'external', ... })
 * -> { ok, assets, rejected }
 *
 * Invariants:
 * - Search success does not mean an image is usable. Only candidates that pass download and persistence become assets.
 *   URL-only candidates remain in `rejected` and must never be returned as usable images.
 * - Never reference an image that was not persisted. A save failure, including quota exhaustion, rejects the
 *   candidate and creates no asset, preventing broken links in the note.
 * - Unusable or unknown licenses are rejected by default and require human review; this layer must not weaken
 *   the policy defined by domain/image-license.
 * - `visualId` is derived from `courseKey + topicKey + imageUrl`, so repeated resolution reuses the same asset
 *   without another download or duplicate file.
 * - Failures must not be swallowed silently: each failure is returned in `rejected` and may be reported via onState.
 */

const { createHash } = require('node:crypto');

const {
  VISUAL_SOURCE,
  VISUAL_KIND,
  createVisualAsset,
} = require('../contracts');
const licenseLib = require('../domain/image-license');

/**
 * Minimum dimensions accepted for an external image.
 *
 * The 320x200 minimum is based on a note body width of roughly 700–900 px. At 320 px source width, a diagram
 * retains about 45% scaling margin while its lines and labels remain readable. Smaller thumbnails, icons, and
 * avatars become blurry in the note. A 200 px minimum height also rejects banner strips and decorative controls.
 */
const DEFAULT_MIN_SIZE = Object.freeze({ width: 320, height: 200 });

/** Declared MIME types that cannot be saved as bitmap images; reject them before downloading. */
const REJECTED_DECLARED_MIME = Object.freeze([
  'image/svg+xml', 'text/html', 'text/plain', 'application/json',
  'application/xhtml+xml', 'text/xml', 'application/xml',
]);
const MAX_SEARCH_QUERY_CHARS = 128;

const REJECT_CODE = Object.freeze({
  SOURCE_NOT_WHITELISTED: 'SOURCE_NOT_WHITELISTED',
  UNREADABLE_IMAGE: 'UNREADABLE_IMAGE',
  QUALITY_REJECTED: 'QUALITY_REJECTED',
  LICENSE_UNKNOWN: 'LICENSE_UNKNOWN',
  LICENSE_RESTRICTED: 'LICENSE_RESTRICTED',
  LICENSE_INVALID: 'LICENSE_INVALID',
  TOO_SMALL: 'TOO_SMALL',
  BAD_MIME_DECLARED: 'BAD_MIME_DECLARED',
  DOWNLOAD_FAILED: 'DOWNLOAD_FAILED',
  SAVE_FAILED: 'SAVE_FAILED',
  ASSET_INVALID: 'ASSET_INVALID',
  SEARCH_FAILED: 'SEARCH_FAILED',
  BAD_INPUT: 'BAD_INPUT',
});

/** Build a visualId from the three source identifiers; changing any one must create a distinct asset. */
function visualIdFor({ courseKey, topicKey, imageUrl }) {
  const digest = createHash('sha256')
    .update(`${courseKey}\u0000${topicKey}\u0000${imageUrl}`)
    .digest('hex');
  return `ext:${digest.slice(0, 16)}`;
}

/**
 * Normalize a visual category from a search result.
 *
 * Category affects note presentation only, not security decisions. Invalid values therefore fall back to OTHER
 * instead of rejecting the candidate.
 */
function safeKind(kind) {
  return Object.values(VISUAL_KIND).includes(kind) ? kind : VISUAL_KIND.OTHER;
}

/**
 * Search providers cap one query at 128 characters. A host whitelist can exceed that limit by itself, so split
 * the whitelist into a small number of bounded site-scoped queries instead of sending an invalid request.
 */
function whitelistSearchQueries(text, whitelist, maxChars = MAX_SEARCH_QUERY_CHARS) {
  const query = String(text || '').trim();
  const hosts = Array.isArray(whitelist) ? whitelist.filter(Boolean) : [];
  if (!hosts.length) return [query.slice(0, maxChars)];
  const suffixFor = (items) => ` (${items.map((host) => `site:${host}`).join(' OR ')})`;
  const batches = [];
  let current = [];
  for (const host of hosts) {
    if (!current.length) {
      current = [host];
      continue;
    }
    const candidate = [...current, host];
    const textRoom = maxChars - suffixFor(candidate).length - 1;
    if (textRoom < Math.min(24, query.length)) {
      batches.push(current);
      current = [host];
    } else {
      current = candidate;
    }
  }
  if (current.length) batches.push(current);
  return batches.map((items) => {
    const suffix = suffixFor(items);
    const room = Math.max(1, maxChars - suffix.length - 1);
    return `${query.slice(0, room).trim()}${suffix}`.slice(0, maxChars);
  });
}

/**
 * @param {object} deps
 * @param {object} deps.searchProvider Provider implementing search().
 * @param {object} deps.downloader Downloader implementing download().
 * @param {object} deps.assetStore Storage implementing saveVisual().
 * @param {object} [deps.license] License classifier; defaults to domain/image-license.
 * @param {(state:object) => void} [deps.onState] Progress callback; callback errors must not interrupt resolution.
 * @param {object} [deps.minSize] Overrides for minimum image dimensions.
 */
function createExternalImageCoordinator({
  searchProvider,
  // Reverse image search is an independent optional capability supplied by DeepSeek's image_search tool.
  // It is a different API from keyword search; without a provider, keyword search remains available.
  imageSearchProvider = null,
  downloader,
  assetStore,
  license = licenseLib,
  // Personal-study mode may allow images with unknown licenses, but still requires attribution and a review marker.
  // It defaults to false and must be explicitly enabled in settings.
  personalStudy = false,
  onState = null,
  minSize = {},
  allowedHosts = [],
  probeImageSize = null,
  judge = null,
} = {}) {
  if (!searchProvider || typeof searchProvider.search !== 'function') {
    throw new Error('external-image-coordinator 需要带 search() 的 searchProvider');
  }
  if (!downloader || typeof downloader.download !== 'function') {
    throw new Error('external-image-coordinator 需要带 download() 的 downloader');
  }
  if (!assetStore || typeof assetStore.saveVisual !== 'function') {
    throw new Error('external-image-coordinator 需要带 saveVisual() 的 assetStore');
  }
  const licenseJudge = license && typeof license.classifyLicense === 'function' ? license : licenseLib;
  const minWidth = Number(minSize.width ?? DEFAULT_MIN_SIZE.width);
  const minHeight = Number(minSize.height ?? DEFAULT_MIN_SIZE.height);
  const whitelist = (Array.isArray(allowedHosts) ? allowedHosts : [])
    .map((host) => String(host || '').trim().toLowerCase())
    .filter(Boolean);
  /** Map visualId to { asset, rejected } so repeated resolution in one process does not download again. */
  const resolved = new Map();

  /** Report progress without allowing arbitrary user callbacks to break the main pipeline; retain callback errors for diagnostics. */
  const stateErrors = [];
  function report(state) {
    if (typeof onState !== 'function') return;
    try {
      onState(state);
    } catch (error) {
      stateErrors.push(error);
      if (stateErrors.length > 20) stateErrors.shift();
    }
  }

  function reject(result, code, reason) {
    return { result, code, reason };
  }

/**
 * Resolve one search result into a persisted asset.
 * Returns `{ ok: true, asset }` or `{ ok: false, rejected }`.
 */
  async function resolveOne({ result, courseKey, topicKey, kind, query = '', signal }) {
    if (whitelist.length) {
      let host = '';
      try { host = new URL(result.pageUrl).hostname.toLowerCase(); } catch { host = ''; }
      const allowed = host && whitelist.some((entry) => host === entry || host.endsWith(`.${entry}`));
      if (!allowed) {
        return {
          ok: false,
          rejected: reject(result, REJECT_CODE.SOURCE_NOT_WHITELISTED, `来源 ${host || '未知站点'} 不在许可白名单内`),
        };
      }
    }
    // 1. License: unknown and restricted candidates are both unusable, but retain distinct rejection reasons.
    const license = licenseJudge.classifyLicense({
      licenseName: result.licenseText,
      licenseUrl: result.licenseUrl,
      pageUrl: result.pageUrl,
      attribution: result.author,
    });
    // Personal-study mode allows a candidate with an unknown license only when explicitly enabled.
    // Such assets still require source attribution and a review marker (see domain/image-license).
    // Restricted assets remain rejected: an explicit reuse prohibition is not the same as missing information.
    const usable = licenseJudge.isUsableForNote(license, { personalStudy });
    if (!usable.ok) {
      const code = license.status === licenseLib.LICENSE_STATUS.RESTRICTED
        ? REJECT_CODE.LICENSE_RESTRICTED
        : REJECT_CODE.LICENSE_UNKNOWN;
      return { ok: false, rejected: reject(result, code, `${usable.reason}（${license.note}）`) };
    }

    // 2. Minimum dimensions: use provider-declared pixels only; do not reject when dimensions are absent because the claim cannot be disproved.
    const declaredWidth = Number(result.width) || 0;
    const declaredHeight = Number(result.height) || 0;
    if (declaredWidth > 0 && declaredHeight > 0 && (declaredWidth < minWidth || declaredHeight < minHeight)) {
      return {
        ok: false,
        rejected: reject(
          result,
          REJECT_CODE.TOO_SMALL,
          `图片尺寸 ${declaredWidth}×${declaredHeight} 低于下限 ${minWidth}×${minHeight}，放进笔记会看不清`,
        ),
      };
    }

    // 3. Declared MIME: reject candidates known not to be bitmaps, but do not treat the declaration as trusted evidence.
    const declaredMime = String(result.mime || '').trim().toLowerCase();
    if (declaredMime && REJECTED_DECLARED_MIME.includes(declaredMime)) {
      return {
        ok: false,
        rejected: reject(result, REJECT_CODE.BAD_MIME_DECLARED, `提供方声明为 ${declaredMime}，不是可保存的位图`),
      };
    }

    const visualId = visualIdFor({ courseKey, topicKey, imageUrl: result.imageUrl });

    // 4. Download: the downloader sniffs the actual MIME type; do not trust upstream declarations.
    const fetched = await downloader.download({ url: result.imageUrl, signal });
    if (!fetched.ok) {
      return {
        ok: false,
        rejected: reject(result, REJECT_CODE.DOWNLOAD_FAILED, `下载失败（${fetched.code}）：${fetched.reason}`),
      };
    }

    if (typeof probeImageSize === 'function') {
      const size = probeImageSize(fetched.buffer);
      if (!size || !(size.width > 0) || !(size.height > 0)) {
        return {
          ok: false,
          rejected: reject(result, REJECT_CODE.UNREADABLE_IMAGE, '下载内容不是可识别的 PNG/JPEG/WebP 图片'),
        };
      }
      if (size.width < minWidth || size.height < minHeight) {
        return {
          ok: false,
          rejected: reject(result, REJECT_CODE.TOO_SMALL, `真实尺寸 ${size.width}×${size.height} 低于下限 ${minWidth}×${minHeight}`),
        };
      }
    }

    if (typeof judge === 'function') {
      let verdict;
      try {
        verdict = await judge({
          buffer: fetched.buffer,
          mime: fetched.mime,
          topic: query || topicKey,
          alt: result.title || '',
          pageUrl: result.pageUrl || '',
          signal,
        });
      } catch (error) {
        verdict = { ok: false, reason: `视觉审核异常：${error?.message || error}` };
      }
      if (!verdict || verdict.ok !== true) {
        return {
          ok: false,
          rejected: reject(result, REJECT_CODE.QUALITY_REJECTED, verdict?.reason || '视觉审核未通过'),
        };
      }
    }

    // 5. Persistence: a failed save, including quota exhaustion, must not produce an asset.
    let saved;
    try {
      saved = await assetStore.saveVisual({
        courseKey,
        visualId,
        buffer: fetched.buffer,
        mime: fetched.mime,
      });
    } catch (error) {
      if (error?.code === 'QUOTA_EXCEEDED') {
        return {
          ok: false,
          rejected: reject(result, REJECT_CODE.SAVE_FAILED, `附件配额不足，本张图片未保存：${error.message}`),
        };
      }
      return {
        ok: false,
        rejected: reject(result, REJECT_CODE.SAVE_FAILED, `图片落盘失败：${error?.message || error}`),
      };
    }

    // 6. Create the asset only after provenance and license data are available.
    let asset;
    try {
      asset = createVisualAsset({
        visualId,
        source: VISUAL_SOURCE.EXTERNAL,
        assetId: saved.assetId,
        path: saved.path,
        sha256: saved.sha256,
        bytes: saved.bytes,
        kind: safeKind(kind),
        provenance: {
          pageUrl: result.pageUrl,
          imageUrl: result.imageUrl,
          finalUrl: fetched.finalUrl,
          provider: result.provider,
          title: result.title,
          author: result.author,
          redirects: fetched.redirects,
        },
        license: {
          status: license.status,
          normalized: license.normalized,
          requiresAttribution: license.requiresAttribution,
          note: license.note,
          licenseUrl: result.licenseUrl || '',
        },
        alt: result.title || `外部图片：${topicKey}`,
      });
    } catch (error) {
      return {
        ok: false,
        rejected: reject(result, REJECT_CODE.ASSET_INVALID, `资产对象不合法：${error?.message || error}`),
      };
    }

    return { ok: true, asset, reused: Boolean(saved.reused) };
  }

/**
 * Search for external images for one topic, validate candidates, and persist accepted assets.
 *
 * @param {object} args
 * @param {string} args.courseKey Vault-relative directory key shared with captured frames.
 * @param {string} args.topicKey Stable topic identifier.
 * @param {string} args.query Search query.
 * @param {number} [args.limit] Maximum number of candidates to request.
 * @param {string} [args.kind] Target visual category.
 * @param {AbortSignal} [args.signal] Cancellation signal.
 * @returns {Promise<{ok:boolean, assets:Array, rejected:Array, reason?:string, provider?:string}>}
 */
  async function resolve({ courseKey, topicKey, query, limit = 5, kind = VISUAL_KIND.OTHER, signal = null } = {}) {
    const key = String(courseKey ?? '').trim();
    const topic = String(topicKey ?? '').trim();
    const text = String(query ?? '').trim();
    if (!key || !topic) {
      return {
        ok: false,
        assets: [],
        rejected: [],
        reason: `缺少 courseKey 或 topicKey，拒绝解析（courseKey=${key || '空'}，topicKey=${topic || '空'}）`,
      };
    }
    if (!text) {
      return { ok: false, assets: [], rejected: [], reason: '检索词为空，不发搜索请求' };
    }

    const queries = whitelistSearchQueries(text, whitelist);
    report({ phase: 'searching', topicKey: topic, queries });
    const outcomes = await Promise.all(queries.map((query) =>
      searchProvider.search({ query, limit, signal }).catch((error) => ({
        ok: false,
        code: 'NETWORK',
        reason: error?.message || String(error),
      }))));
    const successful = outcomes.filter((result) => result?.ok === true);
    if (!successful.length) {
      const failures = outcomes.map((result) => `${result?.code || 'UNKNOWN'}: ${result?.reason || '提供方没有返回原因'}`);
      const reason = `搜索失败：${failures.join('；')}`;
      report({ phase: 'search-failed', topicKey: topic, reason });
      // If every search request fails, there are no candidates to filter. Preserve the distinction between search failure and an empty result set.
      return { ok: false, assets: [], rejected: [], reason };
    }

    const seenCandidates = new Set();
    const candidates = successful.flatMap((searched) =>
      (Array.isArray(searched.results) ? searched.results : []).filter((result) => {
        const key = String(result?.imageUrl || result?.pageUrl || '');
        if (!key || seenCandidates.has(key)) return false;
        seenCandidates.add(key);
        return true;
      }));
    if (candidates.length === 0) {
      const reason = `没有搜到与「${text}」相关的图片`;
      report({ phase: 'empty', topicKey: topic, reason });
      return { ok: false, assets: [], rejected: [], reason };
    }

    report({ phase: 'filtering', topicKey: topic, total: candidates.length });
    const assets = [];
    const rejected = [];

    for (const result of candidates) {
      if (signal?.aborted) {
        rejected.push(reject(result, REJECT_CODE.BAD_INPUT, '解析已取消'));
        break;
      }

      const visualId = visualIdFor({ courseKey: key, topicKey: topic, imageUrl: result.imageUrl });
      // Idempotency: reuse a previously resolved candidate without downloading or persisting it again.
      if (resolved.has(visualId)) {
        const cached = resolved.get(visualId);
        if (cached.asset) {
          assets.push(cached.asset);
          continue;
        }
        rejected.push(cached.rejected);
        continue;
      }

      const outcome = await resolveOne({ result, courseKey: key, topicKey: topic, kind, query: text, signal });
      if (outcome.ok) {
        resolved.set(visualId, { asset: outcome.asset, rejected: null });
        assets.push(outcome.asset);
        report({ phase: 'downloaded', topicKey: topic, visualId: outcome.asset.visualId });
      } else {
        resolved.set(visualId, { asset: null, rejected: outcome.rejected });
        rejected.push(outcome.rejected);
        report({ phase: 'rejected', topicKey: topic, code: outcome.rejected.code, reason: outcome.rejected.reason });
      }
    }

    if (assets.length === 0) {
      // When every candidate is rejected, explain whether license, size, or download constraints caused the failure.
      const summary = rejected.slice(0, 3).map((r) => r.code).join('、');
      const reason = `搜到 ${candidates.length} 条候选，全部不可用（${summary}${rejected.length > 3 ? ' 等' : ''}）；未写入笔记`;
      report({ phase: 'all-rejected', topicKey: topic, reason, rejected: rejected.length });
      return { ok: false, assets: [], rejected, reason, provider: successful[0].provider };
    }

    report({ phase: 'done', topicKey: topic, accepted: assets.length, rejected: rejected.length });
    return { ok: true, assets, rejected, provider: successful[0].provider };
  }

/**
 * Search for equivalent or higher-quality external images using a reference image.
 *
 * Keep this as a separate entry point instead of overloading resolve(): keyword search and reverse image search
 * are different operations with different result semantics. Keyword search finds related images; reverse search
 * seeks alternate versions of the same image. Combining them would expose an input shape the underlying API
 * does not support.
 *
 * Both entry points share the same downstream validation and persistence path: license checks, download, MIME
 * sniffing, storage, and asset creation.
 *
 * @param {object} args
 * @param {string} args.courseKey
 * @param {string} args.topicKey
 * @param {string} args.imageDataUrl Reference image as a data URL.
 * @param {string} [args.topic] Text hint to help classify the requested image.
 * @param {number} [args.limit] Maximum number of candidates.
 * @param {string} [args.kind] Target visual category.
 * @param {AbortSignal} [args.signal] Cancellation signal.
 */
  async function resolveByImage({
    courseKey, topicKey, imageDataUrl, topicHint = '', limit = 5, kind = VISUAL_KIND.OTHER, signal = null,
  } = {}) {
    const key = String(courseKey ?? '').trim();
    const topic = String(topicKey ?? '').trim();
    if (!key || !topic) {
      return {
        ok: false,
        assets: [],
        rejected: [],
        reason: `缺少 courseKey 或 topicKey，拒绝解析（courseKey=${key || '空'}，topicKey=${topic || '空'}）`,
      };
    }
    if (!imageSearchProvider || typeof imageSearchProvider.searchByImage !== 'function') {
      return {
        ok: false,
        assets: [],
        rejected: [],
        reason: '未接入以图搜图能力（需要 DeepSeek 联网工具的图片搜索），本次不做外部补充',
      };
    }
    const dataUrl = String(imageDataUrl || '').trim();
    if (!dataUrl.startsWith('data:image/')) {
      return { ok: false, assets: [], rejected: [], reason: '以图搜图需要一张参考图（data URL）' };
    }

    report({ phase: 'searching-image', topicKey: topic });
    const searched = await imageSearchProvider.searchByImage({
      imageDataUrl: dataUrl, topic: String(topicHint ?? '').trim(), limit, signal,
    });
    if (!searched || searched.ok !== true) {
      const failure = searched || {};
      const reason = `图片搜索失败（${failure.code || 'UNKNOWN'}）：${failure.reason || '提供方没有返回原因'}`;
      report({ phase: 'search-failed', topicKey: topic, reason });
      return { ok: false, assets: [], rejected: [], reason };
    }

    const candidates = Array.isArray(searched.results) ? searched.results : [];
    if (!candidates.length) {
      return { ok: false, assets: [], rejected: [], reason: '图片搜索没有返回候选' };
    }

    // The provider documents that image_url values may be unavailable, so download and validate each candidate.
    // A single failed candidate must not abort the remaining results; fail only when all candidates fail.
    const assets = [];
    const rejected = [];
    for (const result of candidates) {
      if (signal?.aborted) {
        rejected.push(reject(result, REJECT_CODE.BAD_INPUT, '解析已取消'));
        break;
      }
      const visualId = visualIdFor({ courseKey: key, topicKey: topic, imageUrl: result.imageUrl });
      if (resolved.has(visualId)) {
        const cached = resolved.get(visualId);
        if (cached.asset) assets.push(cached.asset);
        else rejected.push(cached.rejected);
        continue;
      }
      const outcome = await resolveOne({ result, courseKey: key, topicKey: topic, kind, query: topicHint || topic, signal });
      if (outcome.ok) {
        resolved.set(visualId, { asset: outcome.asset, rejected: null });
        assets.push(outcome.asset);
      } else {
        resolved.set(visualId, { asset: null, rejected: outcome.rejected });
        rejected.push(outcome.rejected);
      }
    }

    if (!assets.length) {
      const summary = rejected.slice(0, 3).map((r) => r.code).join('、');
      return {
        ok: false,
        assets: [],
        rejected,
        reason: `图片搜索返回 ${candidates.length} 条候选，全部不可用（${summary}${rejected.length > 3 ? ' 等' : ''}）；未写入笔记`,
        provider: searched.provider,
      };
    }
    report({ phase: 'done', topicKey: topic, accepted: assets.length, rejected: rejected.length });
    return { ok: true, assets, rejected, provider: searched.provider };
  }

/** Diagnostic counters for resolved candidates and progress-callback errors; not used for business decisions. */
  function stats() {
    let accepted = 0;
    let denied = 0;
    for (const entry of resolved.values()) {
      if (entry.asset) accepted += 1;
      else denied += 1;
    }
    return { accepted, denied, stateErrors: stateErrors.slice() };
  }

  return Object.freeze({ resolve, resolveByImage, stats, visualIdFor });
}

module.exports = {
  REJECT_CODE,
  MAX_SEARCH_QUERY_CHARS,
  whitelistSearchQueries,
  DEFAULT_MIN_SIZE,
  REJECTED_DECLARED_MIME,
  createExternalImageCoordinator,
  visualIdFor,
};
