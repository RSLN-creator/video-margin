'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ObsidianCourseFlow } = require('../adapters/obsidian-course-flow');

function fakeVault() {
  const files = new Map();
  const dirs = new Set(['']);
  const adapter = {
    async exists(path) { return files.has(path) || dirs.has(path); },
    async read(path) { if (!files.has(path)) throw new Error(`missing ${path}`); return files.get(path); },
    async write(path, text) { const folder = path.split('/').slice(0, -1).join('/'); if (folder && !dirs.has(folder)) throw new Error(`parent folder missing ${folder}`); files.set(path, text); },
    async mkdir(path) { dirs.add(path.replace(/\/+$/, '')); },
    async list(folder) { const prefix = `${folder}/`; return { files: [...files.keys()].filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/')), folders: [] }; },
    async remove(path) { files.delete(path); },
  };
  return {
    files, adapter,
    configDir: '.obsidian',
    getAbstractFileByPath(path) { return files.has(path) && path.endsWith('.md') ? { path, extension: 'md' } : null; },
    async read(file) { return files.get(file.path); },
    async modify(file, text) { files.set(file.path, text); },
    async create(path, text) { const folder = path.split('/').slice(0, -1).join('/'); if (folder && !dirs.has(folder)) throw new Error('missing folder'); files.set(path, text); },
  };
}

test('experimental course-flow: binding preflight -> playback -> auto finalize through real adapters', async () => {
  const vault = fakeVault();
  const calls = [];
  const model = {
    name: 'deepseek-flash',
    async post(path, body) {
      const system = body.messages[0].content;
      const message = body.messages[1].content;
      calls.push(system.slice(0, 24));
      if (system.includes('课程结构编辑')) {
        const ids = [...message.matchAll(/\[(cue-[a-f0-9]+)\]/g)].map((m) => m[1]);
        return { choices: [{ message: { content: JSON.stringify({
          points: [
            { key: 'p1', title: '反馈的定义', category: '基础', objectives: ['说出反馈定义'] },
            { key: 'p2', title: '深度负反馈', category: '计算', objectives: ['写出近似条件'] },
          ],
          mustHaves: [{ id: 'm1', kind: 'formula', text: 'Af≈1/F 需 |1+AF|≫1', cueIds: [ids[2]] }],
        }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 2000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 2000, completion_tokens: 500 } };
      }
      if (system.includes('证据归属器')) {
        const ids = [...message.matchAll(/\[(cue-[a-f0-9]+)\]/g)].map((m) => m[1]);
        return { choices: [{ message: { content: JSON.stringify({
          assignments: { [ids[0]]: { pointId: 'p1' }, [ids[1]]: { pointId: 'p1' }, [ids[2]]: { pointId: 'p2' }, [ids[3]]: { type: 'non_teaching', reason: '课程广告' } },
        }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 800, completion_tokens: 150 } };
      }
      if (system.includes('随堂记录员')) {
        const ids = [...message.matchAll(/\[(cue-[a-f0-9]+)\]/g)].map((m) => m[1]);
        return { choices: [{ message: { content: JSON.stringify({ facts: ids.map((id) => ({ kind: 'definition', text: `要点-${id.slice(-4)}`, evidenceIds: [id] })) }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 800, completion_tokens: 120 } };
      }
      if (system.includes('学科课程主编')) {
        const title = /# 知识点：(.+)/.exec(message)?.[1] || '知识点';
        return { choices: [{ message: { content: JSON.stringify({ markdown: `**${title}**：按证据整理的正式讲解。`, keyTakeaways: [`${title}核心结论`], evidenceRefs: [], gaps: [] }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1500, completion_tokens: 300 } };
      }
      if (system.includes('顶部重点总结')) {
        return { choices: [{ message: { content: JSON.stringify({ markdown: '- 反馈定义与深度负反馈近似。', keyTakeaways: [] }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 400, completion_tokens: 100 } };
      }
      throw new Error(`unexpected prompt: ${system.slice(0, 40)}`);
    },
  };
  const plugin = { app: { vault }, settings: { model: 'deepseek-flash' }, model };
  const flow = new ObsidianCourseFlow(plugin);
  const binding = {
    key: 'bilibili:cheese:ep-e2e', meta: { title: '反馈' },
    cues: [
      { start: 0, end: 10, text: '反馈的定义' },
      { start: 10, end: 20, text: '反馈的极性' },
      { start: 20, end: 30, text: '深度负反馈近似' },
      { start: 30, end: 40, text: '课程广告' },
    ],
  };
  const file = { path: 'Video Notes/反馈.md', basename: '反馈' };
  const preflight = await flow.preflightBinding({ binding, file, intervalSec: 5 });
  assert.ok(preflight.estimate.low > 0);
  assert.equal(calls.length, 0, 'preflight never calls model');
  const started = await flow.startBinding({ binding, file, intervalSec: 5 });
  assert.equal(started.ok, true, JSON.stringify(started));
  const notePath = 'Video Notes/反馈.md';
  assert.match(vault.files.get(notePath), /### 反馈的定义/);
  const base = Date.now();
  let result;
  const positions = [0, 5000, 10000, 15000, 20000, 25000, 30000, 35000, 39500, 40000];
  for (let step = 0; step < positions.length; step += 1) {
    const position = positions[step];
    result = await flow.onPlaybackSample(binding.key, {
      positionMs: position, durationMs: 40000, playing: step < positions.length - 1, ended: step === positions.length - 1, nowMs: base + step * 6000,
    });
    if (step === 0) await new Promise((resolve) => setTimeout(resolve, 600));
  }
  assert.ok(result.finish, 'natural end should start background finalization');
  const finalized = await result.finish;
  assert.equal(finalized.ok, true, JSON.stringify(finalized));
  const raw = vault.files.get(notePath);
  assert.match(raw, /## 全课重点/);
  assert.match(raw, /反馈定义与深度负反馈近似/);
  assert.match(raw, /按证据整理的正式讲解/);
  assert.match(raw, /反馈的定义/);
  assert.match(raw, /深度负反馈/);
  assert.doesNotMatch(raw, /课程广告/);
  assert.ok(calls.some((item) => item.includes('证据归属器')));
  assert.ok(calls.some((item) => item.includes('随堂记录员')));
  assert.ok(calls.some((item) => item.includes('学科课程主编')));
  assert.ok(calls.some((item) => item.includes('顶部重点总结')));
  const engine = await flow.engine(binding.key);
  assert.equal(engine.getStatus().phase, 'finalized');
  assert.equal(engine.state.coverageReport.unassignedCount, 0);
  assert.equal(engine.state.coverageReport.points.length, 2);
});
