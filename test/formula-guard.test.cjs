'use strict';

/**
 * Deterministic guard against unsupported formula completion.
 *
 * Evidence of the production defect (five runs against the same screenshots; two produced the defect):
 * The model produced the complete expression `∮E·dS = ∫₀^L ∫₀^{2π} E_r r dφ dz`,
 * while the screenshot showed only `∫₀^L ∫₀^{2π} E_r r dφ`, with no dz.
 *
 * Prompt rules were insufficient: three of five runs still added dz, and two asserted it in the note body.
 * A separate evidence-based check is therefore required.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  countOccurrences, stripEllipsisContexts, checkDifferentialEvidence, softenUnsupportedDifferentials,
} = require('../ai/formula-guard');

// Transcript excerpt for this segment, taken from the persisted evidence bundle.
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

test('有截图证据时不判补全：公式可能来自画面而不是语音（S6-D 实机缺陷）', () => {
  // Real defect: the P7 subtitles discussed orthogonality and the Laplace equation in Cartesian coordinates,
  // but the instructor did not read out the formula, even though the slide clearly displayed it.
  //   ∂²f/∂x² + ∂²g/∂y² + ∂²h/∂z²
  // The slide also showed the three eigen-equations, including dx, dy, and dz.
  // The model copied the slide correctly, but the old logic treated the symbols as inventions because dx was absent from the transcript,
  // replaced all of them with `\cdots`, and told the user that dx, dy, and dz could not be found in the evidence.
  // The problem was the scope of the rule: using speech evidence to validate visual content necessarily creates false positives.
  const withFrame = {
    subtitles: BUNDLE.subtitles,
    // When screenshot evidence exists, transcript-only comparison is no longer a valid test.
    frames: [{ atMs: 46419, evidenceId: 'evidence-frame-46419', path: 'x.png' }],
  };
  const d = draftOf('分离后得 $\\frac{1}{f}\\frac{d^2 f}{dx^2}+\\frac{1}{g}\\frac{d^2 g}{dy^2}+\\frac{1}{h}\\frac{d^2 h}{dz^2}=0$。');
  const r = checkDifferentialEvidence(d, withFrame);
  assert.equal(r.ok, true, '有截图时不得判为补全');
  assert.equal(r.skipped, true, '必须明确标记"跳过核对"，而不是静默放行');
  assert.deepEqual(r.missing, []);
  assert.match(r.detail, /截图/, '跳过原因要能说清，便于诊断');
});

test('对照：同一段没有截图时仍然会判补全（判据没有被整体放松）', () => {
  // The previous case checks that the guard is skipped when screenshots exist. Disabling the guard entirely would make this case fail,
  // because this real-device scenario must remain protected: the board showed dφ, but the model added dz.
  const noFrame = { subtitles: BUNDLE.subtitles, frames: [] };
  const d = draftOf('$\\oint \\vec{E}\\cdot d\\vec{S}=\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,dz$');
  const r = checkDifferentialEvidence(d, noFrame);
  assert.equal(r.ok, false, '无截图时判据必须照常生效');
  assert.ok(r.missing.includes('dz'));
});

test('命中：正文断言了证据里没有的 dz', () => {
  // This is the exact wording observed in the real-device case.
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
  // If the transcript actually contains dz, reproducing it is evidence-based and must not be flagged as completion.
  const b = { subtitles: [{ text: '写成积分 dz 的形式' }], frames: [] };
  const d = draftOf('$\\int E\\,dz$');
  const r = checkDifferentialEvidence(d, b);
  assert.equal(r.ok, true);
});

test('不误伤：普通单词里的字母不被当成微元', () => {
  // Tokens such as adze and dz2 must not match the differential pattern.
  assert.equal(countOccurrences('an adze and dz2', 'dz'), 0);
  assert.equal(countOccurrences('$dz$', 'dz'), 1);
  assert.equal(countOccurrences('d z', 'dz'), 0, '带空格不算');
});

test('软化成 \\cdots 并写入待核实，不删除其他正文', () => {
  const d = draftOf(
    '老师先把高斯面选成圆柱面。板书写作 $\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,dz$，结果 $\\rho_L L/\\varepsilon_0$。',
    ['\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,dz'],
  );
  const check = checkDifferentialEvidence(d, BUNDLE);
  const { draft, softened } = softenUnsupportedDifferentials(d, { missing: check.missing });

  assert.equal(softened, true);
  // Traceability comments and downgrade explanations repeat the replaced symbol (dz) as metadata, not as a formula assertion.
  // Strip those metadata sections before asserting against formula claims in the note body.
  const claim = stripGuardMetadata(draft.markdown);
  assert.ok(!/\bdz\b/.test(claim), '正文里的 dz 必须被替换');
  assert.ok(claim.includes('\\cdots'), '替换为省略号，保留缺口');
  assert.ok(claim.includes('老师先把高斯面选成圆柱面'), '其他正文不能动');
  assert.equal(draft.contextDelta.formulas[0].expression.includes('dz'), false, '公式字段也要处理');
  // Contract update (F-01): review items became structured objects so the program can determine, when resolving one, 
  // which evidence it references and how to verify it. Also ensure that evidence references are never fabricated when none exist.
  const item = draft.uncertainClaims.find((c) => String(c.claim || '').includes('dz'));
  assert.ok(item, '必须写进待核实清单');
  assert.equal(typeof item, 'object', '待核实项必须是对象，不能再是纯字符串');
  assert.deepEqual(item.evidenceRefs, [], '否定性判断没有可引用的证据 ID，必须留空而不是编造');
  assert.match(item.verificationHint, /dz/, '核对提示要指明要核对哪个符号');
});

test('降级必须可追溯：Markdown 里留下标记与可读说明，而不只是内部字段', () => {
  const d = draftOf('板书写作 $\\int E_r\\,d\\varphi\\,dz$。');
  const check = checkDifferentialEvidence(d, BUNDLE);
  const { draft } = softenUnsupportedDifferentials(d, { missing: check.missing });

  // uncertainClaims alone is insufficient: the note is the authoritative artifact, so users must be able to see the change directly in the editor.
  assert.ok(/<!-- vm-guard:[^>]*dz[^>]*-->/.test(draft.markdown), '原位注释要标明被替换掉的符号');
  assert.ok(
    runsOf(draft.markdown).some((l) => l.startsWith('> **公式已降级**：')),
    '正文要有一句人能读到的降级说明',
  );
  assert.ok(draft.markdown.includes('dz'), '标记里要能查到原始符号，便于回查');
});

/**
 * Remove the two metadata forms written by the formula guard into Markdown: inline HTML comments and trailing downgrade explanations.
 * Strip them before checking whether the body still asserts dz, because those metadata sections are expected to mention the symbol.
 */
function stripGuardMetadata(markdown) {
  return String(markdown)
    .replace(/<!-- vm-guard:[^>]*-->/g, '')
    .replace(/^> \*\*公式已降级\*\*：.*$/gm, '');
}

/** Split the body into lines so tests can assert line prefixes without accidentally matching comment contents. */
function runsOf(markdown) {
  return String(markdown).split('\n').map((l) => l.trim());
}

test('无字幕证据时不判补全：没有可对照的文本，不等于证据里没有', () => {
  // Real-device behavior for screenshot-only segments (no subtitle track or subtitles rejected as unrelated):
  // the model correctly copied dφ from the board, but the guard replaced it with ellipses because the transcript did not contain the spoken name phi.
  const d = draftOf('板书给出 $\\int_0^L\\int_0^{2\\pi} E_r r\\,d\\varphi$，结果 $\\rho_L L/\\varepsilon_0$。');
  const noSubtitles = { subtitles: [], frames: [{ evidenceId: 'evidence-frame-1021765', atMs: 1021765 }] };
  const r = checkDifferentialEvidence(d, noSubtitles);
  assert.equal(r.ok, true, '无字幕时不能靠"没出现"判定补全');
  assert.equal(r.skipped, true, '必须显式标记这是"无法核对"而不是"核对通过"');
  assert.deepEqual(r.missing, []);
});

test('只替换公式区间，正文行文里的同样字母保持可读', () => {
  // A prose occurrence of dz may explain what the instructor means by the symbol; it is not a formula assertion.
  // Replacing it would produce an unreadable sentence asking what the instructor means by `\cdots`.
  const d = draftOf('老师说的 dz 就是厚度微元：$\\int E_r\\,d\\varphi\\,dz$。');
  const check = checkDifferentialEvidence(d, BUNDLE);
  const { draft } = softenUnsupportedDifferentials(d, { missing: check.missing });
  const claim = stripGuardMetadata(draft.markdown);
  assert.ok(claim.includes('老师说的 dz 就是厚度微元'), '正文行文必须原样保留');
  assert.ok(/\$\\int E_r\\,d\\varphi\\,\\cdots\$/.test(claim), '公式内的 dz 才替换');
});

test('未命中的符号不因同段其他命中而被误改', () => {
  // Only dz is unsupported; dφ is present in the evidence and must not be replaced with an ellipsis.
  const d = draftOf('$\\int_0^{2\\pi} E_r r\\,d\\varphi\\,dz$');
  const check = checkDifferentialEvidence(d, BUNDLE);
  assert.deepEqual(check.missing, ['dz']);
  const { draft } = softenUnsupportedDifferentials(d, { missing: check.missing });
  assert.ok(draft.markdown.includes('d\\varphi'), '有证据的 dφ 必须留下');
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

test('降级后的草稿必须能过契约校验（跨文件约定，不是各写各的）', () => {
  // F-01 changed uncertainClaims entries from strings to structured objects.
  // The guard is a second producer of this field. If it still pushes a string,
  // the coordinator's post-downgrade validateNoteDraft check will block the job,
  // causing a worse outcome: the model generated the formula, but the entire knowledge segment could not be written.
  const { validateNoteDraft } = require('../contracts');
  const d = draftOf('板书写作 $\\int E_r\\,d\\varphi\\,dz$。');
  const check = checkDifferentialEvidence(d, BUNDLE);
  const { draft } = softenUnsupportedDifferentials(d, { missing: check.missing });

  assert.doesNotThrow(
    () => validateNoteDraft(draft, { allowedEvidenceIds: new Set(['sub-001']) }),
    '护栏产出的草稿必须通过同一份契约校验',
  );
  // Existing review items must be preserved; append new items instead of overwriting them.
  const withExisting = { ...d, uncertainClaims: [{ claim: '先前的疑点', evidenceRefs: ['sub-001'] }] };
  const guarded = softenUnsupportedDifferentials(withExisting, { missing: check.missing });
  assert.equal(guarded.draft.uncertainClaims.length, 2, '护栏只能追加，不能丢掉模型自己写的待核实项');
  assert.equal(guarded.draft.uncertainClaims[0].claim, '先前的疑点');
});
