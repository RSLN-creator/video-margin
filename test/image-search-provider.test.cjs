'use strict';

/**
 * Tests for image-search providers.
 *
 * Protect the rule that search failures must not throw into the UI. Rate limits, network loss, timeouts, and cancellation are normal conditions.
 * Represent all such failures as structured `{ok:false, code, reason}` results. If any failure throws directly, callers
 * must add their own `try/catch`, and eventually one of those paths will be missed.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  SEARCH_CODE,
  createSearchProvider,
  normalizeResults,
} = require('../adapters/image-search-provider');

/** Minimal response object exposing only `ok`, `status`, `json`, and `headers`. */
function jsonResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** Mock `fetch` that records call parameters without making real network requests. */
function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    return handler(url, options);
  };
  impl.calls = calls;
  return impl;
}

const ENDPOINT = 'https://search.example.test/images';

test('正常响应解析成统一结果结构', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({
    results: [
      {
        title: 'PN 结示意图',
        pageUrl: 'https://example.com/page/a',
        imageUrl: 'https://cdn.example.com/a.png',
        width: 800,
        height: 600,
        mimeType: 'image/png',
        author: '某大学',
        license: 'CC BY-SA 4.0',
        license_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
      },
    ],
  }));
  const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT, providerName: 'testsrc' });
  const result = await provider.search({ query: 'PN 结 示意图', limit: 3 });

  assert.equal(result.ok, true);
  assert.equal(result.provider, 'testsrc');
  assert.equal(result.results.length, 1);
  const [first] = result.results;
  assert.equal(first.title, 'PN 结示意图');
  assert.equal(first.pageUrl, 'https://example.com/page/a');
  assert.equal(first.imageUrl, 'https://cdn.example.com/a.png');
  assert.equal(first.width, 800);
  assert.equal(first.height, 600);
  assert.equal(first.mime, 'image/png');
  assert.equal(first.licenseText, 'CC BY-SA 4.0');
  assert.equal(first.licenseUrl, 'https://creativecommons.org/licenses/by-sa/4.0/');
  assert.equal(first.provider, 'testsrc');

  // The query and result count must be included in the actual request, not merely assembled locally.
  const sent = new URL(fetchImpl.calls[0].url);
  assert.equal(sent.searchParams.get('q'), 'PN 结 示意图');
  assert.equal(sent.searchParams.get('limit'), '3');
});

test('嵌套响应形状（data.results）也能解析', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({
    data: { results: [{ title: 'x', link: 'https://a.test/p', src: 'https://a.test/i.jpg' }] },
  }));
  const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.ok, true);
  assert.equal(result.results[0].imageUrl, 'https://a.test/i.jpg');
  assert.equal(result.results[0].pageUrl, 'https://a.test/p');
});

test('非 2xx 转成结构化失败，并按状态给出可操作提示', async () => {
  const cases = [
    [401, /鉴权失败/],
    [403, /鉴权失败/],
    [429, /限流/],
    [500, /HTTP 500/],
  ];
  for (const [status, pattern] of cases) {
    const fetchImpl = fakeFetch(() => jsonResponse({}, { status }));
    const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT });
    const result = await provider.search({ query: 'x' });
    assert.equal(result.ok, false, `HTTP ${status} 必须返回 ok:false`);
    assert.equal(result.code, SEARCH_CODE.HTTP);
    assert.match(result.reason, pattern);
  }
});

test('超时转成 TIMEOUT，不抛异常', async () => {
  const fetchImpl = fakeFetch((url, options) => new Promise((resolve, reject) => {
    // Simulate a request that never resolves and verify that the provider's own timeout guard aborts it.
    const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    return undefined;
  }));
  const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT, timeoutMs: 30 });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.TIMEOUT);
  assert.match(result.reason, /超时/);
});

test('用户取消与超时必须区分', async () => {
  const fetchImpl = fakeFetch((url, options) => new Promise((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    return undefined;
  }));
  const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT, timeoutMs: 5000 });
  const controller = new AbortController();
  const promise = provider.search({ query: 'x', signal: controller.signal });
  controller.abort();
  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.CANCELLED);
  assert.match(result.reason, /取消/);
});

test('调用前已取消的 signal 不发请求', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ results: [] }));
  const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT });
  const controller = new AbortController();
  controller.abort();
  const result = await provider.search({ query: 'x', signal: controller.signal });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.CANCELLED);
  assert.equal(fetchImpl.calls.length, 0, '已取消就不该发出请求');
});

test('空结果返回 EMPTY 而不是 ok:true + 空数组', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ results: [] }));
  const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT });
  const result = await provider.search({ query: '不存在的主题' });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.EMPTY);
  assert.match(result.reason, /没有搜到/);
});

test('响应不是合法 JSON 时返回 BAD_PAYLOAD', async () => {
  const fetchImpl = fakeFetch(() => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/html' },
    json: async () => { throw new SyntaxError('Unexpected token < in JSON'); },
  }));
  const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.BAD_PAYLOAD);
  assert.match(result.reason, /不是合法 JSON/);
});

test('网络异常转成 NETWORK，不把底层错误抛给 UI', async () => {
  const fetchImpl = fakeFetch(() => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); });
  const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.NETWORK);
  assert.match(result.reason, /ENOTFOUND/);
});

test('未配置 endpoint 时明确报 NOT_CONFIGURED，不去连任何默认地址', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ results: [] }));
  const provider = createSearchProvider({ fetchImpl });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.NOT_CONFIGURED);
  assert.match(result.reason, /未配置/);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(provider.isConfigured, false);
});

test('空查询词不发请求', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ results: [] }));
  const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT });
  const result = await provider.search({ query: '   ' });
  assert.equal(result.ok, false);
  assert.equal(result.code, SEARCH_CODE.INVALID_QUERY);
  assert.equal(fetchImpl.calls.length, 0);
});

test('normalizeResults 丢弃缺少直链或来源页的条目并计数', () => {
  const { results, dropped } = normalizeResults([
    { title: 'a', pageUrl: 'https://p.test/1', imageUrl: 'https://i.test/1.png' },
    { title: '没有图片来源', imageUrl: 'https://i.test/2.png' },
    { title: '没有图片直链', pageUrl: 'https://p.test/3' },
    { title: '协议相对地址', pageUrl: 'https://p.test/4', imageUrl: '//cdn.test/4.png' },
    null,
  ], 'prov');
  assert.equal(results.length, 1);
  assert.equal(dropped, 4);
  assert.equal(results[0].provider, 'prov');
});

test('全部条目都缺关键字段时返回 BAD_PAYLOAD 而不是 EMPTY', () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ results: [{ title: 'x' }] }));
  const provider = createSearchProvider({ fetchImpl, endpoint: ENDPOINT });
  return provider.search({ query: 'x' }).then((result) => {
    // `EMPTY` would make users think no results were found. The actual case is that results were found but their format was unrecognized; these outcomes must be distinguishable.
    assert.equal(result.ok, false);
    assert.equal(result.code, SEARCH_CODE.BAD_PAYLOAD);
    assert.match(result.reason, /缺少图片直链或来源页面/);
  });
});

test('结果字段缺省时给安全默认值，不产生 undefined', () => {
  const { results } = normalizeResults([
    { pageUrl: 'https://p.test/1', imageUrl: 'https://i.test/1.png' },
  ], 'prov');
  const [first] = results;
  assert.equal(first.title, '');
  assert.equal(first.width, 0);
  assert.equal(first.height, 0);
  assert.equal(first.mime, '');
  assert.equal(first.author, '');
  assert.equal(first.licenseText, '');
  assert.equal(first.licenseUrl, '');
});
