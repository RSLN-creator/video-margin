'use strict';

/**
 * @role 跟随阶段的上下文策略：决定回传多少"已写入正文"，而不是每次全量注入。
 * @flow Markdown → `## 随堂笔记` 正文 → 段落 → 最近 N 段（含字符预算）→ buildContextView 的 recentBody 选项（最终进入 prompt 的 contextView）。
 * @invariant 只读 `## 随堂笔记` 正文；frontmatter、其它小节与 `> [!...]` callout 不进入上下文。
 * @boundary 纯模块：不依赖 Obsidian、DOM、网络。
 */

/**
 * 三档策略见 docs/p1-context-strategy-2026-12-11.md：
 * nearParagraphs/nearChars 约束“最近正文”，treeChars 约束标题树，均为字符预算而非 token 计数；
 * full 的 nearChars 仍设上限——整篇笔记可能比本段证据大一个数量级。
 */
const STRATEGIES = Object.freeze({
  compact: Object.freeze({
    id: 'compact',
    label: '精简',
    nearParagraphs: 2,
    nearChars: 600,
    treeChars: 1000,
  }),
  balanced: Object.freeze({
    id: 'balanced',
    label: '平衡',
    nearParagraphs: 5,
    nearChars: 1600,
    treeChars: 1600,
  }),
  full: Object.freeze({
    id: 'full',
    label: '完整',
    nearParagraphs: Number.POSITIVE_INFINITY,
    // "Full" is not a second hidden length policy. The generation layer only
    // reduces this text when the selected model's actual input budget requires
    // it, and that reduction is recorded in the Job.
    nearChars: Number.MAX_SAFE_INTEGER,
    treeChars: Number.MAX_SAFE_INTEGER,
  }),
});

const STRATEGY_LIST = Object.freeze(Object.keys(STRATEGIES));
const DEFAULT_CONTEXT_STRATEGY = 'full';

/** Fall back to full for missing or unknown values; narrow context only when the user explicitly selects compact or balanced. */
function normalizeContextStrategy(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(STRATEGIES, key) ? key : DEFAULT_CONTEXT_STRATEGY;
}

function strategyProfile(value) {
  return STRATEGIES[normalizeContextStrategy(value)];
}

function treeBudgetFor(value) {
  return strategyProfile(value).treeChars;
}

/**
 * @role 取 `## 随堂笔记` 小节的正文。
 * @scope 排除 frontmatter 与其它用户小节；找不到该小节时返回空串，不退化成整份文件。
 */
function noteBody(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^#{1,6}\s+随堂笔记\s*$/.test(line.trim()));
  if (start < 0) return '';
  const depth = (/^#+/.exec(lines[start].trim())?.[0].length) || 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s/.exec(lines[i]);
    if (match && match[1].length <= depth) { end = i; break; }
  }
  return lines.slice(start + 1, end).join('\n').trim();
}

/**
 * @role 按空行切段，但不切断围栏代码块。
 * @invariant 以 `> [!...]` 开头的 callout 整段跳过（当前生成器只产出待核实 callout，但过滤不限于它）：
 *   它们是给核对者的元信息，不作为“近邻原文”回灌给模型。
 */
function splitParagraphs(text) {
  const source = String(text || '').replace(/\r\n/g, '\n');
  const paragraphs = [];
  let current = [];
  let fence = null;

  const flush = () => {
    const value = current.join('\n').trim();
    if (value) paragraphs.push(value);
    current = [];
  };

  for (const line of source.split('\n')) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = marker;
      else if (fence === marker) fence = null;
      current.push(line);
      continue;
    }
    if (!fence && !line.trim()) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return paragraphs.filter((paragraph) => !/^>\s*\[!/.test(paragraph));
}

/**
 * @role 选出要回传的最近正文，并按字符预算从最早处裁剪。
 * @input markdown 为完整笔记；strategy 为 compact / balanced / full。
 * @output text 已按预算裁剪；truncated 只表示预算裁剪，不表示策略本来就不回传更早段落。
 */
function selectNearContext(markdown, strategy, options = {}) {
  const profile = strategyProfile(strategy);
  const paragraphs = splitParagraphs(noteBody(markdown));
  const limit = Number.isFinite(profile.nearParagraphs)
    ? Math.max(0, profile.nearParagraphs)
    : paragraphs.length;
  const selected = paragraphs.slice(Math.max(0, paragraphs.length - limit));
  const budgetChars = Number.isInteger(options.maxChars) && options.maxChars > 0
    ? options.maxChars
    : profile.nearChars;

  const kept = [];
  let used = 0;
  for (let i = selected.length - 1; i >= 0; i -= 1) {
    const paragraph = selected[i];
    const cost = paragraph.length + (kept.length ? 2 : 0);
    if (used + cost <= budgetChars) {
      kept.unshift(paragraph);
      used += cost;
      continue;
    }
    if (!kept.length) {
      const tail = paragraph.slice(Math.max(0, paragraph.length - budgetChars));
      if (tail) kept.unshift(`…${tail}`);
      used = budgetChars;
    }
    break;
  }

  return {
    strategy: profile.id,
    text: kept.join('\n\n'),
    budgetChars,
    paragraphCount: kept.length,
    selectedParagraphs: selected.length,
    totalParagraphs: paragraphs.length,
    omittedParagraphs: Math.max(0, paragraphs.length - kept.length),
    truncated: kept.length < selected.length,
  };
}

/**
 * Keep the user's requested strategy unless the composed request exceeds the
 * selected model's input budget. The callback estimates the complete request,
 * not just the note body, so system prompt, evidence and images are included.
 */
function fitNearContextToInputBudget({
  markdown,
  strategy,
  inputBudgetTokens = null,
  estimate,
  minChars = 600,
  reserveTokens = 512,
  maxIterations = 6,
} = {}) {
  const requested = normalizeContextStrategy(strategy);
  const initial = selectNearContext(markdown, requested, { maxChars: Number.MAX_SAFE_INTEGER });
  if (typeof estimate !== 'function') {
    return { ...initial, requestedStrategy: requested, budgetLimited: false, fitsInputBudget: null };
  }
  let estimated = Number(estimate(initial));
  if (!Number.isFinite(inputBudgetTokens) || inputBudgetTokens <= 0) {
    return {
      ...initial,
      requestedStrategy: requested,
      budgetLimited: false,
      fitsInputBudget: null,
      estimatedInputTokens: Number.isFinite(estimated) ? estimated : null,
    };
  }

  const target = Math.max(1, inputBudgetTokens - Math.max(0, Number(reserveTokens) || 0));
  if (estimated <= target) {
    return {
      ...initial,
      requestedStrategy: requested,
      budgetLimited: false,
      fitsInputBudget: true,
      inputBudgetTokens,
      estimatedInputTokens: estimated,
    };
  }

  const floor = Math.max(1, Math.min(Number(minChars) || 600, initial.text.length || 1));
  let maxChars = Math.max(floor, Math.min(
    initial.text.length,
    Math.floor(initial.text.length * (target / Math.max(1, estimated)) * 0.92),
  ));
  let candidate = initial;
  const iterations = Math.max(1, Math.min(12, Number(maxIterations) || 6));
  for (let index = 0; index < iterations && maxChars >= floor; index += 1) {
    candidate = selectNearContext(markdown, requested, { maxChars });
    estimated = Number(estimate(candidate));
    if (Number.isFinite(estimated) && estimated <= target) break;
    if (!Number.isFinite(estimated) || estimated <= 0) break;
    if (maxChars <= floor) break;
    const next = Math.floor(maxChars * (target / estimated) * 0.88);
    maxChars = Math.max(floor, Math.min(maxChars - 1, next));
  }

  return {
    ...candidate,
    requestedStrategy: requested,
    budgetLimited: true,
    fitsInputBudget: Number.isFinite(estimated) ? estimated <= target : null,
    inputBudgetTokens,
    reservedInputTokens: Math.max(0, Number(reserveTokens) || 0),
    estimatedInputTokens: Number.isFinite(estimated) ? estimated : null,
  };
}

module.exports = {
  STRATEGIES,
  STRATEGY_LIST,
  DEFAULT_CONTEXT_STRATEGY,
  normalizeContextStrategy,
  strategyProfile,
  treeBudgetFor,
  noteBody,
  splitParagraphs,
  selectNearContext,
  fitNearContextToInputBudget,
};
