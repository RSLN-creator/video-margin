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
 *   - 不清洗正文，只报告；由调用方决定如何处置（降级为 \cdots + 待核实 / 拒绝提交）。
 *
 * 不可违反的约束：
 *   - 宁可漏报也不误报：证据里出现过一次的微元一律放行（包括出现在"不确定"表述里），
 *     因为此时无法区分"模型抄的证据"与"模型猜的"，误杀会丢掉真实内容。
 *   - 不依赖 Obsidian、网络、模型。
 */

const { INLINE_CLAIM_ID_PREFIX } = require('../contracts');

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
 * @returns {{ok:boolean, missing:string[], skipped:boolean, detail:string}}
 */
function checkDifferentialEvidence(draft, bundle) {
  const markdown = String(draft?.markdown || '');
  const formulas = (draft?.contextDelta?.formulas || []).map((f) => String(f?.expression || ''));
  const claim = stripEllipsisContexts([markdown, ...formulas].join('\n'));

  // 证据文本：字幕原文 + 截图无法提供文字，所以只靠字幕。
  // 字幕是语音识别结果，本身也会读错符号（"ER乘上R"），但至少是"老师说过的东西"。
  const evidenceText = (bundle?.subtitles || []).map((c) => String(c?.text || '')).join('\n');

  // 没有字幕时，"证据里没出现过"不是证据——它是"没有可核对的文本"。
  //
  // 真机后果：纯截图段（无字幕轨、或字幕被判串台后降级为无字幕）里，
  // 板书公式的每个微元都会因为没有字幕文本而命中"缺失"，
  // 于是模型正确抄下的 dφ、dz 被一起替换成 \cdots，正文退化成一片省略号。
  // 有截图时模型的公式来自画面，不是来自学科常识；判定补全需要能对照的文本，
  // 没有文本就只能放弃这条判据，交回提示词层——这是"无法核对"，不是"核对不符"。
  /**
   * 有可读截图时**放弃**这条判据（fail-safe 到提示词层）。
   *
   * 为什么必须放弃（S6-D 实机跑出来的真实缺陷）：
   *   这一段字幕只讲"利用正交性确定积分常数""直角坐标系下的拉普拉斯方程"，
   *   老师根本没念公式；而截图上的 PPT 清清楚楚写着
   *   ∂²f/∂x² + ∂²g/∂y² + ∂²h/∂z² 与三个本征方程，dx/dy/dz 一个不少。
   *   模型照着画面正确抄下来，这段代码却因为"字幕里没有 dx"把它们全判成补全，
   *   替换成 \cdots 并追加"板书中的 dx、dy、dz 在证据里找不到"——
   *   而用户看那张图，三个微元就印在上面。
   *
   *   这是判据的适用面问题，不是阈值问题：字幕是语音，公式是画面，
   *   两者本来就是两条证据通道。用"语音里念没念"去核对"画面里写没写"，
   *   结论必然是把正确内容判成编造。有截图时该由提示词约束模型忠实抄写，
   *   再由人在结论里核对，而不是在这里做一次必然误判的自动替换。
   *
   * 与"没有字幕时跳过"是同一条原则的延伸：无法核对，不等于核对不符。
   */
  const hasFrames = Array.isArray(bundle?.frames) && bundle.frames.length > 0;
  if (hasFrames) {
    return {
      ok: true,
      missing: [],
      skipped: true,
      detail: '本段有截图证据，公式可能来自画面而非语音，不做文字对照核对',
    };
  }

  if (!evidenceText.trim()) {
    return {
      ok: true,
      missing: [],
      skipped: true,
      detail: '本段没有字幕文本，无法对照核对微分元，交由提示词约束',
    };
  }

  const missing = [];
  for (const token of DIFFERENTIALS) {
    const inDraft = countOccurrences(claim, token);
    if (!inDraft) continue;
    if (!supportedByEvidence(token, evidenceText)) missing.push(token);
  }

  return {
    ok: missing.length === 0,
    missing,
    skipped: false,
    detail: missing.length
      ? `草稿断言了证据中从未出现的微分元：${missing.join('、')}。这类符号不能靠学科常识补全，应写作 \\cdots 并列入 uncertainClaims。`
      : '',
  };
}

/**
 * marker 注释：让"这处被护栏改过"在 Markdown 里可追溯。
 *
 * 为什么需要：降级后如果只写 `\cdots`，用户看到的是"老师板书不清"，
 * 而实际是"模型写了一个证据里没有的符号、被我们替换了"。两者观感完全不同，
 * 而且前者会让用户以为板书真的残缺。
 *
 * 与"待核实"callout（note/markdown-assembler）的分工，两者**不重复**：
 *   - callout 说的是"模型自己没把握、需要人回看"的疑点，来源是本段证据的语气不确定；
 *   - 这里的行内引用块说的是"这段正文被程序改写过"，它必须紧贴被改的那一段，
 *     留在原位而不是汇总到笔记末尾——汇总会让人对不上到底哪条公式被动过。
 *   因此这里保留原位标记，同时把同一条记录也写进 uncertainClaims（结构化），
 *   让程序侧同样能查；但不把它交给末尾 callout 渲染，避免同一件事出现两遍。
 */
const GUARD_MARKER_OPEN = '<!-- vm-guard:';
const GUARD_MARKER_CLOSE = '-->';

/** 生成一条可嵌进 Markdown 的追溯标记。 */
function guardMarker(missing) {
  return `${GUARD_MARKER_OPEN}${missing.join(',')}${GUARD_MARKER_CLOSE}`;
}

/**
 * 把一次降级写成契约要求的 uncertainClaims 元素。
 *
 * evidenceRefs 一律为**空数组**，这是有意的：本护栏判的是"整段可核对文本里
 * 一次都没出现过这个微元"，属于否定性判断，没有任何一条证据 ID 能佐证它。
 * 编一个 ID 会让人误以为"这条待核实有出处可查"，比留空更坏。
 */
function claimFromMissing(missing) {
  const list = missing.join('、');
  return {
    id: `${INLINE_CLAIM_ID_PREFIX}guard-${missing.join('-')}`,
    claim: `板书中的 ${list} 在证据里找不到，正文已按保守写法（\\cdots）保留缺口`,
    evidenceRefs: [],
    reason: `草稿断言了证据中从未出现的微分元：${list}`,
    impact: '该处公式的完整形式未获证据支持，可能与老师实际板书不一致',
    verificationHint: `回看本段画面，核对是否真的存在 ${list}`,
  };
}

/**
 * 把无证据补全的片段降级：把可疑公式替换为保守写法，并追加可追溯说明。
 *
 * 不删除正文其他内容——只动被判定为补全的那几个符号，避免误伤整段。
 *
 * 「可追踪」这一条要求两端都落到 Markdown：
 *   1. 原位留一条 HTML 注释，注明被替换掉的符号（预览不显示，但源文件可查）；
 *   2. 正文末尾追加一句中文说明，让用户直接读到"这里被程序改过、要核对什么"。
 *
 * 只替换公式区间（$...$ / $$...$$）内的符号：
 * 正文里的 `dz` 可能出现在"老师说的 dz 是指……"这种行文里，
 * 把行文中的字母也换成 \cdots 会得到读不通的句子。公式是断言，
 * 行文是解释，两者的处理不该一样。
 */
function softenUnsupportedDifferentials(draft, { missing = [] } = {}) {
  if (!missing.length) return { draft, softened: false };
  const patterns = missing.map((token) => {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![A-Za-z\\\\])${escaped}(?![A-Za-z0-9])`, 'gi');
  });

  const softenRaw = (text) => {
    let out = String(text || '');
    for (const re of patterns) out = out.replace(re, '\\cdots');
    return out;
  };

  /** 只对数学区间做替换，行文原样保留。 */
  const soften = (text) => {
    const source = String(text || '');
    // $$...$$ 优先，避免被行内规则切断；随后处理 $...$
    let out = source.replace(/\$\$[\s\S]*?\$\$/g, (m) => softenRaw(m));
    out = out.replace(/(?<!\$)\$(?!\$)[^\n$]*?\$(?!\$)/g, (m) => softenRaw(m));
    return out;
  };

  // 措辞刻意不用模型侧口语（"板书不清""待核对"）：那两句是模型该用的说法，
  // 混进程序写的块里会让人分不清"是模型没把握"还是"是我们改的"。
  const note = `草稿里的 ${missing.join('、')} 在本段证据中找不到，已改为 \\cdots 保留缺口，请对照画面核对。`;
  const marker = guardMarker(missing);

  const original = String(draft.markdown || '');
  let body = soften(original);
  if (body !== original) {
    // 正文里确实有被替换的符号：在正文末尾用引用块写清改写原因，
    // 并在其前留一条注释标记，便于后续脚本或人工定位改动点。
    body = `${body.trimEnd()}\n\n${marker}\n> **公式已降级**：${note}`;
  }

  const next = {
    ...draft,
    markdown: body,
  };
  if (Array.isArray(draft.contextDelta?.formulas)) {
    next.contextDelta = {
      ...draft.contextDelta,
      formulas: draft.contextDelta.formulas.map((f) => ({ ...f, expression: softenRaw(f.expression) })),
    };
  }
  // 结构化记账与正文里的行内说明并存，但同一件事不能渲染两遍：
  // id 走 INLINE_CLAIM_ID_PREFIX，note/markdown-assembler 见到这个前缀就不再
  // 放进末尾"待核实"callout（说明已经在正文原位了）。
  next.uncertainClaims = Array.isArray(draft.uncertainClaims)
    ? draft.uncertainClaims.concat([claimFromMissing(missing)])
    : [claimFromMissing(missing)];
  return { draft: next, softened: true };
}

module.exports = {
  DIFFERENTIALS,
  GUARD_MARKER_OPEN,
  countOccurrences,
  stripEllipsisContexts,
  checkDifferentialEvidence,
  softenUnsupportedDifferentials,
  guardMarker,
  claimFromMissing,
};
