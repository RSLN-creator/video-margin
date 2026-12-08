'use strict';

/**
 * 图片下载安全测试。
 *
 * 这一组是本阶段最重要的测试：每条用例守的是一个**绕过路径**，
 * 不是一个功能点。少一条，攻击面就多一条：
 *   - 只校验首个 URL → 重定向到内网；
 *   - 只匹配字符串 127.0.0.1 → 十进制/十六进制/八进制变体；
 *   - 相信 Content-Type → HTML 冒充 PNG；
 *   - 用 arrayBuffer() 一次性读完 → 超大文件打爆内存；
 *   - 异常时返回已读的 chunks → 半截图片被当成证据写入笔记。
 * 半截图片比没有图片更糟：用户会以为拿到了证据。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  DOWNLOAD_CODE,
  DEFAULT_LIMITS,
  createImageDownloader,
  isBlockedHost,
  validateUrl,
  parseIpv4,
  looksLikeSvg,
} = require('../adapters/image-download');

/* ------------------------------------------------------------------ */
/* 真实位图字节（魔数必须是真的，测试才有意义）                        */
/* ------------------------------------------------------------------ */

const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/** 最小 JPEG 头 + 填充，够过嗅探且体积可控。 */
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(64, 0x20),
  Buffer.from([0xff, 0xd9]),
]);

const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'latin1'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 ', 'latin1'),
  Buffer.alloc(32, 0x00),
]);

const GIF_BYTES = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(32, 0x00)]);
const HTML_BYTES = Buffer.from('<!doctype html><html><body>404 not found</body></html>', 'utf8');
const SVG_BYTES = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
const SVG_NO_DECL = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');

/** 把字节包成可流式读取的响应体，模拟真实 fetch 的 body。 */
function streamBody(buffer, { chunkSize = 8 } = {}) {
  let offset = 0;
  return {
    async *[Symbol.asyncIterator]() {
      while (offset < buffer.length) {
        const end = Math.min(buffer.length, offset + chunkSize);
        yield buffer.subarray(offset, end);
        offset = end;
      }
    },
  };
}

/** 构造一个响应对象；headers 只实现下载器实际用到的 get()。 */
function response({ status = 200, body = null, headers = {} } = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => map.get(String(name).toLowerCase()) ?? null },
    body,
  };
}

/** 按 URL 决定返回什么的假 fetch，记录每一跳。 */
function routedFetch(routes) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    const handler = routes[url];
    if (!handler) throw new Error(`未登记的地址：${url}`);
    return typeof handler === 'function' ? handler(url, options) : handler;
  };
  impl.calls = calls;
  return impl;
}

const IMAGE_URL = 'https://cdn.example.com/a.png';

/**
 * 测试用 DNS 解析：除显式登记为内网的域名外，一律解析到公网地址。
 *
 * 为什么这一组测试必须注入 dnslookup（2026-12-08 变更）：
 * 下载器新增了"解析后再按真实 IP 判一次"的防线，用来挡住
 * `127.0.0.1.nip.io` 这类字面正常、解析进内网的域名。
 * 而本组用例用的 `cdn.example.com` 是**不可解析的假域名**，
 * 真实 DNS 会失败，于是全部用例变成"主机名无法解析"。
 *
 * 这不是放宽标准：内网判定仍然逐条测（下方有专门的解析型绕过用例），
 * 只是把"这个域名指向哪里"这件事显式化，避免依赖测试机网络。
 */
function fakeDns(map = {}) {
  const calls = [];
  const lookup = async (host) => {
    calls.push(host);
    const fixed = map[host];
    if (fixed) return fixed.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    // 未登记的域名一律当作公网。刻意**不用** 203.0.113.0/24（TEST-NET-3）：
    // 那一整段在 blocklist 里属于保留地址，用它会让所有用例变成 BLOCKED_HOST。
    return [{ address: '93.184.216.34', family: 4 }];
  };
  lookup.calls = calls;
  return lookup;
}

/** 构造下载器时默认带上 fakeDns，保持既有用例语义不变。 */
function makeDownloader(options = {}) {
  return createImageDownloader({ dnsLookup: fakeDns(), ...options });
}

test('正常 PNG 通过：返回字节、真实 MIME、最终地址', async () => {
  const fetchImpl = routedFetch({ [IMAGE_URL]: response({ body: streamBody(PNG_1x1) }) });
  const downloader = makeDownloader({ fetchImpl });
  const result = await downloader.download({ url: IMAGE_URL });

  assert.equal(result.ok, true);
  assert.equal(result.mime, 'image/png');
  assert.equal(result.bytes, PNG_1x1.length);
  assert.ok(Buffer.isBuffer(result.buffer));
  assert.equal(result.buffer.length, PNG_1x1.length);
  assert.equal(result.finalUrl, IMAGE_URL);
  assert.deepEqual(result.redirects, []);
});

test('JPEG 与 WebP 都能通过', async () => {
  for (const [buffer, mime] of [[JPEG_BYTES, 'image/jpeg'], [WEBP_BYTES, 'image/webp']]) {
    const fetchImpl = routedFetch({ [IMAGE_URL]: response({ body: streamBody(buffer) }) });
    const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
    assert.equal(result.ok, true, `${mime} 应通过`);
    assert.equal(result.mime, mime);
  }
});

test('拒绝 http 明文地址，一次请求都不发', async () => {
  const fetchImpl = routedFetch({});
  const result = await makeDownloader({ fetchImpl }).download({ url: 'http://cdn.example.com/a.png' });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.NOT_HTTPS);
  assert.match(result.reason, /只允许 https/);
  assert.equal(fetchImpl.calls.length, 0);
});

test('拒绝非 HTTP 协议（file / data / ftp）', async () => {
  for (const url of ['file:///C:/Windows/win.ini', 'data:image/png;base64,AAAA', 'ftp://example.com/a.png']) {
    const result = await makeDownloader({ fetchImpl: routedFetch({}) }).download({ url });
    assert.equal(result.ok, false);
    assert.ok(
      result.code === DOWNLOAD_CODE.NOT_HTTPS || result.code === DOWNLOAD_CODE.INVALID_URL,
      `${url} 应被拒绝，实际 ${result.code}`,
    );
  }
});

test('非法地址返回 INVALID_URL 而不是抛错', async () => {
  const result = await makeDownloader({ fetchImpl: routedFetch({}) }).download({ url: 'not a url' });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.INVALID_URL);
});

test('isBlockedHost：环回、私网、链路本地、组播全部拦掉', () => {
  const blocked = [
    'localhost', '127.0.0.1', '127.1', '127.255.255.254', '0.0.0.0', '0',
    '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.254',
    '192.168.0.1', '192.168.255.255', '169.254.169.254', '169.254.0.1',
    '100.64.0.1', '192.0.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', '2002:7f00:1::',
    'metadata.google.internal', 'metadata', 'foo.local', 'nas.lan',
    'intranet', 'anything.internal',
  ];
  for (const host of blocked) {
    assert.equal(isBlockedHost(host), true, `${host} 必须被拦`);
  }
  const allowed = ['cdn.example.com', '8.8.8.8', '1.1.1.1', 'images.unsplash.com', '172.32.0.1'];
  for (const host of allowed) {
    assert.equal(isBlockedHost(host), false, `${host} 不应被拦`);
  }
});

test('isBlockedHost：IP 的十进制/十六进制/八进制变体一并拦掉', () => {
  // 只匹配 127.0.0.1 字面量会把这三种全部放过——这是最常见的 SSRF 绕过
  const variants = [
    '2130706433',        // 127.0.0.1 的十进制
    '0x7f000001',        // 十六进制
    '0177.0.0.1',        // 八进制首段
    '0x7f.0.0.1',        // 混合写法
    '127.0.1',           // 三段式（末段吃掉剩余字节）
    '3232235777',        // 192.168.1.1 的十进制
    '0xa9fea9fe',        // 169.254.169.254 的十六进制
  ];
  for (const host of variants) {
    assert.equal(isBlockedHost(host), true, `${host} 必须被拦`);
  }
  // 反向确认解析结果确实指向私网，而不是碰巧被更宽的规则拦掉
  assert.equal(parseIpv4('2130706433'), '127.0.0.1');
  assert.equal(parseIpv4('0x7f000001'), '127.0.0.1');
  assert.equal(parseIpv4('0177.0.0.1'), '127.0.0.1');
});

test('拒绝内网地址时不发请求', async () => {
  const fetchImpl = routedFetch({});
  const result = await makeDownloader({ fetchImpl }).download({ url: 'https://127.0.0.1/a.png' });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.BLOCKED_HOST);
  assert.equal(fetchImpl.calls.length, 0);
});

test('十进制 IP 变体在完整下载链路上也被拦', async () => {
  const fetchImpl = routedFetch({});
  // Node 的 URL 解析会把 2130706433 规范化成 127.0.0.1，两种形态都必须拦
  const result = await makeDownloader({ fetchImpl }).download({ url: 'https://2130706433/a.png' });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.BLOCKED_HOST);
  assert.equal(fetchImpl.calls.length, 0);
});

test('伪造 Content-Type：HTML 冒充 image/png 被拒绝', async () => {
  const fetchImpl = routedFetch({
    [IMAGE_URL]: response({
      body: streamBody(HTML_BYTES),
      headers: { 'content-type': 'image/png' },
    }),
  });
  const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.NOT_IMAGE);
  assert.match(result.reason, /魔数不匹配/);
  // 必须点出服务器声明的类型不可信，否则排查时会被误导
  assert.match(result.reason, /image\/png，不可信/);
});

test('拒绝 SVG（可执行脚本载体）', async () => {
  for (const buffer of [SVG_BYTES, SVG_NO_DECL]) {
    const fetchImpl = routedFetch({
      [IMAGE_URL]: response({ body: streamBody(buffer), headers: { 'content-type': 'image/svg+xml' } }),
    });
    const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
    assert.equal(result.ok, false);
    assert.equal(result.code, DOWNLOAD_CODE.SVG_REJECTED);
    assert.match(result.reason, /SVG/);
  }
  assert.equal(looksLikeSvg(SVG_BYTES), true);
  assert.equal(looksLikeSvg(SVG_NO_DECL), true);
  assert.equal(looksLikeSvg(PNG_1x1), false);
});

test('GIF 能识别但不在可保存格式内，给出准确的格式原因', async () => {
  const fetchImpl = routedFetch({ [IMAGE_URL]: response({ body: streamBody(GIF_BYTES) }) });
  const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.UNSUPPORTED_FORMAT);
  assert.match(result.reason, /image\/gif/);
});

test('超过字节上限立即中止，不返回半截 buffer', async () => {
  // 12 KiB 的合法 PNG 头 + 大量填充，上限设 1 KiB
  const oversized = Buffer.concat([PNG_1x1, Buffer.alloc(12 * 1024, 0x00)]);
  const fetchImpl = routedFetch({ [IMAGE_URL]: response({ body: streamBody(oversized, { chunkSize: 128 }) }) });
  const result = await makeDownloader({ fetchImpl, limits: { maxBytes: 1024 } }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.TOO_LARGE);
  // 关键断言：失败结果里绝不能带 buffer，否则调用方可能把它当成可用图片
  assert.equal(result.buffer, undefined);
  assert.match(result.reason, /超过上限/);
});

test('声明的 Content-Length 超限时提前拒绝，不读响应体', async () => {
  let bodyRead = false;
  const fetchImpl = routedFetch({
    [IMAGE_URL]: () => response({
      body: {
        async *[Symbol.asyncIterator]() {
          bodyRead = true;
          yield PNG_1x1;
        },
      },
      headers: { 'content-length': String(50 * 1024 * 1024) },
    }),
  });
  const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.TOO_LARGE);
  assert.equal(bodyRead, false, '声明超限就该直接拒绝，不必先读完');
});

test('读流中途断开时返回失败，绝不返回半截数据', async () => {
  const fetchImpl = routedFetch({
    [IMAGE_URL]: () => response({
      body: {
        async *[Symbol.asyncIterator]() {
          yield PNG_1x1.subarray(0, 20);
          throw Object.assign(new Error('premature close'), { code: 'ECONNRESET' });
        },
      },
    }),
  });
  const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.NETWORK);
  assert.equal(result.buffer, undefined);
  assert.match(result.reason, /下载中断/);
});

test('重定向到内网被拦，且拦下之后不再发请求', async () => {
  const start = 'https://cdn.example.com/redirect.png';
  const fetchImpl = routedFetch({
    [start]: response({ status: 302, headers: { location: 'https://127.0.0.1/secret.png' } }),
  });
  const result = await makeDownloader({ fetchImpl }).download({ url: start });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.BLOCKED_HOST);
  assert.match(result.reason, /重定向第 1 跳/);
  assert.equal(fetchImpl.calls.length, 1, '内网目标一次请求都不该发出');
});

test('重定向到私有 IP 的字面量变体同样被拦', async () => {
  const start = 'https://cdn.example.com/r.png';
  const fetchImpl = routedFetch({
    [start]: response({ status: 301, headers: { location: 'https://2130706433/x.png' } }),
  });
  const result = await makeDownloader({ fetchImpl }).download({ url: start });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.BLOCKED_HOST);
});

/* ------------------------------------------------------------------ */
/* DNS 解析型 SSRF（2026-12-08 由独立盲评发现并修复）                   */
/* ------------------------------------------------------------------ */

test('字面正常但解析到环回的域名必须被拦（盲评实测的绕过）', async () => {
  // 这些域名在字符串上完全看不出内网：127.0.0.1.nip.io 只是"把 IP 写进域名"的公共服务。
  // 修复前 isBlockedHost 只看字面，全部放行，请求真的会发出去。
  const cases = [
    ['https://127.0.0.1.nip.io/a.png', '127.0.0.1'],
    ['https://localtest.me/a.png', '127.0.0.1'],
    ['https://169.254.169.254.nip.io/latest/meta-data/', '169.254.169.254'],
    ['https://internal.nip.io/a.png', '10.0.0.7'],
  ];
  for (const [url, resolved] of cases) {
    const fetchImpl = routedFetch({});
    const dnsLookup = async () => [{ address: resolved, family: 4 }];
    const result = await createImageDownloader({ fetchImpl, dnsLookup }).download({ url });
    assert.equal(result.ok, false, `${url} 应被拦`);
    assert.equal(result.code, DOWNLOAD_CODE.BLOCKED_HOST);
    assert.match(result.reason, /解析到/, '原因要指出解析结果，便于诊断');
    assert.equal(fetchImpl.calls.length, 0, `${url} 一次请求都不该发出`);
  }
});

test('云元数据地址（169.254.169.254）是首要防护目标', async () => {
  const fetchImpl = routedFetch({});
  const result = await createImageDownloader({
    fetchImpl,
    dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
  }).download({ url: 'https://metadata.example.com/latest/' });
  assert.equal(result.code, DOWNLOAD_CODE.BLOCKED_HOST);
  assert.equal(fetchImpl.calls.length, 0);
});

test('NAT64 的 RFC 8215 前缀变体不能绕过', async () => {
  // 64:ff9b:1::/48 末 32 位也嵌 IPv4；只判 /96 会漏掉它。
  const m = require('../adapters/image-download');
  for (const host of ['[64:ff9b:1::7f00:1]', '64:ff9b:1::7f00:1', '64:ff9b::7f00:1', '::ffff:127.0.0.1']) {
    assert.equal(m.isBlockedHost(host), true, `${host} 必须被拦`);
  }
});

test('其余内嵌 IPv4 的过渡前缀同样不能绕过（第二轮盲评）', async () => {
  // 这些曾同时穿过字面层与解析层。多数组在多数系统上不可路由，
  // 但只要有一个栈接受就等于把内网暴露出去。
  const m = require('../adapters/image-download');
  const mustBlock = [
    '::ffff:0:7f00:1',   // IPv4-translated（index 4 = 0xffff）
    '2001::7f00:1',      // Teredo
    '5f00::7f00:1',      // SRv6
    '::7f00:1',          // IPv4-compatible
    '::ffff:0:a00:1',    // 10.0.0.1 的 translated 形态
  ];
  for (const host of mustBlock) {
    assert.equal(m.isBlockedHost(host), true, `${host} 必须被拦`);
  }
});

test('公网 IPv6 地址不得被误杀', async () => {
  const m = require('../adapters/image-download');
  for (const host of ['2001:4860:4860::8888', '2606:4700::1111', '2a00:1450:4001:80f::200e']) {
    assert.equal(m.isBlockedHost(host), false, `${host} 是公网地址，不该被拦`);
  }
});

test('重定向到解析为内网的域名也要拦（每一跳都过 DNS 检查）', async () => {
  const start = 'https://cdn.example.com/r.png';
  const fetchImpl = routedFetch({
    [start]: response({ status: 302, headers: { location: 'https://evil.nip.io/x.png' } }),
  });
  const dnsLookup = async (host) => (host === 'evil.nip.io'
    ? [{ address: '10.1.2.3', family: 4 }]
    : [{ address: '93.184.216.34', family: 4 }]);
  const result = await createImageDownloader({ fetchImpl, dnsLookup }).download({ url: start });
  assert.equal(result.ok, false);
  assert.match(result.reason, /重定向第 1 跳/);
  assert.equal(fetchImpl.calls.length, 1, '内网跳一旦判出就不再请求');
});

test('没有 DNS 能力时拒绝非 IP 主机名，而不是放行', async () => {
  // 放行等于把"能不能访问内网"交给一个看不见的解析器。
  const fetchImpl = routedFetch({ [IMAGE_URL]: response({ body: streamBody(PNG_1x1) }) });
  const result = await createImageDownloader({ fetchImpl, dnsLookup: null }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.BLOCKED_HOST);
  assert.match(result.reason, /无法解析主机名/);
  assert.equal(fetchImpl.calls.length, 0);
});

test('主机名解析失败时如实报网络错误，不猜成内网', async () => {
  const fetchImpl = routedFetch({});
  const result = await createImageDownloader({
    fetchImpl,
    dnsLookup: async () => { throw new Error('ENOTFOUND'); },
  }).download({ url: 'https://no-such-host.example/a.png' });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.NETWORK);
  assert.match(result.reason, /无法解析/);
});

test('解析到公网的多地址中只要有一个是内网就拒绝', async () => {
  const fetchImpl = routedFetch({ [IMAGE_URL]: response({ body: streamBody(PNG_1x1) }) });
  const result = await createImageDownloader({
    fetchImpl,
    dnsLookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
  }).download({ url: IMAGE_URL });
  assert.equal(result.code, DOWNLOAD_CODE.BLOCKED_HOST, '混合解析结果必须按最坏情况处理');
  assert.equal(fetchImpl.calls.length, 0);
});

test('合法重定向链正常跟随，并记录每一跳', async () => {
  const a = 'https://a.example.com/1.png';
  const b = 'https://b.example.com/2.png';
  const c = 'https://c.example.com/3.png';
  const fetchImpl = routedFetch({
    [a]: response({ status: 302, headers: { location: b } }),
    [b]: response({ status: 307, headers: { location: c } }),
    [c]: response({ body: streamBody(PNG_1x1) }),
  });
  const result = await makeDownloader({ fetchImpl }).download({ url: a });
  assert.equal(result.ok, true);
  assert.equal(result.finalUrl, c);
  assert.deepEqual(result.redirects, [b, c]);
});

test('相对重定向地址按当前地址解析', async () => {
  const a = 'https://cdn.example.com/dir/1.png';
  const b = 'https://cdn.example.com/dir/2.png';
  const fetchImpl = routedFetch({
    [a]: response({ status: 302, headers: { location: '2.png' } }),
    [b]: response({ body: streamBody(PNG_1x1) }),
  });
  const result = await makeDownloader({ fetchImpl }).download({ url: a });
  assert.equal(result.ok, true);
  assert.equal(result.finalUrl, b);
});

test('重定向次数超过上限即中止', async () => {
  const urls = Array.from({ length: 8 }, (_, i) => `https://cdn.example.com/r${i}.png`);
  const routes = {};
  for (let i = 0; i < urls.length - 1; i += 1) {
    routes[urls[i]] = response({ status: 302, headers: { location: urls[i + 1] } });
  }
  routes[urls[urls.length - 1]] = response({ body: streamBody(PNG_1x1) });
  const fetchImpl = routedFetch(routes);
  const result = await makeDownloader({ fetchImpl, limits: { maxRedirects: 3 } }).download({ url: urls[0] });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.TOO_MANY_REDIRECTS);
  // 首跳 + 3 次跟随 = 最多 4 次请求，不能无限跟
  assert.ok(fetchImpl.calls.length <= 4, `实际发出 ${fetchImpl.calls.length} 次请求`);
});

test('重定向缺少 location 时给出明确原因', async () => {
  const fetchImpl = routedFetch({ [IMAGE_URL]: response({ status: 302 }) });
  const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.BAD_REDIRECT);
  assert.match(result.reason, /location/);
});

test('重定向成 http 明文同样被拒', async () => {
  const fetchImpl = routedFetch({
    [IMAGE_URL]: response({ status: 302, headers: { location: 'http://cdn.example.com/b.png' } }),
  });
  const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.NOT_HTTPS);
});

test('非 2xx（403/404/500）返回 HTTP 并给出可操作提示', async () => {
  const cases = [[403, /防盗链/], [404, /已被删除/], [500, /HTTP 500/]];
  for (const [status, pattern] of cases) {
    const fetchImpl = routedFetch({ [IMAGE_URL]: response({ status }) });
    const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
    assert.equal(result.ok, false);
    assert.equal(result.code, DOWNLOAD_CODE.HTTP);
    assert.match(result.reason, pattern);
  }
});

test('空响应体被拒绝', async () => {
  const fetchImpl = routedFetch({ [IMAGE_URL]: response({ body: streamBody(Buffer.alloc(0)) }) });
  const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.EMPTY_BODY);
});

test('超时返回 TIMEOUT，不挂起也不抛错', async () => {
  const fetchImpl = async (url, options) => new Promise((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    return undefined;
  });
  const result = await makeDownloader({ fetchImpl, limits: { timeoutMs: 30 } }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.TIMEOUT);
  assert.match(result.reason, /超时/);
});

test('用户取消返回 CANCELLED，与超时区分开', async () => {
  const fetchImpl = async (url, options) => new Promise((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    return undefined;
  });
  const controller = new AbortController();
  const promise = makeDownloader({ fetchImpl, limits: { timeoutMs: 5000 } }).download({
    url: IMAGE_URL,
    signal: controller.signal,
  });
  controller.abort();
  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.CANCELLED);
});

test('调用前已取消的 signal 不发请求', async () => {
  const fetchImpl = routedFetch({});
  const controller = new AbortController();
  controller.abort();
  const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL, signal: controller.signal });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.CANCELLED);
  assert.equal(fetchImpl.calls.length, 0);
});

test('网络异常转成 NETWORK，不抛到调用方', async () => {
  const fetchImpl = async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };
  const result = await makeDownloader({ fetchImpl }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.NETWORK);
  assert.match(result.reason, /socket hang up/);
});

test('validateUrl 直接给出协议与主机两级原因', () => {
  assert.equal(validateUrl('http://a.test/x.png').code, DOWNLOAD_CODE.NOT_HTTPS);
  assert.equal(validateUrl('https://127.0.0.1/x.png').code, DOWNLOAD_CODE.BLOCKED_HOST);
  assert.equal(validateUrl('https://user:pass@a.test/x.png').code, DOWNLOAD_CODE.INVALID_URL);
  const ok = validateUrl('https://a.test/x.png');
  assert.equal(ok.ok, true);
});

test('默认上限：8 MiB / 3 跳 / 15s，且允许格式与 asset-store 一致', () => {
  assert.equal(DEFAULT_LIMITS.maxBytes, 8 * 1024 * 1024);
  assert.equal(DEFAULT_LIMITS.maxRedirects, 3);
  assert.equal(DEFAULT_LIMITS.timeoutMs, 15_000);
  // 这三个是 asset-store 的 EXT_BY_MIME 里存在的位图格式；
  // 若这里多出 gif，下载能通过但落盘会失败，等于给用户一个假成功
  assert.deepEqual(DEFAULT_LIMITS.allowedMime.slice(), ['image/png', 'image/jpeg', 'image/webp']);
});

/* ---------------- DNS Rebinding：连接必须使用已校验的 IP ---------------- */

test('每一跳都把已校验的地址交给传输层（校验与连接用同一份 DNS 结果）', async () => {
  // 这是本轮修复的核心断言。上一版只校验主机名，fetch() 会自己再解析一次，
  // 攻击者靠"第一次公网、第二次内网"即可穿过全部主机检查。
  const a = 'https://a.example.com/1.png';
  const b = 'https://b.example.com/2.png';
  const fetchImpl = routedFetch({
    [a]: response({ status: 302, headers: { location: b } }),
    [b]: response({ body: streamBody(PNG_1x1) }),
  });
  const lookup = async (host) => (host === 'a.example.com'
    ? [{ address: '93.184.216.34', family: 4 }]
    : [{ address: '151.101.1.69', family: 4 }]);

  const result = await createImageDownloader({ fetchImpl, dnsLookup: lookup }).download({ url: a });
  assert.equal(result.ok, true);

  const pinned = fetchImpl.calls.map((call) => call.options.pinned);
  assert.deepEqual(pinned, [['93.184.216.34'], ['151.101.1.69']],
    '首跳与重定向跳都必须带上各自校验过的地址');
  // 主机名不能被换成 IP：Host / SNI / 证书校验都依赖它
  assert.equal(fetchImpl.calls[0].url, a);
  assert.equal(fetchImpl.calls[1].url, b);
});

test('解析出多个公网地址时全部钉死，按顺序交给传输层', async () => {
  const fetchImpl = routedFetch({ [IMAGE_URL]: response({ body: streamBody(PNG_1x1) }) });
  const result = await createImageDownloader({
    fetchImpl,
    dnsLookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '151.101.1.69', family: 4 },
    ],
  }).download({ url: IMAGE_URL });

  assert.equal(result.ok, true);
  assert.deepEqual(fetchImpl.calls[0].options.pinned, ['93.184.216.34', '151.101.1.69']);
});

test('本身就是 IP 的地址同样被钉死（不给二次解析留机会）', async () => {
  const fetchImpl = routedFetch({ 'https://93.184.216.34/x.png': response({ body: streamBody(PNG_1x1) }) });
  const result = await createImageDownloader({ fetchImpl, dnsLookup: null })
    .download({ url: 'https://93.184.216.34/x.png' });
  assert.equal(result.ok, true);
  assert.deepEqual(fetchImpl.calls[0].options.pinned, ['93.184.216.34']);
});

test('pinnedLookup 只回已给地址，不回退到真实 DNS（重绑定窗口必须为零）', async () => {
  const { pinnedLookup } = require('../adapters/image-download');
  const lookup = pinnedLookup([{ address: '93.184.216.34', family: 4 }]);

  const one = await new Promise((resolve, reject) => {
    lookup('evil.example.com', { family: 4 }, (err, address, family) => (err ? reject(err) : resolve({ address, family })));
  });
  assert.deepEqual(one, { address: '93.184.216.34', family: 4 }, '主机名不再参与解析');

  const all = await new Promise((resolve, reject) => {
    lookup('evil.example.com', { all: true }, (err, list) => (err ? reject(err) : resolve(list)));
  });
  assert.deepEqual(all, [{ address: '93.184.216.34', family: 4 }]);
});

test('没有可钉地址时 pinnedLookup 明确报错，不静默放行', async () => {
  const { pinnedLookup } = require('../adapters/image-download');
  const lookup = pinnedLookup([]);
  const error = await new Promise((resolve) => {
    lookup('evil.example.com', {}, (err) => resolve(err));
  });
  assert.ok(error instanceof Error, '必须回错误而不是回 undefined 地址');
  assert.equal(error.code, 'EPINNEDLOOKUP_EMPTY');
});

test('未注入 fetchImpl 时默认走可钉地址的 https 传输层，而不是 globalThis.fetch', async () => {
  // 用 fetch 作为默认实现等于放弃钉死地址：它不允许接管 DNS 解析。
  // 这里验证默认传输层真的把 lookup 挂钩设成 pinnedLookup，而不是让运行时自己解析。
  const { createPinnedHttpsTransport } = require('../adapters/image-download');
  const seen = [];
  const fakeHttps = {
    request(options, onResponse) {
      seen.push(options);
      const handlers = {};
      const request = {
        on(event, handler) { handlers[event] = handler; return request; },
        end() {
          // 立刻回一个 200，验证响应也被正确包成 fetch 形状
          const res = {
            statusCode: 200,
            headers: { 'content-type': 'image/png' },
            on(event, handler) { handlers[`res:${event}`] = handler; return res; },
            destroy() {},
            emitData() { handlers['res:data']?.(PNG_1x1); handlers['res:end']?.(); },
          };
          (onResponse || handlers.response)(res);
          res.emitData();
        },
        destroy() {},
      };
      return request;
    },
  };
  const transport = createPinnedHttpsTransport({ httpsImpl: fakeHttps });
  const response = await transport(IMAGE_URL, { pinned: ['93.184.216.34'], headers: { accept: 'image/*' } });

  assert.equal(seen.length, 1);
  const options = seen[0];
  assert.equal(typeof options.lookup, 'function', '必须装上自己的 lookup 才能钉死地址');
  assert.equal(options.hostname, 'cdn.example.com', '主机名要保留，供 Host / SNI / 证书校验');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');

  // 挂钩返回的必须是传入的那个已校验地址
  const resolved = await new Promise((resolve, reject) => {
    options.lookup('cdn.example.com', {}, (err, address, family) => (err ? reject(err) : resolve({ address, family })));
  });
  assert.deepEqual(resolved, { address: '93.184.216.34', family: 4 });
});

test('默认传输层不再回退到 globalThis.fetch（调用它就无法钉死地址）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'image-download.js'), 'utf8');
  // 只看代码行，不看注释：注释里提到 fetch 是在解释为什么不用它。
  const codeLines = source.split('\n').filter((line) => {
    const t = line.trim();
    return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
  });
  const code = codeLines.join('\n');
  assert.equal(/globalThis\.fetch/.test(code), false,
    'fetch 不允许接管 DNS 解析，作为默认实现等于留着 DNS Rebinding');
  assert.ok(/createPinnedHttpsTransport/.test(code), '默认传输层必须是能钉死地址的实现');
});

/**
 * 真实 socket 级证明：连接确实走的是"钉死的那个地址"，而不是主机名解析结果。
 *
 * 用 `.invalid`（RFC 6761 保证永不解析）当主机名：
 *   - 带 pinned 时连接成功 → 说明地址来自 pin，主机名没有参与解析；
 *   - 不带 pinned 时 ENOTFOUND → 说明这个主机名本身根本连不上。
 * 两条一起才排除"碰巧能连"的解释。
 */
test('钉死地址时主机名完全不参与解析（真实 socket）', async () => {
  const http = require('node:http');
  const { createPinnedHttpsTransport } = require('../adapters/image-download');

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png', connection: 'close' });
    res.end(PNG_1x1);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const transport = createPinnedHttpsTransport({ timeoutMs: 3000 });
    // 主机名不可解析（RFC 6761 保证 .invalid 永不解析），端口指向本机监听端口
    const url = `http://rebind-host.invalid:${port}/a.png`;

    const response = await transport(url, { pinned: ['127.0.0.1'], headers: { accept: 'image/*', connection: 'close' } });
    assert.equal(response.status, 200, '连接必须成功：地址来自 pin，不是主机名');
    const chunks = [];
    for await (const chunk of response.body) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).length, PNG_1x1.length);

    // 反证：同一个主机名不钉地址时必须失败，否则上一条证明不成立
    const error = await transport(url, { headers: { connection: 'close' } })
      .then(() => null)
      .catch((err) => err);
    assert.ok(error instanceof Error, '不钉地址时必须失败');
    assert.match(String(error.code || error.message), /ENOTFOUND|EAI_AGAIN|getaddrinfo|EPINNEDLOOKUP_EMPTY/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('HTTPS 端口与请求路径按 URL 决定，不因钉死地址而改写', async () => {
  const { createPinnedHttpsTransport } = require('../adapters/image-download');
  const seen = [];
  const transport = createPinnedHttpsTransport({
    httpsImpl: {
      request(options) {
        seen.push(options);
        let onResponse = null;
        const request = {
          on(event, handler) {
            if (event === 'response') onResponse = handler;
            if (event === 'error') request.__onError = handler;
            return request;
          },
          end() {
            // 完整回一个空 200，让 promise 正常 settle
            const res = {
              statusCode: 200,
              headers: {},
              on(event, handler) { res.__h = res.__h || {}; res.__h[event] = handler; return res; },
              destroy() {},
            };
            onResponse(res);
            res.__h?.end?.();
          },
          destroy() {},
        };
        return request;
      },
    },
  });
  await transport('https://cdn.example.com:8443/x.png', { pinned: ['93.184.216.34'] });
  assert.equal(seen[0].protocol, 'https:');
  assert.equal(seen[0].hostname, 'cdn.example.com');
  assert.equal(seen[0].port, '8443', '端口必须来自 URL，不能被钉死地址改写');
  assert.equal(seen[0].path, '/x.png');
});

/* ------------------------------------------------------------------ */
/* S6-B：默认传输层必须真流式，超限立即掐断，而不是先收完再说          */
/* ------------------------------------------------------------------ */

/**
 * 这一组的对象是**默认生产路径**（`createPinnedHttpsTransport`），
 * 不是注入的假 fetch。
 *
 * 上一版的缺陷：默认传输层把 `res.on('data')` 的块全推进数组、
 * `end` 时 `Buffer.concat`，再包成只 yield 一次的生成器交给上层。
 * 于是 `readBodyLimited` 的流式累计在默认路径上从未生效——
 * 字节限制只挡住"落盘"，没挡住"整包进内存"。
 *
 * 用本地真实 HTTP 服务反而比 HTTPS 更适合这条测试：
 * 我们验证的是"读流的方式"，不是 TLS。TLS 只改变字节怎么到 `res`，
 * 不改变 `res` 是不是可读流。所以走 `httpImpl` 这条自测口，
 * 断言仍然落在真实 socket 与真实 `IncomingMessage` 上。
 */

/** 起一个只发头、不发 Content-Length、持续发块的本地服务。 */
async function startChunkedServer({ chunk, intervalMs = 5, chunks = 1000, tls = false }) {
  const http = require('node:http');
  const state = { sent: 0, closed: false, aborted: false, headersSentAt: 0 };
  const onRequest = (req, res) => {
    // 不设 content-length → Node 用 chunked 编码，长度在头部未知
    res.writeHead(200, { 'content-type': 'image/png' });
    state.headersSentAt = Date.now();
    let timer = null;
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    const tick = () => {
      if (stopped || res.writableEnded) return;
      try {
        res.write(chunk);
      } catch {
        stop();
        return;
      }
      state.sent += chunk.length;
      if (state.sent >= chunk.length * chunks) {
        res.end();
        return;
      }
      timer = setTimeout(tick, intervalMs);
    };
    res.on('close', () => {
      state.closed = true;
      stop();
      // close 早于 end 说明对端主动断了
      if (!res.writableEnded) state.aborted = true;
    });
    tick();
  };

  let server;
  if (tls) {
    const https = require('node:https');
    const fs = require('node:fs');
    const path = require('node:path');
    server = https.createServer({
      cert: fs.readFileSync(path.join(__dirname, 'fixtures', 'tls-cert.pem')),
      key: fs.readFileSync(path.join(__dirname, 'fixtures', 'tls-key.pem')),
    }, onRequest);
  } else {
    server = http.createServer(onRequest);
  }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    state,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('默认传输层是流式：首块到达即可消费，不等响应结束（真实 socket）', async () => {
  // 反证法的另一面：如果传输层仍然先收完整包，这个 await 会一直卡到
  // 服务端把 1000 块全部发完（≈5s）。流式下它应当几乎立刻返回。
  const { createPinnedHttpsTransport } = require('../adapters/image-download');
  const chunk = Buffer.alloc(64, 0x41);
  const server = await startChunkedServer({ chunk, intervalMs: 2, chunks: 20000 });

  try {
    const transport = createPinnedHttpsTransport({ timeoutMs: 5000 });
    const started = Date.now();
    const response = await transport(`http://chunked.invalid:${server.port}/x.png`, {
      pinned: ['127.0.0.1'],
      headers: { accept: 'image/*' },
    });
    const headersMs = Date.now() - started;
    assert.equal(response.status, 200);
    assert.ok(headersMs < 400, `收到响应头就该返回，实际 ${headersMs}ms（整包缓冲会等到发完）`);

    // 只读第一块就退出：这是"可消费的流"，不是"已经收好的 Buffer"
    const iterator = response.body[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(Buffer.isBuffer(first.value), true);
    assert.equal(first.value.length, chunk.length, '首块应当就是服务端发的那一块');
    // 此刻服务端远没发完，证明数据是边到边给的
    assert.ok(server.state.sent < chunk.length * 20000, '此时响应体远未发完');
    // 主动放弃剩余部分，连接必须被掐断
    await response.cancel();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(server.state.aborted, true, '取消后服务端连接必须被断开，不能继续发');
  } finally {
    await server.close();
  }
});


/**
 * S6-B 的核心证明：**默认传输层**（`createPinnedHttpsTransport`，不注入任何假 fetch）
 * 把响应体当流交出，`readBodyLimited` 在超限那一刻中止并掐断连接。
 *
 * 为什么这一层而不是 downloader.download()：
 *   下载器的 SSRF 防护**按设计**拒绝 localhost / 127.0.0.1 / 解析到内网的域名，
 *   所以它永远连不到一台本机测试服务。要测"读流方式"就必须落在
 *   传输层 + 读取层这一段，那里正是 S6-B 修掉的地方
 *   （上一版在这里把 res 的 data 全收进数组，end 时才 Buffer.concat）。
 *   为了跑通测试而放宽 SSRF 白名单，等于拿安全边界换覆盖率。
 *   另有一条用例钉住"本地地址确实被拒"，两条合起来才完整。
 */
test('无 Content-Length 的 chunked 响应超限时立即中止（默认传输层，真实 TLS socket）', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { createPinnedHttpsTransport, readBodyLimited } = require('../adapters/image-download');

  const chunk = Buffer.alloc(16 * 1024, 0x41);
  // 服务端准备 4 MiB（256 × 16 KiB），上限设 64 KiB
  const server = await startChunkedServer({ chunk, intervalMs: 1, chunks: 256, tls: true });
  try {
    const ca = fs.readFileSync(path.join(__dirname, 'fixtures', 'tls-cert.pem'));
    // 不注入 fetchImpl 的等价形态：直接调默认传输层工厂，参数与生产一致
    const transport = createPinnedHttpsTransport({ timeoutMs: 5000, tlsOptions: { ca } });
    const response = await transport(`https://rdr.invalid:${server.port}/big.png`, {
      pinned: ['127.0.0.1'],
      headers: { accept: 'image/*' },
    });
    // 服务端没给 content-length，所以"按头部提前拒绝"这条路在本例中不存在，
    // 只能靠实际读流累计——这正是要验证的路径。
    assert.equal(response.headers.get('content-length'), null,
      '服务端不得声明长度，否则测不到 chunked 路径');

    const started = Date.now();
    const body = await readBodyLimited(response, 64 * 1024, null);
    const elapsed = Date.now() - started;

    assert.equal(body.ok, false);
    assert.equal(body.code, DOWNLOAD_CODE.TOO_LARGE, `必须报超限，实际 ${body.code}`);
    // 关键断言：不能等 4 MiB 发完。整包缓冲至少要接受完 256 块
    assert.ok(elapsed < 2000, `超限必须在读满上限时立刻返回，实际 ${elapsed}ms`);
    const sentAtAbort = server.state.sent;
    assert.ok(sentAtAbort < chunk.length * 256,
      `服务端不该被允许发完 4 MiB（实际已发 ${sentAtAbort} 字节）`);
    // 超限后必须掐断连接，否则服务端会继续发、进程继续收，限制形同虚设
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(server.state.aborted, true, '超限后必须断开连接，不能继续接收');
  } finally {
    await server.close();
  }
});

test('传输层交出的 body 是可增量消费的流，不是已收好的 Buffer', async () => {
  // 上一版的形状是"end 事件后才 resolve，body 是一个只 yield 一次的生成器"。
  // 那种形状下：拿到 response 时数据已经全部在内存里，第一块与最后一块同时到达。
  // 这里用"首块到手时服务端远未发完"来区分两种形状。
  const fs = require('node:fs');
  const path = require('node:path');
  const { createPinnedHttpsTransport } = require('../adapters/image-download');

  const chunk = Buffer.alloc(4 * 1024, 0x42);
  const server = await startChunkedServer({ chunk, intervalMs: 3, chunks: 2000, tls: true });
  try {
    const ca = fs.readFileSync(path.join(__dirname, 'fixtures', 'tls-cert.pem'));
    const transport = createPinnedHttpsTransport({ timeoutMs: 5000, tlsOptions: { ca } });
    const response = await transport(`https://rdr.invalid:${server.port}/stream.png`, {
      pinned: ['127.0.0.1'],
      headers: { accept: 'image/*' },
    });

    const iterator = response.body[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.equal(Buffer.isBuffer(first.value), true, '流里的块必须是 Buffer');
    const sentAtFirstChunk = server.state.sent;
    assert.ok(sentAtFirstChunk < chunk.length * 2000,
      `首块到手时服务端必须还在发（已发 ${sentAtFirstChunk} / ${chunk.length * 2000}）`);

    // 再读一块：确认它连续产出，而不是"一次性 yield 完就结束"
    const second = await iterator.next();
    assert.equal(second.done, false, '必须还有后续块，证明是连续流');

    await response.cancel();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(server.state.aborted, true, '主动取消后连接必须断开');
  } finally {
    await server.close();
  }
});

test('下载器按设计拒绝本机地址（不能为了测试放宽 SSRF 边界）', async () => {
  // 上面两条之所以落在传输层，是因为这一条：下载器根本不允许连本机。
  // 这条用例同时钉住"这个边界没有被测试需求侵蚀"。
  const { createImageDownloader } = require('../adapters/image-download');
  const downloader = createImageDownloader({ limits: { maxBytes: 64 * 1024, timeoutMs: 1000 } });
  for (const url of [
    'https://127.0.0.1/x.png',
    'https://localhost/x.png',
    'https://[::1]/x.png',
  ]) {
    const result = await downloader.download({ url });
    assert.equal(result.ok, false, `${url} 必须被拒`);
    assert.equal(result.code, DOWNLOAD_CODE.BLOCKED_HOST, `${url} 应报 BLOCKED_HOST，实际 ${result.code}`);
  }
});