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
 * 解析正文里被本插件管理的条目块。
 * 块 = 头部行 + 其后所有缩进行（两格以上）或紧邻的图片行/空行直到下一个头。
 * @returns {{blocks: Array, lines: string[]}}
 */
function scanBlocks(body) {
  const text = String(body == null ? '' : body).replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const heads = [];

  for (let i = 0; i < lines.length; i += 1) {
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
    let end = next ? next.start : lines.length;
    // 去掉尾部空行，避免块之间互相吞并
    while (end > h.start + 1 && !lines[end - 1].trim()) end -= 1;
    return { start: h.start, end, sec: h.sec, kind: h.kind, text: lines.slice(h.start, end).join('\n') };
  });

  return { blocks, lines };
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
 * @param {string} body 现有全文
 * @param {number} atSec 时间点（秒）
 * @param {string} markdown 条目正文
 * @param {{head:string, marker?:string}} opts head 为完整头部行
 */
function upsertEntry(body, atSec, markdown, opts = {}) {
  const src = String(body == null ? '' : body).replace(/\r\n/g, '\n');
  const head = opts.head != null ? opts.head : `- **${formatTime(atSec)}**`;
  const newBlock = [head, ...indentBody(markdown)].join('\n');
  const { blocks, lines } = scanBlocks(src);

  if (blocks.length === 0) {
    const trimmed = src.replace(/\s+$/, '');
    return { text: trimmed ? `${trimmed}\n\n${newBlock}\n` : `${newBlock}\n`, created: true, replaced: false };
  }

  const hit = blocks.find((b) => Math.abs(b.sec - atSec) < 1);
  const kept = blocks.filter((b) => b !== hit).map((b) => ({ sec: b.sec, text: b.text }));
  kept.push({ sec: atSec, text: newBlock });
  kept.sort((a, b) => a.sec - b.sec);

  const before = lines.slice(0, blocks[0].start);
  const after = lines.slice(blocks[blocks.length - 1].end);
  return {
    text: [...before, ...kept.map((k) => k.text), ...after].join('\n'),
    created: !hit,
    replaced: Boolean(hit),
  };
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

/** 带时间点的跳转链接 */
function timestampUrl(url, sec) {
  const base = cleanSourceUrl(url);
  if (!base) return '';
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}t=${Math.floor(Number(sec) || 0)}`;
}

module.exports = {
  formatTime,
  parseTime,
  scanBlocks,
  indentBody,
  upsertEntry,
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
