'use strict';

/**
 * External image downloader: the only security boundary in the Q3 asset pipeline.
 *
 * This module turns an internet image URL into trusted local bytes.
 * It does not classify licenses (domain/image-license.js) or persist assets (asset-store).
 * It verifies only that the bytes are an allowed bitmap format and that the source is not on a private network.
 *
 * Data flow:
 *   imageUrl -> validate protocol and host -> fetch(redirect: 'manual') -> revalidate every redirect hop
 *     -> accumulate bytes as a stream (abort immediately when over the limit) -> sniff the actual signature -> {buffer, mime, finalUrl}
 *     → external-image-coordinator → assetStore.saveVisual()
 *
 * Invariants:
 *   - **Allow HTTPS only.** Plain HTTP can be modified in transit, and the plugin would persist those bytes
 *     in user notes. Reject it unconditionally; do not add a local-debug exception.
 *   - **Revalidate every redirect hop.** Checking only the initial URL is a common SSRF bypass:
 *     a public URL can redirect to 127.0.0.1 or 169.254.169.254, making the plugin access a private host on the attacker's behalf.
 *     Limit redirects to three hops by default.
 *   - **Do not trust Content-Type.** A server can send any header (for example, an HTML error page marked
 *     as image/png by an image host's hotlink protection). Trust only the file signature.
 *   - **Reject SVG.** SVG is XML and can contain <script> elements or external entities;
 *     persisting it as an image could place executable content in the user's vault.
 *   - **Abort immediately when the size limit is exceeded; never return a partial buffer.** A truncated image is worse than no image:
 *     the user may believe the evidence is complete. Any stream-read error must fail the download.
 *   - Return all failures as `{ok:false, code, reason}`; do not throw them to callers.
 *     Network failures are expected; the UI only needs a concise reason.
 */

const { sniffImageMime } = require('../infrastructure/asset-store');

/** Failure codes. The UI and coordinator branch on code, never on reason text. */
const DOWNLOAD_CODE = Object.freeze({
  INVALID_URL: 'INVALID_URL',
  NOT_HTTPS: 'NOT_HTTPS',
  BLOCKED_HOST: 'BLOCKED_HOST',
  TOO_MANY_REDIRECTS: 'TOO_MANY_REDIRECTS',
  BAD_REDIRECT: 'BAD_REDIRECT',
  HTTP: 'HTTP',
  NETWORK: 'NETWORK',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  TOO_LARGE: 'TOO_LARGE',
  EMPTY_BODY: 'EMPTY_BODY',
  NOT_IMAGE: 'NOT_IMAGE',
  SVG_REJECTED: 'SVG_REJECTED',
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
});

/**
 * Default limits.
 *
 * Why the limit is 8 MiB: a 1,200-pixel-wide note illustration at JPEG quality 80 is typically about 150–400 KB,
 * and a PNG line drawing is about 200–800 KB. 8 MiB accommodates 4K screenshots; larger files are usually
 * wallpapers, animations, or false matches that should not consume the default 512 MB attachment quota.
 * Why the timeout is 15 seconds: image hosts have a 3–8 second P95 time-to-first-byte under cold-CDN and cross-border conditions;
 * 15 seconds leaves headroom without making the UI appear stuck.
 */
const DEFAULT_LIMITS = Object.freeze({
  maxBytes: 8 * 1024 * 1024,
  maxRedirects: 3,
  timeoutMs: 15_000,
  /** Bitmap formats allowed for persistence. Keep this list aligned with asset-store.EXT_BY_MIME. */
  allowedMime: Object.freeze(['image/png', 'image/jpeg', 'image/webp']),
});

/* ------------------------------------------------------------------ */
/* Hostname and IP parsing                                                      */
/* ------------------------------------------------------------------ */

/**
 * Normalize alternative IPv4 representations to dotted decimal.
 *
 * Why parse these forms explicitly: `http://2130706433/`, `http://0x7f000001/`,
 * and `http://0177.0.0.1/` are all valid representations of 127.0.0.1. Matching only the literal string
 * `127.0.0.1` would allow all of them through and make the SSRF check ineffective.
 *
 * Follow WHATWG URL IPv4 parsing: the final component may consume all remaining bytes,
 * so the single component `2130706433` represents 127.0.0.1.
 *
 * @param {string} host Hostname already lowercased and stripped of a trailing dot
 * @returns {string|null} Dotted-decimal address, or null when the input is not an IPv4 literal
 */
function parseIpv4(host) {
  const parts = String(host).split('.');
  if (parts.length === 0 || parts.length > 4) return null;
  const numbers = [];
  for (const part of parts) {
    if (!part) return null;
    let value;
    if (/^0x[0-9a-f]+$/.test(part)) value = Number.parseInt(part.slice(2), 16);
    else if (/^0[0-7]+$/.test(part)) value = Number.parseInt(part.slice(1), 8);
    else if (/^(?:0|[1-9][0-9]*)$/.test(part)) value = Number(part);
    else return null;
    if (!Number.isFinite(value)) return null;
    numbers.push(value);
  }
  // Every component except the last must be <= 255; the last component consumes the remaining bytes.
  for (let i = 0; i < numbers.length - 1; i += 1) {
    if (numbers[i] > 255) return null;
  }
  const maxLast = 256 ** (5 - numbers.length);
  if (numbers[numbers.length - 1] >= maxLast) return null;

  let value = numbers[numbers.length - 1];
  for (let i = 0; i < numbers.length - 1; i += 1) {
    value += numbers[i] * 256 ** (3 - i);
  }
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join('.');
}

/**
 * Parse an IPv6 literal into eight 16-bit groups.
 * Support `::` compression, an embedded trailing IPv4 address (for example, `::ffff:127.0.0.1`), and zone IDs such as `%eth0`.
 *
 * @returns {number[]|null} An eight-element array, or null when the input is not an IPv6 literal
 */
function parseIpv6(host) {
  let text = String(host).trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (!text.includes(':')) return null;

  // Convert an embedded trailing IPv4 address into two hexadecimal groups so the remaining parser can handle it uniformly.
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const v4 = parseIpv4(tail[1]);
    if (!v4) return null;
    const [a, b, c, d] = v4.split('.').map(Number);
    text = `${text.slice(0, text.length - tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const splitGroups = (chunk) => (chunk ? chunk.split(':') : []);
  const head = splitGroups(halves[0]);
  const restRaw = halves.length === 2 ? splitGroups(halves[1]) : null;

  const parseGroup = (group) => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    return Number.parseInt(group, 16);
  };
  const headNums = [];
  for (const group of head) {
    const value = parseGroup(group);
    if (value === null) return null;
    headNums.push(value);
  }
  const restNums = [];
  if (restRaw) {
    for (const group of restRaw) {
      const value = parseGroup(group);
      if (value === null) return null;
      restNums.push(value);
    }
  }

  if (halves.length === 1) {
    return headNums.length === 8 ? headNums : null;
  }
  const fill = 8 - headNums.length - restNums.length;
  if (fill < 1) return null;
  return [...headNums, ...new Array(fill).fill(0), ...restNums];
}

/** Convert a dotted-decimal IPv4 address to a 32-bit integer. */
function ipv4ToInt(dotted) {
  const [a, b, c, d] = dotted.split('.').map(Number);
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

/**
 * IPv4 ranges that must not be accessed.
 *
 * These ranges cover common SSRF targets:
 *   0.0.0.0/8        This network (0.0.0.0 is equivalent to localhost on Linux)
 *   10/8 172.16/12 192.168/16   Private networks
 *   100.64/10        Carrier-grade NAT (often used by internal cloud services)
 *   127/8            Loopback
 *   169.254/16       Link-local, including the 169.254.169.254 cloud metadata endpoint
 *   192.0.0/24       IETF protocol assignments
 *   198.18/15        Benchmarking networks
 *   224/4 240/4      Multicast and reserved ranges
 * Also block documentation ranges (192.0.2/24, 198.51.100/24, and 203.0.113/24):
 * they should never appear in real image URLs, so their presence indicates a synthetic address.
 */
const BLOCKED_IPV4_RANGES = Object.freeze([
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]);

function inIpv4Range(value, network, prefix) {
  const base = ipv4ToInt(network);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) === (base & mask);
}

/**
 * Internal hostname suffixes. These TLDs are reserved for private networks by RFC 6762/8375,
 * and public DNS cannot resolve them; their presence indicates an internal destination.
 */
const BLOCKED_HOST_SUFFIXES = Object.freeze([
  '.local', '.localdomain', '.localhost', '.internal', '.intranet',
  '.lan', '.home', '.corp', '.private', '.intra',
]);

/** Explicit hostname denylist. These entries are complete hostnames, not suffixes. */
const BLOCKED_HOSTNAMES = Object.freeze([
  'localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback',
  'metadata', 'metadata.google.internal', 'metadata.goog',
  'instance-data', 'kubernetes.default', 'kubernetes.default.svc',
]);

/**
 * Determine whether a hostname must be denied.
 *
 * Export this helper for exhaustive unit tests so each security decision can be verified directly,
 * rather than inferred only from a successful end-to-end download.
 *
 * Order: recognize IP literals first (including decimal, hexadecimal, and octal forms),
 * then reserved hostname suffixes, and finally single-label hostnames.
 *
 * @param {string} hostname Hostname or IP, optionally with a port or IPv6 brackets
 * @returns {boolean} True when the host must be denied
 */
function isBlockedHost(hostname) {
  let host = String(hostname ?? '').trim().toLowerCase();
  if (!host) return true;
  // Strip userinfo (it should not be present, but must not affect classification).
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);

  // IPv6: either bracketed with a port or an unbracketed literal containing multiple colons.
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    host = close > 0 ? host.slice(1, close) : host.slice(1);
  } else if ((host.match(/:/g) || []).length === 1) {
    // host:port
    host = host.slice(0, host.indexOf(':'));
  }

  if (host.endsWith('.')) host = host.replace(/\.+$/, '');
  if (!host) return true;

  const v6 = parseIpv6(host);
  if (v6) {
    // The unspecified address `::` and loopback `::1`.
    const allZero = v6.every((g) => g === 0);
    if (allZero) return true;
    if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return true;
    // fc00::/7 unique-local addresses (including fd00::/8).
    if ((v6[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 link-local addresses.
    if ((v6[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 multicast addresses.
    if ((v6[0] & 0xff00) === 0xff00) return true;
    // 100::/64 discard-only prefix.
    if (v6.slice(0, 4).every((g) => g === 0) && v6[4] === 0x0100) return true;
    // IPv4-mapped `::ffff:0:0/96`, NAT64 `64:ff9b::/96`, and 6to4 `2002::/16`:
    // all three embed an IPv4 address and must be checked against the IPv4 denylist as well,
    // or `::ffff:127.0.0.1` could bypass every IPv4 rule.
    const embedded = (groups) => {
      const [hi, lo] = groups;
      return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
    };
    const mapped = v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff;
    const nat64 = v6[0] === 0x0064 && v6[1] === 0xff9b && v6.slice(2, 6).every((g) => g === 0);
    // The RFC 8215 prefix `64:ff9b:1::/48` is also NAT64 and embeds an IPv4 address in its final 32 bits.
    // Checking only /96 misses it; a blind evaluation reproduced this bypass, so block it too.
    const nat64Local = v6[0] === 0x0064 && v6[1] === 0xff9b && v6[2] === 0x0001;
    if (mapped) return isBlockedHost(embedded(v6.slice(6, 8)));
    if (nat64) return isBlockedHost(embedded(v6.slice(6, 8)));
    if (nat64Local) return isBlockedHost(embedded(v6.slice(6, 8)));
    if (v6[0] === 0x2002) return isBlockedHost(embedded(v6.slice(1, 3)));

    /**
     * Other transition prefixes that embed IPv4 addresses.
     *
     * The second blind evaluation confirmed that these four forms passed both literal and resolved-address checks:
     *   ::ffff:0:7f00:1     IPv4-translated（::ffff:0:0:0/96）
     *   2001::7f00:1        Teredo（2001::/32）
     *   5f00::7f00:1        SRv6（5f00::/16）
     *   `::7f00:1`            IPv4-compatible (`::/96`, deprecated but still accepted by some stacks)
     *
     * The evaluation rated this as medium rather than blocking because most systems cannot route these forms.
     * However, any stack that accepts one can expose the private network, so deny them anyway.
     *
     * Use one rule: if the final 32 bits are non-trivial, check them again as an IPv4 address.
     * Do not enumerate prefixes one by one; new transition prefixes continue to appear in RFCs,
     * and maintaining an exact list would always lag behind.
     */
    // `::ffff:0:0:0/96`: the first four groups are zero and group 5 (index 4) is `0xffff`; the IPv4 address is in groups 7 and 8.
    // This differs from `::ffff:127.0.0.1`, where group 6 (index 5) is `0xffff` and IPv4 is in groups 7 and 8.
    // The marker is shifted by one group; an incorrect index misses the case (the first self-test version did).
    const v4Translated = v6.slice(0, 4).every((g) => g === 0) && v6[4] === 0xffff;
    if (v4Translated) return isBlockedHost(embedded(v6.slice(6, 8)));
    // `::/96` IPv4-compatible form: the first six groups are zero.
    const v4Compatible = v6.slice(0, 6).every((g) => g === 0);
    if (v4Compatible) return isBlockedHost(embedded(v6.slice(6, 8)));
    // Teredo `2001:0000::/32` and SRv6 `5f00::/16`.
    if (v6[0] === 0x2001 && v6[1] === 0x0000) return isBlockedHost(embedded(v6.slice(6, 8)));
    if (v6[0] === 0x5f00) return isBlockedHost(embedded(v6.slice(6, 8)));
    return false;
  }

  const v4 = parseIpv4(host);
  if (v4) {
    const value = ipv4ToInt(v4);
    return BLOCKED_IPV4_RANGES.some(([network, prefix]) => inIpv4Range(value, network, prefix));
  }

  if (BLOCKED_HOSTNAMES.includes(host)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) return true;

  // Single-label hostnames (such as `intranet` and `nas`) are resolvable only by private DNS and cannot exist on the public internet.
  // Deny them rather than allowing them; otherwise resolution is delegated to the user's local DNS.
  if (!host.includes('.')) return true;

  return false;
}

/**
 * Resolve the hostname to IP addresses and check each address against the IP denylist.
 *
 * Why string-only checks are insufficient (this fixes a reproduced vulnerability, not merely defense in depth):
 *   Domains such as `127.0.0.1.nip.io`, `localtest.me`, and `169.254.169.254.nip.io`
 *   look harmless as strings but use public DNS to resolve to private IP addresses.
 *   Checking only the hostname string delegates the resolution decision to an attacker-controlled DNS server.
 *
 * Also check the IPv6 NAT64 variant `64:ff9b:1::/48` (RFC 8215):
 *   its final 32 bits contain an IPv4 address that must be extracted and checked, or the denylist can be bypassed.
 *
 * @param {string} hostname
 * @param {(host:string) => Promise<Array<{address:string, family:number}>>} lookup Injected DNS lookup function
 * @returns {Promise<{ok:true, addresses:string[]} | {ok:false, code:string, reason:string}>}
 */
/**
 * Private sentinel used to distinguish an omitted dnsLookup option from an explicitly supplied null.
 * A Symbol ensures that no real function or null value can equal the sentinel.
 */
const UNDEFINED_LOOKUP = Symbol('dnsLookup-not-provided');

function defaultDnsLookup() {
  try {
    const dns = require('node:dns');
    return (host, options) => new Promise((resolve, reject) => {
      dns.lookup(host, { ...(options || {}), all: true }, (error, addresses) => {
        if (error) reject(error);
        else resolve(addresses);
      });
    });
  } catch (error) {
    // Return null when node:dns is unavailable (for example, in a trimmed runtime bundle).
    // resolveAndCheck then rejects non-IP hostnames instead of silently allowing them.
    return null;
  }
}

async function resolveAndCheck(hostname, lookup) {
  const host = String(hostname ?? '').trim().replace(/^\[|\]$/g, '');
  if (!host) {
    return { ok: false, code: DOWNLOAD_CODE.BLOCKED_HOST, reason: '主机名为空' };
  }
  // An IP literal needs no DNS lookup (and some lookup implementations reject IP inputs).
  if (parseIpv4(host) || parseIpv6(host)) {
    return { ok: true, addresses: [host] };
  }
  if (typeof lookup !== 'function') {
    // When DNS is unavailable, **reject** rather than allow; allowing would grant access to private addresses.
    return {
      ok: false,
      code: DOWNLOAD_CODE.BLOCKED_HOST,
      reason: '当前环境无法解析主机名，出于安全拒绝下载',
    };
  }

  let entries;
  try {
    entries = await lookup(host, { all: true });
  } catch (error) {
    return {
      ok: false,
      code: DOWNLOAD_CODE.NETWORK,
      reason: `主机名无法解析：${host}（${error?.message || error}）`,
    };
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ok: false, code: DOWNLOAD_CODE.NETWORK, reason: `主机名没有可用地址：${host}` };
  }

  for (const entry of entries) {
    const address = String(entry?.address ?? '').trim().replace(/^\[|\]$/g, '');
    if (!address) continue;
    if (isBlockedHost(address)) {
      return {
        ok: false,
        code: DOWNLOAD_CODE.BLOCKED_HOST,
        reason: `拒绝访问内网/保留地址：${host} 解析到 ${address}`,
      };
    }
  }
  return { ok: true, addresses: entries.map((e) => String(e.address ?? '')) };
}

/**
 * Validate a complete URL, checking protocol, credentials, and hostname together and returning a specific failure reason.
 *
 * @returns {{ok:true, url:URL} | {ok:false, code:string, reason:string}}
 */
function validateUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch (error) {
    return {
      ok: false,
      code: DOWNLOAD_CODE.INVALID_URL,
      reason: `不是合法的绝对地址：${String(raw ?? '').slice(0, 120)}（${error?.message || error}）`,
    };
  }
  // Allow HTTPS only: plain HTTP bytes can be modified in transit, while data:/file:/blob: are not network sources.
  if (url.protocol !== 'https:') {
    return {
      ok: false,
      code: DOWNLOAD_CODE.NOT_HTTPS,
      reason: `只允许 https 图片地址，拒绝 ${url.protocol}//`,
    };
  }
  // Credentials embedded in the URL are likely synthetic; legitimate image hosts do not require this form.
  if (url.username || url.password) {
    return {
      ok: false,
      code: DOWNLOAD_CODE.INVALID_URL,
      reason: '地址里包含账号密码，拒绝下载',
    };
  }
  if (isBlockedHost(url.hostname)) {
    return {
      ok: false,
      code: DOWNLOAD_CODE.BLOCKED_HOST,
      reason: `拒绝访问内网/保留地址：${url.hostname}`,
    };
  }
  return { ok: true, url };
}

/**
 * Pin the validated address in Node's `lookup` implementation.
 *
 * Why this must happen at this layer (this fixes a reproduced vulnerability, not merely defense in depth):
 *   The previous version validated with `dns.lookup()` and then passed the **hostname** to `fetch()`.
 *   `fetch()` resolved the hostname **again** when opening the connection, so validation and connection used different DNS results.
 *   An attacker only needs DNS to return a public IP on the first lookup and `127.0.0.1` on the second,
 *   bypassing every hostname check. This is DNS rebinding.
 *   Repeating the DNS check does not help; the vulnerability is the **window between the two lookups**.
 *
 * Instead, make the TCP connection use the **exact IP address already validated**.
 * Keep the hostname in the URL so the Host header, TLS SNI, and certificate validation still use the hostname.
 * Replacing the hostname with an IP would break certificate validation and virtual hosting.
 *
 * Node's `https.request({ lookup })` provides the required hook:
 * we control resolution and return the validated address, with no second DNS lookup.
 *
 * @param {Array<{address:string, family?:number}>} addresses Addresses that have passed private-network checks
 * @returns {(hostname:string, options:object, callback:Function) => void}
 */
function pinnedLookup(addresses) {
  const list = (Array.isArray(addresses) ? addresses : [])
    .map((entry) => {
      // Accept both shapes: resolveAndCheck returns `{address, family}`,
      // while callers may provide plain address strings. Accepting only one shape would silently drop addresses
      // and report that no address could be pinned even though validation succeeded.
      const raw = typeof entry === 'string' ? entry : (entry?.address ?? entry?.addresses?.[0] ?? '');
      const address = String(raw ?? '').trim().replace(/^\[|\]$/g, '');
      const family = Number(typeof entry === 'object' && entry ? entry.family : 0) || (address.includes(':') ? 6 : 4);
      return address ? { address, family } : null;
    })
    .filter(Boolean);

  return function lookup(hostname, options, callback) {
    // Node also supports the two-argument `(hostname, callback)` form.
    let opts = options;
    let done = callback;
    if (typeof opts === 'function') {
      done = opts;
      opts = {};
    }
    if (!list.length) {
      const error = new Error(`没有可钉死的目的地址：${hostname}`);
      error.code = 'EPINNEDLOOKUP_EMPTY';
      return done(error);
    }
    if (opts && opts.all) return done(null, list.map((item) => ({ address: item.address, family: item.family })));
    const first = list[0];
    return done(null, first.address, first.family);
  };
}

/**
 * Default transport: `node:https` with a pinned address; **response bodies are exposed as real streams**.
 *
 * Why `globalThis.fetch` is not the default implementation:
 *   fetch does not let us override DNS resolution, which means the address **cannot be pinned**.
 *   The validated IP and the connected IP could therefore differ.
 *   Prefer a transport whose security properties we can enforce,
 *   while keeping fetchImpl injectable for tests and special hosts.
 *
 * Why the response body must remain a stream instead of being combined with `Buffer.concat` first (S6-B fix):
 *   The previous version pushed every chunk from `res.on('data')` into an array and combined them into one Buffer on `end`,
 *   then wrapped that buffer in a generator that yielded only once.
 *   As a result, `readBodyLimited`'s **streaming size limit never applied** on the default path:
 *   the size check happened only after the entire body was already in memory, so it limited persistence
 *   but did not prevent an untrusted resource from exhausting memory.
 *   This is especially dangerous for chunked responses without Content-Length: the server can keep sending data
 *   and the process keeps buffering it without checking maxBytes.
 *   Now pass Node's `IncomingMessage` directly to callers as an async iterable.
 *   `readBodyLimited` counts each chunk and calls `destroy()` immediately when the limit is exceeded.
 *
 * The returned response matches only the parts of the fetch response used by this module:
 * `{ status, headers.get, body (async iterable), arrayBuffer, cancel }`.
 * Keep `arrayBuffer()` for injected fetch implementations and the few callers that need it,
 * but do not use it in the default download path; doing so would restore whole-body buffering.
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs] Connection and time-to-first-byte timeout (fallback in addition to AbortSignal)
 * @param {object} [options.httpsImpl] Injected HTTPS implementation for tests; defaults to node:https
 * @param {object} [options.httpImpl]  Injected HTTP implementation for transport self-tests only; the security policy is
 *   "HTTPS only", enforced by validateUrl rather than repeated in this layer.
 * @param {object} [options.tlsOptions] Additional TLS options passed to request (for example, custom CAs)
 * @returns {(url:string, init:object) => Promise<object>}
 */
function createPinnedHttpsTransport({
  timeoutMs = 20_000, httpsImpl = null, httpImpl = null, tlsOptions = null,
} = {}) {
  return async function pinnedFetch(url, init = {}) {
    const requestUrl = new URL(String(url));
    const isHttp = requestUrl.protocol === 'http:';
    const impl = isHttp
      ? (httpImpl || require('node:http'))
      : (httpsImpl || require('node:https'));
    const pinned = Array.isArray(init.pinned) ? init.pinned : [];
    const signal = init.signal || null;

    return new Promise((resolve, reject) => {
      const request = impl.request({
        method: init.method || 'GET',
        protocol: requestUrl.protocol,
        // Keep the hostname in the URL so the Host header, SNI, and certificate validation use it.
        hostname: requestUrl.hostname,
        port: requestUrl.port || (isHttp ? 80 : 443),
        path: `${requestUrl.pathname}${requestUrl.search}`,
        headers: init.headers || {},
        // Critical: resolve using the validated address, without a second DNS lookup.
        lookup: pinnedLookup(pinned),
        // Do not follow redirects here; download() validates every hop.
        timeout: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined,
        ...(tlsOptions && !isHttp ? tlsOptions : {}),
      });

      const onAbort = () => {
        request.destroy(new Error('request aborted'));
      };
      if (signal) {
        if (signal.aborted) {
          request.destroy(new Error('request aborted'));
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
      request.on('close', () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      });
      request.on('timeout', () => {
        const error = new Error('image download timeout');
        error.code = 'ETIMEDOUT';
        request.destroy(error);
      });
      request.on('error', (error) => reject(error));

      request.on('response', (res) => {
        const headerMap = new Map(
          Object.entries(res.headers || {}).map(([name, value]) => [
            name.toLowerCase(),
            Array.isArray(value) ? value.join(', ') : String(value ?? ''),
          ]),
        );

        /**
         * Expose the response body as a **real stream**.
         *
         * Do not expose `res` directly to multiple consumers with `for await (const c of res)`: an async iterator
         * is consumed when it is broken (for example, on a size limit) or when we call destroy().
         * Node calls `res.destroy()`, which is fine; however, if a caller throws halfway through consumption,
         * an unread response stream can remain on the socket and gradually exhaust the connection pool.
         * Wrap it so res is destroyed on every exit path, whether normal or exceptional.
         */
        async function* bodyStream() {
          try {
            for await (const chunk of res) yield chunk;
          } finally {
            // After a normal read, res has already ended and destroy is idempotent;
            // after an early break (size limit or cancellation), this is what actually closes the connection.
            if (!res.readableEnded) res.destroy();
          }
        }

        // Create only one generator instance; arrayBuffer() and streaming consumption share it.
        // Two generators would compete for the same response stream, leaving the second consumer with an empty stream.
        const body = bodyStream();

        resolve({
          status: Number(res.statusCode) || 0,
          headers: { get: (name) => headerMap.get(String(name).toLowerCase()) ?? null },
          body,
          /**
           * Read the entire body. **Only callers that explicitly need a Buffer should use this**; the default download path must not:
           * using it would load all untrusted bytes into memory before checking the limit, the problem fixed by S6-B.
           * Keep it because callers using injected fetch implementations may rely on this response shape.
           */
          async arrayBuffer() {
            const chunks = [];
            for await (const chunk of body) chunks.push(chunk);
            const merged = Buffer.concat(chunks);
            return merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength);
          },
          // Release a redirect or error response body.
          // Destroy the stream without reading it; those bytes are not needed,
          // but the stream must be closed or the keep-alive connection may remain occupied;
          // do not read an unknown-length response into memory merely to release it.
          cancel: async () => {
            if (!res.readableEnded) res.destroy();
          },
        });
      });

      request.end();
    });
  };
}

/* ------------------------------------------------------------------ */
/* Body byte handling                                                            */
/* ------------------------------------------------------------------ */

/** Check whether the response body is SVG. SVG is text and cannot be detected by binary signature sniffing, so it needs an explicit check. */
function looksLikeSvg(buffer) {
  const head = buffer.toString('utf8', 0, Math.min(buffer.length, 512)).replace(/^\uFEFF/, '').trimStart();
  return /^<\?xml[^>]*\?>\s*(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)
    || /^<svg[\s>]/i.test(head)
    // Recognize SVG documents with a DOCTYPE or leading comments as well.
    || /^<!doctype\s+svg/i.test(head);
}

/**
 * Read the response body as a stream and accumulate its size.
 *
 * Why streaming is required: arrayBuffer() reads the entire body before revealing its size,
 * so a fake 2 GiB image could exhaust the process. Here, each chunk is counted as it arrives,
 * and the read stops as soon as the limit is exceeded.
 *
 * When the limit is exceeded, **explicitly close the connection** (part of the S6-B fix):
 *   `for await ... break` enters the generator's finally block, where the transport destroys the stream,
 *   but an injected fetchImpl body may not provide the same cleanup. Cancel it here as well,
 *   to express "I am done reading; stop sending" without relying on upstream cleanup behavior.
 *   Without cancellation, the server may continue sending data
 *   and the process may continue receiving it, making the size limit ineffective.
 *
 * @returns {Promise<{ok:true, buffer:Buffer} | {ok:false, code:string, reason:string}>}
 */
async function readBodyLimited(response, maxBytes, signal) {
  // Treat Content-Length only as an early warning: it may be missing or inaccurate, so never skip actual stream reading.
  const declared = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await abortResponse(response);
    return {
      ok: false,
      code: DOWNLOAD_CODE.TOO_LARGE,
      reason: `图片声明大小 ${declared} 字节，超过上限 ${maxBytes} 字节`,
    };
  }

  const body = response?.body;
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const chunk of body) {
      if (signal?.aborted) {
        await abortResponse(response);
        return { ok: false, code: DOWNLOAD_CODE.CANCELLED, reason: '下载已取消' };
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        // Do not include the chunk that exceeds the limit; discard the entire response instead of keeping a truncated image.
        chunks.length = 0;
        await abortResponse(response);
        return {
          ok: false,
          code: DOWNLOAD_CODE.TOO_LARGE,
          reason: `图片超过上限（已读 ${total} > ${maxBytes} 字节），已中止下载`,
        };
      }
      chunks.push(buf);
    }
    // Reach this point only after the read loop completes normally; interruption must always fail instead of returning a partial buffer.
    return { ok: true, buffer: Buffer.concat(chunks, total) };
  }

  if (typeof response?.arrayBuffer === 'function') {
    const raw = Buffer.from(await response.arrayBuffer());
    if (raw.length > maxBytes) {
      return {
        ok: false,
        code: DOWNLOAD_CODE.TOO_LARGE,
        reason: `图片 ${raw.length} 字节，超过上限 ${maxBytes} 字节`,
      };
    }
    return { ok: true, buffer: raw };
  }

  return { ok: false, code: DOWNLOAD_CODE.NETWORK, reason: '响应没有可读的响应体' };
}

/**
 * Abort a response, preferring cancel() and falling back to destroy().
 *
 * Keep this helper separate because size-limit, cancellation, and redirect paths all use it.
 * The main risk is not a failed cleanup but an **unreported** one. Propagate cleanup failures
 * so the caller can record a warning instead of silently swallowing the error.
 */
async function abortResponse(response) {
  if (!response) return;
  if (typeof response.cancel === 'function') {
    await response.cancel();
    return;
  }
  if (typeof response.destroy === 'function') response.destroy();
}

/* ------------------------------------------------------------------ */
/* Downloader                                                              */
/* ------------------------------------------------------------------ */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isRedirect(status) {
  return REDIRECT_STATUSES.has(Number(status));
}

/**
/** Create the image downloader. */
 *
 * @param {object} options
 * @param {Function} [options.fetchImpl] Injected fetch implementation; tests must provide a fake implementation.
 * @param {object} [options.limits] Override default limits.
 * @param {(error:Error, stage:string) => void} [options.onWarning] Report non-fatal issues without swallowing errors.
 */
function createImageDownloader({
  fetchImpl = null, limits = {}, onWarning = null, dnsLookup = UNDEFINED_LOOKUP,
} = {}) {
  const maxBytes = Number(limits.maxBytes ?? DEFAULT_LIMITS.maxBytes);
  const maxRedirects = Number(limits.maxRedirects ?? DEFAULT_LIMITS.maxRedirects);
  const timeoutMs = Number(limits.timeoutMs ?? DEFAULT_LIMITS.timeoutMs);
  const allowedMime = Array.isArray(limits.allowedMime) && limits.allowedMime.length
    ? limits.allowedMime.slice()
    : DEFAULT_LIMITS.allowedMime.slice();

  /**
   * Select the transport implementation.
   *
   * Use an injected fetchImpl for tests or special hosts, and require it to accept the **pinned address**;
   * otherwise use createPinnedHttpsTransport(), which uses `https.request({lookup})`
   * to pin the connection to the validated IP address.
   *
   * Do not fall back to `globalThis.fetch`: it cannot take over DNS resolution,
   * so it could validate one address and connect to another, reintroducing the DNS rebinding vulnerability this module prevents.
   */
  const injectedFetch = typeof fetchImpl === 'function' ? fetchImpl : null;
  const doFetch = injectedFetch || createPinnedHttpsTransport({ timeoutMs });

  // DNS lookup capability; use the runtime implementation by default.
  //
  // An omitted option and an explicit null have different meanings, so use a private sentinel instead of null:
  //   omitted -> UNDEFINED_LOOKUP -> use the default resolver (production path)
  //   explicit null -> declare that DNS resolution is unavailable; resolveAndCheck rejects non-IP
  //             hostnames instead of allowing them.
  // If null were the default, an explicit null could not be distinguished from an omitted option,
  // and the rule to reject hostnames offline would silently fail; a test exposed this.
  const lookup = dnsLookup === UNDEFINED_LOOKUP ? defaultDnsLookup() : dnsLookup;

  const warn = (error, stage) => {
    if (typeof onWarning === 'function') onWarning(error, stage);
  };

  /**
   * Validate three layers: protocol, hostname literal, and **resolved IP address**.
   *
   * The third layer is essential: domains such as `127.0.0.1.nip.io` look harmless as strings,
   * but resolve to loopback addresses. Apply this check on every redirect hop.
   */
  async function checkUrl(raw) {
    const basic = validateUrl(raw);
    if (!basic.ok) return basic;
    return resolveAndCheck(basic.url.hostname, lookup);
  }

  /**
   * Redirect response bodies are not used for classification but must be released to avoid exhausting the connection pool.
   * A release failure does not change the download result, but it must be recorded rather than silently ignored.
   */
  async function discardBody(response) {
    const body = response?.body;
    if (!body) return;
    if (typeof body.cancel === 'function') {
      await body.cancel().catch((error) => warn(error, 'discard-redirect-body'));
      return;
    }
    if (typeof response.arrayBuffer === 'function') {
      await response.arrayBuffer().catch((error) => warn(error, 'discard-redirect-body'));
    }
  }

  /**
   * @param {{url:string, signal?:AbortSignal}} args
   * @returns {Promise<
   *   {ok:true, buffer:Buffer, mime:string, bytes:number, finalUrl:string, redirects:string[]}
   *   | {ok:false, code:string, reason:string}>}
   */
  async function download({ url, signal = null } = {}) {
    if (!doFetch) {
      return { ok: false, code: DOWNLOAD_CODE.NETWORK, reason: '当前环境没有可用的 fetch 实现' };
    }
    if (signal?.aborted) {
      return { ok: false, code: DOWNLOAD_CODE.CANCELLED, reason: '下载已取消' };
    }

    const first = validateUrl(url);
    if (!first.ok) return first;
    // Validate DNS on the initial hop too; this blocks normal-looking hostnames that resolve to private addresses.
    const firstResolved = await resolveAndCheck(first.url.hostname, lookup);
    if (!firstResolved.ok) return firstResolved;

    const combined = new AbortController();
    const onAbort = () => combined.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    let timer = null;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => combined.abort(new Error('image download timeout')), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    const redirects = [];
    let current = first.url;

    try {
      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        // Validate every hop: a valid initial URL does not make later redirects safe.
        // Include DNS resolution in the check; literal validation cannot block domains such as `x.nip.io` that look normal but resolve to private addresses.
        const hopCheck = await checkUrl(current.toString());
        if (!hopCheck.ok) {
          if (hop === 0) return hopCheck;
          return {
            ok: false,
            code: hopCheck.code,
            reason: `重定向第 ${hop} 跳指向被拒绝的地址：${hopCheck.reason}`,
          };
        }

        const response = await doFetch(current.toString(), {
          method: 'GET',
          // Use manual redirect handling so download() can validate each destination.
          redirect: 'manual',
          headers: { accept: 'image/*' },
          signal: combined.signal,
          // Critical: pass the **just-validated address** to the transport so it connects directly to that IP.
          // Keep the hostname in the URL so the Host header, SNI, and certificate validation still use it.
          // Without this, the transport would resolve the hostname again and validation would no longer match the connection's DNS result,
          // allowing an attacker to bypass every hostname check by returning a public IP first and a private IP on the second lookup.
          pinned: hopCheck.addresses || [],
        });

        if (!response || typeof response.status !== 'number') {
          return { ok: false, code: DOWNLOAD_CODE.NETWORK, reason: '下载服务返回了非 HTTP 响应对象' };
        }

        if (isRedirect(response.status)) {
          const location = response.headers?.get?.('location');
          await discardBody(response);
          if (!location) {
            return {
              ok: false,
              code: DOWNLOAD_CODE.BAD_REDIRECT,
              reason: `HTTP ${response.status} 重定向缺少 location 头`,
            };
          }
          let next;
          try {
            next = new URL(String(location), current);
          } catch (error) {
            return {
              ok: false,
              code: DOWNLOAD_CODE.BAD_REDIRECT,
              reason: `重定向地址无法解析：${String(location).slice(0, 120)}（${error?.message || error}）`,
            };
          }
          // Validate the redirect target before requesting it; an invalid target must never trigger a network request.
          const nextCheck = validateUrl(next.toString());
          if (!nextCheck.ok) {
            return {
              ok: false,
              code: nextCheck.code,
              reason: `重定向第 ${hop + 1} 跳指向被拒绝的地址：${nextCheck.reason}`,
            };
          }
          if (redirects.length >= maxRedirects) {
            return {
              ok: false,
              code: DOWNLOAD_CODE.TOO_MANY_REDIRECTS,
              reason: `重定向超过 ${maxRedirects} 次，已中止（可能被用于绕过校验）`,
            };
          }
          redirects.push(next.toString());
          current = next;
          continue;
        }

        if (response.status < 200 || response.status >= 300) {
          await discardBody(response);
          const hint = response.status === 403 ? '（可能被防盗链拒绝）'
            : response.status === 404 ? '（图片已被删除）' : '';
          return {
            ok: false,
            code: DOWNLOAD_CODE.HTTP,
            reason: `图片地址返回 HTTP ${response.status}${hint}`,
          };
        }

        const body = await readBodyLimited(response, maxBytes, combined.signal);
        if (!body.ok) return body;

        const buffer = body.buffer;
        if (buffer.length === 0) {
          return { ok: false, code: DOWNLOAD_CODE.EMPTY_BODY, reason: '响应体为空，没有可保存的字节' };
        }
        // Check SVG before signature sniffing: it is text, so binary sniffing always returns null,
        // and without this check the user sees "not an image" instead of the meaningful reason: "executable content was rejected."
        if (looksLikeSvg(buffer)) {
          return {
            ok: false,
            code: DOWNLOAD_CODE.SVG_REJECTED,
            reason: '拒绝 SVG：它可内嵌脚本与外部实体，不能作为图片写入笔记',
          };
        }

        const mime = sniffImageMime(buffer);
        if (!mime) {
          const declaredMime = String(response.headers?.get?.('content-type') || '').split(';')[0].trim();
          return {
            ok: false,
            code: DOWNLOAD_CODE.NOT_IMAGE,
            reason: `内容不是可识别的位图（魔数不匹配${declaredMime ? `；服务器声明为 ${declaredMime}，不可信` : ''}），拒绝保存`,
          };
        }
        if (!allowedMime.includes(mime)) {
          return {
            ok: false,
            code: DOWNLOAD_CODE.UNSUPPORTED_FORMAT,
            reason: `${mime} 不是可保存的图片格式（支持：${allowedMime.join(' / ')}）`,
          };
        }

        return {
          ok: true,
          buffer,
          mime,
          bytes: buffer.length,
          finalUrl: current.toString(),
          redirects: redirects.slice(),
        };
      }

      // If the redirect loop ends without returning, the maximum number of redirects was reached.
      return {
        ok: false,
        code: DOWNLOAD_CODE.TOO_MANY_REDIRECTS,
        reason: `重定向超过 ${maxRedirects} 次，已中止`,
      };
    } catch (error) {
      if (combined.signal.aborted) {
        if (signal?.aborted) {
          return { ok: false, code: DOWNLOAD_CODE.CANCELLED, reason: '下载已取消' };
        }
        return {
          ok: false,
          code: DOWNLOAD_CODE.TIMEOUT,
          reason: `下载超时（${timeoutMs}ms）`,
        };
      }
      // A stream interrupted during reading reaches this path; return a failure, never a partial buffer.
      return {
        ok: false,
        code: DOWNLOAD_CODE.NETWORK,
        reason: `下载中断：${error?.message || error}`,
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  return Object.freeze({
    download,
    limits: Object.freeze({ maxBytes, maxRedirects, timeoutMs, allowedMime: Object.freeze(allowedMime) }),
  });
}

module.exports = {
  DOWNLOAD_CODE,
  DEFAULT_LIMITS,
  createImageDownloader,
  createPinnedHttpsTransport,
  pinnedLookup,
  isBlockedHost,
  validateUrl,
  parseIpv4,
  parseIpv6,
  looksLikeSvg,
  readBodyLimited,
  abortResponse,
};
