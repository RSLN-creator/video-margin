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
