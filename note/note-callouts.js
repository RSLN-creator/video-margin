'use strict';
/**
 * 笔记级待核实合并：整篇只保留一条「待核实」callout，做同主题合并与上限汇总。
 *
 * 真机实测：单段合并只作用于该段的 0–2 条；一篇模电笔记累计 26 个块、四级 39 个，
 * 逐条铺开仍会打断复习，所以必须在整篇层面收拢。
 *
 * 约束：
 *   - 只动 callout 及其 `> - ` 条目，正文一个字不改；
 *   - 保留一条 callout，放在最后一个 callout 的位置；
 *   - 条目去重；超过上限时交给 mergeUncertainClaims 合并/汇总。
 */

const CALLOUT_RE = /^> \[!question\]-\s*待核实\s*$/;
const ITEM_RE = /^>\s*-\s*(.+)$/;

function collect(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  const items = [];
  let insertAt = -1;
  let inCallout = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (CALLOUT_RE.test(trimmed)) {
      inCallout = true;
      insertAt = kept.length;
      continue;
    }
    if (inCallout) {
      const item = ITEM_RE.exec(trimmed);
      if (item) { items.push(item[1].trim()); continue; }
      if (!trimmed) continue; // callout 后的空行一并吞掉
      inCallout = false;      // 遇到正文，callout 结束
    }
    kept.push(line);
  }
  return { kept, items, insertAt };
}

/**
 * @param {string} markdown
 * @param {{max?:number, title?:string}} [options]
 * @returns {string}
 */
function mergeNoteCallouts(markdown, { max = 12, title = '待核实' } = {}) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  if (!text.includes('[!question]')) return text;

  const { kept, items, insertAt } = collect(text);
  if (!items.length) return text;

  const seen = new Set();
  const unique = [];
  for (const item of items) {
    const key = item.replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }

  const { mergeUncertainClaims } = require('./uncertain-merge');
  const merged = mergeUncertainClaims(unique.map((claim) => ({ claim })), { max });
  const block = [`> [!question]- ${title}`, ...merged.map((row) => `> - ${row.claim}`)];
  const at = Math.min(Math.max(insertAt, 0), kept.length);
  const out = [...kept.slice(0, at), ...block, ...kept.slice(at)];
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

module.exports = { mergeNoteCallouts };
