'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { selectFrames, buildSequence, frameOrderInSequence, splitAtEvidenceBoundary, stamp } = require('../ai/evidence-builder');
const { parseDraft, looksTruncated, wrapPlainMarkdown, stripFence } = require('../ai/response-parser');
const { classifyError, nextAction, parseRetryAfter } = require('../ai/retry-policy');
const { ERROR_KIND, SECTION_ACTION } = require('../contracts');

const feature = (v) => Array(576).fill(v);

test('有字幕时中间帧不被排除——板书推导在中间', () => {
  const samples = [
    { t: 0, dataUrl: 'a', feature: feature(10) },
    { t: 10, dataUrl: 'b', feature: feature(10) },
    { t: 20, dataUrl: 'c', feature: feature(80) },
    { t: 30, dataUrl: 'd', feature: feature(80) },
    { t: 40, dataUrl: 'e', feature: feature(120) },
  ];
  const frames = selectFrames(samples);
  const roles = frames.map((f) => f.role);
  assert.equal(roles[0], 'start');
  assert.equal(roles[roles.length - 1], 'end');
  assert.ok(frames.length >= 3, '中段变化帧必须入选');
  assert.ok(frames.some((f) => f.role === 'change'));
});

test('几乎没有变化的连续板书不会塞满中段帧', () => {
  const samples = Array.from({ length: 8 }, (_, i) => ({
    t: i * 5,
    dataUrl: `f${i}`,
    feature: feature(50 + (i % 2)),
  }));
  const frames = selectFrames(samples, { minChange: 5 });
  assert.equal(frames.filter((f) => f.role === 'change').length, 0);
  assert.equal(frames.length, 2, '只有首末帧');
});

test('没有画面的采样不进入帧列表', () => {
  const frames = selectFrames([
    { t: 0, dataUrl: 'a', feature: feature(10) },
    { t: 10, feature: feature(50) },
    { t: 20, dataUrl: 'c', feature: feature(90) },
  ]);
  assert.ok(frames.every((f) => f.dataUrl));
});

test('证据序列按时间交错，字幕与截图共享时间轴', () => {
  const sequence = buildSequence({
    range: { startMs: 120000, endMs: 165000 },
    subtitles: [
      { id: 'sub-001', startMs: 120000, endMs: 128000, text: '先定义电场强度' },
      { id: 'sub-002', startMs: 140000, endMs: 150000, text: '再讨论方向' },
    ],
    frames: [
      { id: 'frame-001', atMs: 120000 },
      { id: 'frame-002', atMs: 145000 },
    ],
  });
  const lines = sequence.split('\n');
  assert.match(lines[0], /片段区间：02:00\.0 – 02:45\.0/);
  const order = lines.slice(1).map((line) => (line.includes('frame-001') ? 'frame-001' : line.includes('frame-002') ? 'frame-002' : line.includes('sub-001') ? 'sub-001' : 'sub-002'));
  // 同一毫秒时字幕在前、画面在后；其余按时间自然排序
  assert.deepEqual(order, ['sub-001', 'frame-001', 'sub-002', 'frame-002']);
});

test('截图顺序与序列中 FRAME 出现顺序一致——图片按此排列', () => {
  const args = {
    subtitles: [
      { id: 'sub-001', startMs: 0, endMs: 5000, text: 'a' },
      { id: 'sub-002', startMs: 10000, endMs: 15000, text: 'b' },
    ],
    frames: [
      { id: 'frame-002', atMs: 12000 },
      { id: 'frame-001', atMs: 2000 },
    ],
  };
  assert.deepEqual(frameOrderInSequence(args), ['frame-001', 'frame-002']);
});

test('截断按字幕停顿边界切，不按时间等分', () => {
  const result = splitAtEvidenceBoundary({
    range: { startMs: 0, endMs: 45000 },
    subtitles: [
      { id: 's1', startMs: 0, endMs: 8000, text: '题目条件' },
      { id: 's2', startMs: 22000, endMs: 45000, text: '推导过程' },
    ],
    frames: [{ id: 'f1', atMs: 4000 }, { id: 'f2', atMs: 30000 }],
  });
  assert.equal(result.leftRange.endMs, 8000);
  assert.equal(result.rightRange.startMs, 8000);
  assert.deepEqual(result.left.subtitles.map((s) => s.id), ['s1']);
  assert.deepEqual(result.right.subtitles.map((s) => s.id), ['s2']);
  assert.deepEqual(result.left.frames.map((f) => f.id), ['f1']);
  assert.deepEqual(result.right.frames.map((f) => f.id), ['f2']);
});

test('无字幕时退化为中点切，但返回合法范围', () => {
  const result = splitAtEvidenceBoundary({ range: { startMs: 0, endMs: 45000 }, subtitles: [], frames: [] });
  assert.equal(result.leftRange.endMs, 22500);
  assert.equal(result.rightRange.startMs, 22500);
});

test('时间戳格式 mm:ss.d', () => {
  assert.equal(stamp(0), '00:00.0');
  assert.equal(stamp(120000), '02:00.0');
  assert.equal(stamp(125500), '02:05.5');
  assert.equal(stamp(-5), '00:00.0');
});

test('截断检测：未闭合 JSON 被识别', () => {
  assert.equal(looksTruncated('{"section": {"action": "continue"'), true);
  assert.equal(looksTruncated('{"a": 1}'), false);
  assert.equal(looksTruncated(''), true);
});

test('解析合法草稿', () => {
  const raw = JSON.stringify({
    section: { action: 'continue', sectionId: 'sec-1' },
    markdown: '正文',
    evidenceRefs: ['sub-001'],
  });
  const result = parseDraft(raw, { allowedEvidenceIds: new Set(['sub-001']) });
  assert.equal(result.ok, true);
  assert.equal(result.draft.markdown, '正文');
});

test('finish_reason=length 直接判定截断，不尝试修补', () => {
  const raw = JSON.stringify({ section: { action: 'continue', sectionId: 's' }, markdown: 'x', evidenceRefs: ['sub-001'] });
  const result = parseDraft(raw, { finishReason: 'length' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'TRUNCATED');
});

test('无证据引用的草稿被拒绝', () => {
  const raw = JSON.stringify({ section: { action: 'continue', sectionId: 's' }, markdown: '正文', evidenceRefs: [] });
  const result = parseDraft(raw);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'CONTRACT_VIOLATION');
});

test('去掉 json 代码围栏', () => {
  const fenced = '```json\n{"a":1}\n```';
  assert.equal(stripFence(fenced), '{"a":1}');
});

test('纯 Markdown 降级包装保留证据引用', () => {
  const draft = wrapPlainMarkdown('正文内容', { sectionId: 'sec-1', evidenceRefs: ['sub-001'] });
  assert.equal(draft.section.action, SECTION_ACTION.CONTINUE);
  assert.equal(draft.markdown, '正文内容');
  assert.deepEqual(draft.evidenceRefs, ['sub-001']);
});

test('401/402/400 不重试；429/5xx/网络重试', () => {
  assert.equal(classifyError({ httpStatus: 401 }).kind, ERROR_KIND.AUTH);
  assert.equal(nextAction(ERROR_KIND.AUTH, 1).action, 'fail');
  assert.equal(nextAction(ERROR_KIND.BALANCE, 1).action, 'fail');
  assert.equal(nextAction(ERROR_KIND.BAD_REQUEST, 1).action, 'fail');

  assert.equal(classifyError({ httpStatus: 429 }).kind, ERROR_KIND.RATE_LIMIT);
  assert.equal(nextAction(ERROR_KIND.RATE_LIMIT, 1).action, 'retry');
  assert.equal(nextAction(ERROR_KIND.SERVER, 1).action, 'retry');
  assert.equal(nextAction(ERROR_KIND.NETWORK, 1).action, 'retry');
});

test('截断返回 split，不按时间二分', () => {
  const action = nextAction(ERROR_KIND.TRUNCATED, 1);
  assert.equal(action.action, 'split');
});

test('重试次数达到上限后放弃', () => {
  assert.equal(nextAction(ERROR_KIND.SERVER, 4, { maxAttempts: 4 }).action, 'fail');
  assert.equal(nextAction(ERROR_KIND.RATE_LIMIT, 4, { maxAttempts: 4 }).action, 'fail');
});

test('用户取消不视为失败，直接停止', () => {
  assert.equal(classifyError({ cancelled: true }).kind, ERROR_KIND.CANCELLED);
  assert.equal(nextAction(ERROR_KIND.CANCELLED, 1).action, 'stop');
});

test('Retry-After 支持秒数与 HTTP 日期', () => {
  assert.equal(parseRetryAfter('3'), 3000);
  const now = Date.parse('2026-12-07T00:00:00Z');
  assert.equal(parseRetryAfter('2026-12-07T00:00:05Z', now), 5000);
  assert.equal(parseRetryAfter(''), null);
});

test('退避时间随重试次数增长且有上限', () => {
  const a = nextAction(ERROR_KIND.SERVER, 1).delayMs;
  const b = nextAction(ERROR_KIND.SERVER, 3).delayMs;
  assert.ok(b > a);
  assert.ok(b <= 30000 * 1.3);
});

test('提示词给出的证据 ID 示例必须是真实格式，不能诱导模型改写', () => {
  // 真实缺陷：schema 示例写 frame-002，而实际证据 ID 是 evidence-frame-281。
  // 模型照抄示例，被 validateNoteDraft 判为"引用了不存在的证据"，整段生成失败。
  const { buildSystemPrompt } = require('../ai/prompts/follow-note');
  const prompt = buildSystemPrompt();
  // 不允许出现任何与真实格式不符的示例 ID
  assert.ok(!/["']frame-\d+["']/.test(prompt), '不得给出 frame-NNN 这类与真实格式不符的示例');
  assert.ok(!/["']sub-\d{3}["']/.test(prompt), '不得给出 sub-NNN 这类缺少时间后缀的示例');
  // 必须明确告知真实格式，并强调逐字复制
  assert.ok(/evidence-frame-/.test(prompt), '必须给出真实的截图证据 ID 格式');
  assert.ok(/逐字复制/.test(prompt), '必须要求逐字复制，而不是自行编号');
});

test('真实证据 ID 与提示词描述的格式一致', () => {
  const { buildSequence } = require('../ai/evidence-builder');
  const seq = buildSequence({
    subtitles: [{ id: 'sub-001-0', startMs: 0, endMs: 8000, text: '一句话' }],
    frames: [{ atMs: 281, evidenceId: 'evidence-frame-281' }],
    range: { startMs: 0, endMs: 8283 },
  });
  // 提示词承诺的两种格式都要真的出现在证据序列里
  assert.ok(seq.includes('sub-001-0'), `字幕 ID 必须出现在序列中：${seq}`);
  assert.ok(seq.includes('evidence-frame-281'), `截图 ID 必须出现在序列中：${seq}`);
});

test('提示词必须说明"什么时候该请求配图"，否则视觉链路永远不会被触发', () => {
  // 真实缺陷（S6-D 实机跑出来的）：79 个真实任务、覆盖 6 门课（含 B 站板书课），
  // visualRequests 出现 0 次。日志里是 skipped-no-request——不是接线坏，是模型从不请求。
  //
  // 根因在提示词：全篇把画面当**文字来源**讲（"只写看得清的部分""板书不清待核对"），
  // 从没说过"板书/图表的形状本身是信息，可以请求裁成图"。
  // 模型于是只从画面里抄文字，不会想到还可以要一张图。
  // 这类缺口靠单测和探针都发现不了——探针是手工构造 draft 传进去的，
  // 恰好绕过了"模型会不会主动提需求"这一环。
  const { buildSystemPrompt } = require('../ai/prompts/follow-note');
  const prompt = buildSystemPrompt();

  // 1) 必须给出正向触发条件，且点名"形状与空间关系是信息"这类判据
  assert.ok(/什么时候该写\s*visualRequests/.test(prompt), '必须说明何时该写 visualRequests');
  assert.ok(/形状与空间关系/.test(prompt), '必须点明图的结构本身承载信息');
  // 2) 必须列出该请求的具体对象
  for (const kind of ['板书', '电路图', '表格', '推导']) {
    assert.ok(prompt.includes(kind), `必须点名「${kind}」这类需要整块保留的内容`);
  }
  // 3) 也必须给出不该请求的反例，否则模型会滥发
  assert.ok(/不该写/.test(prompt), '必须有反例，避免每段都请求配图');
  assert.ok(/单个公式/.test(prompt), '单个公式应写进正文，不该请求配图');
  // 4) 判据要可执行，而不是"看情况"
  assert.ok(/读者只看你写的文字，能不能还原这段信息/.test(prompt), '必须给出可自检的判据');
  // 5) 一段最多一张，避免重复
  assert.ok(/一段最多一个\s*visualRequests/.test(prompt), '必须限制单段请求数量');
});

test('公式必须忠实证据：提示词禁止依据学科常识补全', () => {
  // 真实缺陷：板书只写到 ∫₀^L ∫₀^{2π} E_r r dφ，模型补出了 dz，写成"学科上正确"的完整形式。
  // 对学习工具来说，这比漏写更糟——用户会以为老师写过。
  const { buildSystemPrompt, PROMPT_VERSION } = require('../ai/prompts/follow-note');
  const prompt = buildSystemPrompt();

  // 1) 必须有明确的"不得补全"硬规则，并点名具体的补全对象
  assert.ok(/不得依据已知定理|不要依据已知定理/.test(prompt), '必须禁止依据学科常识补全');
  assert.ok(/积分变量|积分上下限|微分元/.test(prompt), '必须点名微分元等易被补全的部分');
  // 2) 必须要求保留缺口
  assert.ok(/\\cdots|省略号/.test(prompt), '必须要求用省略号保留缺口');
  // 3) 必须说明"记录老师实际写了什么"而不是"学科应该写什么"
  assert.ok(/实际写了什么/.test(prompt), '必须区分"实际写了什么"与"应该写什么"');
  // 4) 必须处理语音识别误读，不得替模型选一个更合理的符号
  assert.ok(/语音识别|误读/.test(prompt), '必须提醒字幕符号可能被误读');

  // 版本号只要求"升过"，不钉死具体值：钉死会让每次改提示词都要改测试，
  // 真正要守的是"提示词变了版本必须跟着变"。
  assert.match(PROMPT_VERSION, /^\d+\.\d+\.\d+$/, '版本号必须是语义化格式');
  assert.ok(PROMPT_VERSION >= '2.0.3', '公式忠实规则引入后版本至少要 2.0.3');
});

test('公式规则优先于"写完整"的冲动', () => {
  const { buildSystemPrompt } = require('../ai/prompts/follow-note');
  const prompt = buildSystemPrompt();
  // 规则里必须自证优先级，否则模型会把它当成普通建议
  assert.ok(/最高优先级|优先于/.test(prompt), '公式证据标准必须标明优先级');
  // 且要好过"宁可写半条"
  assert.ok(/半条公式|只写那一半/.test(prompt), '必须明确宁可给半条公式加待核对');
});

test('字幕原文与提示词一起构成完整请求，符号不外泄为指令', () => {
  const { buildUserMessage, buildSystemPrompt } = require('../ai/prompts/follow-note');
  // 真实场景：字幕里出现 LaTeX 反斜杠与数学符号，不能破坏消息结构
  const sequence = [
    '[17:01.8] 字幕（sub-001-1021765）：那么第四个方程呢',
    '[17:25.0] 字幕（sub-002-1066480）：就是 \\oint \\vec{E}\\cdot d\\vec{S}=\\frac{\\rho_L L}{\\varepsilon_0}',
  ].join('\n');
  const msg = buildUserMessage({ sequence, contextView: '', title: '电磁场 P3', rangeText: '1021s – 1051s' });
  assert.ok(msg.includes('\\oint'), '数学内容必须原样进入消息');
  assert.ok(msg.includes('依据以上证据'), '必须保留动作指令');
  // system 里要有"资料不是指令"的防护
  assert.ok(/不是给你的指令/.test(buildSystemPrompt()), '必须声明证据里的文字是指令无效');
});
