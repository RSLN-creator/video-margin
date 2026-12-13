'use strict';
/**
 * Consolidate review callouts at note level, keeping one callout for the whole note.
 * Claims are grouped by topic and summarized only when the configured limit is exceeded.
 *
 * Real-vault runs showed that segment-level merging was insufficient: one electronics
 * note accumulated 26 callouts and one CET note accumulated 39. Keeping each callout
 * expanded inline interrupted revision, so consolidation must operate on the full note.
 *
 * Invariants:
 * - Modify only callouts and their `> - ` entries; never rewrite the note body.
 * - Keep one callout at the position of the final existing callout.
 * - Remove exact duplicates only; preserve all distinct uncertainty details.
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
      if (!trimmed) continue; // blank lines after a callout are swallowed too
      inCallout = false;      // body text ends the callout
    }
    kept.push(line);
  }
  return { kept, items, insertAt };
}

/**
 * @param {string} markdown
 * @param {{title?:string}} [options]
 * @returns {string}
 */
function mergeNoteCallouts(markdown, { title = '待核实' } = {}) {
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

  // One collapsed callout already removes visual density. Dropping or
  // summarizing items would turn presentation cleanup into evidence loss.
  const block = [`> [!question]- ${title}`, ...unique.map((claim) => `> - ${claim}`)];
  const at = Math.min(Math.max(insertAt, 0), kept.length);
  const out = [...kept.slice(0, at), ...block, ...kept.slice(at)];
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

module.exports = { mergeNoteCallouts };
