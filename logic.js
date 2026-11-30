'use strict';
/*
 * Video Margin — 纯逻辑层
 * 不依赖 Obsidian / DOM / Electron，可单独用 node 测试。
 * 构建时由 build.cjs 内联进 main.js（Obsidian 插件不支持相对 require）。
 */

/** 秒 -> mm:ss（>=1h 用 h:mm:ss） */
function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`;
}

/** 解析 mm:ss / h:mm:ss / 纯秒 */
function parseTime(text) {
  if (typeof text === 'number') return Number.isFinite(text) ? text : null;
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return null;
  const parts = raw.split(':').map((x) => Number(x));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

/**
 * 受管条目识别：兼容两种历史格式
 *  A) MX 原生：  - ![](img) [15:55](url?t=955#t=15:55.52)
 *  B) 本插件：   - **15:55** [跳转](url?t=955) ·  （可带 <!-- vm --> 标记）
 * 判定优先级：先匹配 B（**mm:ss**），再匹配 A（[mm:ss](...)）
 */
const VM_MARK = '<!-- vm -->';

const RE_HEAD_BOLD = /^\s*-\s+\*\*((?:\d+:)?\d{1,2}:\d{2})\*\*/;
const RE_HEAD_MX = /^\s*-\s+!\[[^\]]*\]\([^)]*\)\s*\[((?:\d+:)?\d{1,2}:\d{2})\]/;
// 也接受「纯链接行」：- [15:55](url)
const RE_HEAD_LINK = /^\s*-\s+(?:\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)|\[((?:\d+:)?\d{1,2}:\d{2})\])/;

/**
 * 扫描 Markdown 围栏状态，返回每行是否在代码块内。
 * 必须先做这一步：提示词本身就在教模型输出 `- **mm:ss**`，
 * 用户很可能把示例抄进 ``` 里；不认围栏就会把示例当条目重排，把代码块拆开。
 * 支持 ``` 与 ~~~，按开围栏的字符与长度匹配关闭（CommonMark 行为）。
 * @returns {boolean[]} 与 lines 等长
 */
function fenceMask(lines) {
  const out = new Array(lines.length).fill(false);
  let openChar = '';
  let openLen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (openChar) {
      out[i] = true;
      // 只有同字符、长度不短于开围栏、且后面没有别的内容才算关闭
      if (m && m[1][0] === openChar && m[1].length >= openLen && !line.slice(m[0].length).trim()) {
        openChar = '';
        openLen = 0;
        out[i] = true;
      }
    } else if (m) {
      openChar = m[1][0];
      openLen = m[1].length;
      out[i] = true;
    }
  }
  return out;
}

/**
 * 解析正文里被本插件管理的条目块。
 *
 * 边界规则（比"到下一个头为止"严格得多，因为要改写用户笔记）：
 *   - 头部行：`- **mm:ss**` / MX 图片行 / 纯链接行
 *   - 块体：**只**包含紧随其后的缩进续行（两格以上）
 *   - 空行与不缩进的行属于"块外"，不属于任何受管块
 * 这样手写段落、标题、表格永远不会被算进受管区间，也就不会被替换掉。
 *
 * @returns {{blocks: Array, lines: string[]}} block 带 start/end/bodyEnd/managed 区间
 */
function scanBlocks(body) {
  const text = String(body == null ? '' : body).replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const fenced = fenceMask(lines);
  const heads = [];

  for (let i = 0; i < lines.length; i += 1) {
    if (fenced[i]) continue; // 代码块内的示例不是条目
    const line = lines[i];
    let sec = null;
    let kind = null;

    let m = RE_HEAD_BOLD.exec(line);
    if (m) {
      sec = parseTime(m[1]);
      kind = 'bold';
    } else {
      m = RE_HEAD_MX.exec(line);
      if (m) {
        sec = parseTime(m[1]);
        kind = 'mx';
      } else {
        m = RE_HEAD_LINK.exec(line);
        if (m && m[1]) {
          sec = parseTime(m[1]);
          kind = 'link';
        }
      }
    }
    if (sec == null || !kind) continue;
    heads.push({ start: i, sec, kind });
  }

  const blocks = heads.map((h, idx) => {
    const next = heads[idx + 1];
    const limit = next ? next.start : lines.length;
    // 只吞紧随其后的缩进续行；遇到空行/不缩进行立即停
    let bodyEnd = h.start + 1;
    while (bodyEnd < limit && /^\s{2,}\S/.test(lines[bodyEnd]) && !fenced[bodyEnd]) bodyEnd += 1;
    return {
      start: h.start,
      end: bodyEnd,
      bodyEnd,
      sec: h.sec,
      kind: h.kind,
      // 只有本插件写的 `- **mm:ss**` 才算受管，才允许被整理/替换
      managed: h.kind === 'bold',
      text: lines.slice(h.start, bodyEnd).join('\n'),
    };
  });

  return { blocks, lines, fenced };
}

/** 把条目正文缩进两格（作为上头列表项的续行） */
function indentBody(markdown) {
  const out = [];
  for (const raw of String(markdown || '').replace(/\r\n/g, '\n').split('\n')) {
    const t = raw.replace(/\s+$/, '').trim();
    if (!t) continue;
    out.push(`  ${t}`);
  }
  return out;
}

/**
 * 按时间轴 upsert 一个条目。
 *
 * 关键：只动"自己这一块"的几行，绝不重建首末块之间的整段文本。
 * 之前的写法（把首块到末块之间全部重新拼接）会把夹在条目中间的手写段落、
 * 标题、手写表格一起吞掉 —— 这是最危险的那类 bug，因为它悄无声息。
 *
 * @param {string} body 现有全文
 * @param {number} atSec 时间点（秒）
 * @param {string} markdown 条目正文
 * @param {{head:string}} opts head 为完整头部行
 */
function upsertEntry(body, atSec, markdown, opts = {}) {
  const src = String(body == null ? '' : body).replace(/\r\n/g, '\n');
  const head = opts.head != null ? opts.head : `- **${formatTime(atSec)}**`;
  const newLines = [head, ...indentBody(markdown)];
  const { blocks, lines } = scanBlocks(src);

  if (blocks.length === 0) {
    const trimmed = src.replace(/\s+$/, '');
    return { text: trimmed ? `${trimmed}\n\n${newLines.join('\n')}\n` : `${newLines.join('\n')}\n`, created: true, replaced: false };
  }

  // 1) 同一秒已有「本插件写的」条目 → 只替换它自己的行
  const hit = blocks.find((b) => b.managed && Math.abs(b.sec - atSec) < 1);
  if (hit) {
    const out = lines.slice(0, hit.start).concat(newLines, lines.slice(hit.bodyEnd));
    return { text: out.join('\n'), created: false, replaced: true, hitSec: hit.sec };
  }

  // 2) 同一秒是 MX 手动截图 → 排在它后面，绝不覆盖截图
  const sameSec = blocks.find((b) => Math.abs(b.sec - atSec) < 1);
  if (sameSec) {
    const at = sameSec.bodyEnd;
    const out = lines.slice(0, at).concat(newLines, lines.slice(at));
    return { text: out.join('\n'), created: true, replaced: false };
  }

  // 3) 插到第一个更晚的块之前（时间轴顺序）
  const anchor = blocks.find((b) => b.sec > atSec + 0.5);
  if (anchor) {
    const out = lines.slice(0, anchor.start).concat(newLines, lines.slice(anchor.start));
    return { text: out.join('\n'), created: true, replaced: false };
  }

  // 4) 比所有块都晚 → 接在最后一块之后
  const last = blocks[blocks.length - 1];
  const out = lines.slice(0, last.bodyEnd).concat(newLines, lines.slice(last.bodyEnd));
  return { text: out.join('\n'), created: true, replaced: false };
}

/**
 * 删掉指定的块（只删块自己的行，别处一个字不动）。
 * 整理笔记时先把受管块摘掉，再按时间插回合并后的结果。
 * @param {string} body
 * @param {Array<{start:number,bodyEnd:number}>} targets 需按 start 升序
 */
function removeBlocks(body, targets) {
  const src = String(body == null ? '' : body).replace(/\r\n/g, '\n');
  const lines = src.split('\n');
  const sorted = (targets || []).slice().sort((a, b) => b.start - a.start); // 从后往前删，索引不失效
  for (const t of sorted) {
    if (!t || !(t.start >= 0) || !(t.bodyEnd >= t.start)) continue;
    lines.splice(t.start, t.bodyEnd - t.start);
  }
  return lines.join('\n');
}

/** 从块文本里取出"头部行"与"正文" */
function splitBlockText(text) {
  const ls = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const head = ls.shift() || '';
  const body = ls.map((l) => l.replace(/^\s{2}/, '')).join('\n').trim();
  return { head, body };
}

/** 取 [from,to] 窗口内字幕并合并 */
function sliceSubtitle(cues, fromSec, toSec) {
  if (!Array.isArray(cues) || !cues.length) return '';
  const lo = Math.max(0, Math.min(fromSec, toSec));
  const hi = Math.max(fromSec, toSec);
  return cues
    .filter((c) => c && Number.isFinite(c.start) && c.start >= lo && c.start <= hi && c.text)
    .sort((a, b) => a.start - b.start)
    .map((c) => String(c.text).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

/** 相邻重复 cue 去重（滚动字幕）
 *  只删「完全重复」和「前一条是后一条的严格前缀且长度接近」的情况；
 *  不能因为一条是另一条的子串就删，否则「第一句」会吞掉「第一句后半」。 */
function dedupeCues(cues) {
  const out = [];
  for (const c of cues || []) {
    if (!c || !c.text) continue;
    const t = String(c.text).replace(/\s+/g, ' ').trim();
    if (!t) continue;
    const prev = out[out.length - 1];
    if (prev) {
      if (prev.text === t) continue;                       // 完全重复
      if (prev.text.startsWith(t) && t.length < prev.text.length) continue; // 前缀回退，保留更长的
      if (prev.text.endsWith(t) && t.length * 2 <= prev.text.length) continue;
    }
    out.push({ start: c.start, text: t });
  }
  return out;
}

/** 保留数组尾部最多 max 个 */
function keepLast(arr, max) {
  const m = Math.max(0, max | 0);
  if (!Array.isArray(arr) || arr.length <= m) return arr || [];
  return arr.slice(arr.length - m);
}

/** 清洗模型输出 */
function sanitizeModelText(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```[a-zA-Z]*\s*\n/, '').replace(/\n```\s*$/, '');
  t = t.replace(/^\s*-\s+\*\*\d{1,2}:\d{2}(?::\d{2})?\*\*\s*/, '');
  t = t.replace(new RegExp(`^${VM_MARK}\\s*`, 'm'), '');
  return t.trim();
}

/** Float32 -> 16bit PCM WAV（DeepSeek ASR 只收 WAV/Ogg） */
function encodeWavPcm16(channels, sampleRate) {
  const chs = (channels || []).filter((c) => c && c.length);
  if (!chs.length) return new Uint8Array(0);
  const numCh = chs.length;
  const frames = Math.min.apply(null, chs.map((c) => c.length));
  const dataBytes = frames * numCh * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const w = (o, s) => {
    for (let i = 0; i < s.length; i += 1) dv.setUint8(o + i, s.charCodeAt(i));
  };
  w(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, numCh, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * numCh * 2, true);
  dv.setUint16(32, numCh * 2, true);
  dv.setUint16(34, 16, true);
  w(36, 'data');
  dv.setUint32(40, dataBytes, true);
  let off = 44;
  for (let f = 0; f < frames; f += 1) {
    for (let c = 0; c < numCh; c += 1) {
      const s = Math.max(-1, Math.min(1, chs[c][f]));
      dv.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
  }
  return new Uint8Array(buf);
}

/** 从 webview URL 提取可跳转的 B 站链接（去掉追踪参数） */
function cleanSourceUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw.split('#')[0]);
    ['vd_source', 'spm_id_from', 'from', 'seid', 'share_source', 'share_medium', 'bbid', 'ts', 'buvid'].forEach(
      (k) => u.searchParams.delete(k),
    );
    return u.toString();
  } catch (_) {
    return raw.split('#')[0];
  }
}

/**
 * 带时间点的跳转链接。
 * 用 searchParams.set 而不是手工拼 &：原 URL 已带 t=146 时，
 * 手工拼会得到 ?t=146&t=955，浏览器取第一个，跳转落到错误位置。
 */
function timestampUrl(url, sec) {
  const base = cleanSourceUrl(url);
  if (!base) return '';
  const t = Math.floor(Number(sec) || 0);
  try {
    const u = new URL(base);
    u.searchParams.set('t', String(t));
    return u.toString();
  } catch (_) {
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}t=${t}`;
  }
}

/* ============================ 密钥与预检 ============================ */

/**
 * 选出生效的 API Key。
 * 密钥库（SecretStorage）优先；明文只作为旧数据的一次性迁移来源。
 * @param {{secret?:string, legacy?:string}} src
 * @returns {string|null} 去掉空白后的密钥；都没有返回 null
 */
function resolveKey(src) {
  const s = String((src && src.secret) || '').trim();
  if (s) return s;
  const l = String((src && src.legacy) || '').trim();
  if (l) return l;
  return null;
}

/**
 * 打码显示：只露前 3 位与后 4 位，中间固定 8 个圆点。
 * 太短的串一律全打码 —— 否则 13 字符的密钥会露出 7 个真实字符，
 * 比全打码泄露得更多。
 */
function maskKey(key) {
  const k = String(key == null ? '' : key).trim();
  if (!k) return '';
  if (k.length < 24) return '•'.repeat(8);
  return `${k.slice(0, 3)}${'•'.repeat(8)}${k.slice(-4)}`;
}

/**
 * 开始前预检：不通过就不要启动，更不要等 intervalSec 秒后才报错。
 * @param {{hasKey:boolean, model:string, withImages:boolean, hasFile:boolean, hasView:boolean}} ctx
 * @returns {{ok:boolean, code:string, message:string}}
 */
function preflightReason(ctx) {
  const c = ctx || {};
  const fail = (code, message) => ({ ok: false, code, message });

  if (c.hasView === false) return fail('noview', '当前不是视频页面');
  if (!c.hasKey) return fail('nokey', '未配置 API Key：设置 → Video Margin → 密钥');
  if (c.withImages && c.model === 'deepseek-v4-pro') {
    return fail('novision', 'deepseek-v4-pro 不支持图片：关掉「发送图片」或换 deepseek-flash');
  }
  if (c.hasFile === false) return fail('nofile', '无法创建或定位笔记文件');
  return { ok: true, code: 'ok', message: '' };
}

/**
 * 折射强度的弹性插值（交互用）。
 * 指针进入 → 变厚；按下 → 更厚；松开 → 弹回。
 * @param {number} from 起始强度
 * @param {number} to 目标强度
 * @param {number} t 0..1 进度
 * @param {{min?:number, max?:number}} bounds 夹取范围
 */
function tweenScale(from, to, t, bounds) {
  const lo = bounds && Number.isFinite(bounds.min) ? bounds.min : 0;
  const hi = bounds && Number.isFinite(bounds.max) ? bounds.max : 120;
  const p = Math.max(0, Math.min(1, Number(t) || 0));
  const v = Number(from) + (Number(to) - Number(from)) * p;
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

/**
 * 错误 → 工具栏短码。绝不把 API Key 字样或整段服务端返回抛到界面上。
 *
 * 先按 HTTP 状态码判，再用文本兜底。
 * 反过来（先匹配文本）会把 `HTTP 500 upstream 401` 误判成密钥无效，
 * 引导用户去改一把本来正确的密钥。
 */
function errorCode(err) {
  const m = String((err && err.message) || err || '');
  if (/未填写|未配置|no key|api key/i.test(m) && !/HTTP \d{3}/.test(m)) return 'nokey';

  const st = /(?:HTTP|ASR|TTS) (\d{3})/.exec(m);
  if (st) {
    const code = Number(st[1]);
    if (code === 401 || code === 403) return 'auth';
    if (code === 429) return 'quota';
    if (code === 408 || code === 504) return 'timeout';
    if (code >= 500) return 'server';
    if (code >= 400) return 'error';
  }

  if (/AbortError|aborted by client|The operation was aborted/i.test(m)) return 'timeout';
  if (/timeout|timed out/i.test(m)) return 'timeout';
  if (/429|rate limit|too many/i.test(m)) return 'quota';
  if (/fetch failed|network|ENOTFOUND|ECONN|net::/i.test(m)) return 'network';
  if (/鉴权|unauthor|invalid api key/i.test(m)) return 'auth';
  if (/返回为空/.test(m)) return 'empty';
  return 'error';
}

/**
 * 视频的稳定标识，用于「同一个视频 → 同一篇笔记」的匹配。
 *
 * B 站保留分 P：同一 BV 号的 P1/P2 是不同内容，共用一篇会互相覆盖。
 * （早期版本把 p 抹掉，导致合集视频的每一 P 都写进同一篇。）
 * 其它平台保留能区分内容的查询参数，丢掉纯追踪参数。
 */
function videoKey(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  const base = raw.split('#')[0];

  const bv = /(BV[0-9A-Za-z]{10})/.exec(base);
  if (bv) {
    const p = /[?&]p=(\d+)/.exec(base);
    return `bilibili:${bv[1]}${p ? `#p${p[1]}` : ''}`;
  }
  const av = /\/video\/av(\d+)/i.exec(base);
  if (av) {
    const p = /[?&]p=(\d+)/.exec(base);
    return `bilibili:av${av[1]}${p ? `#p${p[1]}` : ''}`;
  }

  try {
    const u = new URL(base);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    let path = u.pathname.replace(/\/+$/, '');
    if (!path) path = '/';
    const keep = ['v', 'id', 'list', 'vid', 'bvid', 'aid'];
    const bits = [];
    for (const k of keep) {
      const val = u.searchParams.get(k);
      if (val) bits.push(`${k}=${val}`);
    }
    return `${host}${path}${bits.length ? `?${bits.join('&')}` : ''}`.toLowerCase();
  } catch (_) {
    return base.toLowerCase();
  }
}

/**
 * 匹配用的宽松 key：抹掉分 P，只表示「同一个视频」。
 * 找既有笔记时允许跨 P 命中；写入前再用完整 videoKey 确认是不是同一篇。
 */
function videoKeyLoose(url) {
  return videoKey(url).replace(/#p\d+$/, '');
}

module.exports = {
  videoKey,
  videoKeyLoose,
  resolveKey,
  maskKey,
  preflightReason,
  tweenScale,
  errorCode,
  formatTime,
  parseTime,
  scanBlocks,
  indentBody,
  upsertEntry,
  removeBlocks,
  splitBlockText,
  fenceMask,
  sliceSubtitle,
  dedupeCues,
  keepLast,
  sanitizeModelText,
  encodeWavPcm16,
  cleanSourceUrl,
  timestampUrl,
  VM_MARK,
  RE_HEAD_BOLD,
  RE_HEAD_MX,
};
