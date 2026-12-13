'use strict';

/**
 * Security tests for image downloads.
 *
 * These tests protect bypass paths, not just feature behavior. Every missing case would leave a distinct attack
 * surface available:
 * - Validating only the first URL allows redirects to internal networks.
 * - Matching only the literal 127.0.0.1 misses decimal, hexadecimal, and octal address forms.
 * - Trusting Content-Type lets HTML impersonate a PNG.
 * - Reading the entire body with arrayBuffer() can exhaust memory on oversized responses.
 * - Returning partially read chunks after an exception can persist a truncated image as evidence.
 * A truncated image is worse than no image because the user may believe the evidence is complete.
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
/* Real bitmap bytes. The file signature must be valid for the tests to be meaningful. */
/* ------------------------------------------------------------------ */

const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/** Build a minimal JPEG header with bounded padding; enough to pass sniffing without allocating a large fixture. */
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

/** Wrap bytes in a stream-like response body to simulate a real fetch response. */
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

/** Construct a response object with only the headers.get() method used by the downloader. */
function response({ status = 200, body = null, headers = {} } = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => map.get(String(name).toLowerCase()) ?? null },
    body,
  };
}

/** Fake fetch implementation that selects a response by URL and records each redirect hop. */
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
 * Test DNS resolver: unless a hostname is explicitly registered as internal, resolve it to a public address.
 *
 * This resolver must be injected because the downloader now checks the resolved IP after DNS lookup to block
 * hostnames that look public but resolve into private networks (for example, `127.0.0.1.nip.io`).
 * The fixture host `cdn.example.com` is intentionally unresolvable, so using real DNS would make every request
 * fail before the test reaches the behavior under test.
 *
 * This does not weaken the security policy. Dedicated cases still verify private-address resolution; the injected
 * resolver makes the hostname-to-address mapping explicit and independent of the test machine's network.
 */
function fakeDns(map = {}) {
  const calls = [];
  const lookup = async (host) => {
    calls.push(host);
    const fixed = map[host];
    if (fixed) return fixed.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    // Unregistered test hostnames resolve to a public address. Do not use the 203.0.113.0/24 TEST-NET-3 range:
    // that reserved block is denied by the address filter and would make every fixture fail as BLOCKED_HOST.
    return [{ address: '93.184.216.34', family: 4 }];
  };
  lookup.calls = calls;
  return lookup;
}

/** Create downloaders with fakeDns by default so the existing test cases keep deterministic semantics. */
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
  // Matching only the literal 127.0.0.1 would allow all three alternate representations; this is a common SSRF bypass.
  const variants = [
    '2130706433',        // decimal form of 127.0.0.1
    '0x7f000001',        // hexadecimal
    '0177.0.0.1',        // octal first octet
    '0x7f.0.0.1',        // mixed notation
    '127.0.1',           // three-part form (last part absorbs the remaining bytes)
    '3232235777',        // decimal form of 192.168.1.1
    '0xa9fea9fe',        // hexadecimal form of 169.254.169.254
  ];
  for (const host of variants) {
    assert.equal(isBlockedHost(host), true, `${host} 必须被拦`);
  }
  // Confirm that the resolved address itself is private, rather than relying on a broader rule that happens to reject the request.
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
  // Node's URL parser normalizes 2130706433 to 127.0.0.1; both input forms must be blocked.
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
  // Assert that the server-declared type is treated as untrusted so failures remain diagnosable.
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
  // Use a valid 12 KiB PNG header with padding and a 1 KiB response limit.
  const oversized = Buffer.concat([PNG_1x1, Buffer.alloc(12 * 1024, 0x00)]);
  const fetchImpl = routedFetch({ [IMAGE_URL]: response({ body: streamBody(oversized, { chunkSize: 128 }) }) });
  const result = await makeDownloader({ fetchImpl, limits: { maxBytes: 1024 } }).download({ url: IMAGE_URL });
  assert.equal(result.ok, false);
  assert.equal(result.code, DOWNLOAD_CODE.TOO_LARGE);
  // Critical invariant: a failed result must not expose a buffer that callers could mistake for a usable image.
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
/* DNS-resolution SSRF: discovered and fixed by independent review on 2026-12-08. */
/* ------------------------------------------------------------------ */

test('字面正常但解析到环回的域名必须被拦（盲评实测的绕过）', async () => {
  // These hostnames do not reveal their internal destination from the string alone; 127.0.0.1.nip.io is a public
  // service that resolves a hostname containing an IP address.
  // Before the fix, isBlockedHost checked only the hostname text and allowed every case through to the request.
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
  // The final 32 bits of 64:ff9b:1::/48 also embed an IPv4 address; checking only /96 would miss this range.
  const m = require('../adapters/image-download');
  for (const host of ['[64:ff9b:1::7f00:1]', '64:ff9b:1::7f00:1', '64:ff9b::7f00:1', '::ffff:127.0.0.1']) {
    assert.equal(m.isBlockedHost(host), true, `${host} 必须被拦`);
  }
});

test('其余内嵌 IPv4 的过渡前缀同样不能绕过（第二轮盲评）', async () => {
  // These forms previously bypassed both the literal-host and resolved-address checks. Most systems do not
  // route them, but one stack accepting them would expose an internal service.
  const m = require('../adapters/image-download');
  const mustBlock = [
    '::ffff:0:7f00:1',   // IPv4-translated（index 4 = 0xffff）
    '2001::7f00:1',      // Teredo
    '5f00::7f00:1',      // SRv6
    '::7f00:1',          // IPv4-compatible
    '::ffff:0:a00:1',    // translated form of 10.0.0.1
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
  // Allowing this would delegate internal-network access to an opaque resolver.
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
  // Initial request plus three redirects allows at most four requests; redirects must remain bounded.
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
  // These are the bitmap formats supported by asset-store's EXT_BY_MIME mapping.
  // Adding GIF here would let the download succeed but persistence fail, creating a false success for the user.
  assert.deepEqual(DEFAULT_LIMITS.allowedMime.slice(), ['image/png', 'image/jpeg', 'image/webp']);
});

/* DNS rebinding: the connection must use the IP address that was already validated. */

test('每一跳都把已校验的地址交给传输层（校验与连接用同一份 DNS 结果）', async () => {
  // This is the core regression assertion. The previous version validated only the hostname, after which fetch()
  // performed another DNS lookup. An attacker could return a public address first and a private address second.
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
  // Preserve the hostname: Host, SNI, and certificate validation all depend on it.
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
  // Using fetch as the default transport would give up address pinning because it cannot accept the resolved lookup.
  // Verify that the default transport actually installs pinnedLookup instead of delegating DNS to the runtime.
  const { createPinnedHttpsTransport } = require('../adapters/image-download');
  const seen = [];
  const fakeHttps = {
    request(options, onResponse) {
      seen.push(options);
      const handlers = {};
      const request = {
        on(event, handler) { handlers[event] = handler; return request; },
        end() {
          // Return an immediate 200 response to verify it is wrapped in the expected fetch response shape.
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

  // The injected lookup must return the exact address that was validated.
  const resolved = await new Promise((resolve, reject) => {
    options.lookup('cdn.example.com', {}, (err, address, family) => (err ? reject(err) : resolve({ address, family })));
  });
  assert.deepEqual(resolved, { address: '93.184.216.34', family: 4 });
});

test('默认传输层不再回退到 globalThis.fetch（调用它就无法钉死地址）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'image-download.js'), 'utf8');
  // Inspect executable source rather than comments; this comment explains why the default fetch transport is not used.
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
 * Prove at the socket level that the connection uses the pinned address rather than resolving the hostname.
 *
 * Use a `.invalid` hostname, which RFC 6761 reserves as permanently unresolvable:
 * - The request succeeds with a pinned address, proving that the connection used the supplied address.
 * - The same hostname fails with ENOTFOUND when no address is pinned, proving that the hostname cannot resolve.
 * Both assertions are required to rule out an accidental successful DNS lookup.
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
    // The hostname is guaranteed to be unresolvable by RFC 6761; the port targets a local test listener.
    const url = `http://rebind-host.invalid:${port}/a.png`;

    const response = await transport(url, { pinned: ['127.0.0.1'], headers: { accept: 'image/*', connection: 'close' } });
    assert.equal(response.status, 200, '连接必须成功：地址来自 pin，不是主机名');
    const chunks = [];
    for await (const chunk of response.body) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).length, PNG_1x1.length);

    // Counter-check: the same hostname must fail without a pinned address, or the preceding proof is inconclusive.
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
            // Return an empty 200 response so the promise settles normally.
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
/* S6-B: the default transport must stream and abort immediately at the size limit. */
/* ------------------------------------------------------------------ */

/**
 * This group targets the default production transport (`createPinnedHttpsTransport`), not an injected fake fetch.
 *
 * The previous implementation accumulated every `res.on('data')` chunk in an array, called `Buffer.concat` on
 * `end`, and passed a generator that yielded only once to the upper layer. As a result, readBodyLimited's
 * streaming byte limit never applied to the default transport: the limit protected persistence but not memory use.
 *
 * A local HTTP server is more suitable than HTTPS for this test. The property under test is how the response body
 * is read, not TLS. TLS changes how bytes reach `res`, but not whether `res` is a readable stream. The test still
 * uses a real socket and Node's real IncomingMessage through the injected httpImpl test seam.
 */

/** Start a local server that sends headers without Content-Length and then continuously streams response chunks. */
async function startChunkedServer({ chunk, intervalMs = 5, chunks = 1000, tls = false }) {
  const http = require('node:http');
  const state = { sent: 0, closed: false, aborted: false, headersSentAt: 0 };
  const onRequest = (req, res) => {
    // Without Content-Length, Node uses chunked encoding and the body size is unknown from the headers.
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
      // A close event before end indicates that the peer terminated the connection.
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
  // The converse proof: if the transport still buffers the full response, this await cannot resolve until the
  // server sends all 1000 chunks (approximately five seconds). A streaming implementation returns almost immediately.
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

    // Consume only the first chunk to prove this is a readable stream, not a fully buffered response.
    const iterator = response.body[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(Buffer.isBuffer(first.value), true);
    assert.equal(first.value.length, chunk.length, '首块应当就是服务端发的那一块');
    // The server has not finished sending, proving that chunks are delivered incrementally.
    assert.ok(server.state.sent < chunk.length * 20000, '此时响应体远未发完');
    // Abandon the remaining body; the underlying connection must be aborted.
    await response.cancel();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(server.state.aborted, true, '取消后服务端连接必须被断开，不能继续发');
  } finally {
    await server.close();
  }
});


/**
 * Core S6-B proof: the default transport (`createPinnedHttpsTransport`, with no fake fetch injected) exposes
 * the response body as a stream. readBodyLimited aborts the request and closes the connection as soon as the
 * byte limit is exceeded.
 *
 * Test the transport and body-reader boundary rather than downloader.download(): downloader SSRF safeguards
 * intentionally reject localhost, 127.0.0.1, and hostnames resolving to private addresses, so it cannot call
 * a local test server. Relaxing that security policy to test streaming would trade a real boundary for coverage.
 * A separate case verifies that local addresses remain rejected; both tests are needed.
 */
test('无 Content-Length 的 chunked 响应超限时立即中止（默认传输层，真实 TLS socket）', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { createPinnedHttpsTransport, readBodyLimited } = require('../adapters/image-download');

  const chunk = Buffer.alloc(16 * 1024, 0x41);
  // The server prepares 4 MiB (256 x 16 KiB chunks); the client limit is 64 KiB.
  const server = await startChunkedServer({ chunk, intervalMs: 1, chunks: 256, tls: true });
  try {
    const ca = fs.readFileSync(path.join(__dirname, 'fixtures', 'tls-cert.pem'));
    // This is equivalent to the production configuration: call the default transport factory without injecting fetchImpl.
    const transport = createPinnedHttpsTransport({ timeoutMs: 5000, tlsOptions: { ca } });
    const response = await transport(`https://rdr.invalid:${server.port}/big.png`, {
      pinned: ['127.0.0.1'],
      headers: { accept: 'image/*' },
    });
    // The server omits Content-Length, so header-based early rejection is unavailable.
    // The limit must be enforced by counting bytes as the stream is consumed; that is the behavior under test.
    assert.equal(response.headers.get('content-length'), null,
      '服务端不得声明长度，否则测不到 chunked 路径');

    const started = Date.now();
    const body = await readBodyLimited(response, 64 * 1024, null);
    const elapsed = Date.now() - started;

    assert.equal(body.ok, false);
    assert.equal(body.code, DOWNLOAD_CODE.TOO_LARGE, `必须报超限，实际 ${body.code}`);
    // Critical assertion: do not wait for all 4 MiB; a fully buffered response would consume all 256 chunks.
    assert.ok(elapsed < 2000, `超限必须在读满上限时立刻返回，实际 ${elapsed}ms`);
    const sentAtAbort = server.state.sent;
    assert.ok(sentAtAbort < chunk.length * 256,
      `服务端不该被允许发完 4 MiB（实际已发 ${sentAtAbort} 字节）`);
    // Abort the connection immediately after the limit is exceeded; otherwise the server keeps sending and the process keeps receiving.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(server.state.aborted, true, '超限后必须断开连接，不能继续接收');
  } finally {
    await server.close();
  }
});

test('传输层交出的 body 是可增量消费的流，不是已收好的 Buffer', async () => {
  // The previous implementation resolved only after the response's end event and exposed a generator that yielded once.
  // By the time the caller received the response, the entire body was already in memory, so the first and last chunks
  // arrived together. Here, the first chunk must arrive while the server is still far from finished.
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

    // Read another chunk to prove the stream continues incrementally instead of yielding all data once.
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
  // These tests belong at the transport layer because downloader policy intentionally refuses local destinations.
  // This case also protects that security boundary from being weakened to accommodate a test.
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