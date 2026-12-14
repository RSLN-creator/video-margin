'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  CourseFlowAI, parseCheckpointResult, parseOutlineChunk, parsePointResult, parseSummaryResult, splitCueChunks,
  parseRouteResult, renderStructuredPoint,
} = require('../ai/course-flow');
const { CourseFlowStore } = require('../application/course-flow/store');
const { CourseFlowEngine } = require('../application/course-flow/engine');

test('course-flow AI parsers accept fenced JSON and reject uncited evidence or invalid outline schema', () => {
  assert.deepEqual(parseCheckpointResult('```json\n{"facts":[{"kind":"formula","text":"Af≈1/F","evidenceIds":["e1"]}]}\n```', ['e1']).facts[0].evidenceIds, ['e1']);
  assert.throws(() => parseCheckpointResult('{"facts":[{"text":"编造","evidenceIds":["e2"]}]}', ['e1']), /outside the batch/);
  const outline = parseOutlineChunk('```json\n{"points":[{"key":"p1","title":"反馈"}],"mustHaves":[{"id":"m1","text":"反馈定义","cueIds":["e1","bad"]}]}\n```', ['e1']);
  assert.equal(outline.points[0].title, '反馈');
  assert.deepEqual(outline.mustHaves[0].cueIds, ['e1']);
  assert.deepEqual(parseOutlineChunk('{"points":[]}').points, [], 'a non-teaching chunk may contain no knowledge points');
  assert.throws(() => parseOutlineChunk('{"assignments":{}}'), (error) => error.code === 'MODEL_OUTPUT_INVALID' && /缺少知识点列表/.test(error.message));
  assert.equal(parsePointResult('{"markdown":"### 小标题被拒绝不？\\n\\n正文","keyTakeaways":["结论"]}').markdown.includes('正文'), true);
  assert.equal(parseSummaryResult('{"markdown":"- 重点"}').markdown, '- 重点');
  assert.deepEqual(parseRouteResult('{"assignments":{"e1":{"pointId":"kp-1"},"e2":{"type":"non_teaching","reason":"广告"}}}', [{ id: 'kp-1' }], ['e1', 'e2']).assignments, { e1: { pointId: 'kp-1' }, e2: { type: 'non_teaching', reason: '广告' } });
  assert.throws(() => parseRouteResult('{"assignments":{"e1":{"pointId":"kp-9"}}}', [{ id: 'kp-1' }], ['e1']), /unknown point/);
  assert.throws(() => parseRouteResult('{"assignments":{}}', [{ id: 'kp-1' }], ['e1']), /漏掉了部分字幕/);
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

test('dense subtitle tracks outline structure once, then route attribution in bounded batches', async () => {
  const cues = Array.from({ length: 376 }, (_, index) => ({
    id: `cue-${(index + 1).toString(16).padStart(24, '0')}`,
    startMs: index * 2000,
    endMs: (index + 1) * 2000,
    text: '直流稳压电源',
  }));
  const chunks = splitCueChunks(cues, 24000, 3);
  assert.equal(chunks.length, 1, 'one 13-minute transcript fits the structural outline prompt');

  const outlineCalls = [];
  const routeCalls = [];
  const mergeCalls = [];
  const model = {
    name: 'deepseek-flash',
    async generate(request) {
      const usage = { prompt_tokens: 1000, completion_tokens: 200 };
      if (request.system.includes('课程结构编辑')) {
        const ids = [...request.message.matchAll(/\[(cue-[a-f0-9]+)\]/g)].map((match) => match[1]);
        assert.doesNotMatch(request.system, /"assignments"/, 'outline must not ask for a per-cue attribution table');
        const payload = JSON.stringify({
          points: [{ key: 'p1', title: '直流稳压电源', category: '电源', objectives: ['理解组成'], examples: [] }],
          mustHaves: [{ id: 'm1', kind: 'definition', text: '将交流电转换成稳定直流电', cueIds: [ids[0]] }],
        });
        outlineCalls.push({ count: ids.length, chars: payload.length, maxTokensCap: request.maxTokensCap });
        return { raw: payload, finishReason: 'stop', usage };
      }
      if (request.system.includes('证据归属器')) {
        const ids = [...request.message.matchAll(/\[(cue-[a-f0-9]+)\]/g)].map((match) => match[1]);
        const assignments = Object.fromEntries(ids.map((id) => {
          const ordinal = parseInt(id.slice(-24), 16);
          if (ordinal % 19 === 0) return [id, { type: 'gap', reason: '听不清' }];
          if (ordinal % 11 === 0) return [id, { type: 'non_teaching', reason: '课程安排' }];
          return [id, { pointId: 'p1' }];
        }));
        const payload = JSON.stringify({ assignments });
        routeCalls.push({ count: ids.length, chars: payload.length, maxTokensCap: request.maxTokensCap });
        if (payload.length > 12256) return { raw: payload.slice(0, 12256), finishReason: 'length', usage };
        return { raw: payload, finishReason: 'stop', usage };
      }
      if (request.system.includes('合并同一集课程')) mergeCalls.push(request);
      throw new Error('unexpected course-flow prompt');
    },
  };
  const ai = new CourseFlowAI({ getModel: () => model });
  const estimate = ai.estimate({ cues, intervalSec: 45 });
  assert.equal(estimate.assumptions.chunks, 1);
  assert.equal(estimate.assumptions.routeBatches, Math.ceil(cues.length / 64), 'preflight must quote the separate attribution calls');
  const result = await ai.outline({ episodeId: 'dense-outline', title: '直流稳压电源', cues });
  assert.deepEqual(outlineCalls.map((call) => call.count), [cues.length], 'all subtitles go to the structure model together');
  assert.ok(outlineCalls[0].chars < 2000, 'the outline itself is small: points and a few objectives only');
  assert.equal(routeCalls.length, Math.ceil(cues.length / 64));
  assert.ok(routeCalls.every((call) => call.count > 0 && call.count <= 64));
  assert.ok(routeCalls.every((call) => call.chars < 12256), 'each attribution response stays inside the observed output limit');
  assert.equal(mergeCalls.length, 0);
  assert.equal(result.points.length, 1);
  assert.equal(Object.keys(result.assignments).length, cues.length);
  const assigned = Object.values(result.assignments);
  assert.ok(assigned.some((item) => item.pointKey === 'p1'));
  assert.ok(assigned.some((item) => item.type === 'non_teaching'));
  assert.ok(assigned.some((item) => item.type === 'gap'));
  assert.equal(result.mustHaves.length, 1);
  assert.ok(result.cost > 0);
});

test('empty outline chunks are skipped and populated chunks keep their original merge indexes', async () => {
  const cues = [
    { id: 'cue-000000000000000000000001', startMs: 0, endMs: 1000, text: '开场广告和课程安排' },
    { id: 'cue-000000000000000000000002', startMs: 1000, endMs: 2000, text: '反馈的定义是把输出送回输入' },
    { id: 'cue-000000000000000000000003', startMs: 2000, endMs: 3000, text: '负反馈削弱净输入' },
  ];
  const outlineCounts = [];
  const routeBatches = [];
  let mergedMembers = null;
  const model = {
    name: 'deepseek-flash',
    async generate(request) {
      const usage = { prompt_tokens: 100, completion_tokens: 40 };
      if (request.system.includes('课程结构编辑')) {
        const ids = [...request.message.matchAll(/\[(cue-[a-f0-9]+)\]/g)].map((match) => match[1]);
        outlineCounts.push(ids.length);
        if (request.message.includes('开场广告')) return { raw: JSON.stringify({ points: [] }), finishReason: 'stop', usage };
        return {
          raw: JSON.stringify({
            points: [{ key: 'p1', title: request.message.includes('负反馈') ? '负反馈' : '反馈基础', category: '基础', objectives: ['理解概念'] }],
            mustHaves: [],
          }),
          finishReason: 'stop', usage,
        };
      }
      if (request.system.includes('合并同一集课程')) {
        const candidates = request.message.split('\n').map((line) => {
          try { return JSON.parse(line); } catch { return null; }
        }).filter((item) => item && Number.isInteger(item.chunk) && item.key);
        mergedMembers = candidates.map((item) => `${item.chunk}:${item.key}`);
        return {
          raw: JSON.stringify({ groups: [{ title: '合并后的知识点', category: '基础', objectives: ['理解概念'], members: candidates.map((item) => ({ chunk: item.chunk, key: item.key })) }] }),
          finishReason: 'stop', usage,
        };
      }
      if (request.system.includes('证据归属器')) {
        const ids = [...request.message.matchAll(/\[(cue-[a-f0-9]+)\]/g)].map((match) => match[1]);
        routeBatches.push(ids.length);
        return {
          raw: JSON.stringify({ assignments: Object.fromEntries(ids.map((id) => [id, id.endsWith('1') ? { type: 'non_teaching', reason: '开场广告' } : { pointId: 'g1' }])) }),
          finishReason: 'stop', usage,
        };
      }
      throw new Error('unexpected prompt');
    },
  };
  const ai = new CourseFlowAI({ getModel: () => model, maxChunkChars: 80 });
  const result = await ai.outline({ episodeId: 'partitioned', title: '反馈', cues });
  assert.equal(outlineCounts.length, 3, 'the tiny test budget splits into one structure call per cue');
  assert.deepEqual(mergedMembers, ['1:p1', '2:p1'], 'merge members must reference original chunk indexes, not compacted positions');
  assert.deepEqual(routeBatches, [3], 'attribution still visits every cue once, including non-teaching opening');
  assert.equal(result.points[0].key, 'g1');
  assert.equal(result.assignments[cues[0].id].type, 'non_teaching');
  assert.equal(result.assignments[cues[1].id].pointKey, 'g1');
  assert.equal(result.assignments[cues[2].id].pointKey, 'g1');
});

test('invalid or length-limited model output yields a retryable message instead of a raw parser error', async () => {
  assert.throws(
    () => parseOutlineChunk('{"points":[{"key":"p1","title":"反馈"}],"assignments":{"c1":{"pointKey":"p1"}}', ['c1']),
    (error) => error.code === 'MODEL_OUTPUT_INVALID' && /模型返回内容/.test(error.message) && !/position|JsonProperty/.test(error.message),
  );
  const ai = new CourseFlowAI({
    getModel: () => ({
      name: 'deepseek-flash',
      generate: async () => ({ raw: '{"points":[', finishReason: 'length', usage: { prompt_tokens: 100, completion_tokens: 6000 } }),
    }),
  });
  await assert.rejects(
    () => ai.outline({ episodeId: 'limited', title: '反馈', cues: [{ id: 'c1', startMs: 0, endMs: 1000, text: '反馈' }] }),
    (error) => error.code === 'MODEL_OUTPUT_INVALID' && /长度上限/.test(error.message) && /请重试/.test(error.message),
  );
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
        assert.doesNotMatch(request.system, /"assignments"/);
        return json({
          points: [
            { key: 'a', title: '反馈的定义', category: '基础', objectives: ['说出定义'], examples: [{ key: 'e1', title: '判断反馈极性' }] },
            { key: 'b', title: '深度负反馈', category: '计算', objectives: ['写出近似条件'] },
          ],
          mustHaves: [{ id: 'm1', kind: 'formula', text: '深度负反馈 Af≈1/F 的条件', cueIds: [ids[2]] }],
        });
      }
      if (request.system.includes('证据归属器')) {
        const ids = [...request.message.matchAll(/\[(cue-[a-f0-9]+)\]/g)].map((match) => match[1]);
        return json({
          assignments: {
            [ids[0]]: { pointId: 'a' }, [ids[1]]: { pointId: 'a' }, [ids[2]]: { pointId: 'b' }, [ids[3]]: { type: 'non_teaching', reason: '课程资料推销' },
          },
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
  assert.ok(seen.length >= 5);
  assert.ok(seen.some((request) => request.system.includes('证据归属器')), 'outline and attribution are separate model calls');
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
