'use strict';

/**
 * DeepSeek text-to-image-search adapter: search web pages, fetch their Markdown,
 * and extract candidate image URLs.
 *
 * This module uses DeepSeek's official Search and Fetch JSON APIs to implement
 * keyword-based image search. It is the supported text-query path; the hosted
 * `image_search` tool in deepseek-image-search.js performs reverse image search and
 * does not accept a text query.
 *
 * Data flow:
 *   query (topic or concept)
 *     -> POST /v1/tools/search to retrieve ranked candidate pages
 *     -> POST /v1/tools/fetch to retrieve each page as Markdown
 *     -> extractImagesFromMarkdown to parse image URLs
 *     -> normalize to ImageSearchResult
 *     -> external-image-coordinator performs license screening and safe download
 *
 * Invariants:
 * 1. Search and Fetch are billed per successful request. This differs from the hosted
 *    search tool, which is not billed separately from model-token usage. Do not describe
 *    this API path as free.
 * 2. An image embed in page Markdown does not establish its license. Leave licenseText
 *    empty so domain/image-license.js treats the license as unknown and requires review.
 *    Never invent an open license to make the workflow appear successful.
 * 3. Extracted URLs remain untrusted and must be fetched and inspected by
 *    adapters/image-download.js before they can be persisted.
 * 4. Filter obvious non-content assets such as icons, emojis, tracking pixels, and
 *    base64 inline images before license screening; otherwise low-value results drown
 *    out useful candidates.
 * 5. Do not hard-code endpoints or credentials. Return structured failures to callers.
 */

const { SEARCH_CODE, normalizeResults } = require('./image-search-provider');

/** Endpoints defined by the provider protocol; these are protocol constants, not configurable service URLs. */
const DEEPSEEK_SEARCH_PATH = '/v1/tools/search';
const DEEPSEEK_FETCH_PATH = '/v1/tools/fetch';

/** Provider billing terms included in results for accurate UI disclosure. */
const BILLING_NOTE = 'Search 与 Fetch 按成功请求次数计费（每 1000 次成功请求 5 元）；'
  + '失败、无结果、超时不计费。';

const DEFAULT_TIMEOUT_MS = 20_000;
/** Maximum number of pages fetched per query; each successful fetch is billable. */
const DEFAULT_MAX_PAGES = 3;
/** Prefer higher-authority sources because low-quality tutorial and paper aggregators are less useful. */
const MIN_AUTHORITY = 1;

/** URL patterns for obvious non-learning assets; matching candidates are discarded. */
const JUNK_PATTERNS = [
  // Reject filenames that usually identify decorative assets. Include ico because
  // favicon.ico is a common page artifact and should never become a learning image.
  /(?:^|\/)(?:favicon|logo|icon|sprite|avatar|badge|button|banner)[^/]*\.(?:png|jpe?g|gif|svg|webp|ico|bmp)/i,
  /(?:^|\/)(?:spacer|blank|pixel|1x1|transparent)\.(?:png|gif|jpg|jpeg)/i,
  /[?&](?:w|h|width|height)=\d{1,2}(?:&|$)/i,
  /\.(?:svg|ico)(?:$|\?)/i,
  /^data:/i,
];

/** Return true when an image URL appears to be a tracking or analytics pixel. */
function looksLikeJunkImage(url) {
  const text = String(url || '');
  if (!text) return true;
  return JUNK_PATTERNS.some((re) => re.test(text));
}

/**
 * Extract image links from Markdown.
 *
 * Support standard inline images:
 *   ![alt](url)
 * and reference-style images:
 *   ![alt][ref] with a matching [ref]: url definition.
 *
 * Do not parse HTML img tags. Fetch returns Markdown, and residual HTML indicates
 * poor extraction quality that does not justify a second parser.
 *
 * Accept only HTTP(S) and safe relative URL forms at extraction time. Reject other
 * protocols before they enter the candidate list; otherwise invalid URLs inflate
 * the "found but unusable" count and obscure real license or download failures.
 *
 * @param {string} markdown
 * @returns {Array<{alt:string, url:string}>}
 */
function extractImagesFromMarkdown(markdown) {
  const text = String(markdown || '');
  const found = [];
  const seen = new Set();

  // Collect reference-style definitions before resolving reference-style image uses.
  const refs = new Map();
  const refRe = /^[ \t]*\[([^\]]+)\]:\s*(\S+)/gm;
  let refMatch;
  while ((refMatch = refRe.exec(text)) !== null) {
    refs.set(refMatch[1].trim().toLowerCase(), refMatch[2].trim());
  }

  const accept = (url) => {
    const value = String(url || '').trim();
    if (!value || seen.has(value)) return false;
    // Accept HTTP(S) and protocol-relative URLs; absolutize adds HTTPS to the latter.
    if (!/^https?:\/\//i.test(value) && !value.startsWith('//') && !value.startsWith('/') && !/^[^:/?#]+\./.test(value)) {
      // Reject values that are neither absolute URLs nor relative paths.
      if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
    }
    return true;
  };

  const inlineRe = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match;
  while ((match = inlineRe.exec(text)) !== null) {
    const url = match[2].trim();
    if (!accept(url)) continue;
    seen.add(url);
    found.push({ alt: match[1].trim(), url });
  }

  const refUseRe = /!\[([^\]]*)\]\[([^\]]*)\]/g;
  while ((match = refUseRe.exec(text)) !== null) {
    const key = (match[2] || match[1]).trim().toLowerCase();
    const url = refs.get(key);
    if (!url || !accept(url)) continue;
    seen.add(url);
    found.push({ alt: match[1].trim(), url });
  }

  return found;
}

/** Resolve relative image URLs against the source page; many sites use page-relative assets. */
function absolutize(url, pageUrl) {
  const text = String(url || '').trim();
  if (!text) return '';
  if (/^data:/i.test(text)) return '';
  try {
    return new URL(text, pageUrl).toString();
  } catch (error) {
    return '';
  }
}

function cancelledResult() {
  return { ok: false, code: SEARCH_CODE.CANCELLED, reason: '图片搜索已取消' };
}

/**
 * Create a DeepSeek text-to-image search provider.
 *
 * @param {object} deps
 * @param {object} deps.model Model adapter exposing post(path, body, timeoutMs, signal) and key()
 * @param {number} [deps.timeoutMs]
 * @param {number} [deps.maxPages] Maximum number of pages to fetch per query
 * @param {(error:Error)=>void} [deps.onError] Callback for non-fatal errors
 */
function createDeepSeekTextImageSearch({
  model, timeoutMs = DEFAULT_TIMEOUT_MS, maxPages = DEFAULT_MAX_PAGES, onError = null,
} = {}) {
  const providerName = 'deepseek-text-image-search';

  function available() {
    if (!model || typeof model.post !== 'function') return { ok: false, reason: '模型适配器不可用' };
    if (typeof model.key === 'function' && !model.key()) return { ok: false, reason: '未配置 API Key' };
    return { ok: true };
  }

  /**
   * Search for images by keyword.
   *
   * @param {object} args
   * @param {string} args.query Search query; this is the text-to-image entry point
   * @param {number} [args.limit] Desired maximum number of images
   * @param {AbortSignal} [args.signal]
   */
  async function search({ query, limit = 10, signal = null } = {}) {
    const ready = available();
    if (!ready.ok) {
      return { ok: false, code: SEARCH_CODE.NOT_CONFIGURED, reason: `${ready.reason}，无法进行图片搜索` };
    }
    const text = String(query ?? '').trim();
    if (!text) return { ok: false, code: SEARCH_CODE.INVALID_QUERY, reason: '检索词为空，不发请求' };
    if (signal?.aborted) return cancelledResult();

    // ---- 1. Search for candidate web pages ----
    let searchData;
    try {
      searchData = await model.post(DEEPSEEK_SEARCH_PATH, {
        query: text,
        // Request extra pages because some pages contain no images; fetching is capped separately.
        count: Math.max(3, Math.min(20, Math.trunc(Number(limit) || 10))),
        need_content: false,
      }, timeoutMs, signal);
    } catch (error) {
      return networkFailure(error, signal, '网页搜索', onError);
    }

    const pages = Array.isArray(searchData?.results) ? searchData.results : [];
    if (!pages.length) {
      return { ok: false, code: SEARCH_CODE.EMPTY, reason: `没有搜到与「${text}」相关的网页` };
    }

    // Prefer authoritative and relevant pages; low-quality aggregators rarely provide usable images.
    const ranked = pages
      .filter((p) => p && typeof p.url === 'string' && p.url)
      .map((p) => ({
        url: p.url,
        title: String(p.title || ''),
        authority: Number.isFinite(p.authority) ? p.authority : -1,
        score: Number.isFinite(p.rerank_score) ? p.rerank_score : 0,
        siteName: String(p.site_name || ''),
      }))
      .filter((p) => p.authority === -1 || p.authority >= MIN_AUTHORITY)
      .sort((a, b) => (b.authority - a.authority) || (b.score - a.score));

    if (!ranked.length) {
      return {
        ok: false,
        code: SEARCH_CODE.EMPTY,
        reason: `搜到 ${pages.length} 个网页，但都达不到权威度要求（authority ≥ ${MIN_AUTHORITY}）`,
      };
    }

    // ---- 2. Fetch each candidate page ----
    const cap = Math.max(1, Math.min(DEFAULT_MAX_PAGES * 2, Math.trunc(Number(maxPages) || DEFAULT_MAX_PAGES)));
    const targets = ranked.slice(0, cap);
    const results = [];
    const fetchedPages = [];
    const fetchFailures = [];

    for (const page of targets) {
      if (signal?.aborted) break;
      let pageData;
      try {
        pageData = await model.post(DEEPSEEK_FETCH_PATH, { url: page.url }, timeoutMs, signal);
      } catch (error) {
        // A single page-fetch failure must not fail the entire search; other pages may contain useful images.
        if (signal?.aborted) break;
        fetchFailures.push({ url: page.url, reason: String(error?.message || error) });
        if (onError) onError(error);
        continue;
      }
      const markdown = String(pageData?.content || '');
      fetchedPages.push({ url: page.url, title: String(pageData?.title || page.title || '') });
      const images = extractImagesFromMarkdown(markdown);
      if (!images.length) continue;

      for (const image of images) {
        const abs = absolutize(image.url, page.url);
        if (!abs) continue;
        if (looksLikeJunkImage(abs)) continue;
        results.push({
          title: image.alt || page.title || page.siteName || '页面插图',
          // Preserve the source page URL so reviewers can verify the image license.
          pageUrl: page.url,
          imageUrl: abs,
          // Fetch returns Markdown without image dimensions; use zero to represent unknown values.
          width: 0,
          height: 0,
          mime: '',
          author: page.siteName || '',
          // An image in a page is not necessarily reusable. Keep license data unknown and require manual review.
          licenseText: '',
          licenseUrl: '',
          provider: providerName,
        });
        if (results.length >= (Number(limit) || 10)) break;
      }
      if (results.length >= (Number(limit) || 10)) break;
    }

    if (!results.length) {
      const why = fetchFailures.length
        ? `抓取 ${fetchFailures.length} 个页面失败（${fetchFailures[0].reason}）`
        : `抓取了 ${fetchedPages.length} 个页面，其中没有可用插图`;
      return { ok: false, code: SEARCH_CODE.EMPTY, reason: `搜到网页但没取到图：${why}` };
    }

    const { results: normalized } = normalizeResults(results, providerName);
    return {
      ok: true,
      results: normalized.length ? normalized : results,
      provider: providerName,
      pagesFetched: fetchedPages.length,
      billing: BILLING_NOTE,
      warnings: [
        '页面内的图片不附带许可信息，一律按 unknown 处理，需人工确认后才可写入笔记',
        '取到的图片地址仍需经安全下载层实际校验',
      ],
    };
  }

  return Object.freeze({
    provider: providerName,
    mode: 'text-to-image-via-web',
    supportsTextQuery: true,
    isConfigured: available().ok,
    search,
  });
}

/** Normalize network failures while distinguishing timeouts from connectivity errors. */
function networkFailure(error, signal, label, onError) {
  if (signal?.aborted) return cancelledResult();
  const text = String(error?.message || error);
  const timeout = /timeout|timed out/i.test(text);
  if (onError) onError(error);
  return {
    ok: false,
    code: timeout ? SEARCH_CODE.TIMEOUT : SEARCH_CODE.NETWORK,
    reason: timeout ? `${label}超时` : `${label}请求失败：${text}`,
  };
}

module.exports = {
  DEEPSEEK_SEARCH_PATH,
  DEEPSEEK_FETCH_PATH,
  BILLING_NOTE,
  DEFAULT_MAX_PAGES,
  createDeepSeekTextImageSearch,
  extractImagesFromMarkdown,
  looksLikeJunkImage,
  absolutize,
};
