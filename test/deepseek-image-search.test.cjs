'use strict';

/**
 * Tests for the DeepSeek image-search adapter.
 *
 * These tests protect three behaviors:
 *   1. This is reverse-image search; do not pretend it supports keyword search.
 *   2. The official documentation states that `image_url` is unreliable. The adapter must preserve that warning and must not treat the URL as trusted.
 *   3. When the model does not issue a search, do not report that no images were found.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  createDeepSeekImageSearch,
  extractImageSearchItems,
  DEEPSEEK_IMAGE_MODEL,
} = require('../adapters/deepseek-image-search');
const { SEARCH_CODE } = require('../adapters/image-search-provider');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Create a model stub that returns a fixed response. */
function fakeModel({ response = null, error = null, hasKey = true } = {}) {
  return {
    calls: [],
    name: 'fake',
    key: () => (hasKey ? 'sk-test' : ''),
    async post(path, body, timeoutMs, signal) {
      this.calls.push({ path, body, timeoutMs });
      if (error) throw error;
      return response;
    },
  };
}

/** Response shaped like the official documentation: `image_search` results are in `server_tool_calls[].calls[]`. */
function imageSearchResponse(items) {
  return {
    choices: [{
      message: {
        role: 'assistant',
        content: '',
        server_tool_calls: [{
          index: 0,
          reasoning_content: '',
          calls: [{
            index: 0,
            id: 'srvtoolu_s_00_x',
            type: 'deepseek_web_search',
            kind: 'image_search',
            action: { type: 'search', queries: [] },
            status: 'completed',
            sources: items,
          }],
        }],
      },
    }],
    usage: { server_tool_use: { tool_image_search: 1 } },
  };
}

/* ---------------- Result extraction ---------------- */

test('从嵌套两层结构里抽出图片搜索结果', () => {
  const { items, steps, kinds } = extractImageSearchItems(imageSearchResponse([
    { title: '电路图', url: 'https://example.com/a', image_url: 'https://cdn.example.com/a.png' },
  ]).choices[0].message);
  assert.equal(steps, 1);
  assert.deepEqual(kinds, ['image_search']);
  assert.equal(items.length, 1);
  assert.equal(items[0].image_url, 'https://cdn.example.com/a.png');
});

test('文字搜索结果不得被当成图片结果', () => {
  const message = {
    server_tool_calls: [{
      calls: [
        { kind: 'search', status: 'completed', sources: [{ url: 'https://a.com', title: '网页' }] },
        { kind: 'image_search', status: 'completed', sources: [{ url: 'https://b.com', image_url: 'https://b.com/x.png' }] },
      ],
    }],
  };
  const { items, kinds } = extractImageSearchItems(message);
  assert.deepEqual(kinds, ['search', 'image_search']);
  assert.equal(items.length, 1, '只应留下图片搜索那条');
});

test('深度思考搜索的 deep_image_search 同样接受', () => {
  const message = {
    server_tool_calls: [{ calls: [{ kind: 'deep_image_search', status: 'completed', sources: [{ url: 'https://a.com', image_url: 'https://a.com/i.png' }] }] }],
  };
  assert.equal(extractImageSearchItems(message).items.length, 1);
});

test('失败的调用结果不采纳', () => {
  const message = {
    server_tool_calls: [{ calls: [{ kind: 'image_search', status: 'failed', sources: [{ url: 'https://a.com', image_url: 'https://a.com/i.png' }] }] }],
  };
  assert.equal(extractImageSearchItems(message).items.length, 0);
});

/* ---------------- API shape ---------------- */

test('明确标注不支持关键词搜图，且不提供 search()', () => {
  const provider = createDeepSeekImageSearch({ model: fakeModel({ response: imageSearchResponse([]) }) });
  assert.equal(provider.supportsTextQuery, false);
  assert.equal(provider.mode, 'image-to-image');
  assert.equal(typeof provider.search, 'undefined', '不能提供会误导的关键词接口');
  assert.equal(typeof provider.searchByImage, 'function');
});

test('缺少参考图时拒绝，并说明这条 API 不支持按关键词搜', async () => {
  const model = fakeModel({ response: imageSearchResponse([]) });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: '' });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.INVALID_QUERY);
  assert.match(result.reason, /不支持按关键词搜图/);
  assert.equal(model.calls.length, 0, '不该发请求');
});

test('传关键词而不是图时也必须拒绝（防误用）', async () => {
  const model = fakeModel({ response: imageSearchResponse([]) });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: '电磁波极化示意图' });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.INVALID_QUERY);
  assert.equal(model.calls.length, 0);
});

test('没有密钥时报 NOT_CONFIGURED 而不是发请求', async () => {
  const model = fakeModel({ hasKey: false });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: PNG });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.NOT_CONFIGURED);
  assert.match(result.reason, /API Key/);
  assert.equal(model.calls.length, 0);
});

/* ---------------- Request construction ---------------- */

test('请求声明 deepseek_web_search 且带图，不声明 read_url', async () => {
  const model = fakeModel({ response: imageSearchResponse([{ url: 'https://a.com', image_url: 'https://a.com/i.png' }]) });
  const provider = createDeepSeekImageSearch({ model });
  await provider.searchByImage({ imageDataUrl: PNG, topic: '反相比例运算电路' });

  const body = model.calls[0].body;
  assert.equal(body.model, DEEPSEEK_IMAGE_MODEL, '必须用官方指定的模型');
  assert.deepEqual(body.tools, [{ type: 'deepseek_web_search' }], '只声明联网搜索');
  assert.equal(body.stream, false);
  const content = body.messages[0].content;
  assert.ok(content.some((c) => c.type === 'image_url'), '必须带参考图');
  assert.ok(content.some((c) => c.type === 'text' && c.text.includes('反相比例运算电路')), '主题线索要进消息');
  // Do not declare `read_url`; it would spend tokens fetching page content.
  assert.equal(JSON.stringify(body).includes('deepseek_read_url'), false);
});

test('不传 topic 时也能构造合法请求', async () => {
  const model = fakeModel({ response: imageSearchResponse([{ url: 'https://a.com', image_url: 'https://a.com/i.png' }]) });
  const provider = createDeepSeekImageSearch({ model });
  await provider.searchByImage({ imageDataUrl: PNG });
  const text = model.calls[0].body.messages[0].content.find((c) => c.type === 'text').text;
  assert.ok(text.length > 0);
  assert.equal(text.includes('这张图属于'), false, '没有主题就不该塞空括号');
});

/* ---------------- Success path ---------------- */

test('成功时返回统一形状，并显式转达"地址不可靠"', async () => {
  const model = fakeModel({
    response: imageSearchResponse([
      { title: '反相放大电路', url: 'https://example.com/page', image_url: 'https://cdn.example.com/circuit.png', site_name: '示例站' },
    ]),
  });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: PNG });

  assert.equal(result.ok, true);
  assert.equal(result.provider, 'deepseek-image-search');
  assert.equal(result.results.length, 1);
  const item = result.results[0];
  assert.equal(item.imageUrl, 'https://cdn.example.com/circuit.png');
  assert.equal(item.pageUrl, 'https://example.com/page');
  assert.equal(item.title, '反相放大电路');
  assert.equal(item.author, '示例站');
  // The official response provides no license; leave it empty and do not invent one.
  assert.equal(item.licenseText, '');
  // Unknown dimensions must remain zero; do not guess.
  assert.equal(item.width, 0);
  // This warning must be present; otherwise the caller might write the URL directly into the note.
  assert.ok(Array.isArray(result.warnings));
  assert.ok(result.warnings.some((w) => w.includes('仅供展示')));
  assert.ok(result.warnings.some((w) => w.includes('安全下载层')));
});

test('limit 只截断结果，不改请求内容', async () => {
  const items = Array.from({ length: 5 }, (_, i) => ({
    url: `https://example.com/p${i}`,
    image_url: `https://cdn.example.com/i${i}.png`,
  }));
  const model = fakeModel({ response: imageSearchResponse(items) });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: PNG, limit: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 2);
});

/* ---------------- Failure semantics ---------------- */

test('模型没发起任何搜索时，不能说成"没搜到图"', async () => {
  const model = fakeModel({
    response: { choices: [{ message: { role: 'assistant', content: '无需检索' } }] },
  });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: PNG });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.EMPTY);
  assert.match(result.reason, /未发起图片搜索/, '原因必须指向"没搜"，不是"没结果"');
  assert.match(result.reason, /无需检索/, '应带上模型的原话便于诊断');
});

test('只发起了文字搜索时，要指出用错了检索类型', async () => {
  const model = fakeModel({
    response: {
      choices: [{
        message: {
          role: 'assistant',
          content: '',
          server_tool_calls: [{ calls: [{ kind: 'search', status: 'completed', sources: [{ url: 'https://a.com', title: 'x' }] }] }],
        },
      }],
    },
  });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: PNG });
  assert.equal(result.ok, false);
  assert.match(result.reason, /没有使用图片搜索/);
});

test('图片搜索成功但零结果时如实说明', async () => {
  const model = fakeModel({
    response: {
      choices: [{
        message: {
          role: 'assistant',
          content: '',
          server_tool_calls: [{ calls: [{ kind: 'image_search', status: 'completed', sources: [] }] }],
        },
      }],
    },
  });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: PNG });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.EMPTY);
  assert.match(result.reason, /没有返回结果/);
});

test('结果缺少可用地址时按坏载荷报告，不返回半条', async () => {
  const model = fakeModel({
    response: imageSearchResponse([{ title: '只有标题', url: '', image_url: '' }]),
  });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: PNG });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.BAD_PAYLOAD);
  assert.match(result.reason, /缺少可用的图片地址/);
});

test('网络错误转成结构化失败，不抛给 UI', async () => {
  const model = fakeModel({ error: new Error('Failed to fetch') });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: PNG });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.NETWORK);
  assert.match(result.reason, /图片搜索请求失败/);
});

test('超时与网络错误分开报告（用户该做的事不同）', async () => {
  const model = fakeModel({ error: new Error('timeout of 90000ms exceeded') });
  const provider = createDeepSeekImageSearch({ model, timeoutMs: 5000 });
  const result = await provider.searchByImage({ imageDataUrl: PNG });
  assert.equal(result.code, SEARCH_CODE.TIMEOUT);
  assert.match(result.reason, /超时（5000ms）/);
});

test('已取消时不发请求', async () => {
  const model = fakeModel({ response: imageSearchResponse([]) });
  const provider = createDeepSeekImageSearch({ model });
  const controller = new AbortController();
  controller.abort();
  const result = await provider.searchByImage({ imageDataUrl: PNG, signal: controller.signal });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.CANCELLED);
  assert.equal(model.calls.length, 0);
});

test('传非 2xx 之类的坏响应不崩溃', async () => {
  const model = fakeModel({ response: {} });
  const provider = createDeepSeekImageSearch({ model });
  const result = await provider.searchByImage({ imageDataUrl: PNG });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.BAD_PAYLOAD);
});
