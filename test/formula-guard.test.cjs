'use strict';

/**
 * 公式补全的确定性拦截。
 *
 * 真实缺陷证据（同一批截图连跑 5 次，2 次命中）：
 *   模型输出「板书最终呈现为 ∮E·dS = ∫₀^L ∫₀^{2π} E_r r dφ dz」
 *   而画面只写到 ∫₀^L ∫₀^{2π} E_r r dφ，没有 dz。
 *
 * 提示词规则挡不住（5 次里 3 次仍有 dz，其中 2 次写在正文断言里），
 * 所以需要这一层按证据核对。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  countOccurrences, stripEllipsisContexts, checkDifferentialEvidence, softenUnsupportedDifferentials,
} = require('../ai/formula-guard');

// 该段真实字幕（来自账本 bundle）
const BUNDLE = {
  subtitles: [
    { text: '所以这个积分式就是这样的' },
    { text: '我们先对phi积分' },
    { text: '再对z积分' },
    { text: '注意z只取一段L' },
    { text: '不能取无限长' },
    { text: '那么它应该等于' },
    { text: '这一段的电荷除上epsilon0' },
    { text: '也就是rhoL乘上L除以epsilon0' },
  ],
  frames: [],
};

const draftOf = (markdown, formulas = []) => ({
  section: { action: 'continue', sectionId: 'sec-1' },
  markdown,
  evidenceRefs: ['sub-001'],
  contextDelta: { formulas: formulas.map((e) => ({ expression: e, conditions: '', symbols: '', evidenceRefs: ['sub-001'] })) },
});

test('命中：正文断言了证据里没有的 dz', () => {
  // 这正是真机出现过的那句
  const d = draftOf('板书最终呈现为 $\\oint \\vec{E}\\cdot d\\vec{S}=\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,dz$，结果写作 $\\rho_L L/\\varepsilon_0$。');
  const r = checkDifferentialEvidence(d, BUNDLE);
  assert.equal(r.ok, false, '必须判为补全');
  assert.ok(r.missing.includes('dz'));
});

test('命中：公式字段里断言了证据里没有的 dr', () => {
  const d = draftOf('这里算通量。', ['\\int_0^L \\int_0^{2\\pi} E_r\\,dr\\,d\\varphi']);
  const r = checkDifferentialEvidence(d, BUNDLE);
  assert.equal(r.ok, false);
  assert.ok(r.missing.includes('dr'));
});

test('放行：dφ 在证据里出现过（phi 积分），不判补全', () => {
  const d = draftOf('$\\int_0^{2\\pi} E_r r\\,d\\varphi$');
  const r = checkDifferentialEvidence(d, BUNDLE);
  assert.equal(r.ok, true, 'dφ 有证据支持');
});

test('放行：用 \\cdots 保留缺口是正确写法', () => {
  const d = draftOf('$\\oint \\vec{E}\\cdot d\\vec{S}=\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\cdots$（板书不清，待核对）');
  const r = checkDifferentialEvidence(d, BUNDLE);
  assert.equal(r.ok, true, '省略号不是断言');
});

test('放行：证据里出现过的 dz 不判补全（有字幕说 z 积分）', () => {
  // 若某段字幕真的写了 dz，模型按证据写出来不算补全
  const b = { subtitles: [{ text: '写成积分 dz 的形式' }], frames: [] };
  const d = draftOf('$\\int E\\,dz$');
  const r = checkDifferentialEvidence(d, b);
  assert.equal(r.ok, true);
});

test('不误伤：普通单词里的字母不被当成微元', () => {
  // "adze"、"dz2" 这类不应命中
  assert.equal(countOccurrences('an adze and dz2', 'dz'), 0);
  assert.equal(countOccurrences('$dz$', 'dz'), 1);
  assert.equal(countOccurrences('d z', 'dz'), 0, '带空格不算');
});

test('软化成 \\cdots 并写入待核对，不删除其他正文', () => {
  const d = draftOf(
    '老师先把高斯面选成圆柱面。板书写作 $\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,dz$，结果 $\\rho_L L/\\varepsilon_0$。',
    ['\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,dz'],
  );
  const check = checkDifferentialEvidence(d, BUNDLE);
  const { draft, softened } = softenUnsupportedDifferentials(d, { missing: check.missing });

  assert.equal(softened, true);
  assert.ok(!/\bdz\b/.test(draft.markdown), '正文里的 dz 必须被替换');
  assert.ok(draft.markdown.includes('\\cdots'), '替换为省略号，保留缺口');
  assert.ok(draft.markdown.includes('老师先把高斯面选成圆柱面'), '其他正文不能动');
  assert.equal(draft.contextDelta.formulas[0].expression.includes('dz'), false, '公式字段也要处理');
  assert.ok(draft.uncertainClaims.some((c) => c.includes('dz')), '必须写进待核对清单');
});

test('没命中时原样返回，不改一个字', () => {
  const d = draftOf('正常的正文。', ['$E=mc^2$']);
  const { draft, softened } = softenUnsupportedDifferentials(d, { missing: [] });
  assert.equal(softened, false);
  assert.equal(draft.markdown, d.markdown);
  assert.deepEqual(draft.contextDelta.formulas, d.contextDelta.formulas);
});

test('stripEllipsisContexts 不会把正常的 d 一并吞掉', () => {
  assert.ok(stripEllipsisContexts('$d\\cdots$').includes('ELLIPSIS'));
  assert.equal(stripEllipsisContexts('$dx$'), '$dx$');
});
