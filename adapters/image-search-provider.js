'use strict';

/**
 * Image-search adapter: normalize vendor-specific responses behind a replaceable contract.
 *
 * This module defines the provider interface and an injectable implementation
 * skeleton. It does not choose a vendor or embed service URLs or credentials;
 * callers supply endpoint, apiKey, and fetchImpl when configuring a provider.
 *
 * Data flow:
 *   createSearchProvider({ fetchImpl, endpoint, apiKey })
 *     -> provider.search({ query, limit, signal })
 *     -> { ok: true, results: [...] } or { ok: false, reason, code }
 *     -> external-image-coordinator screens each result for license and dimensions
 *
 * Invariants:
 * - Never throw provider failures into the UI. Network errors, non-2xx responses,
 *   timeouts, and cancellation become structured failures. Search failures are
 *   expected operational outcomes; the UI should receive a concise reason.
 * - Never provide a third-party URL or credential as a hard-coded default. Missing
 *   configuration must return NOT_CONFIGURED rather than contacting an implicit host.
 * - Normalize vendor-specific field names only in normalizeResults.
 * - Do not discard results merely because license metadata is absent. License
 *   decisions belong to domain/image-license.js; this adapter preserves raw metadata.
 *
 * @typedef {object} ImageSearchResult
 * @property {string} title      Image title or name of the depicted content
 * @property {string} pageUrl    Full source-page URL used for provenance
 * @property {string} imageUrl   Direct image URL
 * @property {number} width      Image width in pixels (0 when unknown)
 * @property {number} height     Image height in pixels (0 when unknown)
 * @property {string} mime       Provider-declared MIME type (untrusted; sniff again before persistence)
 * @property {string} author     Author or attribution string
 * @property {string} licenseText License text supplied by the provider
 * @property {string} licenseUrl  License URL
 * @property {string} provider   Provider identifier used to trace the image source
 *
 * @typedef {object} ImageSearchProvider
 * @property {(args:{query:string, limit?:number, signal?:AbortSignal}) => Promise<{ok:true, results:ImageSearchResult[], provider:string} | {ok:false, reason:string, code:string}>} search
 */

/** Search and download failure codes; separate from ERROR_KIND and model retry policy. */
const SEARCH_CODE = Object.freeze({
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  INVALID_QUERY: 'INVALID_QUERY',
  NETWORK: 'NETWORK',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  HTTP: 'HTTP',
  BAD_PAYLOAD: 'BAD_PAYLOAD',
  EMPTY: 'EMPTY',
});

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const DEFAULT_TIMEOUT_MS = 15_000;

/** Vendor responses use different dimension fields; normalize them here instead of duplicating lookup logic downstream. */
const WIDTH_KEYS = ['width', 'imageWidth', 'w', 'original_width', 'thumb_width'];
const HEIGHT_KEYS = ['height', 'imageHeight', 'h', 'original_height', 'thumb_height'];
const IMAGE_URL_KEYS = ['imageUrl', 'image_url', 'image', 'url', 'src', 'thumbnailUrl', 'thumbnail'];
const PAGE_URL_KEYS = ['pageUrl', 'page_url', 'page', 'link', 'referrer', 'contextLink', 'html_url'];
const TITLE_KEYS = ['title', 'name', 'caption', 'description'];
const AUTHOR_KEYS = ['author', 'creator', 'artist', 'user', 'owner'];
const LICENSE_TEXT_KEYS = ['licenseText', 'license', 'license_name', 'licenseName', 'rights', 'usageTerms'];
const LICENSE_URL_KEYS = ['licenseUrl', 'license_url', 'licenseUri', 'license_link', 'licenseDeed'];

/** Candidate container fields used by different vendors; return the first array found. */
const LIST_KEYS = ['results', 'items', 'data', 'images', 'photos', 'hits', 'value'];

function pick(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

/**
 * Extract a result array from a nested provider response.
 *
 * Many providers return shapes such as `{ data: { results: [...] } }` or
 * `{ hits: { hits: [...] } }`. Reading only the top level would make an unsupported
 * response shape indistinguishable from a valid response with no results.
 */
function extractList(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'object') return null;
  for (const key of LIST_KEYS) {
    const value = raw[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') {
      const nested = extractList(value);
      if (nested) return nested;
    }
  }
  return null;
}

/** Accept only absolute HTTP(S) URLs; reject protocol-relative URLs such as //host/path. */
function toUrlString(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.toString();
  } catch (error) {
    // Treat malformed URLs as missing fields. Do not throw: one bad result must not
    // invalidate the entire batch.
    return '';
  }
}

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * Normalize vendor-specific results into ImageSearchResult objects.
 *
 * Drop entries without imageUrl or pageUrl: an image cannot be downloaded without
 * its direct URL, and its license cannot be reviewed without a source page.
 *
 * @param {any} raw Raw provider response
 * @param {string} provider Provider identifier
 * @returns {{results:ImageSearchResult[], dropped:number}}
 */
function normalizeResults(raw, provider = 'unknown') {
  const list = extractList(raw);
  if (!list) return { results: [], dropped: 0 };

  const results = [];
  let dropped = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') { dropped += 1; continue; }
    const imageUrl = toUrlString(pick(item, IMAGE_URL_KEYS));
    const pageUrl = toUrlString(pick(item, PAGE_URL_KEYS));
    if (!imageUrl || !pageUrl) { dropped += 1; continue; }
    results.push({
      title: String(pick(item, TITLE_KEYS) ?? '').trim(),
      pageUrl,
      imageUrl,
      width: toInt(pick(item, WIDTH_KEYS)),
      height: toInt(pick(item, HEIGHT_KEYS)),
      // Preserve the declared value for diagnostics, but downstream sniffing is authoritative; servers can misstate Content-Type.
      mime: String(pick(item, ['mime', 'mimeType', 'mime_type', 'type', 'format']) ?? '').trim().toLowerCase(),
      author: String(pick(item, AUTHOR_KEYS) ?? '').trim(),
      licenseText: String(pick(item, LICENSE_TEXT_KEYS) ?? '').trim(),
      licenseUrl: toUrlString(pick(item, LICENSE_URL_KEYS)),
      provider: String(provider || 'unknown'),
    });
  }
  return { results, dropped };
}

/** Return cancellation immediately when the caller's AbortSignal is already aborted. */
function cancelledResult() {
  return { ok: false, code: SEARCH_CODE.CANCELLED, reason: '搜索已取消' };
}

function errorCodeOf(error) {
  const name = String(error?.name || '');
  if (name === 'AbortError') return SEARCH_CODE.CANCELLED;
  if (name === 'TimeoutError' || /timeout|timed out/i.test(String(error?.message || ''))) return SEARCH_CODE.TIMEOUT;
  return SEARCH_CODE.NETWORK;
}

/**
 * Create a search provider.
 *
 * @param {object} options
 * @param {Function} [options.fetchImpl] Injected fetch implementation; defaults to global fetch. Tests must inject a stub.
 * @param {string} [options.endpoint] Required service URL; no default is provided.
 * @param {string} [options.apiKey] Optional authorization token; no default is provided.
 * @param {(body:any)=>any} [options.parseBody] Response parser; defaults to JSON.
 * @param {(raw:any)=>any} [options.mapResults] Optional hook for vendor-specific response mapping.
 * @param {number} [options.timeoutMs]
 * @param {object} [options.headers] Additional request headers.
 * @param {string} [options.providerName] Provider identifier copied into each result.
 * @returns {ImageSearchProvider}
 */
function createSearchProvider({
  fetchImpl = null,
  endpoint = '',
  apiKey = '',
  parseBody = null,
  mapResults = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  headers = {},
  providerName = 'custom',
} = {}) {
  const doFetch = typeof fetchImpl === 'function'
    ? fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const baseUrl = String(endpoint || '').trim();
  const name = String(providerName || 'custom').trim() || 'custom';

  /**
   * @param {{query:string, limit?:number, signal?:AbortSignal}} args
   * @returns {Promise<{ok:true, results:ImageSearchResult[], provider:string} | {ok:false, reason:string, code:string}>}
   */
  async function search({ query, limit = DEFAULT_LIMIT, signal = null } = {}) {
    const text = String(query ?? '').trim();
    if (!text) return { ok: false, code: SEARCH_CODE.INVALID_QUERY, reason: '查询词为空，不发请求' };
    // Report missing configuration explicitly instead of attempting a request with an empty endpoint.
    if (!baseUrl) {
      return {
        ok: false,
        code: SEARCH_CODE.NOT_CONFIGURED,
        reason: '未配置图片搜索服务地址（settings 里的 endpoint 为空），请在设置中填写',
      };
    }
    if (!doFetch) {
      return { ok: false, code: SEARCH_CODE.NOT_CONFIGURED, reason: '当前环境没有可用的 fetch 实现' };
    }
    if (signal?.aborted) return cancelledResult();

    const count = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(Number(limit) || DEFAULT_LIMIT)));
    const combined = new AbortController();
    const onAbort = () => combined.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    // Fetch reports both timeouts and cancellation as AbortError. Track timeouts
    // initiated by this provider explicitly so they can be distinguished reliably.
    let timedOut = false;
    let timer = null;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        combined.abort();
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    try {
      const url = new URL(baseUrl);
      url.searchParams.set('q', text);
      url.searchParams.set('limit', String(count));

      const response = await doFetch(url.toString(), {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          ...headers,
        },
        signal: combined.signal,
      });

      if (!response || typeof response.ok !== 'boolean') {
        return { ok: false, code: SEARCH_CODE.BAD_PAYLOAD, reason: '搜索服务返回了非 HTTP 响应对象' };
      }
      if (!response.ok) {
        // Treat authentication and rate-limit responses as actionable configuration
        // or quota states rather than transient network failures.
        const hint = response.status === 401 || response.status === 403
          ? '：鉴权失败，请检查 API Key'
          : response.status === 429 ? '：被限流，稍后再试' : '';
        return {
          ok: false,
          code: SEARCH_CODE.HTTP,
          reason: `搜索服务返回 HTTP ${response.status}${hint}`,
        };
      }

      let body;
      try {
        body = parseBody ? await parseBody(response) : await response.json();
      } catch (error) {
        return {
          ok: false,
          code: SEARCH_CODE.BAD_PAYLOAD,
          reason: `搜索服务响应不是合法 JSON：${error?.message || error}`,
        };
      }

      const rawList = mapResults ? mapResults(body) : body;
      const { results, dropped } = normalizeResults(rawList, name);
      if (dropped > 0 && results.length === 0) {
        return {
          ok: false,
          code: SEARCH_CODE.BAD_PAYLOAD,
          reason: `搜索返回 ${dropped} 条结果，但都缺少图片直链或来源页面，无法使用`,
        };
      }
      if (results.length === 0) {
        return { ok: false, code: SEARCH_CODE.EMPTY, reason: `没有搜到与「${text}」相关的图片` };
      }
      return { ok: true, results, provider: name };
    } catch (error) {
      if (combined.signal.aborted) {
        // Both timeouts and user cancellation appear as AbortError. Distinguish the
        // provider's own timeout so a slow network is not reported as user cancellation.
        const timedOut = timer && combined.signal.reason instanceof Error;
        if (timedOut && signal?.aborted !== true) {
          return { ok: false, code: SEARCH_CODE.TIMEOUT, reason: `搜索超时（${timeoutMs}ms）` };
        }
        return cancelledResult();
      }
      const code = errorCodeOf(error);
      return {
        ok: false,
        code,
        reason: code === SEARCH_CODE.TIMEOUT
          ? `搜索超时（${timeoutMs}ms）`
          : `搜索请求失败：${error?.message || error}`,
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  return Object.freeze({ search, provider: name, isConfigured: Boolean(baseUrl) });
}

module.exports = {
  SEARCH_CODE,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  DEFAULT_TIMEOUT_MS,
  createSearchProvider,
  normalizeResults,
  extractList,
};
