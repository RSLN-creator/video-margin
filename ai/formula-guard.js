'use strict';

/**
 * 公式补全的确定性检查。
 *
 * 这个模块是什么：在模型返回草稿之后、提交之前，做一次纯文本核对——
 * 草稿里断言的数学微元，是否真的在证据（该段的字幕原文 + 明确的板书转录）里出现过。
 *
 * 为什么需要它：提示词规则是"软约束"。实测同一批证据连跑 5 次，
 * 仍有 2 次把板书写成 `∫∫E_r r dφ dz`——画面上根本没有 dz。
 * 这不是提示词写得不够清楚，而是模型倾向于补全成"学科上正确"的形式。
 * 对学习工具来说，一个凭空多出来的积分微元比漏写更坏：用户会以为老师写过。
 *
 * 关键判据：
 *   - 只检查"微分元"这一类最容易被补全、又最影响理解的东西（dz / dr / dφ / dS / dt / dx / dy）。
 *   - 某个微元出现在草稿里，但整段证据文本里一次都没出现过 → 判为无证据补全。
 *   - 微元跟着 \cdots 或省略号出现的不算（那是正确的留缺口写法）。
 *   - 不清洗正文，只报告；由调用方决定如何处置（降级为待核对 / 拒绝提交）。
 *
 * 不可违反的约束：
 *   - 宁可漏报也不误报：证据里出现过一次的微元一律放行（包括出现在"不确定"表述里），
 *     因为此时无法区分"模型抄的证据"与"模型猜的"，误杀会丢掉真实内容。
 *   - 不依赖 Obsidian、网络、模型。
 */

/**
 * 会被检查的微分元。
 *
 * 只收"积分算式内部、最容易被凭空补出来"的字母微元：dz / dr / dφ / dt / dx / dy。
 *
 * 刻意**不收** dS、d\vec{S}、dA 这类：
 *   - 它们是定理本身的固定形式（∮D·dS = Q），字幕不会逐字念出来，
 *     按"证据里没出现"判就会误杀所有定理式；
 *   - 而多一个体积/面积微元并不像多一个 dz 那样直接改变推导含义。
 * 宁可漏报也不误杀——误杀会丢掉真实的板书。
 */
const DIFFERENTIALS = ['dz', 'dr', 'dφ', 'd\\varphi', 'dt', 'dx', 'dy', 'dθ', 'd\\theta'];

/** 在文本里找某个微元的出现次数（词边界，避免 matched 到 dz2、adze 等）。 */
function countOccurrences(text, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 前面不能是字母/反斜杠标识符的一部分，后面不能接字母数字
  const re = new RegExp(`(?<![A-Za-z\\\\])${escaped}(?![A-Za-z0-9])`, 'gi');
  return (String(text).match(re) || []).length;
}

/**
 * 把一条草稿里"紧邻省略号"的片段剔除后再检查。
 *
 * `\int_0^{2\pi} E_r r\,d\cdots` 是正确写法：它明确表示微分元没看清。
 * 这种位置出现的字母 d 不该被当成断言。
 */
function stripEllipsisContexts(text) {
  return String(text)
    .replace(/d\s*\\cdots/g, 'ELLIPSIS')
    .replace(/d\s*\\dots/g, 'ELLIPSIS')
    .replace(/d\s*⋯⋯/g, 'ELLIPSIS')
    .replace(/\\cdots/g, 'ELLIPSIS')
    .replace(/\\dots/g, 'ELLIPSIS')
    .replace(/⋯⋯/g, 'ELLIPSIS');
}

/**
 * 微元在证据里的等价说法。
 *
 * 字幕是语音识别结果，老师念的是"对 phi 积分"，模型写的是 `d\varphi`——
 * 字面永远对不上。若不认这层对应，所有用希腊字母的积分都会误判。
 *
 * 但只有**字母名不同**才需要别名（φ↔phi、θ↔theta）。
 * `dz` 这类拉丁微元不设别名：字幕说"再对 z 积分"只说明有 z，
 * 不等于板书上有 dz；把裸 `z` 当证据会放过真实的补全缺陷。
 */
const EVIDENCE_ALIASES = {
  'dφ': ['phi', 'φ', 'fai'],
  'd\\varphi': ['phi', 'φ', 'fai'],
  'dθ': ['theta', 'θ', '西塔'],
  'd\\theta': ['theta', 'θ', '西塔'],
};

/** 某个微元在证据里是否有支持（含别名）。 */
function supportedByEvidence(token, evidenceText) {
  if (countOccurrences(evidenceText, token) > 0) return true;
  const aliases = EVIDENCE_ALIASES[token] || [];
  return aliases.some((alias) => {
    if (/^[a-zA-Z]$/.test(alias)) {
      // 单字母变量：要求它作为独立符号出现，避免 "z" 命中普通英文单词
      return new RegExp(`(?<![A-Za-z])${alias}(?![A-Za-z])`, 'i').test(evidenceText);
    }
    return evidenceText.includes(alias);
  });
}

/**
 * 检查一条草稿是否断言了证据里没有的微分元。
 *
 * @param {object} draft  { markdown, contextDelta }
 * @param {object} bundle 证据包 { subtitles:[{text}], frames:[...] }
 * @returns {{ok:boolean, missing:string[], detail:string}}
 */
function checkDifferentialEvidence(draft, bundle) {
  const markdown = String(draft?.markdown || '');
  const formulas = (draft?.contextDelta?.formulas || []).map((f) => String(f?.expression || ''));
  const claim = stripEllipsisContexts([markdown, ...formulas].join('\n'));

  // 证据文本：字幕原文 + 截图无法提供文字，所以只靠字幕。
  // 字幕是语音识别结果，本身也会读错符号（"ER乘上R"），但至少是"老师说过的东西"。
  const evidenceText = (bundle?.subtitles || []).map((c) => String(c?.text || '')).join('\n');

  const missing = [];
  for (const token of DIFFERENTIALS) {
    const inDraft = countOccurrences(claim, token);
    if (!inDraft) continue;
    if (!supportedByEvidence(token, evidenceText)) missing.push(token);
  }

  return {
    ok: missing.length === 0,
    missing,
    detail: missing.length
      ? `草稿断言了证据中从未出现的微分元：${missing.join('、')}。这类符号不能靠学科常识补全，应写作 \\cdots 并列入待核对。`
      : '',
  };
}

/**
 * 把无证据补全的片段降级：把可疑公式替换为保守写法，并追加待核对条目。
 *
 * 不删除正文其他内容——只动被判定为补全的那几个公式，避免误伤整段。
 */
function softenUnsupportedDifferentials(draft, { missing = [] } = {}) {
  if (!missing.length) return { draft, softened: false };
  const patterns = missing.map((token) => {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![A-Za-z\\\\])${escaped}(?![A-Za-z0-9])`, 'gi');
  });

  const soften = (text) => {
    let out = String(text || '');
    for (const re of patterns) out = out.replace(re, '\\cdots');
    return out;
  };

  const next = {
    ...draft,
    markdown: soften(draft.markdown),
  };
  if (Array.isArray(draft.contextDelta?.formulas)) {
    next.contextDelta = {
      ...draft.contextDelta,
      formulas: draft.contextDelta.formulas.map((f) => ({ ...f, expression: soften(f.expression) })),
    };
  }
  const note = `板书中的 ${missing.join('、')} 在证据里找不到，已按保守写法保留缺口，待核对。`;
  next.uncertainClaims = Array.isArray(draft.uncertainClaims)
    ? draft.uncertainClaims.concat([note])
    : [note];
  return { draft: next, softened: true };
}

module.exports = {
  DIFFERENTIALS,
  countOccurrences,
  stripEllipsisContexts,
  checkDifferentialEvidence,
  softenUnsupportedDifferentials,
};
