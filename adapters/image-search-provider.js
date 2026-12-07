'use strict';

/**
 * 图片搜索适配器：把"某家图片搜索服务"收敛成一个可替换的契约。
 *
 * 这个模块是什么：一个**接口定义** + 一个可注入的实现骨架。
 * 它不决定用哪家服务，也不内置任何服务地址与密钥——
 * 真实接入时由调用方在设置里给出 endpoint / apiKey / fetchImpl。
 *
 * 关键数据流：
 *   createSearchProvider({fetchImpl, endpoint, apiKey})
 *     → provider.search({query, limit, signal})
 *     → {ok:true, results:[...]} 或 {ok:false, reason, code}
 *     → external-image-coordinator 逐条筛许可与尺寸
 *
 * 不可违反的约束：
 *   - **不抛到 UI**：网络错误、非 2xx、超时、取消一律转成结构化失败。
 *     搜索失败是常态（限流、断网），不是异常；UI 只该看到一句原因。
 *   - 不硬编码任何第三方服务地址或密钥作为默认值。缺配置时明确报
 *     `NOT_CONFIGURED`，而不是偷偷去连一个地址。
 *   - 结果字段名统一在 normalizeResults 里定，各家的形状差异只出现在这里。
 *   - 不做"搜索结果里没有许可就删掉"的过滤：许可判定属于
 *     domain/image-license.js，本层只搬运原始信息。
 *
 * @typedef {object} ImageSearchResult
 * @property {string} title      图片标题（图中内容的名字）
 * @property {string} pageUrl    来源页面地址（用于追溯，必须是完整 URL）
 * @property {string} imageUrl   图片直链
 * @property {number} width      像素宽（未知为 0）
 * @property {number} height     像素高（未知为 0）
 * @property {string} mime       提供方声明的 MIME（不可信，落盘前必须重新嗅探）
 * @property {string} author     作者/署名串
 * @property {string} licenseText 提供方给出的许可文本
 * @property {string} licenseUrl  许可链接
 * @property {string} provider   提供方标识，用于排查"这张图从哪来"
 *
 * @typedef {object} ImageSearchProvider
 * @property {(args:{query:string, limit?:number, signal?:AbortSignal}) => Promise<{ok:true, results:ImageSearchResult[], provider:string} | {ok:false, reason:string, code:string}>} search
 */

/** 失败码。与 ERROR_KIND 分开：这里是搜索/下载自己的分类，不参与模型重试策略。 */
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

/** 各家常把图片尺寸放在不同字段里；统一从这里取，不在下游各写一遍。 */
const WIDTH_KEYS = ['width', 'imageWidth', 'w', 'original_width', 'thumb_width'];
const HEIGHT_KEYS = ['height', 'imageHeight', 'h', 'original_height', 'thumb_height'];
const IMAGE_URL_KEYS = ['imageUrl', 'image_url', 'image', 'url', 'src', 'thumbnailUrl', 'thumbnail'];
const PAGE_URL_KEYS = ['pageUrl', 'page_url', 'page', 'link', 'referrer', 'contextLink', 'html_url'];
const TITLE_KEYS = ['title', 'name', 'caption', 'description'];
const AUTHOR_KEYS = ['author', 'creator', 'artist', 'user', 'owner'];
const LICENSE_TEXT_KEYS = ['licenseText', 'license', 'license_name', 'licenseName', 'rights', 'usageTerms'];
const LICENSE_URL_KEYS = ['licenseUrl', 'license_url', 'licenseUri', 'license_link', 'licenseDeed'];

/** 容器字段：各家把结果列表放在这些键下。取第一个是数组的。 */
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
 * 从嵌套结构里取出结果数组。
 *
 * 为什么要递归一层：多数服务是 `{data:{results:[...]}}` 或 `{hits:{hits:[...]}}`，
 * 只认顶层数组会让"格式不支持"和"真的没结果"看起来一样，排查时无从下手。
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

/** 只接受 http(s) 绝对地址。协议相对的 `//host/path` 直接判无效。 */
function toUrlString(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.toString();
  } catch (error) {
    // 不是合法 URL 就是没有可用地址；这里返回空串让上游按"缺字段"处理，
    // 不向上抛——一条坏结果不该让整批搜索结果失败
    return '';
  }
}

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * 把各家返回形状统一成 ImageSearchResult。
 *
 * 缺 imageUrl 或 pageUrl 的结果会被丢弃：没有图片直链就无法下载，
 * 没有来源页面就无法追溯许可——留着一个无法验证的候选只会让下游多写一套判空。
 *
 * @param {any} raw 提供方原始响应体
 * @param {string} provider 提供方标识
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
      // 声明值原样保留，但下游一律以嗅探结果为准：服务器给的 Content-Type 可以撒谎
      mime: String(pick(item, ['mime', 'mimeType', 'mime_type', 'type', 'format']) ?? '').trim().toLowerCase(),
      author: String(pick(item, AUTHOR_KEYS) ?? '').trim(),
      licenseText: String(pick(item, LICENSE_TEXT_KEYS) ?? '').trim(),
      licenseUrl: toUrlString(pick(item, LICENSE_URL_KEYS)),
      provider: String(provider || 'unknown'),
    });
  }
  return { results, dropped };
}

/** 调用方给了 AbortSignal 又已经中止时，立刻返回取消，不发请求。 */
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
 * 创建一个搜索提供方。
 *
 * @param {object} options
 * @param {Function} [options.fetchImpl] 注入的 fetch（默认取全局 fetch；测试必须注入假实现）
 * @param {string} [options.endpoint] 服务地址，**不含默认值**，必须由调用方给出
 * @param {string} [options.apiKey] 鉴权串，**不含默认值**
 * @param {(body:any)=>any} [options.parseBody] 响应解析器，默认按 JSON 解析
 * @param {(raw:any)=>any} [options.mapResults] 可选的字段映射钩子（各家形状差异较大时）
 * @param {number} [options.timeoutMs]
 * @param {object} [options.headers] 额外请求头
 * @param {string} [options.providerName] 提供方标识，写进每条结果用于追溯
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
    // 配置缺失必须说清楚缺什么：这里报"未配置"，而不是拿空 endpoint 去连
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
    // 超时与取消都会让 fetch 抛 AbortError，随机推"为什么被中止"不可靠，
    // 因此用显式标志记录本模块自己发起的超时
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
        // 422/403 这类是配置问题，跟网络抖动区分开，用户才知道该改设置还是该等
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
        // 超时与用户取消都表现为 AbortError，靠 abort reason 区分：
        // 混成一句"已取消"会让用户以为是自己点的，实际是网络太慢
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
