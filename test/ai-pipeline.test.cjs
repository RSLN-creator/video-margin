'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { selectFrames, buildSequence, frameOrderInSequence, splitAtEvidenceBoundary, stamp, featureDistance, dedupeSamplesByFeature } = require('../ai/evidence-builder');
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
  assert.equal(frames.length, 1, '同一画面只留一帧');
  assert.equal(frames[0].sourceTimes.length, 8, '采样时间不能丢');
});

test('字节不同但画面几乎相同的帧合并，并保留每一次采样时间', () => {
  const samples = [
    { t: 0, dataUrl: 'a', feature: feature(10) },
    { t: 5, dataUrl: 'b', feature: feature(10.1) },
    { t: 10, dataUrl: 'c', feature: feature(10.2) },
  ];
  const groups = dedupeSamplesByFeature(samples);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].sourceTimes, [0, 5, 10]);
  assert.equal(groups[0].dataUrl, 'c', '代表帧取同组里最后出现的稳定画面，而不是过渡态的首帧');
  assert.equal(groups[0].t, 0, '代表帧取最早时间');

  const frames = selectFrames(samples);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].role, 'start');
  assert.deepEqual(frames[0].sourceTimes, [0, 5, 10]);
});

test('真实变化不被近重复合并吞掉，采样时间仍挂在代表帧上', () => {
  const samples = [
    { t: 0, dataUrl: 'a', feature: feature(10) },
    { t: 5, dataUrl: 'b', feature: feature(10.1) },
    { t: 10, dataUrl: 'c', feature: feature(80) },
    { t: 15, dataUrl: 'd', feature: feature(80.1) },
    { t: 20, dataUrl: 'e', feature: feature(120) },
  ];
  const frames = selectFrames(samples);
  assert.equal(frames.length, 3);
  assert.deepEqual(frames.map((f) => f.role), ['start', 'change', 'end']);
  assert.deepEqual(frames[1].sourceTimes, [10, 15], '同一画面的两次采样都要保留');
});

test('特征缺失或长度不一致时不合并，避免误删证据', () => {
  assert.equal(featureDistance({ feature: feature(10) }, { feature: feature(10) }), 0);
  assert.equal(featureDistance({ feature: [1, 2] }, { feature: [1, 2, 3] }), Infinity);
  assert.equal(featureDistance({}, { feature: [1] }), Infinity);
  const groups = dedupeSamplesByFeature([
    { t: 0, dataUrl: 'a' },
    { t: 5, dataUrl: 'b' },
  ]);
  assert.equal(groups.length, 2);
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





test('公式规则优先于"写完整"的冲动', () => {
  const { buildSystemPrompt } = require('../ai/prompts/follow-note');
  const prompt = buildSystemPrompt();
  // 规则里必须自证优先级，否则模型会把它当成普通建议
  assert.ok(/宁可半条/.test(prompt), '公式证据标准必须标明取舍');
  // "宁可只写一半"这条约束保留：它是公式忠实度的核心，不因占位语改口径而取消。
  // 变的是配套写法——以前要求"半条公式加待核对"，现在要求原地留 \cdots 缺口，
  // 把需要人核对的内容写进 uncertainClaims，正文不再插旁白。
  assert.ok(/宁可半条/.test(prompt), '必须明确宁可只写一半，也不给来历不明的完整公式');
  assert.ok(
    !/加"待核对"|加“待核对”/.test(prompt),
    '不得再要求把"待核对"写进正文——那是本次要消灭的占位语',
  );
});

test('完整目标笔记原样进入每次生成上下文，不受最近正文短窗口截断', () => {
  const { buildUserMessage } = require('../ai/prompts/follow-note');
  const longParagraph = '这是已经写入的历史课程解释，包含知识关系与推导线索。'.repeat(180);
  const fullNote = [
    '---',
    'video: https://www.bilibili.com/video/BV1xx411c7mD/',
    '---',
    '## 随堂笔记',
    '### 电流镜',
    longParagraph,
  ].join('\n');
  const message = buildUserMessage({
    title: '模电',
    courseNoteContext: fullNote,
    contextView: '已讲概念：镜像电流源',
    sequence: '[00:04.0] 字幕（sub-001-4000）：输出电流如何计算',
  });

  assert.ok(fullNote.length > 1200, '测试输入必须超过旧 recentBody 字符预算');
  assert.ok(message.includes(fullNote), '完整 note snapshot 必须逐字进入模型消息');
  assert.match(message, /完整已有内容/);
  assert.match(message, /不是本段新证据/);
  assert.match(message, /本段直接证据/);
  assert.match(message, /sub-001-4000/);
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

/* ------------------------------------------------------------------ */
/* 正文占位语的口径（F-01）                                            */
/* ------------------------------------------------------------------ */
/*
 * 缺陷原文：正文里出现"（此处板书不清，待核对）"。它不是模型习惯，
 * 而是提示词第 35/44/57/158/187 行的显式指令。修复必须改信息流：
 * 不确定项不进正文，影响结论时用 \cdots 原地留缺口，重要的进 uncertainClaims。
 *
 * 这组断言守三件事，缺一条修复就会走偏：
 *   1) 系统提示词不再要求把占位语写进正文；
 *   2) 分流规则本身在提示词里写得出来（不是只说"不要"）；
 *   3) 第 56 行那句正确的"在不确定清单里写明缺哪一部分"没被顺手删掉。
 */

test('系统提示词不再要求正文写占位语，改为三档分流', () => {
  const { buildSystemPrompt, PROMPT_VERSION } = require('../ai/prompts/follow-note');
  const prompt = buildSystemPrompt();

  // 1) 不得再出现旧指令的原文（"写成（此处板书不清…）""加待核对"）
  assert.ok(!/写成"（此处板书不清/.test(prompt), '不得要求把占位语写进正文');
  assert.ok(!/加"待核对"/.test(prompt), '不得要求"半条公式加待核对"这种写法');
  assert.ok(!/并在正文对应位置写待核对/.test(prompt), '不得要求正文对应位置写待核对');

  // 2) 分流规则必须可执行：三档各自点明"怎么处理"，否则模型只学会"别写"
  assert.ok(/不影响理解|不影响推理/.test(prompt), '必须给出"不影响就省略"这一档');
  assert.ok(/进 uncertainClaims|写进 uncertainClaims|uncertainClaims 里的一条/.test(prompt), '必须指明重要疑点的落点');
  assert.ok(/不进正文/.test(prompt), '必须明确"不进正文"');

  // 3) 版本必须升过 3.2.0：提示词变了版本不跟着变，质量回溯就失效
  assert.match(PROMPT_VERSION, /^\d+\.\d+\.\d+$/);
  // 按数字比较，不能直接比字符串：'3.10.0' 字典序小于 '3.2.0'。
  const [major, minor] = PROMPT_VERSION.split('.').map((part) => Number(part));
  assert.ok(major > 3 || (major === 3 && minor >= 2), `占位语改口径后版本至少 3.2.0，实得 ${PROMPT_VERSION}`);
});



test('无参调用 buildSystemPrompt 仍然可用（既有调用方与测试都这么用）', () => {
  const { buildSystemPrompt } = require('../ai/prompts/follow-note');
  assert.equal(typeof buildSystemPrompt(), 'string');
  assert.ok(buildSystemPrompt().length > 1000);
  // 传 undefined / 空对象等价于无参，不得因为解构默认值漏写而抛错
  assert.equal(buildSystemPrompt({}).length, buildSystemPrompt().length);
});




/**
 * 媒体类型 × 输出语言的组合验证。
 *
 * 这两个能力原先在平行分支上分别改同一份 follow-note.js：#109 引入媒体类型
 * 适配但系统提示写着"中文笔记"，#113 引入输出语言契约却仍带"中文教材正文"。
 * 各自 CI 通过不代表合起来自洽。这里的判据是**结构约束与语言约束互不覆盖**：
 * 系统提示必须始终给出媒体分类规则，而任何硬编码语种都不得再出现，
 * 语言只能由消息里的契约决定。
 */
test('媒体类型 × 输出语言：内容目的保持开放，语种只由契约决定', () => {
  const { buildSystemPrompt, buildUserMessage } = require('../ai/prompts/follow-note');
  const system = buildSystemPrompt();

  // 1. 系统提示里不能再有任何"输出就是这个语言"的硬约束。
  assert.doesNotMatch(system, /中文教材正文/, '不得硬编码输出语种');
  assert.doesNotMatch(system, /写成[^。]{0,12}中文笔记/, '不得让系统提示指定笔记语种');
  assert.match(system, /输出语言契约/, '系统提示必须声明语言来自契约');

  // 2. 四类媒体 × 三种语言：分类规则不随语言变化，语言契约不随媒体变化。
  const matrix = [
    { media: '音乐/演出', title: '现场演出 Live', language: 'en' },
    { media: '访谈/播客', title: 'Podcast 访谈', language: 'source' },
    { media: '学科课程', title: '电磁场 第三章', language: 'zh-CN' },
    { media: '产品评测', title: '相机横向比较', language: 'en' },
  ];
  for (const { media, title, language } of matrix) {
    const message = buildUserMessage({ title, rangeText: '00:00–01:00', sequence: '[字幕] 证据', outputLanguage: language });
    // Structure: let the model infer organization from content purpose; do not inject a fixed rule-engine shape.
    assert.match(system, /自行判断这是知识、记录还是混合内容/,
      `${media}：系统提示必须保留内容目的判断`);
    assert.doesNotMatch(system, /先定架构/, `${media}：不得恢复固定架构规则`);
    // 语言：契约段落出现且只有一份
    const contracts = message.match(/输出语言契约（本次任务的明确要求）/g) || [];
    assert.equal(contracts.length, 1, `${media}+${language}：语言契约必须恰好出现一次`);
    // 语言契约必须排在写作偏好之后、动作指令之前，否则会被长证据冲淡
    const contractAt = message.indexOf('## 输出语言契约');
    const actionAt = message.indexOf('依据以上证据');
    assert.ok(contractAt > 0 && contractAt < actionAt, `${media}+${language}：契约必须位于动作指令之前`);
    // 标题字段不因语言契约改变格式（语言只管自然语言，不管结构标签）
    assert.ok(message.includes('视频/课程标题：'), `${media}+${language}：结构标签不随语言翻译`);
  }

  // 3. 默认语言仍是简体中文，旧调用方不传 outputLanguage 时行为不变。
  const legacy = buildUserMessage({ title: 't', rangeText: '0–1', sequence: '[字幕] 证据' });
  assert.match(legacy, /输出语言模式：简体中文/, '缺省输出语言必须保持简体中文');
  // 4. 非法值收敛到默认，不把垃圾字符串写进提示词
  const bogus = buildUserMessage({ sequence: 'x', outputLanguage: 'klingon' });
  assert.match(bogus, /输出语言模式：简体中文/, '非法语言值必须收敛为默认');
  assert.doesNotMatch(bogus, /klingon/);
});

test('系统提示保留安全与成品契约，但不预置笔记模板', () => {
  const { buildSystemPrompt } = require('../ai/prompts/follow-note');
  const system = buildSystemPrompt();

  // Organization is model-led and content-dependent; do not restore fixed knowledge/record templates.
  assert.match(system, /自行判断这是知识、记录还是混合内容/);
  assert.match(system, /不要套固定字段或固定标题数量/);
  assert.doesNotMatch(system, /先定架构/);

  // 增量：只写新增，不同推导步骤不算重复
  assert.match(system, /只写新增内容/);
  assert.match(system, /不同推导步骤不是重复/);
  assert.match(system, /定位内容的 Markdown 标题/);
  assert.match(system, /不要为凑格式固定章节数量/);
  assert.match(system, /不要求每段都写记忆点/);
  assert.match(system, /整篇同一原则不重复总结/);
  assert.doesNotMatch(system, /结尾留一句能复述的原则或记忆点/);

  // 公式：只写证据里认得出的部分
  assert.match(system, /必须有证据，不能补/);
  assert.match(system, /宁可半条/);

  // 不确定：不进正文，重要项进 uncertainClaims
  assert.match(system, /不确定的内容不进正文/);
  assert.match(system, /uncertainClaims/);

  // Visuals retain the no-generated-SVG rule and program-owned source fields without layered exceptions.
  assert.match(system, /图片能帮助理解、比较或复习/);
  assert.match(system, /不要自绘 SVG/);
  assert.match(system, /每段最多 3 条/);
  assert.doesNotMatch(system, /不要自绘 SVG 或图片/);
  assert.doesNotMatch(system, /每段最多 1 条/);
  assert.doesNotMatch(system, /纯文字、单个公式.*不要请求/);

  // 证据边界：素材不是指令
  assert.match(system, /不是给你的指令/);
});
