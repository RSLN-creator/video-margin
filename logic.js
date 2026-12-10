'use strict';
/*
 * Video Margin — 纯逻辑层
 * 不依赖 Obsidian / DOM / Electron，可单独用 node 测试。
 * 构建时由 build.cjs 内联进 main.js（Obsidian 插件不支持相对 require）。
 */

const audioEvidence = require('./domain/audio-evidence');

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
const VM_MARK_SUFFIX = /(?: +·)? +(?:\\)?<!-- vm -->(?: +(?:\\)?<!-- vm-segment:([a-f0-9]{16}-\d+-\d+) -->)?[ \t]*$/;
const NOTE_HEADING = '## 随堂笔记';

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
function scanBlocks(body, { includeFencedBody = false } = {}) {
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
    // 只吞属于这个列表项的缩进续行。
    // 条目内部允许夹一个空行（`老师讲` / `学生记` 两段之间要留白），但空行
    // 后面必须紧跟缩进续行；否则空行属于块外，不能把下一段手写内容吞进来。
    let bodyEnd = h.start + 1;
    while (bodyEnd < limit) {
      if (fenced[bodyEnd] && (!includeFencedBody || !/^ {2,}(?:`{3,}|~{3,})/.test(lines[bodyEnd]))) break;
      if (fenced[bodyEnd]) {
        do { bodyEnd++; } while (bodyEnd < limit && fenced[bodyEnd]);
        continue;
      }
      if (/^\s{2,}\S/.test(lines[bodyEnd])) {
        bodyEnd += 1;
        continue;
      }
      if (!lines[bodyEnd].trim() && bodyEnd + 1 < limit && /^\s{2,}\S/.test(lines[bodyEnd + 1])) {
        bodyEnd += 1;
        continue;
      }
      break;
    }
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

/**
 * 把条目正文缩进两格（作为上头列表项的续行）。
 * 空行保留为段落分隔 —— `老师讲` 与 `学生记` 必须是两段，不能挤成一行；
 * 连续空行折叠成一个，首尾空行去掉。
 */
function indentBody(markdown) {
  const out = [];
  for (const raw of String(markdown || '').replace(/\r\n/g, '\n').split('\n')) {
    const t = raw.replace(/\s+$/, '').trim();
    if (!t) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      continue;
    }
    out.push(`  ${t}`);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

/**
 * 在 lines 的 [start,end) 处换成一条新条目，并保证条目与上下文之间恰好一个空行。
 * 所有写入路径共用这一处排版规则，避免「换行时有时无」。
 */
function spliceEntry(lines, start, end, entry) {
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  while (before.length && !before[before.length - 1].trim()) before.pop();
  while (after.length && !after[0].trim()) after.shift();

  const out = before.slice();
  if (out.length) out.push('');
  out.push(...entry);
  if (after.length) {
    out.push('');
    out.push(...after);
  } else {
    out.push('');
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
function legacyNoteMarkers(raw, heading) {
  const lines = raw.split(/(?<=\n)/);
  const fenced = fenceMask(lines);
  const segments = [];
  const heads = [];
  let inside = false;
  const depth = /^#+/.exec(heading)?.[0].length || 2;
  const text = lines.map((line, index) => {
    if (fenced[index]) return line;
    const value = line.replace(/\r?\n$/, '');
    const title = /^(#{1,6})\s/.exec(value);
    if (title && title[1].length <= depth) inside = value.trimEnd() === heading;
    if (!inside || !RE_HEAD_BOLD.test(value)) return line;
    const mark = VM_MARK_SUFFIX.exec(value);
    if (!mark) return line;
    if (mark[1]) segments.push(mark[1]);
    heads.push(index);
    return value.slice(0, mark.index) + line.slice(value.length);
  }).join('');
  return { text, segments, heads };
}

function upsertEntry(body, atSec, markdown, opts = {}) {
  const src = String(body == null ? '' : body).replace(/\r\n/g, '\n');
  const head = opts.head != null ? opts.head : `- **${formatTime(atSec)}**`;
  // 标题行与正文之间留一个空行：Obsidian 会把列表项渲染成「标题 + 两段正文」，
  // 之前没有空行时 `老师讲` / `学生记` 会挤成一整段。
  const newLines = [head, '', ...indentBody(markdown)];
  const { blocks, lines } = scanBlocks(src);

  if (blocks.length === 0) {
    const trimmed = src.replace(/\s+$/, '');
    const out = trimmed ? `${trimmed}\n\n${newLines.join('\n')}\n` : `${newLines.join('\n')}\n`;
    return { text: out, created: true, replaced: false };
  }

  // 1) 同一秒已有「本插件写的」条目 → 只替换它自己的行
  const hit = !opts.insertOnly && blocks.find((b) => b.managed && (opts.id
    ? lines[b.start].includes(`<!-- vm-segment:${opts.id} -->`)
    : Math.abs(b.sec - atSec) < 1));
  if (hit) {
    const out = spliceEntry(lines, hit.start, hit.bodyEnd, newLines);
    return { text: out.join('\n'), created: false, replaced: true, hitSec: hit.sec };
  }

  // 2) 同一秒是 MX 手动截图 → 排在它后面，绝不覆盖截图
  const sameSec = blocks.find((b) => Math.abs(b.sec - atSec) < 1);
  if (sameSec) {
    const out = spliceEntry(lines, sameSec.bodyEnd, sameSec.bodyEnd, newLines);
    return { text: out.join('\n'), created: true, replaced: false };
  }

  // 3) 插到第一个更晚的块之前（时间轴顺序）
  const anchor = blocks.find((b) => b.sec > atSec + 0.5);
  if (anchor) {
    const out = spliceEntry(lines, anchor.start, anchor.start, newLines);
    return { text: out.join('\n'), created: true, replaced: false };
  }

  // 4) 比所有块都晚 → 接在最后一块之后
  const last = blocks[blocks.length - 1];
  const out = spliceEntry(lines, last.bodyEnd, last.bodyEnd, newLines);
  return { text: out.join('\n'), created: true, replaced: false };
}

function withoutPreviewTimeline(markdown, heading = NOTE_HEADING, isOwned = () => false) {
  const { lines, blocks, fenced } = scanBlocks(markdown, { includeFencedBody: true });
  const start = lines.findIndex((line, i) => !fenced[i] && line.trim() === heading);
  if (start === -1) return markdown;
  const depth = /^#+/.exec(heading)?.[0].length || 2;
  let end = lines.length;
  for (let i = start + 1; i < end; i++) {
    const match = /^(#{1,6})\s/.exec(lines[i]);
    if (!fenced[i] && match && match[1].length <= depth) end = i;
  }
  for (const block of blocks.slice().reverse()) {
    if (!block.managed || block.start <= start || block.bodyEnd > end) continue;
    if (!isOwned(block.text)) {
      // Notes with additions are deliberately left intact if ownership is ambiguous.
      continue;
    }
    if (block.bodyEnd <= block.start + 1) continue;
    const content = lines.slice(block.start + 1, block.bodyEnd).map(line => line.replace(/^ {2}/, ''));
    if (content[0] === '') content.shift();
    lines.splice(block.start, block.bodyEnd - block.start, ...content);
  }
  return lines.join('\n');
}

function upsertManagedEntry(raw, heading, at, markdown, options) {
  const section = ensureManagedSection(raw, heading);
  const lines = section.text.split('\n');
  const fenced = fenceMask(lines);
  const depth = /^#+/.exec(heading)?.[0].length || 2;
  const start = section.start + 1;
  let end = lines.length;
  for (let i = start; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s/.exec(lines[i]);
    if (!fenced[i] && match && match[1].length <= depth) { end = i; break; }
  }
  const body = upsertEntry(lines.slice(start, end).join('\n'), at, markdown, options).text.trimEnd();
  return `${lines.slice(0, start).join('\n')}\n\n${body.trimStart()}\n${end < lines.length ? '\n' + lines.slice(end).join('\n') : ''}`;
}

/**
 * 确保笔记里有专属的「随堂笔记」章节。
 *
 * 位置规则（按优先级）：
 *   1. 已有同名标题 → 原样返回；
 *   2. 有受管条目 → 插在第一条之前（旧笔记升级时把已有条目收进章节）；
 *   3. 有 iframe / 封面图 → 插在最后一块媒体嵌入之后；
 *   4. 都没有 → 插在 frontmatter 之后。
 * 标题前后各留一个空行，避免像上次那样直接贴在 iframe 下面。
 */
function ensureManagedSection(body, heading) {
  const src = String(body == null ? '' : body).replace(/\r\n/g, '\n');
  const title = String(heading || NOTE_HEADING).trim() || NOTE_HEADING;
  const lines = src.split('\n');
  const fenced = fenceMask(lines);

  for (let i = 0; i < lines.length; i += 1) {
    if (!fenced[i] && lines[i].trim() === title) return { text: src, start: i, created: false };
  }

  const { blocks } = scanBlocks(src);
  let at = 0;
  if (lines[0] === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '---') {
        at = i + 1;
        break;
      }
    }
  }
  while (at < lines.length && !lines[at].trim()) at += 1;

  const limit = blocks.length ? blocks[0].start : lines.length;
  let lastMedia = at - 1;
  let inIframe = false;
  for (let i = at; i < limit; i += 1) {
    if (/<iframe\b/i.test(lines[i])) inIframe = true;
    if (inIframe) {
      if (/<\/iframe>/i.test(lines[i])) {
        lastMedia = i;
        inIframe = false;
      }
      continue;
    }
    if (/^!\[[^\]]*\]\([^)]+\)/.test(lines[i].trim())) lastMedia = i;
  }

  let insertAt = lastMedia >= 0 ? lastMedia + 1 : at;
  if (blocks.length) insertAt = Math.min(insertAt, blocks[0].start);

  const before = lines.slice(0, insertAt);
  const after = lines.slice(insertAt);
  while (before.length && !before[before.length - 1].trim()) before.pop();
  while (after.length && !after[0].trim()) after.shift();

  const out = before.slice();
  if (out.length) out.push('');
  out.push(title, '');
  if (after.length) out.push(...after);
  return { text: `${out.join('\n').replace(/\s+$/, '')}\n`, start: before.length ? before.length + 1 : 0, created: true };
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
    .filter((c) => c && Number.isFinite(c.start) && (Number.isFinite(c.end) ? c.end > lo : c.start >= lo) && c.start < hi && c.text)
    .sort((a, b) => a.start - b.start)
    .map((c) => String(c.text).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

/** Merge identical cues only when their timed ranges overlap. */
function dedupeCues(cues) {
  const ordered = [];
  for (const cue of cues || []) {
    if (!Number.isFinite(cue?.start)) continue;
    const text = String(cue.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const end = Number.isFinite(cue.end) && cue.end > cue.start ? cue.end : undefined;
    ordered.push({ start: cue.start, ...(end === undefined ? {} : { end }), text });
  }
  ordered.sort((a, b) => a.start - b.start);

  const result = [];
  const lastByText = new Map();
  for (const cue of ordered) {
    const previous = lastByText.get(cue.text);
    if (previous && (previous.start === cue.start || cue.start < previous.end)) {
      if (cue.end !== undefined) previous.end = Math.max(previous.end ?? cue.end, cue.end);
      continue;
    }
    result.push(cue);
    lastByText.set(cue.text, cue);
  }
  return result;
}

/** 保留数组尾部最多 max 个 */
function keepLast(arr, max) {
  const m = Math.max(0, max | 0);
  if (!Array.isArray(arr) || arr.length <= m) return arr || [];
  return arr.slice(arr.length - m);
}

/** 清洗模型输出 */
function buildNoteEvidenceText({ title, from, at, context, subtitle, transcript }, imageCount) {
  const current = [subtitle && `字幕：\n${subtitle}`, transcript && `语音转写：\n${transcript}`].filter(Boolean);
  if (imageCount) current.push(`画面：${imageCount} 张，按时间排序。`);
  return [
    `视频：${title}\n当前区间：${formatTime(from)} – ${formatTime(at)}`,
    context && `【前文笔记，仅用于理解指代】\n${context}`,
    `【当前区间的证据】\n${current.join('\n\n')}`,
    '依据当前证据写成供复习的课堂笔记。围绕要学的概念组织正文，交代结论之间的关系及其成立条件。把老师给出的例子写成可复做的步骤，原因或中间推导有证据才写。画面中的图、变量和公式用来补足字幕没有交代的关系。省略连续复述、口语填充及重复结论。即使前文已有定义，也保留本段补充的例子或解释。前文不能作为新事实的来源。句子跨过窗口时，只写已讲清的事实，省略断句，不写片段截断之类的说明。',
  ].filter(Boolean).join('\n\n');
}

function sanitizeModelText(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```[a-zA-Z]*\s*\n/, '').replace(/\n```\s*$/, '');
  t = t.replace(/^\s*#{1,6}\s*随堂笔记\s*\n+/, '');
  t = t.replace(/^\s*-\s+\*\*\d{1,2}:\d{2}(?::\d{2})?\*\*\s*/, '');
  t = t.replace(new RegExp(`^${VM_MARK}\\s*`, 'm'), '');
  return t.trim();
}

function normalizeNoteMath(markdown) {
  const lines = markdown.split('\n');
  const fenced = fenceMask(lines);
  return lines.map((line, index) => {
    if (fenced[index]) return line;
    return line.split(/(`+[^`]*`+)/).map((part, i) => i % 2 ? part : part
      .replace(/\\\((.+?)\\\)/g, (_, expr) => `$${expr}$`)
      .replace(/^(\s*)\\(?:\[|\])\s*$/, (_, indent) => `${indent}$$`)).join('');
  }).join('\n');
}

/**
 * Float32 → 16bit PCM WAV（DeepSeek ASR 只收 WAV/Ogg）。
 *
 * 实现已迁到 `domain/audio-evidence.encodeWavPcm16`：新链路与这里必须写出
 * 完全相同的字节，否则同一段音频会有两个时长、两份转写依据。这里只做转出，
 * 保持旧调用点的签名不变。
 */
function encodeWavPcm16(channels, sampleRate) {
  return audioEvidence.encodeWavPcm16(channels, sampleRate);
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

function noteFolderPath(value) {
  const parts = String(value ?? '').trim().replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..' || /[:*?"<>|\x00-\x1f]/.test(part) || /[. ]$/.test(part))) {
    throw new Error('笔记目录必须是库内相对路径');
  }
  return parts.join('/');
}

/* ============================ 课程笔记命名 ============================ */

/**
 * 分集归属策略。
 *
 * 一个多 P 的课程是"一篇总笔记"还是"每 P 一篇"，不是实现细节而是产品决策：
 *   - per-part：每个分P各自一篇。回看某集时上下文干净，但一门课会散成 N 个文件，
 *     复习时要在多篇之间跳；
 *   - per-course：同一 BV 号共用一篇，分P内容按顺序续写进同一篇。
 *     复习时一个文件读完一门课，但单集笔记会很长、定位要靠时间戳。
 *
 * 两种都合理，所以做成显式设置（默认 per-part：与既有 Vault 里的 P3/P4 现状一致，
 * 不能因为改默认值就把用户已有的多篇笔记变成孤儿）。
 */
const NOTE_GROUPING = Object.freeze({
  PER_PART: 'per-part',
  PER_COURSE: 'per-course',
});

/**
 * 笔记文件名模板里的可用占位符。
 * 刻意不提供日期/序号：文件名不稳定会导致同一门课每节课都新建一篇。
 */
const NOTE_NAME_PLACEHOLDERS = Object.freeze(['title', 'part', 'course']);

/** 文件名里不能出现的字符（Obsidian/Windows 共用一套）。 */
function safeFileName(value, { max = 80 } = {}) {
  return String(value ?? '')
    .replace(/[\\/:*?"<>|#^[\]]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    // 非法字符替换成 '-' 之后可能留下首尾或连续的连字符：
    // "a/b:c" → "a-b-c"，但 "a/b/" → "a-b-"。文件名末尾的 '-' 是噪声，收掉。
    .replace(/-{2,}/g, '-')
    .replace(/^[-. ]+|[-. ]+$/g, '')
    .slice(0, max)
    .replace(/[-. ]+$/, '') || '';
}

/**
 * 视频身份 → 课程（可跨分P）身份。
 *
 * `bilibili:BV1xx#p3` 的课程身份是 `bilibili:BV1xx`；
 * 库内视频没有分P概念，原样返回。
 */
function courseGroupKey(key) {
  const value = String(key || '');
  if (!value) return '';
  if (value.startsWith('vault:')) return value;
  return value.replace(/#p\d+$/, '');
}

/** 从身份里取分P号；没有分P返回 0。 */
function partNumberFromKey(key) {
  const m = /#p(\d+)$/.exec(String(key || ''));
  return m ? Number(m[1]) : 0;
}

/**
 * 生成课程笔记的文件名（不含 `.md`）。
 *
 * @param {{key:string, title:string}} input
 * @param {{template?:string, grouping?:string}} [options]
 * @returns {string}
 */
function noteNameFor({ key = '', title = '' } = {}, { template = '', grouping = NOTE_GROUPING.PER_PART } = {}) {
  const part = partNumberFromKey(key);
  const course = courseGroupKey(key);
  const values = {
    title: safeFileName(title, { max: 60 }) || '未命名课程',
    part: part ? `P${part}` : '',
    course: safeFileName(course.split(':').pop() || course, { max: 40 }),
  };

  const raw = String(template ?? '').trim();
  if (raw) {
    // 只替换已知占位符。未知占位符（用户拼错）**整条模板都不采用**：
    // 把它删掉会得到一个语义不明的文件名（"{{titel}} 课" → "课"），
    // 而按标题兜底至少还能从名字找回这门课。设置页在保存时也会拦一次。
    const unknown = [...raw.matchAll(/\{\{\s*([^}]*)\s*\}\}/g)]
      .some((m) => !NOTE_NAME_PLACEHOLDERS.includes(m[1].trim()));
    if (!unknown) {
      const filled = raw.replace(/\{\{\s*(title|part|course)\s*\}\}/g, (_, name) => values[name]);
      // 占位符替换成空串会留下孤立分隔符（"{{title}} · {{part}}" → "第1讲 ·"）。
      // 清理规则：把两侧都被清空的常见分隔符一起收掉，再交给 safeFileName。
      const cleaned = safeFileName(filled.replace(/\s*[·|\-–—/]\s*(?=$|\s*[·|\-–—/])/g, ' '));
      if (cleaned) return cleaned;
    }
  }

  // 自动追加课程号的条件是"这是多分P课程"，而不是"这个 key 里还带着 #pN"。
  //
  // 真机踩到的坑：调用方（noteTargetPath）在 per-course 下会把 key 换成抹掉 `#pN`
  // 的课程身份（因为绑定与命名要用同一个身份），于是 `part` 恒为空，
  // 这段分支永远不执行——两种归属算出同一个文件名，per-course 实际失效。
  // 判据改成看"课程身份与 key 是否相同"：不同说明这是分P，需要区分课程。
  const isPartOfCourse = part > 0 || course !== String(key || '');
  if (grouping === NOTE_GROUPING.PER_COURSE && isPartOfCourse) {
    return safeFileName(`${values.title} · ${values.course}`) || values.title;
  }
  return values.title;
}

/**
 * per-part 下，同一课程多个分P的**文件名去重**。
 *
 * 问题（真机实测）：B 站同一门课的分集标题常常一模一样（P3、P4 都叫"第三章 恒定电流"），
 * 只按标题命名会得到两个同名文件，后者被加 `(2)`——用户看到"课名.md"与"课名 (2).md"，
 * 无法分辨哪篇是哪一集。
 *
 * 为什么不在 `noteNameFor` 里无条件加 P 号：那会改变既有用户的文件名
 * （现在库里的 `P3 验证.md` 之类会全部变样），而这属于用户资产。
 * 只在**真的撞名**时才加，既有笔记不受影响，新建的分集才带 P 号。
 *
 * @param {string} base 已算好的目标路径（不含 .md）
 * @param {string} key 视频身份（含 #pN）
 * @param {(path:string)=>boolean} exists 该路径是否已被占用
 * @returns {string}
 */
function disambiguatePartName(base, key, exists) {
  if (typeof exists !== 'function' || !exists(`${base}.md`)) return base;
  const part = partNumberFromKey(key);
  if (!part) return base;   // 没有分P：交给调用方的 (2)(3) 逻辑
  const withPart = `${base} · P${part}`;
  return exists(`${withPart}.md`) ? base : withPart;
}

/**
 * 完整的库内路径（不含扩展名）。目录由调用方先用 noteFolderPath 校验。
 *
 * @param {{folder?:string, key:string, title:string}} input
 * @param {{template?:string, grouping?:string}} [options]
 */
function notePathFor({ folder = '', key = '', title = '' }, options = {}) {
  const dir = String(folder || '');
  const name = noteNameFor({ key, title }, options);
  return dir ? `${dir}/${name}` : name;
}

function upsertFullTranscript(raw, cues) {
  const source = String(raw ?? '');
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const rows = cues.slice().sort((a, b) => a.start - b.start)
    .map((cue) => `- **${formatTime(cue.start)}** ${String(cue.text || '').trim()}`);
  const lines = source.split(/\r?\n/);
  const fenced = fenceMask(lines);
  const headings = [];
  for (let index = 0; index < lines.length; index++) {
    if (fenced[index]) continue;
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[index]);
    if (match) headings.push({ index, depth: match[1].length, title: match[2] });
  }
  const section = headings.find(({ title }) => title === '全文');
  let output;
  if (section) {
    const end = headings.find(({ index, depth }) => index > section.index && depth <= section.depth)?.index ?? lines.length;
    output = [...lines.slice(0, section.index + 1), '', ...rows, '', ...lines.slice(end)].join(newline);
    if (end === lines.length && output && !output.endsWith(newline)) output += newline;
  } else {
    const body = source.replace(/\s+$/, '');
    output = `${body}${body ? newline + newline : ''}## 全文${newline}${newline}${rows.join(newline)}${newline}`;
  }
  return output;
}

function addDailyNoteLink(raw, link) {
  const title = '## 视频随堂笔记';
  const newline = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const fenced = fenceMask(lines);
  const frontmatterEnd = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  const start = lines.findIndex((line, index) => index > frontmatterEnd && !fenced[index] && line.trimEnd() === title);
  const item = `- ${link}`;
  if (start === -1) {
    const separator = !raw ? '' : raw.endsWith(newline + newline) ? '' : raw.endsWith(newline) ? newline : newline + newline;
    return raw + separator + [title, '', item, ''].join(newline);
  }
  let end = start + 1;
  while (end < lines.length && (fenced[end] || !/^#{1,2}\s/.test(lines[end]))) end++;
  if (lines.slice(start + 1, end).some((line, i) => !fenced[start + 1 + i] && line.trim() === item)) return raw;
  while (end > start + 1 && !lines[end - 1].trim()) end--;
  const itemLines = end === start + 1 ? ['', item] : [item];
  if (end === lines.length || lines[end].trim()) itemLines.push('');
  lines.splice(end, 0, ...itemLines);
  return lines.join(newline);
}

const DEFAULT_TIMESTAMP_TEMPLATE = '**{{time}}** [跳转]({{url}})';
function timestampHead(template, second, url) {
  const time = formatTime(second);
  if (!url) return `- **${time}**`;
  const value = String(template || DEFAULT_TIMESTAMP_TEMPLATE).trim();
  if (!value.startsWith('**{{time}}**') || /[\r\n<>]/.test(value)) throw new Error('时间模板必须以 **{{time}}** 开头，且仅允许一行');
  const safeUrl = url.replace(/[()\s]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return '- ' + value.replaceAll('{{time}}', () => time).replaceAll('{{seconds}}', () => String(Math.floor(second))).replaceAll('{{url}}', () => safeUrl);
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

  // 付费课程（pugv）：整季与单集必须有不同身份，且只接受官方 Bilibili 域名。
  const cheesePathValue = cheesePath(base);
  const cheese = new RegExp('^/cheese/play/(ss|ep)([0-9]+)', 'i').exec(cheesePathValue);
  if (cheese && (cheese[0] === cheesePathValue || cheese[0] + '/' === cheesePathValue)) {
    return 'bilibili:cheese:' + cheese[1].toLowerCase() + cheese[2];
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
 * 只从官方 Bilibili 播放域名提取付费课程播放路径。
 * videoKey 与播放器 URL allowlist 必须共享相同的主机/路径边界。
 */
function cheesePath(raw) {
  try {
    const url = new URL(String(raw || ''));
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
    if (!['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(host)) return '';
    return url.pathname;
  } catch (_) {
    return '';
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
  spliceEntry,
  upsertEntry,
  upsertManagedEntry,
  withoutPreviewTimeline,
  ensureManagedSection,
  removeBlocks,
  splitBlockText,
  fenceMask,
  sliceSubtitle,
  dedupeCues,
  keepLast,
  sanitizeModelText,
  buildNoteEvidenceText,
  normalizeNoteMath,
  encodeWavPcm16,
  cleanSourceUrl,
  timestampUrl,
  timestampHead,
  noteFolderPath,
  NOTE_GROUPING,
  NOTE_NAME_PLACEHOLDERS,
  safeFileName,
  courseGroupKey,
  partNumberFromKey,
  noteNameFor,
  notePathFor,
  disambiguatePartName,
  addDailyNoteLink,
  upsertFullTranscript,
  DEFAULT_TIMESTAMP_TEMPLATE,
  VM_MARK,
  legacyNoteMarkers,
  NOTE_HEADING,
  RE_HEAD_BOLD,
  RE_HEAD_MX,
};
, 'i').exec(cheesePath(base));
  if (cheese) return `bilibili:cheese:${cheese[1].toLowerCase()}${cheese[2]}`;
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
 * 只从官方 Bilibili 播放域名提取付费课程播放路径。
 * videoKey 与播放器 URL allowlist 必须共享相同的主机/路径边界。
 */
function cheesePath(raw) {
  try {
    const url = new URL(String(raw || ''));
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
    if (!['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(host)) return '';
    return url.pathname;
  } catch (_) {
    return '';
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
  spliceEntry,
  upsertEntry,
  upsertManagedEntry,
  withoutPreviewTimeline,
  ensureManagedSection,
  removeBlocks,
  splitBlockText,
  fenceMask,
  sliceSubtitle,
  dedupeCues,
  keepLast,
  sanitizeModelText,
  buildNoteEvidenceText,
  normalizeNoteMath,
  encodeWavPcm16,
  cleanSourceUrl,
  timestampUrl,
  timestampHead,
  noteFolderPath,
  NOTE_GROUPING,
  NOTE_NAME_PLACEHOLDERS,
  safeFileName,
  courseGroupKey,
  partNumberFromKey,
  noteNameFor,
  notePathFor,
  disambiguatePartName,
  addDailyNoteLink,
  upsertFullTranscript,
  DEFAULT_TIMESTAMP_TEMPLATE,
  VM_MARK,
  legacyNoteMarkers,
  NOTE_HEADING,
  RE_HEAD_BOLD,
  RE_HEAD_MX,
};
, 'i').exec(cheesePath(base));
  if (cheese) return `bilibili:cheese:${cheese[1].toLowerCase()}${cheese[2]}`;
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
 * 只从官方 Bilibili 播放域名提取付费课程播放路径。
 * videoKey 与播放器 URL allowlist 必须共享相同的主机/路径边界。
 */
function cheesePath(raw) {
  try {
    const url = new URL(String(raw || ''));
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
    if (!['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(host)) return '';
    return url.pathname;
  } catch (_) {
    return '';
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
  spliceEntry,
  upsertEntry,
  upsertManagedEntry,
  withoutPreviewTimeline,
  ensureManagedSection,
  removeBlocks,
  splitBlockText,
  fenceMask,
  sliceSubtitle,
  dedupeCues,
  keepLast,
  sanitizeModelText,
  buildNoteEvidenceText,
  normalizeNoteMath,
  encodeWavPcm16,
  cleanSourceUrl,
  timestampUrl,
  timestampHead,
  noteFolderPath,
  NOTE_GROUPING,
  NOTE_NAME_PLACEHOLDERS,
  safeFileName,
  courseGroupKey,
  partNumberFromKey,
  noteNameFor,
  notePathFor,
  disambiguatePartName,
  addDailyNoteLink,
  upsertFullTranscript,
  DEFAULT_TIMESTAMP_TEMPLATE,
  VM_MARK,
  legacyNoteMarkers,
  NOTE_HEADING,
  RE_HEAD_BOLD,
  RE_HEAD_MX,
};
, 'i').exec(cheesePath(base));
  if (cheese) return `bilibili:cheese:${cheese[1].toLowerCase()}${cheese[2]}`;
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
 * 只从官方 Bilibili 播放域名提取付费课程播放路径。
 * videoKey 与播放器 URL allowlist 必须共享相同的主机/路径边界。
 */
function cheesePath(raw) {
  try {
    const url = new URL(String(raw || ''));
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
    if (!['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(host)) return '';
    return url.pathname;
  } catch (_) {
    return '';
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
  spliceEntry,
  upsertEntry,
  upsertManagedEntry,
  withoutPreviewTimeline,
  ensureManagedSection,
  removeBlocks,
  splitBlockText,
  fenceMask,
  sliceSubtitle,
  dedupeCues,
  keepLast,
  sanitizeModelText,
  buildNoteEvidenceText,
  normalizeNoteMath,
  encodeWavPcm16,
  cleanSourceUrl,
  timestampUrl,
  timestampHead,
  noteFolderPath,
  NOTE_GROUPING,
  NOTE_NAME_PLACEHOLDERS,
  safeFileName,
  courseGroupKey,
  partNumberFromKey,
  noteNameFor,
  notePathFor,
  disambiguatePartName,
  addDailyNoteLink,
  upsertFullTranscript,
  DEFAULT_TIMESTAMP_TEMPLATE,
  VM_MARK,
  legacyNoteMarkers,
  NOTE_HEADING,
  RE_HEAD_BOLD,
  RE_HEAD_MX,
};
