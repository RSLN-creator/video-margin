'use strict';

/**
 * Tests for DeepSeek text-based image search (web search → page fetch → image extraction).
 *
 * Protect four behaviors:
 *   1. This searches for images by keyword and is a separate path from reverse-image search.
 *   2. Report billing accurately: Search and Fetch are charged per request, not free.
 *   3. Images found on pages have no license metadata; leave the license unknown rather than inventing one.
 *   4. Filter decorative images, icons, and inline base64 data, or irrelevant candidates will overwhelm license screening.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  createDeepSeekTextImageSearch,
  extractImagesFromMarkdown,
  looksLikeJunkImage,
  absolutize,
  BILLING_NOTE,
  DEEPSEEK_SEARCH_PATH,
  DEEPSEEK_FETCH_PATH,
  DEFAULT_MAX_PAGES,
} = require('../adapters/deepseek-text-image-search');
const { SEARCH_CODE } = require('../adapters/image-search-provider');

const MARKDOWN_WITH_IMAGES = [
  '# 共射放大电路',
  '',
  '电路结构如下图：',
  '',
  '![共射放大电路](https://cdn.example.edu/ce-amp.png)',
  '',
  '输出电压与输入反相：',
  '',
  '![波形](https://cdn.example.edu/wave.png)',
  '',
  '![图标](/favicon.png)',
].join('\n');

/** A model stub that dispatches by path and returns different content for search and fetch. */
function fakeModel({ pages = null, fetchMap = null, searchError = null, fetchError = null, hasKey = true } = {}) {
  const calls = [];
  return {
    calls,
    name: 'fake',
    key: () => (hasKey ? 'sk-test' : ''),
    async post(path, body) {
      calls.push({ path, body });
      if (path === DEEPSEEK_SEARCH_PATH) {
        if (searchError) throw searchError;
        return {
          results: pages ?? [
            { title: '共射放大电路教程', url: 'https://example.edu/ce', authority: 3, rerank_score: 2.1, site_name: '示例大学' },
          ],
        };
      }
      if (path === DEEPSEEK_FETCH_PATH) {
        if (fetchError) throw fetchError;
        const map = fetchMap ?? { 'https://example.edu/ce': MARKDOWN_WITH_IMAGES };
        const content = map[body.url];
        if (content === undefined) throw new Error(`未准备的页面：${body.url}`);
        return { title: '共射放大电路教程', content };
      }
      throw new Error(`未知路径 ${path}`);
    },
  };
}

/* ---------------- Extract images from Markdown ---------------- */

test('从标准 Markdown 里取出图片与 alt', () => {
  const images = extractImagesFromMarkdown(MARKDOWN_WITH_IMAGES);
  assert.equal(images.length, 3);
  assert.equal(images[0].url, 'https://cdn.example.edu/ce-amp.png');
  assert.equal(images[0].alt, '共射放大电路');
  assert.equal(images[1].alt, '波形');
});

test('重复图片只取一次', () => {
  const md = '![a](https://x.com/1.png)\n![b](https://x.com/1.png)';
  assert.equal(extractImagesFromMarkdown(md).length, 1);
});

test('引用式图片定义也能解析', () => {
  const md = '![示意][fig1]\n\n[fig1]: https://cdn.example.com/fig.png';
  const images = extractImagesFromMarkdown(md);
  assert.equal(images.length, 1);
  assert.equal(images[0].url, 'https://cdn.example.com/fig.png');
});

test('带标题的 Markdown 图片能解析', () => {
  const images = extractImagesFromMarkdown('![图](https://a.com/x.png "标题文字")');
  assert.equal(images.length, 1);
  assert.equal(images[0].url, 'https://a.com/x.png');
});

test('没有图片的正文返回空数组，不抛错', () => {
  assert.deepEqual(extractImagesFromMarkdown('纯文字，没有图。'), []);
  assert.deepEqual(extractImagesFromMarkdown(''), []);
  assert.deepEqual(extractImagesFromMarkdown(null), []);
});

test('危险协议在提取阶段就被丢弃，不留给下游去拦', () => {
  // A self-test found that `![x](javascript:alert(1))` was previously extracted unchanged.
  // The downstream downloader rejects these URLs, but allowing them into the candidate list pollutes the "N results found, all unavailable" metric,
  // burying real failure reasons (unknown license or download failure) under noise from invalid protocols.
  const attacks = [
    '![x](javascript:alert(1))',
    '![x](data:text/html,<script>)',
    '![x](data:image/png;base64,AAAA)',
    '![x](file:///C:/Windows/a.png)',
    '![x](vbscript:msgbox)',
  ];
  for (const md of attacks) {
    assert.deepEqual(extractImagesFromMarkdown(md), [], `${md} 应被丢弃`);
  }
});

test('http(s)、站内绝对、相对地址都保留（交给 absolutize 补全）', () => {
  assert.equal(extractImagesFromMarkdown('![x](https://ok.com/a.png)').length, 1);
  assert.equal(extractImagesFromMarkdown('![x](http://ok.com/a.png)').length, 1);
  assert.equal(extractImagesFromMarkdown('![x](/img/a.png)').length, 1);
  assert.equal(extractImagesFromMarkdown('![x](sub/a.png)').length, 1);
});

test('协议相对地址保留但会被 absolutize 转成 https', () => {
  const images = extractImagesFromMarkdown('![x](//cdn.example.com/a.png)');
  assert.equal(images.length, 1);
  assert.equal(absolutize(images[0].url, 'https://page.example/'), 'https://cdn.example.com/a.png');
});

/* ---------------- Filter irrelevant images ---------------- */

test('图标、favicon、统计像素、base64 内联图都要滤掉', () => {
  assert.equal(looksLikeJunkImage('https://a.com/favicon.ico'), true);
  assert.equal(looksLikeJunkImage('https://a.com/img/logo-main.png'), true);
  assert.equal(looksLikeJunkImage('https://a.com/icon-sprite.png'), true);
  assert.equal(looksLikeJunkImage('https://a.com/spacer.gif'), true);
  assert.equal(looksLikeJunkImage('https://a.com/pixel.png'), true);
  assert.equal(looksLikeJunkImage('data:image/png;base64,AAA'), true);
  assert.equal(looksLikeJunkImage('https://a.com/vector.svg'), true, 'SVG 不收（可携带脚本）');
  assert.equal(looksLikeJunkImage('https://a.com/pic?w=1&h=1'), true, '1x1 统计像素');
});

test('正常内容图不该被误杀', () => {
  assert.equal(looksLikeJunkImage('https://cdn.example.edu/ce-amp.png'), false);
  assert.equal(looksLikeJunkImage('https://cdn.example.edu/wave.jpg'), false);
  assert.equal(looksLikeJunkImage('https://cdn.example.edu/diagram.webp'), false);
});

/* ---------------- Resolve relative URLs ---------------- */

test('站内相对图片地址要补全成绝对地址', () => {
  assert.equal(absolutize('/img/a.png', 'https://example.com/page'), 'https://example.com/img/a.png');
  assert.equal(absolutize('a.png', 'https://example.com/dir/page'), 'https://example.com/dir/a.png');
  assert.equal(absolutize('//cdn.example.com/a.png', 'https://example.com/'), 'https://cdn.example.com/a.png');
  assert.equal(absolutize('https://other.com/a.png', 'https://example.com/'), 'https://other.com/a.png');
  assert.equal(absolutize('', 'https://example.com/'), '');
  assert.equal(absolutize('data:image/png;base64,x', 'https://example.com/'), '');
});

/* ---------------- Successful flow ---------------- */

test('按关键词搜图：搜索 → 抓页 → 取图，返回统一形状', async () => {
  const model = fakeModel();
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: '共射放大电路 电路图', limit: 5 });

  assert.equal(result.ok, true);
  assert.equal(result.provider, 'deepseek-text-image-search');
  assert.ok(result.results.length >= 2);
  assert.equal(result.results[0].imageUrl, 'https://cdn.example.edu/ce-amp.png');
  assert.equal(result.results[0].pageUrl, 'https://example.edu/ce');
  assert.equal(result.results[0].title, '共射放大电路');
  // The favicon must be filtered out.
  assert.equal(result.results.some((r) => r.imageUrl.includes('favicon')), false);
});

test('页面里的图一律不带许可（不许编造）', async () => {
  const model = fakeModel();
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: '放大器' });
  for (const item of result.results) {
    assert.equal(item.licenseText, '', '页面里有图不等于图可自由使用');
    assert.equal(item.licenseUrl, '');
  }
  assert.ok(result.warnings.some((w) => w.includes('unknown')), '必须提示许可未知');
  assert.ok(result.warnings.some((w) => w.includes('安全下载层')), '必须提示地址需校验');
});

test('计费口径必须随结果带出（这是收费接口）', async () => {
  const model = fakeModel();
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: '放大器' });
  assert.equal(result.billing, BILLING_NOTE);
  assert.match(result.billing, /每 1000 次成功请求 5 元/);
});

test('请求体形状正确：搜索结果不要求正文，抓取只传 url', async () => {
  const model = fakeModel();
  const provider = createDeepSeekTextImageSearch({ model });
  await provider.search({ query: '放大器 原理图', limit: 4 });

  const searchCall = model.calls.find((c) => c.path === DEEPSEEK_SEARCH_PATH);
  assert.equal(searchCall.body.query, '放大器 原理图');
  assert.equal(searchCall.body.need_content, false, '取图不需要正文，避免多花 token');

  const fetchCall = model.calls.find((c) => c.path === DEEPSEEK_FETCH_PATH);
  assert.ok(fetchCall.body.url.startsWith('https://'));
});

test('优先抓权威度高的页面', async () => {
  const model = fakeModel({
    pages: [
      { title: '聚合站', url: 'https://low.example.com/a', authority: 0, rerank_score: 3 },
      { title: '大学课件', url: 'https://example.edu/b', authority: 4, rerank_score: 1 },
    ],
    fetchMap: {
      'https://example.edu/b': '![图](https://cdn.example.edu/good.png)',
    },
  });
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.ok, true);
  // A page with zero authority must be filtered; fetch only the university page.
  assert.equal(model.calls.filter((c) => c.path === DEEPSEEK_FETCH_PATH).length, 1);
  assert.equal(result.results[0].pageUrl, 'https://example.edu/b');
});

test('单页抓取失败不拖垮整次搜索', async () => {
  const model = fakeModel({
    pages: [
      { title: 'A', url: 'https://example.edu/a', authority: 4, rerank_score: 2 },
      { title: 'B', url: 'https://example.edu/b', authority: 3, rerank_score: 1 },
    ],
    fetchMap: {
      'https://example.edu/a': '没有图',
      'https://example.edu/b': '![好图](https://cdn.example.edu/b.png)',
    },
  });
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 1);
});

test('抓取页面数有上限（逐页都计费）', async () => {
  const pages = Array.from({ length: 20 }, (_, i) => ({
    title: `p${i}`, url: `https://example.edu/p${i}`, authority: 3, rerank_score: 1,
  }));
  const fetchMap = {};
  for (const p of pages) fetchMap[p.url] = `![i](${p.url.replace('example.edu', 'cdn.example.edu')}/i.png)`;
  const model = fakeModel({ pages, fetchMap });
  const provider = createDeepSeekTextImageSearch({ model, maxPages: 2 });
  await provider.search({ query: 'x' });
  const fetches = model.calls.filter((c) => c.path === DEEPSEEK_FETCH_PATH).length;
  assert.ok(fetches <= 4, `抓取页数应受限，实际 ${fetches}`);
});

/* ---------------- Failure semantics ---------------- */

test('没有密钥时报 NOT_CONFIGURED 且不发请求', async () => {
  const model = fakeModel({ hasKey: false });
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.code, SEARCH_CODE.NOT_CONFIGURED);
  assert.equal(model.calls.length, 0);
});

test('空检索词不发请求', async () => {
  const model = fakeModel();
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: '   ' });
  assert.equal(result.code, SEARCH_CODE.INVALID_QUERY);
  assert.equal(model.calls.length, 0);
});

test('搜不到网页时明确说"没搜到网页"，不与"没图"混淆', async () => {
  const model = fakeModel({ pages: [] });
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: '绝无此物' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /没有搜到与「绝无此物」相关的网页/);
  assert.equal(model.calls.filter((c) => c.path === DEEPSEEK_FETCH_PATH).length, 0, '没网页就不该抓取');
});

test('网页都达不到权威度时不抓取', async () => {
  const model = fakeModel({
    pages: [{ title: '低质', url: 'https://low.example.com/a', authority: 0, rerank_score: 3 }],
  });
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /权威度/);
  assert.equal(model.calls.filter((c) => c.path === DEEPSEEK_FETCH_PATH).length, 0);
});

test('抓了页面但没有图时，原因要说清是"没图"不是"没搜到"', async () => {
  const model = fakeModel({ fetchMap: { 'https://example.edu/ce': '纯文字，没有图。' } });
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /没取到图/);
});

test('搜索接口报错时转成结构化失败', async () => {
  const model = fakeModel({ searchError: new Error('Failed to fetch') });
  const provider = createDeepSeekTextImageSearch({ model });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.code, SEARCH_CODE.NETWORK);
  assert.match(result.reason, /网页搜索请求失败/);
});

test('超时与断网分开报告', async () => {
  const model = fakeModel({ searchError: new Error('timeout of 20000ms exceeded') });
  const provider = createDeepSeekTextImageSearch({ model, timeoutMs: 20000 });
  const result = await provider.search({ query: 'x' });
  assert.equal(result.code, SEARCH_CODE.TIMEOUT);
});

test('已取消时不发请求', async () => {
  const model = fakeModel();
  const provider = createDeepSeekTextImageSearch({ model });
  const controller = new AbortController();
  controller.abort();
  const result = await provider.search({ query: 'x', signal: controller.signal });
  assert.equal(result.code, SEARCH_CODE.CANCELLED);
  assert.equal(model.calls.length, 0);
});

test('默认最大抓取页数是限住的', () => {
  assert.ok(Number.isInteger(DEFAULT_MAX_PAGES));
  assert.ok(DEFAULT_MAX_PAGES <= 5, '抓取逐页计费，默认值不能大');
});
