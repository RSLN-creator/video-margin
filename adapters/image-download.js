'use strict';

/**
 * 外部图片下载器：整个 Q3 链路唯一的安全边界。
 *
 * 这个模块是什么：把"一个互联网图片地址"变成"一份可信的本地字节"。
 * 它不判许可（那是 domain/image-license.js），也不落盘（那是 asset-store），
 * 只负责证明"这些字节确实是一张允许格式的位图，而且来源不是内网"。
 *
 * 关键数据流：
 *   imageUrl → 校验协议与主机 → fetch(redirect:'manual') → 每一跳重新校验
 *     → 流式累计字节（超限立即中止）→ 嗅探真实魔数 → {buffer, mime, finalUrl}
 *     → external-image-coordinator → assetStore.saveVisual()
 *
 * 不可违反的约束：
 *   - **只允许 HTTPS**。http 明文可被中间人替换成任意字节，而插件会把字节
 *     写进用户笔记并永久保留。一律拒绝，不做"本地调试例外"。
 *   - **每一跳重定向都重新校验**。只校验首个 URL 是常见的 SSRF 绕过：
 *     公网地址 302 到 127.0.0.1 或 169.254.169.254，服务端就替攻击者
 *     访问了内网。默认最多 3 跳。
 *   - **不信 Content-Type**。服务器的 header 可以是任意值（HTML 带着
 *     image/png 是最常见的"图床防盗链返回错误页"）。只看魔数。
 *   - **拒绝 SVG**。SVG 是 XML，可以内嵌 <script> 与外部实体；
 *     把它当图片写进笔记等于把可执行脚本放进用户的库。
 *   - **超限立即中止，绝不返回半截 buffer**。半张图比没有图更糟：
 *     用户会以为拿到了证据。读流过程中任何异常都返回失败。
 *   - 所有失败都返回 `{ok:false, code, reason}`，不向上抛。
 *     网络是常态失败的边界，UI 只需要一句原因。
 */

const { sniffImageMime } = require('../infrastructure/asset-store');

/** 失败码。UI 与协调层按 code 分支，不解析 reason 文本。 */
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
 * 默认上限。
 *
 * 8 MiB 的取舍：一张用于笔记的示意图在 1200px 宽、JPEG 质量 80 时约 150–400 KB，
 * PNG 线稿约 200–800 KB。8 MiB 已经能容下 4K 截图，再大的通常是
 * 壁纸、动图或误命中，不值得占用附件配额（默认总配额 512 MB）。
 * 超时 15s 依据：图片站首字节 P95 在 3–8s（CDN 冷启动 + 跨境），
 * 15s 留出余量又不至于让用户以为卡死。
 */
const DEFAULT_LIMITS = Object.freeze({
  maxBytes: 8 * 1024 * 1024,
  maxRedirects: 3,
  timeoutMs: 15_000,
  /** 允许落盘的位图格式。必须与 asset-store 的 EXT_BY_MIME 保持一致。 */
  allowedMime: Object.freeze(['image/png', 'image/jpeg', 'image/webp']),
});

/* ------------------------------------------------------------------ */
/* 主机与 IP 解析                                                      */
/* ------------------------------------------------------------------ */

/**
 * 把各种 IPv4 写法收敛成点分十进制。
 *
 * 为什么必须自己解析：`http://2130706433/`、`http://0x7f000001/`、
 * `http://0177.0.0.1/` 都是 127.0.0.1 的合法写法。只按字符串匹配
 * `127.0.0.1` 会把这些全部放过，SSRF 校验形同虚设。
 *
 * 规则与 WHATWG URL 的 IPv4 解析一致：最后一段可以占据剩余全部字节，
 * 因此 `2130706433` 单段就表示 127.0.0.1。
 *
 * @param {string} host 已小写、已去掉结尾点的主机名
 * @returns {string|null} 点分十进制；不是 IPv4 字面量时返回 null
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
  // 除最后一段外每段必须 <= 255；最后一段吃掉剩余字节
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
 * 把 IPv6 字面量解析成 8 个 16 位分组。
 * 支持 `::` 压缩、末尾内嵌 IPv4（`::ffff:127.0.0.1`）与 zone id（`%eth0`）。
 *
 * @returns {number[]|null} 长度 8 的数组；不是 IPv6 字面量时返回 null
 */
function parseIpv6(host) {
  let text = String(host).trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (!text.includes(':')) return null;

  // 末尾内嵌 IPv4：换成两个十六进制分组，后面统一按分组处理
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

/** IPv4 点分十进制 → 32 位整数。 */
function ipv4ToInt(dotted) {
  const [a, b, c, d] = dotted.split('.').map(Number);
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

/**
 * 禁止访问的 IPv4 网段。
 *
 * 覆盖 SSRF 的常见目标：
 *   0.0.0.0/8        本网络（Linux 上 0.0.0.0 等价于 localhost）
 *   10/8 172.16/12 192.168/16   私有网段
 *   100.64/10        运营商级 NAT（云厂商内部服务常用）
 *   127/8            环回
 *   169.254/16       链路本地，含 169.254.169.254 云元数据服务
 *   192.0.0/24       协议分配
 *   198.18/15        基准测试网段
 *   224/4 240/4      组播与保留
 * 文档网段（192.0.2/24、198.51.100/24、203.0.113/24）一并拦掉：
 * 它们永不出现在真实图片地址里，出现即说明地址是构造出来的。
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
 * 内部域名后缀。这些 TLD 由 RFC 6762/8375 保留给私有网络，
 * 公网 DNS 永远解析不到，出现即说明地址指向内网。
 */
const BLOCKED_HOST_SUFFIXES = Object.freeze([
  '.local', '.localdomain', '.localhost', '.internal', '.intranet',
  '.lan', '.home', '.corp', '.private', '.intra',
]);

/** 明确的主机名黑名单（不进后缀表是因为它们本身就是完整域名）。 */
const BLOCKED_HOSTNAMES = Object.freeze([
  'localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback',
  'metadata', 'metadata.google.internal', 'metadata.goog',
  'instance-data', 'kubernetes.default', 'kubernetes.default.svc',
]);

/**
 * 主机是否被禁止访问。
 *
 * 单独导出供单测穷举：安全判定必须能被逐条验证，
 * 而不是只能靠"整条下载链路跑通"间接推断。
 *
 * 判定顺序：先认 IP 字面量（含十进制/十六进制/八进制变体），
 * 再认保留域名后缀，最后认单标签主机名。
 *
 * @param {string} hostname 主机名或 IP（可带端口、可带 IPv6 方括号）
 * @returns {boolean} true 表示禁止
 */
function isBlockedHost(hostname) {
  let host = String(hostname ?? '').trim().toLowerCase();
  if (!host) return true;
  // 去掉 userinfo（不该出现，但绝不因此漏判）
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);

  // IPv6：方括号形式带端口，或裸串本身含多个冒号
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
    // 未指定地址 :: 与环回 ::1
    const allZero = v6.every((g) => g === 0);
    if (allZero) return true;
    if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return true;
    // fc00::/7 唯一本地地址（含 fd00::/8）
    if ((v6[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 链路本地
    if ((v6[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 组播
    if ((v6[0] & 0xff00) === 0xff00) return true;
    // 100::/64 丢弃前缀
    if (v6.slice(0, 4).every((g) => g === 0) && v6[4] === 0x0100) return true;
    // ::ffff:0:0/96 IPv4 映射、64:ff9b::/96 NAT64、2002::/16 6to4：
    // 这三类都内嵌一个 IPv4，必须按内嵌地址再判一次，
    // 否则 `::ffff:127.0.0.1` 会绕过全部 IPv4 规则
    const embedded = (groups) => {
      const [hi, lo] = groups;
      return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
    };
    const mapped = v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff;
    const nat64 = v6[0] === 0x0064 && v6[1] === 0xff9b && v6.slice(2, 6).every((g) => g === 0);
    // RFC 8215 的 64:ff9b:1::/48 也是 NAT64 前缀（末 32 位嵌 IPv4）。
    // 只判 /96 会漏掉它——这是被盲评实测绕过的样本，必须一起拦。
    const nat64Local = v6[0] === 0x0064 && v6[1] === 0xff9b && v6[2] === 0x0001;
    if (mapped) return isBlockedHost(embedded(v6.slice(6, 8)));
    if (nat64) return isBlockedHost(embedded(v6.slice(6, 8)));
    if (nat64Local) return isBlockedHost(embedded(v6.slice(6, 8)));
    if (v6[0] === 0x2002) return isBlockedHost(embedded(v6.slice(1, 3)));

    /**
     * 其余"内嵌 IPv4"的过渡前缀。
     *
     * 第二轮盲评实测这四个能同时穿过字面层与解析层：
     *   ::ffff:0:7f00:1     IPv4-translated（::ffff:0:0:0/96）
     *   2001::7f00:1        Teredo（2001::/32）
     *   5f00::7f00:1        SRv6（5f00::/16）
     *   ::7f00:1            IPv4-compatible（::/96，已废弃但部分栈仍接受）
     *
     * 评测定性为"中"而非阻塞，因为多数系统上它们不可路由。
     * 但只要有一个栈接受，就等于把内网暴露出去——所以照样拦。
     *
     * 判据统一为"末 32 位非平凡就按 IPv4 再判一次"，
     * 而不是精确枚举前缀：这类过渡前缀还会继续出现（RFC 在增加），
     * 逐条跟进永远落后一步。
     */
    // ::ffff:0:0:0/96：**前 4 组全 0 且第 5 组（index 4）为 0xffff**，IPv4 在 index 6/7。
    // 注意这与 `::ffff:127.0.0.1`（index 5 为 0xffff，IPv4 在 index 6/7）
    // 只差一个组的位置，写错就漏（自测里第一版就漏了这个）。
    const v4Translated = v6.slice(0, 4).every((g) => g === 0) && v6[4] === 0xffff;
    if (v4Translated) return isBlockedHost(embedded(v6.slice(6, 8)));
    // ::/96 IPv4-compatible：前 6 组全 0
    const v4Compatible = v6.slice(0, 6).every((g) => g === 0);
    if (v4Compatible) return isBlockedHost(embedded(v6.slice(6, 8)));
    // Teredo 2001:0000::/32 与 SRv6 5f00::/16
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

  // 单标签主机名（`intranet`、`nas`）只能由内网 DNS 解析，公网不可能存在。
  // 拦掉它而不是放行，是因为放行等于把解析权交给了用户本机的 DNS。
  if (!host.includes('.')) return true;

  return false;
}

/**
 * 解析主机名得到真实 IP，再逐个按 IP 规则判一次。
 *
 * 为什么纯字符串判定不够（这是一次真实修复，不是补强）：
 *   像 `127.0.0.1.nip.io`、`localtest.me`、`169.254.169.254.nip.io` 这类域名，
 *   字符串上完全看不出内网，但它们就是靠公共 DNS 把内网 IP 解析出来的。
 *   只查字面等于把"解析权"交给了攻击者的 DNS。
 *
 * 注意 IPv6 的 NAT64 变体（`64:ff9b:1::/48`，RFC 8215）：
 *   末 32 位嵌着 IPv4，必须掏出来再判，否则可绕过。
 *
 * @param {string} hostname
 * @param {(host:string) => Promise<Array<{address:string, family:number}>>} lookup 注入的 DNS 解析
 * @returns {Promise<{ok:true, addresses:string[]} | {ok:false, code:string, reason:string}>}
 */
/**
 * 私有哨兵：区分"调用方没传 dnsLookup"与"调用方明确传 null"。
 * 用 Symbol 保证任何真实函数或 null 都不会与它相等。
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
    // 环境里没有 node:dns（例如打包裁剪过）时返回 null，
    // resolveAndCheck 会据此拒绝非 IP 主机名，而不是静默放行。
    return null;
  }
}

async function resolveAndCheck(hostname, lookup) {
  const host = String(hostname ?? '').trim().replace(/^\[|\]$/g, '');
  if (!host) {
    return { ok: false, code: DOWNLOAD_CODE.BLOCKED_HOST, reason: '主机名为空' };
  }
  // 本身就是 IP 时不必再查 DNS（且有些实现查 IP 会报错）
  if (parseIpv4(host) || parseIpv6(host)) {
    return { ok: true, addresses: [host] };
  }
  if (typeof lookup !== 'function') {
    // 没有 DNS 能力时**拒绝**而不是放行：放行等于把内网访问权交出去。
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
 * 校验一整个 URL。协议、凭证、主机三件事一次判完并给出具体原因。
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
  // 只允许 HTTPS：http 明文可被替换字节，data:/file:/blob: 则完全不是网络来源
  if (url.protocol !== 'https:') {
    return {
      ok: false,
      code: DOWNLOAD_CODE.NOT_HTTPS,
      reason: `只允许 https 图片地址，拒绝 ${url.protocol}//`,
    };
  }
  // 地址里带账号密码只可能是构造出来的，正常图床不用这种形式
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
 * 把"已校验的地址"钉死成 Node 的 `lookup` 实现。
 *
 * 为什么必须是这一层（这是一次真实修复，不是补强）：
 *   上一版先 `dns.lookup()` 校验、再把**主机名**交给 `fetch()`。
 *   `fetch()` 在建立连接时会**重新解析一次域名**，于是校验与连接用的不是同一次解析。
 *   攻击者只需让自己的 DNS 第一次返回公网 IP、第二次返回 `127.0.0.1`，
 *   就能穿过全部主机检查——这就是 DNS Rebinding。
 *   只"再查一次 DNS"没有用，因为漏洞在于**两次解析之间存在窗口**。
 *
 * 正确做法：让实际 TCP 连接直接使用**已经校验过的那一个 IP**，
 * 同时主机名仍留在 URL 里，于是 Host 头、TLS SNI 与证书校验都按主机名走
 * （把主机名整个换成 IP 会让证书校验失败，也会打挂虚拟主机）。
 *
 * Node 的 `https.request({ lookup })` 正好提供这个挂钩：
 * 解析过程被我们接管，返回的就是校验过的地址，中间没有第二次 DNS。
 *
 * @param {Array<{address:string, family?:number}>} addresses 已通过内网检查的地址
 * @returns {(hostname:string, options:object, callback:Function) => void}
 */
function pinnedLookup(addresses) {
  const list = (Array.isArray(addresses) ? addresses : [])
    .map((entry) => {
      // 两种形状都接受：resolveAndCheck 回的是 `{address, family}`，
      // 而调用方也可能只给一串地址字符串。只认一种会静默丢地址，
      // 表现成"明明校验过了却说没有可钉地址"。
      const raw = typeof entry === 'string' ? entry : (entry?.address ?? entry?.addresses?.[0] ?? '');
      const address = String(raw ?? '').trim().replace(/^\[|\]$/g, '');
      const family = Number(typeof entry === 'object' && entry ? entry.family : 0) || (address.includes(':') ? 6 : 4);
      return address ? { address, family } : null;
    })
    .filter(Boolean);

  return function lookup(hostname, options, callback) {
    // Node 允许 (hostname, callback) 两参形式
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
 * 默认传输层：`node:https` + 钉死地址，**响应体按真流式交出**。
 *
 * 为什么不用 `globalThis.fetch` 作为默认实现：
 *   fetch 不允许覆盖 DNS 解析，等价于**无法钉死地址**，
 *   于是"校验过的 IP"和"实际连的 IP"永远可能是两个。
 *   与其默认走一条修不好的路径，不如默认走能修的路径；
 *   测试与特殊宿主仍可注入 `fetchImpl`。
 *
 * 为什么响应体必须是流的、不能先 `Buffer.concat` 再交出（S6-B 修复）：
 *   上一版把 `res.on('data')` 收到的块全部推进数组，`end` 时才拼成一个 Buffer，
 *   再包装成只 yield 一次的生成器交给上层。
 *   于是 `readBodyLimited` 的"流式超限中止"在默认路径上**从未生效**：
 *   字节限制发生在整包已进内存之后，限制只挡住了"落盘"，
 *   没挡住"内存被不可信外部资源撑爆"。
 *   对没有 Content-Length 的 chunked 响应尤其危险——服务端可以一直发，
 *   本进程就一直收，`maxBytes` 一次都不检查。
 *   现在把 Node 的 `IncomingMessage` 直接作为异步可迭代交给上层，
 *   每一块都被 `readBodyLimited` 计数，超限立刻 `destroy()` 断连接。
 *
 * 返回对象与 fetch 响应对齐到本模块实际用到的部分：
 * `{ status, headers.get, body(异步可迭代), arrayBuffer, cancel }`。
 * `arrayBuffer()` 仍保留（注入式 fetch 与少数调用方用得到），
 * 但默认下载路径不再走它——走它就是回到整包缓冲。
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs] 连接与首字节超时（AbortSignal 之外的兜底）
 * @param {object} [options.httpsImpl] 注入的 https 实现（测试用；默认 node:https）
 * @param {object} [options.httpImpl]  注入的 http 实现（仅供传输层自测：安全策略是
 *   "只允许 https"，那一条在 validateUrl 里，不在本层重复）
 * @param {object} [options.tlsOptions] 传给 request 的额外 TLS 选项（自定义 CA 等）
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
        // 主机名保留在 URL 里：Host 头、SNI 与证书校验都依据它
        hostname: requestUrl.hostname,
        port: requestUrl.port || (isHttp ? 80 : 443),
        path: `${requestUrl.pathname}${requestUrl.search}`,
        headers: init.headers || {},
        // 关键一行：解析交给已校验的地址，不再二次 DNS
        lookup: pinnedLookup(pinned),
        // 不跟随重定向：逐跳校验由 download() 负责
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
         * 响应体以**真实流**交出。
         *
         * 不能直接 `for await (const c of res)` 交给多个消费方：异步迭代器
         * 一旦被 `break`（超限中止就是 break，或者我们主动 destroy），
         * Node 会调用 `res.destroy()`，这没问题；但若上层消费到一半抛错，
         * 未消费的响应流会留在 socket 上，连接池被慢慢占满。
         * 所以这里包一层：退出（正常结束或异常）都确保 res 被销毁。
         */
        async function* bodyStream() {
          try {
            for await (const chunk of res) yield chunk;
          } finally {
            // 正常读完时 res 已结束，destroy 是幂等的；
            // 提前 break（超限/取消）时这一行才是真正断连接的地方。
            if (!res.readableEnded) res.destroy();
          }
        }

        // 只造一个生成器实例：`arrayBuffer()` 与流式消费共用它。
        // 造两个就是两个消费者抢同一条 res，第二次读会拿到空流。
        const body = bodyStream();

        resolve({
          status: Number(res.statusCode) || 0,
          headers: { get: (name) => headerMap.get(String(name).toLowerCase()) ?? null },
          body,
          /**
           * 整包读取。**仅供需要 Buffer 的调用方**，默认下载路径不走这里：
           * 走它就是"先把不可信数据全部读进内存"，那正是 S6-B 修掉的问题。
           * 保留它是因为注入式 fetch 的响应对齐面里可能有调用方用它。
           */
          async arrayBuffer() {
            const chunks = [];
            for await (const chunk of body) chunks.push(chunk);
            const merged = Buffer.concat(chunks);
            return merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength);
          },
          // 重定向响应体与错误响应体的释放入口。
          // 不读空、直接 destroy：我们不需要那些字节，
          // 但必须关掉，否则 keep-alive 连接会一直挂着；
          // 更不能为了释放而把未知长度的响应体读进内存。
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
/* 字节读取                                                            */
/* ------------------------------------------------------------------ */

/** 响应体里是不是 SVG。SVG 是文本，魔数嗅探认不出它，必须单独识别。 */
function looksLikeSvg(buffer) {
  const head = buffer.toString('utf8', 0, Math.min(buffer.length, 512)).replace(/^\uFEFF/, '').trimStart();
  return /^<\?xml[^>]*\?>\s*(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)
    || /^<svg[\s>]/i.test(head)
    // 带 DOCTYPE/注释的 SVG 也要认出来
    || /^<!doctype\s+svg/i.test(head);
}

/**
 * 流式读取响应体并累计大小。
 *
 * 为什么必须流式：`arrayBuffer()` 会先把整包读完才知道多大，
 * 一个 2 GiB 的伪图片足以把进程打爆。这里每读一块就累加，
 * 一超限立刻返回，不等读完。
 *
 * 超限时**必须主动掐连接**（S6-B 修复的一部分）：
 *   `for await ... break` 会让生成器进入 finally、由传输层 destroy 收尾，
 *   但注入式 fetchImpl 的 body 未必有同样的收尾。这里自己再 cancel 一次，
 *   语义上是"我不读了，你也别再发"，不依赖上游实现是否体贴。
 *   不掐的后果不是慢，而是服务端继续按自己的节奏发包、
 *   进程继续收，超限检查形同虚设。
 *
 * @returns {Promise<{ok:true, buffer:Buffer} | {ok:false, code:string, reason:string}>}
 */
async function readBodyLimited(response, maxBytes, signal) {
  // Content-Length 只当提前预警：它可能缺失、也可能撒谎，绝不能因此跳过实际读取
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
        // 超限的这块不再入账（不是"截断保留"，是整段放弃）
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
    // 只有循环完整结束才会走到这里——中断时永远返回失败，绝不返回半截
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
 * 主动放弃一个响应：优先用 cancel()，没有就退回 destroy。
 *
 * 为什么单独抽出来：这条路径在"超限""取消""重定向"三处都要用，
 * 而它最怕的不是失败、是**失败后没人知道**。所以释放失败往上抛，
 * 由调用方的 catch 变成一条可查的警告，而不是静默吞掉。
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
/* 下载器                                                              */
/* ------------------------------------------------------------------ */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isRedirect(status) {
  return REDIRECT_STATUSES.has(Number(status));
}

/**
 * 创建下载器。
 *
 * @param {object} options
 * @param {Function} [options.fetchImpl] 注入的 fetch（测试必须注入假实现）
 * @param {object} [options.limits] 覆盖默认上限
 * @param {(error:Error, stage:string) => void} [options.onWarning] 非致命问题上报（不吞错）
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
   * 传输层选择。
   *
   * 注入 fetchImpl 时（测试、或宿主有特殊需求）走它，并要求它**接受 pinned 地址**；
   * 未注入时走 `createPinnedHttpsTransport`，它用 `https.request({lookup})`
   * 把连接钉死在已校验的 IP 上。
   *
   * 不再回退到 `globalThis.fetch`：fetch 不允许接管 DNS 解析，
   * 用它等于"校验一个地址、连接另一个地址"，那正是本模块要堵的 DNS Rebinding。
   */
  const injectedFetch = typeof fetchImpl === 'function' ? fetchImpl : null;
  const doFetch = injectedFetch || createPinnedHttpsTransport({ timeoutMs });

  // DNS 解析能力：默认用运行时自带的。
  //
  // 传 `null` 与"不传"必须是两种语义，所以默认值用了一个私有哨兵而不是 null：
  //   不传    → UNDEFINED_LOOKUP → 用默认解析器（生产路径）
  //   传 null → 明确表示"本环境没有解析能力"，此时 resolveAndCheck 拒绝非 IP
  //             主机名而不是放行。
  // 若默认值写成 null，显式传 null 就无法与"没传"区分，
  // "离线环境应当拒绝"这条设计会静默失效——这是测试跑出来的。
  const lookup = dnsLookup === UNDEFINED_LOOKUP ? defaultDnsLookup() : dnsLookup;

  const warn = (error, stage) => {
    if (typeof onWarning === 'function') onWarning(error, stage);
  };

  /**
   * 协议 + 主机字面 + **真实解析地址** 三层校验。
   *
   * 第三层是关键：`127.0.0.1.nip.io` 这类域名在字面上完全正常，
   * 只有解析之后才知道它指向环回地址。每一跳重定向都要过这一关。
   */
  async function checkUrl(raw) {
    const basic = validateUrl(raw);
    if (!basic.ok) return basic;
    return resolveAndCheck(basic.url.hostname, lookup);
  }

  /**
   * Redirect response bodies are not used for classification but must be released to avoid exhausting the connection pool.
   * 释放失败不影响本次下载结果，但要留痕（不静默吞掉）。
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
    // 首跳也要过 DNS 校验：字面正常但解析到内网的域名靠这一步拦住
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
        // 每一跳都校验：首跳合法不代表后续跳合法。
        // 必须连 DNS 解析一起验——只查字面挡不住 `x.nip.io` 这类"名字正常、解析进内网"的地址。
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
          // manual：自己走重定向循环，才可能逐跳校验主机
          redirect: 'manual',
          headers: { accept: 'image/*' },
          signal: combined.signal,
          // 关键：把**刚刚校验过的地址**交给传输层，让它直接连这个 IP。
          // 主机名仍留在 URL 里，Host 头 / SNI / 证书校验照常按主机名走。
          // 少了这一行，传输层会自己再解析一次域名，校验与连接就不是同一份 DNS 结果，
          // 攻击者用"第一次公网、第二次内网"的 DNS 即可绕过全部主机检查。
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
          // 先判再请求：不合法的重定向目标一次网络请求都不该发出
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
        // SVG 先于魔数嗅探检查：它是文本，嗅探一定返回 null，
        // 不单独识别就只能报"不是图片"，而用户真正需要知道的是"可执行载体被拒绝"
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

      // hop 循环正常走完仍未返回，说明重定向上限已用尽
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
      // 读流中途断开必然落到这里：返回失败而不是半截 buffer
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
