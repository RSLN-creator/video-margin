'use strict';
/**
 * Merge review claims by topic and summarize only when the configured limit is exceeded.
 *
 * A real CET note contained 39 review blocks in roughly 30,000 characters. Each item
 * carried useful uncertainty (missing question context, questionable ASR, or an
 * obscured frame), but expanding every item inline interrupted revision.
 *
 * Invariants:
 * - This is a presentation-only merge; claim content and order must remain intact.
 * - Keep all items below the limit. Summarize only after the limit is exceeded.
 */

const DEFAULT_MAX = 12;

function topicKey(claim) {
  const text = String(claim || '').replace(/\s+/g, '');
  // Use the first 10 characters as a topic key; short review claims usually lead with their subject.
  // Remove trailing numbering and punctuation so numbered copies of the same claim share a topic key.
  const normalized = text.replace(/[0-9０-９]+$/, '').replace(/[、。，；：]$/, '');
  return normalized.slice(0, 10);
}

/**
 * @param {Array<{claim:string, impact?:string, verificationHint?:string}>} claims
 * @param {{max?:number}} [options]
 * @returns {Array<object>}
 */
function mergeUncertainClaims(claims, { max = DEFAULT_MAX } = {}) {
  const list = (Array.isArray(claims) ? claims : []).filter((c) => c && String(c.claim || '').trim());
  if (list.length <= max) return list.slice();

  const groups = new Map();
  for (const claim of list) {
    const key = topicKey(claim.claim);
    if (!groups.has(key)) {
      groups.set(key, { ...claim, _count: 1 });
    } else {
      const merged = groups.get(key);
      merged._count += 1;
    }
  }
  const mergedList = [...groups.values()].map((item) => {
    if (item._count <= 1) return item;
    return { ...item, claim: `${String(item.claim).trim()}（同类共 ${item._count} 处）` };
  });

  if (mergedList.length <= max) return mergedList;
  const kept = mergedList.slice(0, max);
  const rest = mergedList.length - max;
  kept.push({
    claim: `另有 ${rest} 处同类疑点未逐条列出，已在正文以〔未核实〕标出`,
    impact: '不影响正文阅读，需要时按标记回看',
    verificationHint: '在正文搜索〔未核实〕逐条核对',
  });
  return kept;
}

module.exports = { mergeUncertainClaims, DEFAULT_MAX };
