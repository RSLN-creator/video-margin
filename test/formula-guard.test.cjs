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

test('有截图证据时不判补全：公式可能来自画面而不是语音（S6-D 实机缺陷）', () => {
  // 真实缺陷：P7 那一段字幕只讲"利用正交性确定积分常数""直角坐标系下的拉普拉斯方程"，
  // 老师没念公式；而截图上的 PPT 明明写着
  //   ∂²f/∂x² + ∂²g/∂y² + ∂²h/∂z²
  // 与三个本征方程，dx/dy/dz 一个不少。
  // 模型照画面正确抄下来，旧逻辑却因为"字幕里没有 dx"判成补全，
  // 全替换成 \cdots 并告诉用户"板书中的 dx、dy、dz 在证据里找不到"。
  // 这是判据适用面错了：用语音核对画面必然误判。
  const withFrame = {
    subtitles: BUNDLE.subtitles,
    // 只要这一段有截图证据，文字对照就不再是有效判据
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
  // 上一条只是"有截图才跳过"。若把判据整体关掉，这条会失败——
  // 而它是真机出现过、必须继续守住的场景（板书只写到 dφ，模型补了 dz）。
  const noFrame = { subtitles: BUNDLE.subtitles, frames: [] };
  const d = draftOf('$\\oint \\vec{E}\\cdot d\\vec{S}=\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,dz$');
  const r = checkDifferentialEvidence(d, noFrame);
  assert.equal(r.ok, false, '无截图时判据必须照常生效');
  assert.ok(r.missing.includes('dz'));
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

test('软化成 \\cdots 并写入待核实，不删除其他正文', () => {
  const d = draftOf(
    '老师先把高斯面选成圆柱面。板书写作 $\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,dz$，结果 $\\rho_L L/\\varepsilon_0$。',
    ['\\int_0^L \\int_0^{2\\pi} E_r r\\,d\\varphi\\,dz'],
  );
  const check = checkDifferentialEvidence(d, BUNDLE);
  const { draft, softened } = softenUnsupportedDifferentials(d, { missing: check.missing });

  assert.equal(softened, true);
  // 追溯注释与降级说明本身会写出被替换的符号名（dz），那是元数据、不是公式断言。
  // 所以先去掉注释与降级说明，再对"正文里的断言"做断言。
  const claim = stripGuardMetadata(draft.markdown);
  assert.ok(!/\bdz\b/.test(claim), '正文里的 dz 必须被替换');
  assert.ok(claim.includes('\\cdots'), '替换为省略号，保留缺口');
  assert.ok(claim.includes('老师先把高斯面选成圆柱面'), '其他正文不能动');
  assert.equal(draft.contextDelta.formulas[0].expression.includes('dz'), false, '公式字段也要处理');
  // 契约升级（F-01）：待核实项从一句话变成结构化对象，撤销入口时程序才能判断
  // "这条引用了哪条证据、该怎么核对"。这里同时锁住"没有可引用证据时不许编造"。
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

  // 只写 uncertainClaims 是不够的：笔记是权威数据，人在编辑器里要直接读到改动。
  assert.ok(/<!-- vm-guard:[^>]*dz[^>]*-->/.test(draft.markdown), '原位注释要标明被替换掉的符号');
  assert.ok(
    runsOf(draft.markdown).some((l) => l.startsWith('> **公式已降级**：')),
    '正文要有一句人能读到的降级说明',
  );
  assert.ok(draft.markdown.includes('dz'), '标记里要能查到原始符号，便于回查');
});

/**
 * 去掉公式护栏写进 Markdown 的两类元数据：原位 HTML 注释与末尾降级说明。
 * 断言"正文里还有没有 dz"时必须先剥掉它们——它们本来就该写出符号名。
 */
function stripGuardMetadata(markdown) {
  return String(markdown)
    .replace(/<!-- vm-guard:[^>]*-->/g, '')
    .replace(/^> \*\*公式已降级\*\*：.*$/gm, '');
}

/** 把正文拆成行，便于断言"某一行开头是……"，避免误命中注释内部。 */
function runsOf(markdown) {
  return String(markdown).split('\n').map((l) => l.trim());
}

test('无字幕证据时不判补全：没有可对照的文本，不等于证据里没有', () => {
  // 纯截图段（无字幕轨 / 字幕被判串台后降级）真机后果：
  // 模型正确抄下板书里的 dφ，却因为"字幕没出现 phi"被整段替换成省略号。
  const d = draftOf('板书给出 $\\int_0^L\\int_0^{2\\pi} E_r r\\,d\\varphi$，结果 $\\rho_L L/\\varepsilon_0$。');
  const noSubtitles = { subtitles: [], frames: [{ evidenceId: 'evidence-frame-1021765', atMs: 1021765 }] };
  const r = checkDifferentialEvidence(d, noSubtitles);
  assert.equal(r.ok, true, '无字幕时不能靠"没出现"判定补全');
  assert.equal(r.skipped, true, '必须显式标记这是"无法核对"而不是"核对通过"');
  assert.deepEqual(r.missing, []);
});

test('只替换公式区间，正文行文里的同样字母保持可读', () => {
  // 行文里的 "dz" 是解释"老师说的 dz 指什么"，不是公式断言；
  // 一起替换会把句子改成"老师说的 \cdots 指什么"，读不通。
  const d = draftOf('老师说的 dz 就是厚度微元：$\\int E_r\\,d\\varphi\\,dz$。');
  const check = checkDifferentialEvidence(d, BUNDLE);
  const { draft } = softenUnsupportedDifferentials(d, { missing: check.missing });
  const claim = stripGuardMetadata(draft.markdown);
  assert.ok(claim.includes('老师说的 dz 就是厚度微元'), '正文行文必须原样保留');
  assert.ok(/\$\\int E_r\\,d\\varphi\\,\\cdots\$/.test(claim), '公式内的 dz 才替换');
});

test('未命中的符号不因同段其他命中而被误改', () => {
  // 只缺 dz，dφ 有证据：dφ 不能被一起换成省略号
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
  // 契约在 F-01 里把 uncertainClaims 元素从"一句话"升级成对象。
  // 护栏是这条字段的第二个生产者：它若继续 push 字符串，
  // coordinator 里"降级后重新过 validateNoteDraft"这一步会直接 BLOCKED，
  // 表现为"模型写出了公式，反而整段知识写不进去"——比不修更糟。
  const { validateNoteDraft } = require('../contracts');
  const d = draftOf('板书写作 $\\int E_r\\,d\\varphi\\,dz$。');
  const check = checkDifferentialEvidence(d, BUNDLE);
  const { draft } = softenUnsupportedDifferentials(d, { missing: check.missing });

  assert.doesNotThrow(
    () => validateNoteDraft(draft, { allowedEvidenceIds: new Set(['sub-001']) }),
    '护栏产出的草稿必须通过同一份契约校验',
  );
  // 已有待核实项不能被覆盖，只能追加
  const withExisting = { ...d, uncertainClaims: [{ claim: '先前的疑点', evidenceRefs: ['sub-001'] }] };
  const guarded = softenUnsupportedDifferentials(withExisting, { missing: check.missing });
  assert.equal(guarded.draft.uncertainClaims.length, 2, '护栏只能追加，不能丢掉模型自己写的待核实项');
  assert.equal(guarded.draft.uncertainClaims[0].claim, '先前的疑点');
});
