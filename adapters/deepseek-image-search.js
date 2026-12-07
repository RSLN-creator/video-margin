'use strict';

/**
 * DeepSeek 图片搜索适配器（官方联网工具的 image_search）。
 *
 * 这个模块是什么：调用 DeepSeek 官方 `deepseek_web_search` 服务端工具里的
 * **图片搜索**能力，把"以图搜图"的结果收敛成与 `image-search-provider` 相同的形状，
 * 交给 external-image-coordinator 做许可筛查与安全下载。
 *
 * 关键数据流：
 *   imageDataUrl（视频帧）
 *     → chat/completions + tools:[{type:'deepseek_web_search'}]
 *     → 响应 message.server_tool_calls[] 中 kind==='image_search' 的条目
 *     → sources[].image_url + url + snippet
 *     → normalizeResults → 与普通 Provider 同样的 ImageSearchResult
 *
 * 不可违反的约束：
 *
 *   1. **它是"以图搜图"，不是"按文字搜图"。** 官方文档写明：
 *      "图片搜索属于 deepseek_web_search 工具：用户消息带有图片时，模型可以按图片搜索"，
 *      且"没有查询词，queries 为空数组"。因此本模块的入参是**一张参考图**，
 *      不是 query 字符串。任何"输入关键词就返回图片"的设想在这条 API 上不成立，
 *      不要在这里假装成立。
 *
 *   2. **官方明说 image_url 不可靠。** 文档原文："每条结果多一个 image_url 字段，
 *      是图片在原网站上的地址，**仅供展示。它可能不存在，也不保证能访问**。"
 *      因此本模块返回的 imageUrl **只能当作候选线索**，必须交给
 *      adapters/image-download.js 实际拉取、嗅探、校验之后才允许落盘与引用。
 *      绝不允许把它直接写进笔记。
 *
 *   3. **不能强制搜索。** 文档写明 `tool_choice` 不能指定 deepseek_web_search
 *      （"是否搜索或阅读链接由模型判断"）。所以本模块是**尽力而为**：
 *      模型可能根本不发起搜索，那时要如实返回"模型未发起图片搜索"，
 *      不能把空结果伪装成"没搜到"或"搜索成功"。
 *
 *   4. **计费口径要写清。** 官方："这些服务端工具不计费（文字搜索、图片搜索与网页抓取），
 *      只有模型 Token 用量计费。" 所以搜索本身免费，但每次调用仍是一次 chat completion，
 *      会产生 token 费用。UI 上不能写"完全免费"。
 *
 *   5. 不硬编码 endpoint 与密钥；不抛到 UI，失败一律结构化。
 */

const { SEARCH_CODE, normalizeResults } = require('./image-search-provider');

/** 官方文档指定的模型。换别的模型可能不支持该服务端工具。 */
const DEEPSEEK_IMAGE_MODEL = 'deepseek-flash';

/**
 * 我们要求模型做的事。
 *
 * 这段提示词刻意短：它只是在驱动一次检索，不是生成笔记。
 * 但要明确"不要编造图片地址"——否则模型可能在文本里写出看似合理的 URL，
 * 而那些 URL 与 sources 里的真实结果无关。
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
 * 从 chat/completions 的响应里抽出图片搜索结果。
 *
 * 为什么必须遍历 server_tool_calls 的**嵌套两层**：
 * 官方结构是 `message.server_tool_calls[{ index, calls:[...] }]`，
 * 每个 call 有独立的 `kind`。只看顶层会漏掉全部结果。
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
      // 只看图片搜索。文字搜索的结果是网页，不是图片，混进来会被当成"图"下载失败。
      if (kind !== 'image_search' && kind !== 'deep_image_search') continue;
      if (call?.status && call.status !== 'completed') continue;
      const sources = Array.isArray(call?.sources) ? call.sources : [];
      for (const source of sources) items.push({ ...source, _kind: kind });
    }
  }
  return { items, steps: steps.length, kinds };
}

/**
 * 创建 DeepSeek 图片搜索提供方。
 *
 * @param {object} deps
 * @param {object} deps.model 模型适配器，需具备 post(path, body, timeoutMs, signal) 与 key()
 * @param {string} [deps.modelName] 模型名，默认 deepseek-flash
 * @param {number} [deps.timeoutMs]
 * @param {(error:Error)=>void} [deps.onError] 非致命错误留痕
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
   * 以图搜图。
   *
   * @param {object} args
   * @param {string} args.imageDataUrl 参考图（data URL）。这就是"查询条件"本身。
   * @param {string} [args.topic] 可选的文字线索，仅用于让模型判断"要找的是哪类图"。
   * @param {number} [args.limit] 期望条数，仅用于截断结果，不传给服务端。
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
      // 只声明联网搜索。不声明 read_url：读链接会把 token 花在正文抓取上，
      // 而这里只要图片候选。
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

    // 模型没发起搜索时必须如实说清楚，不能报成"没搜到图"——
    // 两者原因不同：前者要调提示词/模型，后者要换图或换搜索角度。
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

    // 官方结果字段是 image_url（下划线），normalizeResults 已验证能识别该键；
    // 这里补上来源追溯需要的 pageUrl：官方结果里的 url 是图片所在网页。
    const shaped = items.map((item) => ({
      title: item.title || item.snippet || '',
      pageUrl: item.url || item.site_url || '',
      imageUrl: item.image_url || item.imageUrl || '',
      // 官方不提供尺寸；置 0 让下游按"未知"处理，而不是猜一个数字
      width: 0,
      height: 0,
      mime: '',
      author: item.site_name || '',
      // 官方不给许可信息。这不是遗漏，是事实——因此下游一律落到 unknown，
      // 按 domain/image-license.js 的默认拒绝走人工确认。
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
      // 把"结果地址不可靠"这件事随结果一起交出去，调用方不能忘
      warnings: ['image_url 由官方声明仅供展示，可能失效；必须经安全下载层实际校验后才可落盘'],
    };
  }

  return Object.freeze({
    provider: providerName,
    mode: 'image-to-image',
    isConfigured: available().ok,
    searchByImage,
    // 明确不提供 search({query})：这条 API 没有关键词入口，
    // 提供一个会误导调用方以为"文字搜图可用"。
    supportsTextQuery: false,
  });
}

module.exports = {
  DEEPSEEK_IMAGE_MODEL,
  IMAGE_SEARCH_PROMPT,
  createDeepSeekImageSearch,
  extractImageSearchItems,
};
