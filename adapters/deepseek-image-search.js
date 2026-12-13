'use strict';

/**
 * DeepSeek image-search adapter for the provider's hosted `image_search` tool.
 *
 * This module calls the image-search capability exposed by DeepSeek's
 * `deepseek_web_search` server-side tool and normalizes reverse-image-search results
 * into the same shape as `image-search-provider`. The external-image coordinator
 * then performs license screening and safe downloading.
 *
 * Data flow:
 *   imageDataUrl (video frame)
 *     -> chat/completions with deepseek_web_search
 *     -> message.server_tool_calls[] entries with kind === 'image_search'
 *     -> sources[].image_url, url, and snippet
 *     -> normalizeResults -> ImageSearchResult
 *
 * Invariants:
 * 1. This is reverse image search, not keyword search. The API accepts a reference
 *    image in the user message and does not provide a text query for this tool.
 *    Do not expose or imply keyword-search behavior through this adapter.
 * 2. The provider documents image_url as a display-only candidate URL that may be
 *    missing or inaccessible. Treat imageUrl as an untrusted hint and pass it through
 *    adapters/image-download.js for retrieval and validation before persistence or use.
 *    Never write the provider URL directly into a note.
 * 3. Search cannot be forced with tool_choice; the model decides whether to invoke the
 *    tool. Report when no image search was attempted instead of disguising it as an
 *    empty successful search.
 * 4. The hosted search tool itself is not billed separately, but the chat completion
 *    still incurs model-token usage. Do not describe the operation as completely free.
 * 5. Do not hard-code endpoints or credentials. Return structured failures to callers.
 */

const { SEARCH_CODE, normalizeResults } = require('./image-search-provider');

/** Model specified by the provider documentation; other models may not support this server-side tool. */
const DEEPSEEK_IMAGE_MODEL = 'deepseek-flash';

/**
 * Instructions for the model.
 *
 * Keep this prompt short because it drives retrieval rather than note generation.
 * Explicitly prohibit invented image URLs; otherwise the model may return plausible
 * links that are unrelated to the actual sources supplied by the tool.
 */
const IMAGE_SEARCH_PROMPT = [
  '请使用联网搜索的图片搜索能力，为这张图片找到内容相同或等价的、更清晰的公开图片。',
  '暂时不需要文字回答，只要发起检索。',
  '如果你判断这张图无法通过检索找到更好的版本，直接回答"无需检索"即可。',
].join('');

function cancelledResult() {
  return { ok: false, code: SEARCH_CODE.CANCELLED, reason: '图片搜索已取消' };
}

/**
 * Extract image-search results from a chat/completions response.
 *
 * Iterate through both levels of server_tool_calls because the provider nests
 * individual calls under each step, and every call has its own kind. Reading only
 * the top level would miss all returned sources.
 *
 * @param {object} message assistant message
 * @returns {{items:Array, steps:number, kinds:string[]}}
 */
function extractImageSearchItems(message) {
  const steps = Array.isArray(message?.server_tool_calls) ? message.server_tool_calls : [];
  const items = [];
  const kinds = [];

  for (const step of steps) {
    const calls = Array.isArray(step?.calls) ? step.calls : [];
    for (const call of calls) {
      const kind = String(call?.kind || '');
      if (kind) kinds.push(kind);
      // Accept image-search calls only. Text-search results are web pages, not images, and must not enter the image downloader.
      if (kind !== 'image_search' && kind !== 'deep_image_search') continue;
      if (call?.status && call.status !== 'completed') continue;
      const sources = Array.isArray(call?.sources) ? call.sources : [];
      for (const source of sources) items.push({ ...source, _kind: kind });
    }
  }
  return { items, steps: steps.length, kinds };
}

/**
 * Create a DeepSeek image-search provider.
 *
 * @param {object} deps
 * @param {object} deps.model Model adapter exposing post(path, body, timeoutMs, signal) and key()
 * @param {string} [deps.modelName] Model name; defaults to deepseek-flash
 * @param {number} [deps.timeoutMs]
 * @param {(error:Error)=>void} [deps.onError] Callback for recording non-fatal errors
 */
function createDeepSeekImageSearch({ model, modelName = DEEPSEEK_IMAGE_MODEL, timeoutMs = 90_000, onError = null } = {}) {
  const providerName = 'deepseek-image-search';

  function available() {
    if (!model || typeof model.post !== 'function') return { ok: false, reason: '模型适配器不可用' };
    if (typeof model.key === 'function' && !model.key()) {
      return { ok: false, reason: '未配置 API Key' };
    }
    return { ok: true };
  }

  /**
   * Search by reference image.
   *
   * @param {object} args
   * @param {string} args.imageDataUrl Reference image (data URL); this is the search input.
   * @param {string} [args.topic] Optional text hint that helps the model identify the image category.
   * @param {number} [args.limit] Maximum number of returned items; applied locally, not sent to the provider.
   * @param {AbortSignal} [args.signal]
   */
  async function searchByImage({ imageDataUrl, topic = '', limit = 10, signal = null } = {}) {
    const ready = available();
    if (!ready.ok) {
      return { ok: false, code: SEARCH_CODE.NOT_CONFIGURED, reason: `${ready.reason}，无法进行图片搜索` };
    }
    const dataUrl = String(imageDataUrl || '').trim();
    if (!dataUrl.startsWith('data:image/')) {
      return {
        ok: false,
        code: SEARCH_CODE.INVALID_QUERY,
        reason: '图片搜索需要一张参考图（data URL）；这条 API 不支持按关键词搜图',
      };
    }
    if (signal?.aborted) return cancelledResult();

    const hint = String(topic || '').trim();
    const userText = hint ? `${IMAGE_SEARCH_PROMPT}\n（这张图属于：${hint}）` : IMAGE_SEARCH_PROMPT;

    const body = {
      model: modelName,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
      // Enable hosted search only. Do not enable read_url: fetching page bodies would spend
      // tokens on content that this adapter does not need.
      tools: [{ type: 'deepseek_web_search' }],
      stream: false,
    };

    let data;
    try {
      data = await model.post('/chat/completions', body, timeoutMs, signal);
    } catch (error) {
      if (signal?.aborted) return cancelledResult();
      const text = String(error?.message || error);
      const code = /timeout|timed out/i.test(text) ? SEARCH_CODE.TIMEOUT : SEARCH_CODE.NETWORK;
      const result = {
        ok: false,
        code,
        reason: code === SEARCH_CODE.TIMEOUT
          ? `图片搜索超时（${timeoutMs}ms）`
          : `图片搜索请求失败：${text}`,
      };
      if (onError) onError(error);
      return result;
    }

    const message = data?.choices?.[0]?.message;
    if (!message || typeof message !== 'object') {
      return { ok: false, code: SEARCH_CODE.BAD_PAYLOAD, reason: '模型响应缺少 message' };
    }

    const { items, steps, kinds } = extractImageSearchItems(message);

    // Distinguish a model that did not invoke image search from a search that returned
    // no images; the two outcomes require different follow-up actions.
    if (!steps) {
      const answer = String(message.content || '').trim();
      return {
        ok: false,
        code: SEARCH_CODE.EMPTY,
        reason: answer
          ? `模型未发起图片搜索（回复：${answer.slice(0, 80)}）`
          : '模型未发起图片搜索',
      };
    }
    if (!items.length) {
      const searched = kinds.includes('image_search') || kinds.includes('deep_image_search');
      return {
        ok: false,
        code: SEARCH_CODE.EMPTY,
        reason: searched
          ? '图片搜索已完成，但没有返回结果'
          : `模型发起了其它检索（${kinds.join('、') || '未知'}），没有使用图片搜索`,
      };
    }

    // The provider returns image_url. normalizeResults recognizes this field; preserve
    // the page URL from the result so downstream license checks can trace the source.
    const shaped = items.map((item) => ({
      title: item.title || item.snippet || '',
      pageUrl: item.url || item.site_url || '',
      imageUrl: item.image_url || item.imageUrl || '',
      // The provider does not return dimensions. Use zero to represent unknown values rather than guessing.
      width: 0,
      height: 0,
      mime: '',
      author: item.site_name || '',
      // The provider does not supply license metadata. Leave it unknown so
      // domain/image-license.js applies the default-deny policy and requires review.
      licenseText: '',
      licenseUrl: '',
      provider: providerName,
    }));

    const { results, dropped } = normalizeResults(shaped, providerName);
    if (!results.length) {
      return {
        ok: false,
        code: SEARCH_CODE.BAD_PAYLOAD,
        reason: `图片搜索返回 ${dropped} 条结果，但都缺少可用的图片地址或来源页面`,
      };
    }

    const capped = Number.isFinite(limit) && limit > 0 ? results.slice(0, Math.trunc(limit)) : results;
    return {
      ok: true,
      results: capped,
      provider: providerName,
      // Propagate the provider's URL reliability warning so callers cannot overlook it.
      warnings: ['image_url 由官方声明仅供展示，可能失效；必须经安全下载层实际校验后才可落盘'],
    };
  }

  return Object.freeze({
    provider: providerName,
    mode: 'image-to-image',
    isConfigured: available().ok,
    searchByImage,
    // Do not expose search({ query }): this API has no keyword-search input, and adding
    // one would mislead callers into assuming that text-based image search is supported.
    supportsTextQuery: false,
  });
}

module.exports = {
  DEEPSEEK_IMAGE_MODEL,
  IMAGE_SEARCH_PROMPT,
  createDeepSeekImageSearch,
  extractImageSearchItems,
};
