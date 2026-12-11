'use strict';
/**
 * 待核实合并：同主题合并 + 超出上限压成一条汇总。
 *
 * 真实问题（库内四级笔记）：一篇 30k 字笔记出现 39 个待核实块，平均每 800 字一个。
 * 每条本身都有价值（题干缺失、ASR 存疑、画面遮挡），但逐条铺开会打断复习。
 *
 * 约束：
 *   - 只做展示层合并，不改 claim 内容与顺序；合并不丢信息，只注明"同类共 N 处"。
 *   - 上限内不动；超上限才汇总，避免"永远只有一条"这种过度压缩。
 */

const DEFAULT_MAX = 12;

function topicKey(claim) {
  const text = String(claim || '').replace(/\s+/g, '');
  // 用前 10 个字做主题键：中文短句里开头往往就是主题（题干/字幕/画面/年份…）。
  // 去掉尾部序号与标点，避免“同一句 + 不同编号”被当成不同主题。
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
