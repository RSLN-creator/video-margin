'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  CourseFlowAI, parseCheckpointResult, parseOutlineChunk, parsePointResult, parseSummaryResult, splitCueChunks,
  parseRouteResult, renderStructuredPoint,
} = require('../ai/course-flow');
const { CourseFlowStore } = require('../application/course-flow/store');
const { CourseFlowEngine } = require('../application/course-flow/engine');

test('course-flow AI parsers accept fenced JSON and reject uncited or missing coverage', () => {
  assert.deepEqual(parseCheckpointResult('```json\n{"facts":[{"kind":"formula","text":"Af≈1/F","evidenceIds":["e1"]}]}\n```', ['e1']).facts[0].evidenceIds, ['e1']);
  assert.throws(() => parseCheckpointResult('{"facts":[{"text":"编造","evidenceIds":["e2"]}]}', ['e1']), /outside the batch/);
  assert.throws(() => parseOutlineChunk('{"points":[{"key":"p1","title":"反馈"}],"assignments":{}}', ['e1']), /missed cue e1/);
  assert.equal(parsePointResult('{"markdown":"### 小标题被拒绝不？\\n\\n正文","keyTakeaways":["结论"]}').markdown.includes('正文'), true);
  assert.equal(parseSummaryResult('{"markdown":"- 重点"}').markdown, '- 重点');
  assert.deepEqual(parseRouteResult('{"assignments":{"e1":{"pointId":"kp-1"},"e2":{"type":"non_teaching","reason":"广告"}}}', [{ id: 'kp-1' }], ['e1', 'e2']).assignments, { e1: { pointId: 'kp-1' }, e2: { type: 'non_teaching', reason: '广告' } });
  assert.throws(() => parseRouteResult('{"assignments":{"e1":{"pointId":"kp-9"}}}', [{ id: 'kp-1' }], ['e1']), /unknown point/);
});

test('structured point renderer creates readable soft-callout note blocks deterministically', () => {
  const md = renderStructuredPoint({
    oneLine: '开环比较器没有负反馈，虚短不成立。', definition: '输出只有高、低饱和电平。',
    conditions: ['开环工作', '非线性区'], steps: ['判断反馈通路', '比较输入与门限'],
    formulas: [{ formula: 'u_O=+U_{OM}', condition: 'u_P>u_N' }],
    examples: [{ title: '过零比较器', problem: 'u_I 与零比较', steps: ['u_I>0 输出高电平'], result: '输出为方波' }],
    pitfalls: ['不要使用虚短'], evidence: [{ atMs: 754000, quote: '虚短不成立' }],
  });
  assert.match(md, /> \[!abstract\] 一句话结论\n> 开环比较器/);
  assert.match(md, /1\. 判断反馈通路\n2\. 比较输入与门限/);
  assert.match(md, /\$\$u_O=\+U_\{OM\}\$\$\n\n适用条件：u_P>u_N/);
  assert.match(md, /> \[!example\] 过零比较器/);
  assert.match(md, /> \[!warning\] 易错点/);
  assert.match(md, /回看：12:34/);
  const parsed = parsePointResult(JSON.stringify({ oneLine: '结论先写', keyTakeaways: ['结论'], evidenceRefs: ['e1'] }));
  assert.match(parsed.markdown, /^> \[!abstract\] 一句话结论/);
  assert.equal(parsed.structured.keyTakeaways[0], '结论');
});

test('outline chunks overlap and keep every cue covered', () => {
  const cues = Array.from({ length: 30 }, (_, index) => ({ id: `c${index}`, text: '反馈放大电路' }));
  const chunks = splitCueChunks(cues, 120, 3);
  assert.ok(chunks.length > 1);
  for (let index = 0; index < cues.length; index += 1) {
    assert.ok(chunks.some((chunk) => chunk.primaryIds.includes(cues[index].id)), `cue c${index} is missing from all chunks`);
  }
  for (let index = 1; index < chunks.length; index += 1) assert.ok(chunks[index].start < chunks[index - 1].end, 'chunks overlap');
});

function json(value) {
  return { raw: `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``, usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1000, completion_tokens: 200 } };
}

test('CourseFlowAI adapter drives the engine end to end with JSON-only model responses', async () => {
  let now = 0;
  const cues = [
    { startMs: 0, endMs: 10000, text: '反馈的定义是把输出送回输入' },
    { startMs: 10000, endMs: 20000, text: '负反馈削弱净输入' },
    { startMs: 20000, endMs: 30000, text: '深度负反馈时 Af 约等于 1/F' },
    { startMs: 30000, endMs: 40000, text: '这门课的资料在评论区' },
  ];
  const seen = [];
  const fakeModel = {
    name: 'deepseek-flash',
    async generate(request) {
      seen.push(request);
      if (request.system.includes('课程结构编辑')) {
        const ids = [...request.message.matchAll(/\[(cue-[a-f0-9]+)\]/g)].map((match) => match[1]);
        return json({
          points: [
            { key: 'a', title: '反馈的定义', category: '基础', objectives: ['说出定义'], examples: [{ key: 'e1', title: '判断反馈极性' }] },
            { key: 'b', title: '深度负反馈', category: '计算', objectives: ['写出近似条件'] },
          ],
          assignments: {
            [ids[0]]: { pointKey: 'a' }, [ids[1]]: { pointKey: 'a' }, [ids[2]]: { pointKey: 'b' }, [ids[3]]: { type: 'non_teaching', reason: '课程资料推销' },
          },
          mustHaves: [{ id: 'm1', kind: 'formula', text: '深度负反馈 Af≈1/F 的条件', cueIds: [ids[2]] }],
        });
      }
      if (request.system.includes('随堂记录员')) {
        const ids = [...request.message.matchAll(/\[(cue-[a-f0-9]+)\]/g)].map((match) => match[1]);
        return json({ facts: ids.map((id) => ({ kind: 'definition', text: `事实 ${id.slice(-4)}`, evidenceIds: [id] })) });
      }
      if (request.system.includes('学科课程主编')) {
        assert.match(request.message, /必须项/);
        return json({ markdown: '**正式正文**：负反馈使净输入减小，且需满足 $|1+AF|\\gg1$。', keyTakeaways: ['负反馈削弱净输入'], evidenceRefs: [], gaps: [] });
      }
      if (request.system.includes('顶部重点总结')) {
        return json({ markdown: '- 反馈有正负；深度负反馈近似只在条件下成立。', keyTakeaways: [] });
      }
      throw new Error('unexpected system prompt');
    },
  };
  const ai = new CourseFlowAI({ getModel: () => fakeModel });
  const estimate = await new CourseFlowEngine({ episodeId: 'ep-ai', store: new CourseFlowStore({ read: async () => null, write: async () => {} }), ai, notes: {}, clock: () => now }).preflight({ title: '反馈', cues, intervalSec: 45 });
  assert.ok(estimate.estimate.low > 0 && estimate.estimate.high >= estimate.estimate.low);
  assert.ok(estimate.estimate.high <= estimate.estimate.low * 1.5 + 0.02);
  assert.equal(estimate.reserveForFinalize, estimate.estimate.finalize.high);
  const rows = new Map();
  const files = new Map();
  const store = new CourseFlowStore({ read: async (id) => rows.get(id) ?? null, write: async (id, text) => rows.set(id, text), now: () => now });
  const notes = {
    async read({ notePath }) { const file = files.get(notePath); return file ? { exists: true, raw: file.raw, fileId: 'f1' } : { exists: false, raw: '', fileId: null }; },
    async commit({ notePath, expectedRaw, exists, text }) {
      const file = files.get(notePath);
      if (exists && (!file || file.raw !== expectedRaw)) throw new Error('conflict');
      if (!exists && file) throw new Error('exists');
      files.set(notePath, { raw: text, fileId: 'f1' });
      return { fileId: 'f1' };
    },
  };
  const engine = new CourseFlowEngine({ episodeId: 'ep-ai', store, ai, notes, clock: () => now });
  await engine.load();
  const started = await engine.start({ title: '反馈', cues, notePath: 'Video Notes/反馈.md', intervalSec: 45, budget: { softCap: estimate.defaultSoftCap, reserveForFinalize: estimate.reserveForFinalize } });
  assert.equal(started.ok, true, JSON.stringify(started));
  await engine.markWatched(0, 40000);
  await engine.checkpointNow();
  const ended = await engine.handleNaturalEnd({ nowMs: now });
  assert.equal(ended.ok, true, JSON.stringify(ended));
  const raw = files.get('Video Notes/反馈.md').raw;
  assert.match(raw, /## 全课重点/);
  assert.match(raw, /\*\*正式正文\*\*/);
  assert.doesNotMatch(raw, /这门课的资料在评论区/);
  assert.ok(seen.length >= 4);
  assert.equal(ai.costs.checkpoint > 0, true);
});

test('CourseFlowAI works with production ModelAdapter.post() contract', async () => {
  const calls = [];
  const productionModel = {
    name: 'deepseek-flash',
    async post(path, body, timeoutMs, signal) {
      calls.push({ path, body, timeoutMs, hasSignal: Boolean(signal) });
      assert.equal(path, '/chat/completions');
      assert.equal(body.model, 'deepseek-flash');
      assert.equal(body.stream, false);
      assert.equal(body.thinking.type, 'disabled');
      assert.equal(body.messages[0].role, 'system');
      return {
        choices: [{ message: { content: '```json\n{"facts":[{"kind":"definition","text":"负反馈削弱净输入","evidenceIds":["e1"]}]}\n```' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1000, completion_tokens: 100 },
      };
    },
  };
  const ai = new CourseFlowAI({ getModel: () => productionModel });
  const result = await ai.checkpoint({ point: { title: '反馈', objectives: [] }, evidence: [{ id: 'e1', startMs: 0, text: '负反馈削弱净输入' }] });
  assert.equal(result.facts[0].text, '负反馈削弱净输入');
  assert.ok(result.cost > 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].hasSignal, false);
});

test('smart pacing preflight upper bound includes up to twice the fixed-interval checkpoint calls', () => {
  const ai = new CourseFlowAI({ getModel: () => ({}) });
  const minutes = 40;
  const cues = Array.from({ length: minutes * 2 }, (_, index) => ({ startMs: index * 30000, endMs: (index + 1) * 30000, text: '反馈放大器近似条件推导' }));
  const fixed = ai.estimate({ cues, intervalSec: 45, smartPacing: false });
  const smart = ai.estimate({ cues, intervalSec: 45, smartPacing: true });
  assert.equal(fixed.assumptions.checkpointCalls, fixed.assumptions.baseCheckpointCalls);
  assert.ok(smart.assumptions.checkpointCalls <= smart.assumptions.baseCheckpointCalls * 2);
  assert.ok(smart.assumptions.checkpointCalls > smart.assumptions.baseCheckpointCalls);
  assert.ok(smart.checkpoint.high > fixed.checkpoint.high);
  assert.ok(smart.high <= smart.low * 1.5 + 0.02);
  const fast = ai.estimate({ cues, intervalSec: 15, smartPacing: true });
  assert.equal(fast.assumptions.checkpointCalls, fast.assumptions.baseCheckpointCalls);
  const short = ai.estimate({ cues, intervalSec: 10, smartPacing: true });
  assert.equal(short.assumptions.checkpointCalls, short.assumptions.baseCheckpointCalls, 'short custom intervals never undercount the fixed cadence');
});

test('summary receives partial-view scope so the model summarizes only watched content', async () => {
  const requests = [];
  const model = {
    name: 'deepseek-flash',
    async generate(request) {
      requests.push(request);
      return { raw: '{"markdown":"- 只总结已观看部分","keyTakeaways":[]}', usage: { prompt_tokens: 100, completion_tokens: 20 } };
    },
  };
  const ai = new CourseFlowAI({ getModel: () => model });
  const result = await ai.summary({
    noteTitle: '反馈',
    points: [{ pointId: 'kp-2', title: '深度负反馈', keyTakeaways: ['近似条件'] }],
    fullWatched: false,
    scopeLine: '已观看 00:20–00:40；未观看开头。',
  });
  assert.match(result.markdown, /只总结已观看部分/);
  assert.match(requests[0].message, /观看范围：已观看 00:20–00:40；未观看开头。/);
  assert.match(requests[0].message, /选编顶部本轮重点总结/);
  assert.doesNotMatch(requests[0].message, /选编顶部全课重点总结/);
});
