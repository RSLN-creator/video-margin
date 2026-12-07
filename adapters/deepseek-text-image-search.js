'use strict';

/**
 * DeepSeek 文字搜图：搜网页 → 抓正文 → 从 Markdown 里取图片。
 *
 * 这个模块是什么：用 DeepSeek 官方的 **Search + Fetch 两个 JSON 接口**，
 * 实现真正的"按关键词找图"。这是官方唯一支持关键词检索的路径——
 * 联网工具里的 image_search 是"以图搜图"，没有查询词（见 deepseek-image-search.js）。
 *
 * 关键数据流：
 *   query（知识点）
 *     → POST /v1/tools/search        拿到候选网页（带 authority / rerank_score 可排序）
 *     → POST /v1/tools/fetch         把每个网页抓成 Markdown
 *     → extractImagesFromMarkdown    从 `![alt](url)` 里取图片地址
 *     → 统一成 ImageSearchResult 形状
 *     → external-image-coordinator 做许可筛查与安全下载
 *
 * 不可违反的约束：
 *
 *   1. **这是有计费的接口，必须如实标注。** 官方文档写明：
 *      "Search API 和 Fetch API 按成功请求次数计费……每 1,000 次成功请求 5 元"，
 *      且"独立请求只有返回 HTTP 200 且产生结果时才会计费"。
 *      这与联网工具里的服务端搜索（不计费、只算 token）是**两套计费口径**，
 *      不能混着说。UI 上不能写"完全免费"。
 *
 *   2. **页面里的图不等于可用素材。** Markdown 里的 `![](url)` 只说明"这里有一张图"，
 *      完全不说明它的许可。因此本模块一律把 licenseText 留空，
 *      由 domain/image-license.js 落到 unknown → 人工确认。
 *      绝不为"让流程走通"而给它们编一个 open。
 *
 *   3. **取到的地址仍不可信。** 与 image_search 同理，必须经
 *      adapters/image-download.js 实际拉取嗅探后才可落盘。
 *
 *   4. **必须过滤明显非内容图**：图标、表情、统计像素、base64 内联图。
 *      它们数量多、体积小、几乎全是版权未明的装饰，
 *      不滤会让"筛许可"阶段被垃圾结果淹没。
 *
 *   5. 不硬编码 endpoint 与密钥；失败一律结构化，不抛到 UI。
 */

const { SEARCH_CODE, normalizeResults } = require('./image-search-provider');

/** 官方文档给出的两个 endpoint。这里是**协议常量**，不是可替换的服务地址。 */
const DEEPSEEK_SEARCH_PATH = '/v1/tools/search';
const DEEPSEEK_FETCH_PATH = '/v1/tools/fetch';

/** 官方计费口径，写进结果供 UI 如实展示。 */
const BILLING_NOTE = 'Search 与 Fetch 按成功请求次数计费（每 1000 次成功请求 5 元）；'
  + '失败、无结果、超时不计费。';

const DEFAULT_TIMEOUT_MS = 20_000;
/** 一次查询最多抓几个页面。抓取是逐页计费的，不能放开。 */
const DEFAULT_MAX_PAGES = 3;
/** 论文/教程类页面质量差得多，优先取权威度高的。 */
const MIN_AUTHORITY = 1;

/** 明显不是教学素材的图片路径特征。命中即丢弃。 */
const JUNK_PATTERNS = [
  // 名字里就带"装饰性"含义的文件。扩展名要含 ico：
  // favicon.ico 是最常见的页面杂质，早期漏了 ico 把它放进候选，自测跑出来才补上。
  /(?:^|\/)(?:favicon|logo|icon|sprite|avatar|badge|button|banner)[^/]*\.(?:png|jpe?g|gif|svg|webp|ico|bmp)/i,
  /(?:^|\/)(?:spacer|blank|pixel|1x1|transparent)\.(?:png|gif|jpg|jpeg)/i,
  /[?&](?:w|h|width|height)=\d{1,2}(?:&|$)/i,
  /\.(?:svg|ico)(?:$|\?)/i,
  /^data:/i,
];

/** 命中即认为图片地址可疑（统计、追踪像素）。 */
function looksLikeJunkImage(url) {
  const text = String(url || '');
  if (!text) return true;
  return JUNK_PATTERNS.some((re) => re.test(text));
}

/**
 * 从 Markdown 正文里提取图片。
 *
 * 只认两种形态：
 *   ![alt](url)     标准 Markdown
 *   ![alt][ref]     引用式（配合 [ref]: url 定义）
 * 刻意不解析 HTML 的 <img>：Fetch 返回的是 Markdown，
 * 页面里若残留 HTML 说明该站抓取质量差，不值得为它加一套解析器。
 *
 * **提取阶段就只接受 http(s)**，其余协议一律丢弃。
 * 为什么不能留给下游的下载器去拦：下游确实会拒 http/file/data/javascript，
 * 但它们一旦进了候选列表，就会出现在"搜到 N 条、全部不可用"的统计里，
 * 让真正的失败原因（许可未知 / 下载失败）被垃圾协议噪声淹没。
 * 自测发现过这一点：`![x](javascript:alert(1))` 被原样提取出来。
 *
 * @param {string} markdown
 * @returns {Array<{alt:string, url:string}>}
 */
function extractImagesFromMarkdown(markdown) {
  const text = String(markdown || '');
  const found = [];
  const seen = new Set();

  // 先收集引用式定义：[ref]: https://...
  const refs = new Map();
  const refRe = /^[ \t]*\[([^\]]+)\]:\s*(\S+)/gm;
  let refMatch;
  while ((refMatch = refRe.exec(text)) !== null) {
    refs.set(refMatch[1].trim().toLowerCase(), refMatch[2].trim());
  }

  const accept = (url) => {
    const value = String(url || '').trim();
    if (!value || seen.has(value)) return false;
    // 只收 http(s) 与协议相对地址（后者由 absolutize 补成 https）
    if (!/^https?:\/\//i.test(value) && !value.startsWith('//') && !value.startsWith('/') && !/^[^:/?#]+\./.test(value)) {
      // 既不是绝对 URL，也不像相对路径（含协议冒号或 data:）→ 丢弃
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

/** 相对地址补全到页面 URL。站内相对图很常见，丢了就少一半候选。 */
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
 * 创建 DeepSeek 文字搜图提供方。
 *
 * @param {object} deps
 * @param {object} deps.model 需具备 post(path, body, timeoutMs, signal) 与 key()
 * @param {number} [deps.timeoutMs]
 * @param {number} [deps.maxPages] 一次查询最多抓几页
 * @param {(error:Error)=>void} [deps.onError]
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
   * 按关键词找图。
   *
   * @param {object} args
   * @param {string} args.query 检索词（这就是"文字搜图"的入口）
   * @param {number} [args.limit] 期望图片条数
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

    // ---- 1. 搜网页 ----
    let searchData;
    try {
      searchData = await model.post(DEEPSEEK_SEARCH_PATH, {
        query: text,
        // 多要几条：页面里不一定有图，且抓取数量另有限制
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

    // 优先权威、相关的页面：低质聚合站点的图基本不可用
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

    // ---- 2. 逐页抓正文 ----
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
        // 单页抓取失败不该让整次搜索失败：其余页面可能有好图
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
          // 来源页就是图所在页：许可判定要靠它去人工核对
          pageUrl: page.url,
          imageUrl: abs,
          // Fetch 只给 Markdown，没有尺寸信息；置 0 让下游按"未知"处理
          width: 0,
          height: 0,
          mime: '',
          author: page.siteName || '',
          // 关键：页面里有图 ≠ 图可自由使用。许可一律留空 → unknown → 人工确认。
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

/** 网络类失败的统一翻译：超时与断网对用户意味着不同的处理。 */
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
