'use strict';

/**
 * 安全整理：模型只能提议"删哪句、怎么分章"，正文由本地搬移。
 *
 * 这个模块是什么：整理建议的解析、唯一性校验、应用与校验门。
 *
 * 关键数据流：原文 → buildOrganizeRequest → 模型返回 JSON 建议
 * → parseOrganizePlan → 精确子串定位（必须唯一）→ applyOrganizePlan
 * → validateOrganize → 通过才写回。
 *
 * 不可违反的约束：
 *   - 模型不产出任何新正文。只允许 deletions 与 chapters。
 *   - deletions.exact 必须在原文中**唯一出现**；出现 0 次或多次都拒绝该条。
 *     只判断 includes() 是不够的——两处相同定义时无法知道该删哪一处。
 *   - 任一校验门失败即整批拒绝，原文不动。
 *   - 用户手写段落（不归本插件所有）永不参与删除。
 */

const { createHash } = require('node:crypto');

const digestOf = (text) => createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex');

/** 统计精确出现次数。用于唯一性校验，不能用 indexOf 代替。 */
function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length || 1;
    if (count > 1) return count;
  }
  return count;
}

/**
 * 校验整理建议。
 * @returns {{ok:boolean, accepted:Array, rejected:Array<{field:string,reason:string}>}}
 */
function validatePlan(raw, plan, { ownedText = null } = {}) {
  const rejected = [];
  const accepted = [];

  if (!plan || typeof plan !== 'object') {
    return { ok: false, accepted, rejected: [{ field: 'plan', reason: 'NOT_OBJECT' }] };
  }
  const deletions = Array.isArray(plan.deletions) ? plan.deletions : [];
  const chapters = Array.isArray(plan.chapters) ? plan.chapters : [];

  for (const [i, deletion] of deletions.entries()) {
    const field = `deletions[${i}]`;
    const exact = String(deletion?.exact ?? '');
    if (!exact.trim()) { rejected.push({ field, reason: 'EMPTY' }); continue; }
    const hits = countOccurrences(raw, exact);
    if (hits === 0) { rejected.push({ field, reason: 'MATCH_NOT_FOUND' }); continue; }
    if (hits > 1) { rejected.push({ field, reason: 'MATCH_NOT_UNIQUE' }); continue; }
    // 用户手写内容不做删除；所有权不明时保留
    if (ownedText && !ownedText.includes(exact)) {
      rejected.push({ field, reason: 'NOT_OWNED_BY_PLUGIN' });
      continue;
    }
    if (deletion.segmentId !== undefined && !deletion.segmentId) {
      rejected.push({ field, reason: 'EMPTY_SEGMENT_ID' });
      continue;
    }
    accepted.push({ exact, segmentId: deletion.segmentId ?? null, reason: String(deletion.reason || '').slice(0, 120) });
  }

  for (const [i, chapter] of chapters.entries()) {
    const field = `chapters[${i}]`;
    const title = String(chapter?.title ?? '').trim();
    if (!title) { rejected.push({ field, reason: 'EMPTY_TITLE' }); continue; }
    if (/[\r\n<>]/.test(title)) { rejected.push({ field, reason: 'INVALID_TITLE' }); continue; }
    const sections = Array.isArray(chapter?.sections) ? chapter.sections.map(String) : [];
    if (!sections.length) { rejected.push({ field, reason: 'NO_SECTIONS' }); continue; }
    accepted.push({ title: title.slice(0, 80), sections });
  }

  // 没有任何可执行建议时不算成功，避免"看起来整理过"
  if (!accepted.length) {
    return { ok: false, accepted, rejected: [...rejected, { field: 'plan', reason: 'NO_ACTIONABLE_SUGGESTION' }] };
  }
  return { ok: true, accepted, rejected };
}

/**
 * 应用已校验的删除项。从后往前删，避免索引失效。
 * 只接受经 validatePlan 放行的 exact 字符串。
 */
function applyDeletions(text, deletions) {
  let out = String(text);
  const ordered = [...deletions].sort((a, b) => out.lastIndexOf(b.exact) - out.lastIndexOf(a.exact));
  for (const deletion of ordered) {
    const index = out.indexOf(deletion.exact);
    if (index < 0) continue;
    // 二次确认唯一性：应用前再查一次
    if (countOccurrences(out, deletion.exact) !== 1) continue;
    // 连同该句独占的整行一起清理，避免残留孤立的空行
    let start = index;
    while (start > 0 && out[start - 1] !== '\n') start -= 1;
    let end = index + deletion.exact.length;
    while (end < out.length && out[end] !== '\n') end += 1;
    const lineHadOnlyThis = out.slice(start, index).trim() === '' && out.slice(index + deletion.exact.length, end).trim() === '';
    if (lineHadOnlyThis) end += 1; // 吃掉行尾换行
    out = out.slice(0, start) + out.slice(end);
  }
  return out.replace(/\n{3,}/g, '\n\n');
}

/**
 * 整理结果校验门。数值只是门槛，不是充分条件——
 * 最终仍需人工在差异预览里确认。
 */
function validateOrganize(before, after, { maxCharDeltaRatio = 0.1 } = {}) {
  const beforeText = String(before || '');
  const afterText = String(after || '');
  const reasons = [];

  if (!afterText.trim()) reasons.push('结果为空');

  const beforeChars = beforeText.replace(/\s/g, '').length;
  const afterChars = afterText.replace(/\s/g, '').length;
  if (beforeChars > 0) {
    const ratio = Math.abs(afterChars - beforeChars) / beforeChars;
    if (ratio > maxCharDeltaRatio) reasons.push(`字数变化 ${(ratio * 100).toFixed(1)}% 超过 ${(maxCharDeltaRatio * 100).toFixed(0)}%`);
  }

  const count = (text, re) => (text.match(re) || []).length;
  const anchorsBefore = count(beforeText, /^- \*\*\d{1,2}:\d{2}/gm);
  const anchorsAfter = count(afterText, /^- \*\*\d{1,2}:\d{2}/gm);
  if (anchorsAfter !== anchorsBefore) reasons.push(`时间锚数量从 ${anchorsBefore} 变为 ${anchorsAfter}`);

  const mathBefore = count(beforeText, /\$\$/g);
  const mathAfter = count(afterText, /\$\$/g);
  if (mathAfter !== mathBefore) reasons.push(`公式块数量从 ${mathBefore} 变为 ${mathAfter}`);

  // 历史行序不得被改写
  const beforeLines = beforeText.split('\n').filter((l) => l.trim());
  const afterLines = afterText.split('\n').filter((l) => l.trim());
  let cursor = 0;
  for (const line of afterLines) {
    if (cursor < beforeLines.length && line === beforeLines[cursor]) cursor += 1;
  }
  const preserved = beforeLines.length ? cursor / beforeLines.length : 1;
  if (preserved < 0.9) reasons.push(`既有行保留率仅 ${(preserved * 100).toFixed(0)}%`);

  return { ok: reasons.length === 0, reasons, preservedRatio: preserved, beforeDigest: digestOf(beforeText), afterDigest: digestOf(afterText) };
}

/** 差异预览：给用户看的"准备删什么"。 */
function buildDiffPreview(before, deletions) {
  return deletions.map((deletion) => {
    const index = String(before).indexOf(deletion.exact);
    const context = index >= 0
      ? String(before).slice(Math.max(0, index - 40), index + deletion.exact.length + 40).replace(/\n/g, ' ')
      : '';
    return {
      exact: deletion.exact,
      segmentId: deletion.segmentId,
      reason: deletion.reason,
      context,
    };
  });
}

module.exports = { countOccurrences, validatePlan, applyDeletions, validateOrganize, buildDiffPreview, digestOf };
