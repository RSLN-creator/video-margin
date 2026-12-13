'use strict';
/*
 * Video Margin — pure logic layer.
 *
 * This module has no Obsidian, DOM, or Electron dependencies and can be tested
 * directly with Node.js. build.cjs inlines it into main.js because Obsidian
 * plugins do not support relative require() paths for bundled modules.
 */

const audioEvidence = require('./domain/audio-evidence');

/** Format seconds as mm:ss, or h:mm:ss when the duration is at least one hour. */
function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`;
}

/** Parse mm:ss, h:mm:ss, or a plain seconds value. */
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
 * Identify plugin-managed entries while preserving compatibility with two note formats:
 * - MX-native entries: an image embed followed by a timestamped link.
 * - Video Margin entries: a bold timestamp and jump link, optionally marked with <!-- vm -->.
 *
 * Prefer the Video Margin format (bold mm:ss) before the MX format (linked mm:ss).
 */
const VM_MARK = '<!-- vm -->';
const VM_MARK_SUFFIX = /(?: +·)? +(?:\\)?<!-- vm -->(?: +(?:\\)?<!-- vm-segment:([a-f0-9]{16}-\d+-\d+) -->)?[ \t]*$/;
const NOTE_HEADING = '## 随堂笔记';

const RE_HEAD_BOLD = /^\s*-\s+\*\*((?:\d+:)?\d{1,2}:\d{2})\*\*/;
const RE_HEAD_MX = /^\s*-\s+!\[[^\]]*\]\([^)]*\)\s*\[((?:\d+:)?\d{1,2}:\d{2})\]/;
// Also accept timestamp-only links such as - [15:55](url).
const RE_HEAD_LINK = /^\s*-\s+(?:\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)|\[((?:\d+:)?\d{1,2}:\d{2})\])/;

/**
 * Scan Markdown fence state and return whether each line is inside a code block.
 *
 * This must run before managed-entry parsing. The prompt itself teaches the model
 * to output "- **mm:ss**", and users may copy examples into fenced code blocks.
 * Without fence awareness, an example could be mistaken for a managed entry and
 * reordered, splitting the user's code block.
 *
 * Support both backtick and tilde fences. A closing fence must use the same
 * character and be at least as long as the opening fence (CommonMark behavior).
 *
 * @returns {boolean[]} One flag per source line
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
      // A closing fence must use the same character, be at least as long as the opening fence, and contain no trailing content.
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
 * Parse blocks of entries managed by this plugin from Markdown.
 *
 * Boundary rules are intentionally strict because this function may rewrite user notes:
 * - Header lines: Video Margin timestamps, MX image entries, or timestamp-only links.
 * - Block body: only indented continuation lines immediately following the header.
 * - Blank lines and unindented lines are outside the block.
 *
 * This prevents handwritten paragraphs, headings, and tables from entering a
 * managed range and being replaced.
 *
 * @returns {{blocks: Array, lines: string[]}} Each block includes start/end/bodyEnd and managed ranges.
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
    // Consume only indented continuation lines that belong to the current list item.
    // A managed item may contain one blank line between the instructor explanation and the student's note.
    // The blank line belongs to the block only when another indented continuation follows it.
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
      // Only Video Margin's own - **mm:ss** header is eligible for reorganization or replacement.
      managed: h.kind === 'bold',
      text: lines.slice(h.start, bodyEnd).join('\n'),
    };
  });

  return { blocks, lines, fenced };
}

/**
 /** Indent an entry body by two spaces so it is a continuation of the preceding list item. */
 * Preserve blank lines as paragraph separators so the instructor's explanation and the student's note remain distinct.
 * Collapse repeated blank lines and remove leading/trailing blank lines.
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
 * Replace lines in [start, end) with one new entry and keep exactly one blank line between the entry and surrounding content.
 * All write paths share this formatter so newline behavior remains consistent.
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
 * Upsert one entry in chronological order.
 *
 * Modify only the lines owned by the current managed block; never rebuild the entire region between the first and last entries.
 * Rebuilding that region would delete handwritten paragraphs, headings, and tables placed between entries.
 * This is a high-impact failure because the deletion would be silent.
 *
 @param {string} body Existing note body
 @param {number} atSec Timestamp in seconds
 @param {string} markdown Entry body
 @param {{head:string}} opts Complete entry header line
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
  // Keep one blank line between the header and body so Obsidian renders the item as a title followed by two paragraphs.
  // Without this blank line, the instructor and student paragraphs would render as one block.
  const newLines = [head, '', ...indentBody(markdown)];
  const { blocks, lines } = scanBlocks(src);

  if (blocks.length === 0) {
    const trimmed = src.replace(/\s+$/, '');
    const out = trimmed ? `${trimmed}\n\n${newLines.join('\n')}\n` : `${newLines.join('\n')}\n`;
    return { text: out, created: true, replaced: false };
  }

  // 1. If a Video Margin entry already exists at this second, replace only that entry's lines.
  const hit = !opts.insertOnly && blocks.find((b) => b.managed && (opts.id
    ? lines[b.start].includes(`<!-- vm-segment:${opts.id} -->`)
    : Math.abs(b.sec - atSec) < 1));
  if (hit) {
    const out = spliceEntry(lines, hit.start, hit.bodyEnd, newLines);
    return { text: out.join('\n'), created: false, replaced: true, hitSec: hit.sec };
  }

  // 2. If an MX manual screenshot exists at the same second, insert after it and never overwrite the screenshot.
  const sameSec = blocks.find((b) => Math.abs(b.sec - atSec) < 1);
  if (sameSec) {
    const out = spliceEntry(lines, sameSec.bodyEnd, sameSec.bodyEnd, newLines);
    return { text: out.join('\n'), created: true, replaced: false };
  }

  // 3. Insert before the first later entry to preserve timeline order.
  const anchor = blocks.find((b) => b.sec > atSec + 0.5);
  if (anchor) {
    const out = spliceEntry(lines, anchor.start, anchor.start, newLines);
    return { text: out.join('\n'), created: true, replaced: false };
  }

  // 4. When the timestamp is later than all existing entries, append after the last block.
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
 * Ensure the note contains a dedicated managed lesson-notes section.
 *
 * Insert it using this priority order:
 * 1. If a heading with the target name already exists, leave the note unchanged.
 * 2. If managed entries exist, insert the heading before the first one.
 * 3. If the note contains an iframe or cover image, insert after the last media embed.
 * 4. Otherwise, insert immediately after the frontmatter.
 *
 * Leave one blank line before and after the heading so it does not run into an iframe.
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
 * Remove only the lines belonging to the specified blocks.
 *
 * Reorganization first removes plugin-managed blocks, then inserts the merged
 * result in chronological order. Never modify any line outside the target blocks.
 *
 * @param {Array<{start:number,bodyEnd:number}>} targets Targets sorted by start offset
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

/** Split a block into its header line and body. */
function splitBlockText(text) {
  const ls = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const head = ls.shift() || '';
  const body = ls.map((l) => l.replace(/^\s{2}/, '')).join('\n').trim();
  return { head, body };
}

/** Select and merge subtitle cues overlapping the [from, to] window. */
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

/** Keep at most the last max items in an array. */
function keepLast(arr, max) {
  const m = Math.max(0, max | 0);
  if (!Array.isArray(arr) || arr.length <= m) return arr || [];
  return arr.slice(arr.length - m);
}

/** Sanitize model output before it becomes a managed entry. */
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
 /** Convert Float32 samples to 16-bit PCM WAV (DeepSeek ASR accepts WAV/Ogg). */
 *
 * The implementation lives in domain/audio-evidence.encodeWavPcm16. Keep byte output identical between old and new paths so the same audio does not produce different durations or transcript evidence.
 Use identical encoded bytes so the same audio segment cannot produce different durations or transcript evidence.
 Keep the legacy call signature unchanged for existing callers.
 */
function encodeWavPcm16(channels, sampleRate) {
  return audioEvidence.encodeWavPcm16(channels, sampleRate);
}

/** Extract a navigable Bilibili URL from a webview URL, removing tracking parameters. */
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
 /** Build a jump URL containing the requested playback time. */
 * Use searchParams.set rather than manual concatenation; an existing t parameter could otherwise be duplicated and the browser may honor the first value.
 // Manual concatenation can create ?t=146&t=955; browsers may honor the first value and seek to the wrong time.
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

/* ============================ Course note naming ============================ */

/**
 /** Part-ownership strategy for multi-part courses. */
 *
 * Choosing one note for the whole course or one note per part is a product decision, not merely an implementation detail.
 * - per-part: one note per part. Each note has focused context, but a course is split across multiple files.
 *   Reviewing the whole course requires moving between those files.
 * - per-course: all parts for the same BV ID share one note and append in playback order.
 *   A single file covers the course, but can become long and relies on timestamps for navigation.
 *
 * Both approaches are valid, so expose an explicit setting.
 * Default to per-part to preserve existing vault behavior; changing the default must not orphan users' existing part notes.
 */
const NOTE_GROUPING = Object.freeze({
  PER_PART: 'per-part',
  PER_COURSE: 'per-course',
});

/**
 /** Supported placeholders for note filename templates. */
 * Do not include date or sequence placeholders; unstable names would create a new note for every session of the same course.
 */
const NOTE_NAME_PLACEHOLDERS = Object.freeze(['title', 'part', 'course']);

/** Characters that are invalid in filenames on both Obsidian and Windows. */
function safeFileName(value, { max = 80 } = {}) {
  return String(value ?? '')
    .replace(/[\\/:*?"<>|#^[\]]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    // Replacing invalid characters with hyphens may leave leading, trailing, or repeated separators.
    // For example, a/b:c becomes a-b-c, while a/b/ becomes a-b-; trim trailing noise.
    .replace(/-{2,}/g, '-')
    .replace(/^[-. ]+|[-. ]+$/g, '')
    .slice(0, max)
    .replace(/[-. ]+$/, '') || '';
}

/**
 /** Convert a part-level media identity into its course-level identity. */
 *
 * A course identity removes the part suffix, e.g. bilibili:BV1xx#p3 becomes bilibili:BV1xx.
 * Local vault videos have no part suffix and are returned unchanged.
 */
function courseGroupKey(key) {
  const value = String(key || '');
  if (!value) return '';
  if (value.startsWith('vault:')) return value;
  return value.replace(/#p\d+$/, '');
}

/** Extract the part number from an identity; return zero when no part is present. */
function partNumberFromKey(key) {
  const m = /#p(\d+)$/.exec(String(key || ''));
  return m ? Number(m[1]) : 0;
}

/**
 /** Generate a course-note filename without the .md extension. */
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
    // Replace only supported placeholders. If the template contains an unknown placeholder, reject the entire template.
    // Removing an unknown token could produce a misleading filename; falling back to the video title is safer.
    // The settings UI also validates the template before saving.
    const unknown = [...raw.matchAll(/\{\{\s*([^}]*)\s*\}\}/g)]
      .some((m) => !NOTE_NAME_PLACEHOLDERS.includes(m[1].trim()));
    if (!unknown) {
      const filled = raw.replace(/\{\{\s*(title|part|course)\s*\}\}/g, (_, name) => values[name]);
      // Replacing a placeholder with an empty string can leave an orphaned separator.
      // Remove common separators left empty on either side, then pass the result to safeFileName.
      const cleaned = safeFileName(filled.replace(/\s*[·|\-–—/]\s*(?=$|\s*[·|\-–—/])/g, ' '));
      if (cleaned) return cleaned;
    }
  }

  // Append a part number when the media identity belongs to a multi-part course, not merely when the current key contains #pN.
  //
  // In per-course mode, noteTargetPath() passes the course identity without #pN because binding and naming share a key.
  // That made the part number appear empty and skipped this branch, causing both ownership strategies to generate the same filename.
  // This would make both ownership strategies resolve to the same filename and disable per-course naming.
  // Determine multi-part membership by comparing the course identity with the original key.
  const isPartOfCourse = part > 0 || course !== String(key || '');
  if (grouping === NOTE_GROUPING.PER_COURSE && isPartOfCourse) {
    return safeFileName(`${values.title} · ${values.course}`) || values.title;
  }
  return values.title;
}

/**
 /** Resolve filename collisions between parts of the same course in per-part mode. */
 *
 * Bilibili parts often share identical titles; naming only by title would create a generic (2) suffix that does not tell the user which part a note contains.
 * The resulting filenames would be indistinguishable from the user's perspective.
 * The generic suffix does not identify which part a note belongs to.
 *
 * Do not append a part number unconditionally in noteNameFor(): that would rename existing user files.
 * Renaming existing files such as P3 validation notes would modify user-owned assets.
 * Add the part number only when a collision actually occurs, leaving existing notes unchanged.
 *
 @param {string} base Resolved destination path without the .md extension
 @param {string} key Media identity including the #pN suffix
 @param {(path:string)=>boolean} exists Returns whether the path is already occupied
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
 * Return a full vault-relative path without the extension; the caller validates the directory with noteFolderPath().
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

/* ============================ Credentials and preflight ============================ */

/**
 /** Resolve the active API key. */
 * Prefer SecretStorage; use plaintext only as a one-time migration source for legacy settings.
 * @param {{secret?:string, legacy?:string}} src
 @returns {string|null} Trimmed key, or null when none is available
 */
function resolveKey(src) {
  const s = String((src && src.secret) || '').trim();
  if (s) return s;
  const l = String((src && src.legacy) || '').trim();
  if (l) return l;
  return null;
}

/**
 * Mask a displayed key by exposing only its first three and last four characters.
 * Mask short values completely; otherwise a 13-character key could reveal seven real characters.
 * This reveals more than a fully masked value.
 */
function maskKey(key) {
  const k = String(key == null ? '' : key).trim();
  if (!k) return '';
  if (k.length < 24) return '•'.repeat(8);
  return `${k.slice(0, 3)}${'•'.repeat(8)}${k.slice(-4)}`;
}

/**
 * Run preflight before follow starts so configuration errors are reported immediately rather than after the first capture interval.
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
 /** Interpolate refraction strength with easing for interactive transitions. */
 * Pointer enters -> increase intensity; pointer down -> increase it further; pointer up -> ease back.
 @param {number} from Starting strength
 @param {number} to Target strength
 @param {number} t Progress from 0 to 1
 @param {{min?:number, max?:number}} bounds Clamp range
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
 /** Convert errors into short toolbar codes; never expose API-key text or full server responses in the UI. */
 *
 * Classify by HTTP status first and use response text only as a fallback.
 * Matching text first could misclassify HTTP 500 upstream 401 as an invalid key and direct users to replace a valid credential.
 * Do not tell the user to replace a valid key because an upstream response contains a misleading status string.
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
 /** Build a stable video identifier for matching a video to its note. */
 *
 * Keep the Bilibili part suffix: P1 and P2 under the same BV ID are different content and must not overwrite one another.
 * Earlier versions removed the part suffix and wrote every part of a collection into the same note.
 * Preserve query parameters that distinguish content on other platforms and remove tracking-only parameters.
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

  // Bilibili paid courses (Cheese/PUGV) must retain the bilibili: identity prefix.
  // Anchor both host and exact playback path; arbitrary hosts must not enter the subtitle pipeline.
  try {
    const parsed = new URL(base);
    if (['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(parsed.hostname)
      && !parsed.username && !parsed.password && !parsed.port) {
      const cheese = /^\/cheese\/play\/(ss|ep)(\d+)\/?$/i.exec(parsed.pathname);
      if (cheese) return `bilibili:cheese:${cheese[1].toLowerCase()}${cheese[2]}`;
    }
  } catch (_) { /* keep the existing generic URL fallback */ }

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
 /** Return a relaxed matching key with the part suffix removed, identifying the same course/video. */
 * Use this to find an existing course-level note across parts; verify the full videoKey before writing.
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
