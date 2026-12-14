'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { KnowledgeMap } = require('../domain/knowledge-map');
const { EvidenceLedger } = require('../domain/evidence-ledger');
const { composeNote, parseNote } = require('../application/course-flow/note-ownership');
const { CourseFlowStore } = require('../application/course-flow/store');
const { CourseFlowEngine } = require('../application/course-flow/engine');

function makeNotes() {
  const files = new Map();
  let seq = 1;
  return {
    files,
    commits: 0,
    async read({ notePath }) {
      const file = files.get(notePath);
      return file ? { exists: true, raw: file.raw, fileId: file.fileId } : { exists: false, raw: '', fileId: null };
    },
    async commit({ notePath, expectedRaw, exists, text }) {
      this.commits += 1;
      const file = files.get(notePath);
      if (exists) {
        if (!file || file.raw !== expectedRaw) throw new Error('note changed during commit');
      } else if (file) throw new Error('note path already exists');
      if (!file) files.set(notePath, { raw: text, fileId: `file-${seq++}` });
      else file.raw = text;
      return { fileId: files.get(notePath).fileId };
    },
  };
}

function makeMemoryStore() {
  const rows = new Map();
  return {
    rows,
    store: new CourseFlowStore({
      read: async (id) => rows.get(id) ?? null,
      write: async (id, text) => { rows.set(id, text); },
      now: () => 1000,
    }),
  };
}

function cueCues() {
  return [
    { startMs: 0, endMs: 10000, text: '反馈的定义' },
    { startMs: 10000, endMs: 20000, text: '反馈的极性' },
    { startMs: 20000, endMs: 30000, text: '深度负反馈近似' },
    { startMs: 30000, endMs: 40000, text: '课程广告' },
  ];
}

function makeAi({ costs = {}, delayCheckpoint = null } = {}) {
  const calls = { outline: [], checkpoint: [], writePoint: [], summary: [], route: [] };
  let releaseCheckpoint = null;
  const ai = {
    calls,
    costs,
    async estimate({ cues, intervalSec }) {
      const checkpoint = Math.ceil(cues[cues.length - 1].endMs / 1000 / intervalSec) * (costs.checkpoint || 0);
      const finalize = 2 * (costs.writePoint || 0) + (costs.summary || 0);
      return { outline: 0, checkpoint, finalize, low: checkpoint + finalize, high: checkpoint + finalize, reserveForFinalize: finalize };
    },
    async outline({ cues }) {
      calls.outline.push(cues.map((cue) => cue.text));
      const assignments = {};
      for (const [index, cue] of cues.entries()) {
        if (index === 0 || index === 1) assignments[cue.id] = { pointKey: 'A' };
        else if (index === 2) assignments[cue.id] = { pointKey: 'B' };
        else assignments[cue.id] = { type: 'non_teaching', reason: '课程广告' };
      }
      return {
        noteType: 'knowledge',
        points: [
          { key: 'A', title: '反馈的定义', category: '基础', objectives: ['说清反馈定义'], examples: [{ title: '例1 反馈极性判断' }] },
          { key: 'B', title: '深度负反馈', category: '计算', objectives: ['说清近似条件'] },
        ],
        mustHaves: [{ id: 'm1', text: '反馈定义', evidenceIds: [cues[0].id] }],
        assignments,
      };
    },
    async checkpoint({ point, evidence, signal }) {
      calls.checkpoint.push({ pointId: point.id, evidenceIds: evidence.map((entry) => entry.id) });
      if (delayCheckpoint && calls.checkpoint.length === 1) {
        await new Promise((resolve, reject) => {
          releaseCheckpoint = resolve;
          const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      return {
        facts: evidence.map((entry) => ({ kind: 'definition', text: `要点：${entry.text}`, evidenceIds: [entry.id] })),
        cost: costs.checkpoint || 0,
      };
    },
    async writePoint({ point, evidence, signal }) {
      calls.writePoint.push({ pointId: point.id, evidenceIds: evidence.map((entry) => entry.id) });
      return {
        markdown: `正文：${point.title}。\n\n这是根据 ${evidence.length} 条证据写成的**正式讲解**。`,
        keyTakeaways: [`${point.title}的核心结论`],
        evidenceRefs: evidence.map((entry) => entry.id),
        cost: costs.writePoint || 0,
      };
    },
    async summary({ points }) {
      calls.summary.push(points.map((point) => point.pointId));
      return {
        markdown: points.map((point) => `- ${point.keyTakeaways?.[0] || point.title}`).join('\n'),
        cost: costs.summary || 0,
      };
    },
    releaseCheckpoint() { releaseCheckpoint?.(); },
  };
  return ai;
}

async function startEngine({ ai = makeAi(), budget = { softCap: 1000, reserveForFinalize: 100 }, nowRef = { now: 0 } } = {}) {
  const notes = makeNotes();
  const mem = makeMemoryStore();
  const engine = new CourseFlowEngine({
    episodeId: 'ep-test', store: mem.store, ai, notes, clock: () => nowRef.now,
  });
  await engine.load();
  const started = await engine.start({
    title: '反馈', cues: cueCues(), notePath: 'Video Notes/反馈.md', intervalSec: 45, budget,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  return { ai, notes, engine, nowRef, mem };
}

test('text engine keeps prior ASR spend inside the shared per-course cap', async () => {
  const { engine } = await startEngine({ budget: { softCap: 10, reserveForFinalize: 1, priorSpent: 3.25 } });
  assert.equal(engine.state.budget.softCap, 10);
  assert.equal(engine.state.budget.spent, 3.25);
  assert.equal(engine.state.budget.reserveForFinalize, 1);
});

test('knowledge map keeps stable ids, merge aliases, split parent, and local dependency hashes', () => {
  const map = KnowledgeMap.create({ episodeId: 'ep1', title: '反馈' });
  const a = map.addPoint({ title: '反馈定义', objectives: ['定义', '框图'] });
  const b = map.addPoint({ title: '深度负反馈', objectives: ['条件', '近似'] });
  const c = map.addPoint({ title: '四种组态', objectives: ['判断'] });
  const hashA = map.localDependencyHash(a.id);
  const hashB = map.localDependencyHash(b.id);
  map.renamePoint(c.id, '负反馈四种组态');
  assert.equal(map.localDependencyHash(a.id), hashA, 'unrelated point edit must not stale point A');
  assert.equal(map.localDependencyHash(b.id), hashB);
  const ex = map.addExample(a.id, { title: '例1', evidenceIds: ['cue-1'] });
  assert.notEqual(map.localDependencyHash(a.id), hashA, 'linked example changes local dependency hash');
  map.mergePoints(a.id, b.id);
  assert.equal(map.resolvePointId(a.id), b.id);
  assert.equal(map.getPoint(a.id).id, b.id);
  assert.ok(map.getPoint(b.id).objectives.includes('框图'));
  assert.equal(map.examples.find((item) => item.id === ex.id).pointId, b.id);
  const split = map.splitPoint(b.id, { title: '框图专题', objectives: ['框图'], exampleIds: [ex.id] });
  assert.equal(split.parentId, b.id);
  assert.notEqual(split.id, a.id);
  assert.equal(map.examples.find((item) => item.id === ex.id).pointId, split.id);
  assert.equal(map.activePoints().length, 3, 'C, B and the split child remain active');
  assert.ok(map.version > 0);
});

test('evidence ledger versions revisions, requires dispositions, and pins referenced evidence', () => {
  const ledger = EvidenceLedger.create('ep1');
  const first = ledger.append({ kind: 'cue', source: 'platform_ai', startMs: 0, endMs: 1000, text: '瞬时极性法' });
  const revised = ledger.append({ kind: 'cue', source: 'platform_ai', startMs: 0, endMs: 1000, text: '瞬时极性法（校正）', supersedes: first.id });
  assert.equal(revised.revision, 1);
  assert.equal(ledger.get(first.id).text, '瞬时极性法');
  assert.equal(ledger.activeEntries('cue').length, 1);
  const frame = ledger.append({ kind: 'frame', source: 'capture', startMs: 500, endMs: 500, frameHash: 'abc', capturedAtMs: 100 });
  assert.equal(ledger.coverage().complete, false);
  ledger.upsertDisposition(revised.id, { type: 'point', pointId: 'kp-1' });
  ledger.upsertDisposition(frame.id, { type: 'non_teaching', reason: '测试帧' });
  assert.equal(ledger.coverage({ isPointId: (id) => id === 'kp-1' }).complete, true);
  const orphan = ledger.append({ kind: 'frame', source: 'capture', startMs: 900, endMs: 900, frameHash: 'orphan', capturedAtMs: 100 });
  assert.deepEqual(ledger.reclaimable({ retentionDays: 0, nowMs: 1000 }), [orphan.id], 'classified frame stays pinned; only orphan is reclaimable');
  assert.deepEqual(ledger.tombstone([frame.id, orphan.id]), [orphan.id], 'referenced frame cannot be tombstoned');
  assert.equal(ledger.tombstones.length, 1);
});

test('note ownership preserves user text and flags edited draft blocks on final publish', () => {
  let raw = '# 我的笔记\n\n开头的手写内容。\n';
  let ledger = null;
  const first = composeNote({ raw, targetBlocks: { summary: '## 全课总结\n\n初版', 'kp-1': '### 反馈定义\n\n- 草稿一' }, notePath: 'a.md', stage: 'draft' });
  raw = first.text;
  ledger = first.ledger;
  assert.match(raw, /开头的手写内容/);
  assert.match(raw, /vm:block kp-1/);
  // User edits inside the generated draft block.
  raw = raw.replace('- 草稿一', '- 草稿一（我补了一句自己的理解）');
  const second = composeNote({ raw, targetBlocks: { summary: '## 全课总结\n\n定稿', 'kp-1': '### 反馈定义\n\n定稿正文' }, ledger, notePath: 'a.md', stage: 'draft' });
  assert.deepEqual(second.pendingConfirm, [], 'draft refresh never asks for confirmation');
  assert.match(second.text, /我补了一句自己的理解/);
  assert.equal(second.ledger.blocks['kp-1'].ownership, 'user');
  const final = composeNote({ raw: second.text, targetBlocks: { summary: '## 全课总结\n\n定稿', 'kp-1': '### 反馈定义\n\n定稿正文', 'kp-2': '### 深度负反馈\n\n新点' }, ledger: second.ledger, notePath: 'a.md', stage: 'final' });
  assert.deepEqual(final.pendingConfirm, ['kp-1']);
  assert.match(final.text, /我补了一句自己的理解/);
  assert.doesNotMatch(final.text, /定稿正文/);
  assert.match(final.text, /开头的手写内容/);
  assert.match(final.text, /### 深度负反馈/);
  assert.deepEqual(parseNote(final.text).blocks.map((block) => block.id), ['summary', 'kp-1', 'kp-2']);
  // Explicit replacement is the only path that overwrites a user-owned block.
  const replaced = composeNote({ raw: final.text, targetBlocks: { summary: '## 全课总结\n\n定稿', 'kp-1': '### 反馈定义\n\n定稿正文', 'kp-2': '### 深度负反馈\n\n新点' }, ledger: final.ledger, notePath: 'a.md', stage: 'final', allowReplaceUserOwned: ['kp-1'] });
  assert.deepEqual(replaced.pendingConfirm, []);
  assert.match(replaced.text, /定稿正文/);
  assert.doesNotMatch(replaced.text, /我补了一句自己的理解/);
});

test('engine follows interval, writes knowledge-point draft, and finalizes without time-window headings', async () => {
  const nowRef = { now: 0 };
  const ai = makeAi();
  const { engine, notes, mem } = await startEngine({ ai, nowRef });
  assert.equal(engine.getStatus().label, '跟随中');
  assert.equal(ai.calls.outline.length, 1);
  const notePath = 'Video Notes/反馈.md';
  const initial = notes.files.get(notePath).raw;
  assert.match(initial, /### 反馈的定义/);
  engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: true });
  await engine.markWatched(0, 20000);
  nowRef.now = 30000;
  let tick = await engine.tick({ nowMs: nowRef.now, playing: true });
  assert.equal(tick.waiting, true);
  assert.equal(ai.calls.checkpoint.length, 0);
  nowRef.now = 45000;
  tick = await engine.tick({ nowMs: nowRef.now, playing: true });
  assert.equal(tick.ok, true);
  assert.equal(ai.calls.checkpoint.length, 1);
  assert.equal(ai.calls.checkpoint[0].pointId, 'kp-1');
  const draft = notes.files.get(notePath).raw;
  assert.match(draft, /- 要点：反馈的定义/);
  assert.doesNotMatch(draft, /课程广告/);
  await engine.markWatched(20000, 40000);
  const manual = await engine.checkpointNow();
  assert.equal(manual.ok, true);
  assert.equal(ai.calls.checkpoint.length, 2);
  assert.match(notes.files.get(notePath).raw, /- 要点：深度负反馈近似/);
  const ended = await engine.handleNaturalEnd({ nowMs: nowRef.now });
  assert.equal(ended.ok, true, JSON.stringify(ended));
  assert.equal(ended.status.phase, 'finalized');
  assert.equal(ended.status.label, '已保存');
  assert.equal(ai.calls.writePoint.length, 2);
  assert.equal(ai.calls.summary.length, 1);
  const finalRaw = notes.files.get(notePath).raw;
  assert.match(finalRaw, /## 全课重点/);
  assert.match(finalRaw, /> \[!info\] 观看范围\n> 已观看 00:00–00:40；本课知识点均已覆盖。/);
  assert.match(finalRaw, /正文：反馈的定义/);
  assert.match(finalRaw, /正文：深度负反馈/);
  assert.doesNotMatch(finalRaw, /要点：反馈的定义/);
  assert.equal((finalRaw.match(/### 反馈的定义/g) || []).length, 1);
  const saved = JSON.parse(mem.rows.get('ep-test'));
  assert.equal(saved.phase, 'finalized');
  assert.equal(saved.records['kp-1'].status, 'final');
  // Second manual finalize with no new evidence reuses cache and makes no model calls.
  const before = ai.calls.writePoint.length + ai.calls.summary.length;
  const again = await engine.finalize({ trigger: 'manual' });
  assert.equal(again.ok, true);
  assert.equal(ai.calls.writePoint.length + ai.calls.summary.length, before);
});

test('single in-flight checkpoint coalesces pending evidence instead of stacking requests', async () => {
  const nowRef = { now: 0 };
  const ai = makeAi({ delayCheckpoint: true });
  const { engine } = await startEngine({ ai, nowRef });
  await engine.markWatched(0, 20000);
  nowRef.now = 45000;
  const first = engine.tick({ nowMs: nowRef.now, playing: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(ai.calls.checkpoint.length, 1);
  await engine.markWatched(20000, 40000);
  nowRef.now = 90000;
  const second = await engine.tick({ nowMs: nowRef.now, playing: true });
  assert.equal(second.idle, true);
  assert.equal(ai.calls.checkpoint.length, 1, 'second tick while in-flight must not issue another request');
  ai.releaseCheckpoint();
  await first;
  nowRef.now = 90001;
  const third = await engine.tick({ nowMs: nowRef.now, playing: true });
  assert.equal(third.ok, true);
  // Both remaining chunks (cue 2..4 of the second half) were pending; one merged batch consumes them.
  assert.equal(ai.calls.checkpoint.length, 2);
  const secondCall = ai.calls.checkpoint[1];
  assert.ok(secondCall.evidenceIds.length >= 1);
});

test('budget reserve degrades to evidence-only, ignores immediate-record requests, and recovers on budget raise', async () => {
  const nowRef = { now: 0 };
  const ai = makeAi({ costs: { checkpoint: 1, writePoint: 1, summary: 1 } });
  // Override outline to four independent points for predictable per-point requests.
  ai.outline = async ({ cues }) => ({
    noteType: 'knowledge',
    points: cues.slice(0, 4).map((_, index) => ({ key: `P${index}`, title: `知识点${index + 1}`, objectives: [] })),
    assignments: Object.fromEntries(cues.map((cue, index) => [cue.id, index < 4 ? { pointKey: `P${index}` } : { type: 'non_teaching', reason: '广告' }])),
  });
  const { engine, notes } = await startEngine({ ai, nowRef, budget: { softCap: 5, reserveForFinalize: 3 } });
  await engine.markWatched(0, 40000);
  nowRef.now = 45000;
  const first = await engine.tick({ nowMs: nowRef.now, playing: true });
  assert.equal(first.ok, true);
  // Spendable online budget = softCap - reserve = 2, so exactly two checkpoint calls run.
  assert.equal(ai.calls.checkpoint.length, 2);
  assert.equal(engine.getStatus().label, '仅存证');
  assert.equal(engine.state.budget.spent, 2);
  const before = ai.calls.checkpoint.length;
  const attempt = await engine.checkpointNow();
  assert.equal(attempt.ok, false);
  assert.equal(attempt.reason, 'budget');
  assert.equal(ai.calls.checkpoint.length, before, 'immediate record must not consume finalization reserve');
  await engine.updateBudget({ softCap: 30, reserveForFinalize: 10 });
  assert.equal(engine.getStatus().label, '跟随中');
  nowRef.now = 90000;
  const second = await engine.tick({ nowMs: nowRef.now, playing: true });
  assert.equal(second.ok, true);
  assert.equal(ai.calls.checkpoint.length, 4);
  const fin = await engine.handleNaturalEnd({ nowMs: nowRef.now });
  assert.equal(fin.ok, true, JSON.stringify(fin));
  const raw = notes.files.get('Video Notes/反馈.md').raw;
  for (let index = 1; index <= 4; index += 1) assert.match(raw, new RegExp(`知识点${index}`));
  assert.equal(engine.state.records['kp-1'].status, 'final');
});

test('user-edited draft survives automatic finalize as pending confirmation; keep and replace are explicit', async () => {
  const nowRef = { now: 0 };
  const ai = makeAi();
  const { engine, notes } = await startEngine({ ai, nowRef });
  const path = 'Video Notes/反馈.md';
  await engine.markWatched(0, 40000);
  await engine.checkpointNow();
  const { raw } = await notes.read({ notePath: path });
  const edited = raw.replace('- 要点：反馈的定义', '- 要点：反馈的定义\n- 我的批注：这里老师举了运放例子');
  notes.files.get(path).raw = edited;
  const ended = await engine.handleNaturalEnd({ nowMs: nowRef.now });
  assert.equal(ended.ok, true, JSON.stringify(ended));
  assert.equal(ended.status.phase, 'pending_confirm');
  assert.deepEqual(ended.pendingConfirm, ['kp-1']);
  const after = notes.files.get(path).raw;
  assert.match(after, /我的批注：这里老师举了运放例子/);
  assert.doesNotMatch(after, /正文：反馈的定义/);
  assert.match(after, /正文：深度负反馈/);
  const kept = await engine.resolvePendingConfirm('kp-1', 'keep');
  assert.equal(kept.ok, true);
  assert.equal(kept.status.phase, 'finalized');
  assert.match(notes.files.get(path).raw, /我的批注：这里老师举了运放例子/);
  assert.equal(engine.state.noteLedger.blocks['kp-1'].ownership, 'user');
});

test('manual finalize cancellation leaves note untouched and reuses completed staged drafts next run', async () => {
  const nowRef = { now: 0 };
  const ai = makeAi();
  let releaseSecond = null;
  let delayedOnce = false;
  const originalWrite = ai.writePoint.bind(ai);
  ai.writePoint = async (args) => {
    const result = await originalWrite(args);
    if (args.point.id === 'kp-2' && !delayedOnce) {
      delayedOnce = true;
      await new Promise((resolve) => { releaseSecond = resolve; });
    }
    return result;
  };
  const { engine, notes } = await startEngine({ ai, nowRef });
  await engine.markWatched(0, 40000);
  const path = 'Video Notes/反馈.md';
  const draftRaw = notes.files.get(path).raw;
  const task = engine.finalize({ trigger: 'manual' });
  for (let i = 0; i < 20 && !releaseSecond; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(engine.getStatus().label, '整理中');
  assert.ok(releaseSecond, 'second point write should be waiting');
  await engine.cancelFinalize();
  releaseSecond?.();
  const cancelled = await task;
  assert.equal(cancelled.cancelled, true);
  assert.equal(notes.files.get(path).raw, draftRaw, 'cancel before commit must not alter the note');
  assert.ok(engine.state.staged['kp-1'], 'completed point draft stays staged for reuse');
  const writesBefore = ai.calls.writePoint.length;
  const rerun = await engine.finalize({ trigger: 'manual' });
  assert.equal(rerun.ok, true, JSON.stringify(rerun));
  assert.equal(ai.calls.writePoint.length, writesBefore + 1, 'only kp-2 is written again');
  assert.match(notes.files.get(path).raw, /正文：反馈的定义/);
  assert.match(notes.files.get(path).raw, /正文：深度负反馈/);
});

test('pending confirmation replace promotes model final and regenerates summary from it', async () => {
  const nowRef = { now: 0 };
  const ai = makeAi();
  const { engine, notes } = await startEngine({ ai, nowRef });
  const path = 'Video Notes/反馈.md';
  await engine.markWatched(0, 40000);
  await engine.checkpointNow();
  const raw = notes.files.get(path).raw;
  notes.files.get(path).raw = raw.replace('- 要点：反馈的定义', '- 要点：反馈的定义\n- 我的专属批注');
  const ended = await engine.handleNaturalEnd({ nowMs: nowRef.now });
  assert.equal(ended.status.phase, 'pending_confirm');
  assert.equal(engine.state.records['kp-1'].status, 'pending_confirm', 'model final must not be promoted before confirmation');
  const firstSummary = engine.state.summary.markdown;
  assert.doesNotMatch(firstSummary, /反馈的定义的核心结论/, 'summary before replacement must use authoritative user draft');
  const resolved = await engine.resolvePendingConfirm('kp-1', 'replace');
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.equal(resolved.status.phase, 'finalized');
  assert.equal(engine.state.records['kp-1'].status, 'final');
  const finalRaw = notes.files.get(path).raw;
  assert.match(finalRaw, /正文：反馈的定义/);
  assert.doesNotMatch(finalRaw, /我的专属批注/);
  assert.match(engine.state.summary.markdown, /反馈的定义的核心结论/, 'summary is regenerated from the replacement final');
  assert.equal((finalRaw.match(/### 反馈的定义/g) || []).length, 1);
});

test('smart pacing settles only the completed point early while keeping the new point pending', async () => {
  const nowRef = { now: 0 };
  const ai = makeAi();
  const { engine } = await startEngine({ ai, nowRef });
  await engine.markWatched(0, 40000);
  nowRef.now = 25000;
  const early = await engine.tick({ nowMs: nowRef.now, playing: true });
  assert.equal(early.ok, true);
  assert.equal(ai.calls.checkpoint.length, 1);
  assert.equal(ai.calls.checkpoint[0].pointId, 'kp-1');
  assert.deepEqual(ai.calls.checkpoint[0].evidenceIds.length, 2, 'only the two cues of completed point kp-1 are settled');
  assert.equal(engine.state.records['kp-1'].facts.length, 2);
  assert.equal((engine.state.records['kp-2']?.facts || []).length, 0);
  engine.state.config.smartPointInterval = false;
  nowRef.now = 35000;
  const wait = await engine.tick({ nowMs: nowRef.now, playing: true });
  assert.equal(wait.waiting, true, 'with smart pacing off a boundary does not trigger early');
});

test('loop-back from an armed near-end playback reports natural end; user drag-back before end does not', async () => {
  const nowRef = { now: 0 };
  const { engine } = await startEngine({ ai: makeAi(), nowRef });
  const drag = engine.reportPlayback({ positionMs: 20000, durationMs: 40000, playing: true });
  assert.equal(drag.ended, false);
  const back = engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: true });
  assert.equal(back.ended, false, 'a drag back before reaching the end must not finalize');
  engine.reportPlayback({ positionMs: 1000, durationMs: 40000, playing: true });
  engine.reportPlayback({ positionMs: 6000, durationMs: 40000, playing: true });
  engine.reportPlayback({ positionMs: 11000, durationMs: 40000, playing: true });
  for (let position = 16000; position <= 40000; position += 5000) engine.reportPlayback({ positionMs: position, durationMs: 40000, playing: true });
  const ended = engine.reportPlayback({ positionMs: 40000, durationMs: 40000, playing: true });
  assert.equal(ended.ended, true);
  // A fresh session that reaches the end, then the page auto-loops to zero.
  await engine.stop();
  await engine.start({ title: '反馈', cues: cueCues(), notePath: 'Video Notes/反馈.md', intervalSec: 45, budget: { softCap: 1000, reserveForFinalize: 100 } });
  engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: true });
  for (let position = 5000; position <= 35000; position += 5000) engine.reportPlayback({ positionMs: position, durationMs: 40000, playing: true });
  const armed = engine.reportPlayback({ positionMs: 39500, durationMs: 40000, playing: true });
  assert.equal(armed.ended, false, 'reaching near-end arms completion without firing on a mid-sample');
  const loop = engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: true });
  assert.equal(loop.ended, true, 'near-end armed playback jumping back to zero is a loop completion');
});

test('course-flow store skips byte-identical snapshots while state is unchanged', async () => {
  const writes = [];
  const store = new CourseFlowStore({
    read: async () => null,
    write: async (id, text) => { writes.push({ id, bytes: text.length }); },
    now: (() => { let tick = 0; return () => ++tick; })(),
  });
  const state = { phase: 'idle', list: [1, 2, 3] };
  await store.save('ep', state);
  await store.save('ep', state);
  await store.save('ep', state);
  assert.equal(writes.length, 1, 'no-op saves must not rewrite the snapshot');
  state.phase = 'following';
  await store.save('ep', state);
  assert.equal(writes.length, 2);
  assert.ok(writes[1].bytes <= writes[0].bytes + 10);
});

test('partial viewing finalizes only watched points with 本轮重点 and an explicit scope line', async () => {
  const nowRef = { now: 0 };
  const ai = makeAi();
  const { engine, notes } = await startEngine({ ai, nowRef });
  await engine.markWatched(20000, 40000);
  const ended = await engine.handleNaturalEnd({ nowMs: 1000 });
  assert.equal(ended.ok, true, JSON.stringify(ended));
  assert.equal(ai.calls.writePoint.length, 1, 'the unwatched point is never sent to the model');
  assert.equal(ai.calls.writePoint[0].pointId, 'kp-2');
  assert.deepEqual(ai.calls.summary[0], ['kp-2']);
  const raw = notes.files.get('Video Notes/反馈.md').raw;
  assert.match(raw, /### 深度负反馈/);
  assert.doesNotMatch(raw, /### 反馈的定义/);
  assert.match(raw, /## 本轮重点/);
  assert.match(raw, /> \[!info\] 观看范围\n> 已观看 00:20–00:40；未观看开头。/);
  assert.equal(engine.state.reviewScope.fullWatched, false);
  assert.equal(engine.state.reviewScope.watchedPoints, 1);
  assert.equal(engine.state.reviewScope.totalPoints, 2);
});

test('re-following a finalized course parks new evidence in 待更新 without overwriting; manual update fills unwatched points', async () => {
  const nowRef = { now: 0 };
  const ai = makeAi();
  const { engine, notes } = await startEngine({ ai, nowRef });
  await engine.markWatched(20000, 40000);
  assert.equal((await engine.handleNaturalEnd({ nowMs: 1000 })).ok, true);
  const before = notes.files.get('Video Notes/反馈.md').raw;
  const resumed = await engine.start({ title: '反馈', cues: cueCues(), notePath: 'Video Notes/反馈.md', intervalSec: 45, budget: { softCap: 1000, reserveForFinalize: 100 } });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  await engine.markWatched(0, 20000);
  const natural = await engine.handleNaturalEnd({ nowMs: 2000 });
  assert.equal(natural.updatedNeeded, 1, JSON.stringify(natural));
  assert.equal(natural.status.phase, 'pending_update');
  assert.equal(natural.status.label, '待更新');
  assert.equal(notes.files.get('Video Notes/反馈.md').raw, before, 're-follow must not call the model or touch the final note');
  assert.equal(ai.calls.writePoint.length, 1);
  const updated = await engine.finalize({ trigger: 'manual' });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(ai.calls.writePoint.length, 2, 'only the previously unwatched point is written');
  const raw = notes.files.get('Video Notes/反馈.md').raw;
  assert.match(raw, /### 反馈的定义/);
  assert.match(raw, /### 深度负反馈/);
  assert.match(raw, /## 全课重点/);
  assert.doesNotMatch(raw, /本轮重点/);
  assert.match(raw, /本课知识点均已覆盖/);
  const commitsBefore = notes.commits;
  const pointsBefore = ai.calls.writePoint.length;
  assert.equal((await engine.finalize({ trigger: 'manual' })).ok, true);
  assert.equal(ai.calls.writePoint.length, pointsBefore);
  assert.equal(notes.commits, commitsBefore);
});

test('user drag-back clears the near-end arm and ended after a seek never auto-finalizes', async () => {
  const { engine } = await startEngine({ ai: makeAi(), nowRef: { now: 0 } });
  engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: true });
  for (const position of [5000, 10000, 15000, 20000, 25000, 30000, 35000]) engine.reportPlayback({ positionMs: position, durationMs: 40000, playing: true });
  assert.equal(engine.reportPlayback({ positionMs: 39500, durationMs: 40000, playing: true }).ended, false);
  const seeking = engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: false, seeking: true });
  assert.equal(seeking.ended, false);
  assert.equal(engine.state.session.endArmed, false);
  assert.equal(engine.reportPlayback({ positionMs: 500, durationMs: 40000, playing: true }).ended, false);
  assert.equal(engine.reportPlayback({ positionMs: 1000, durationMs: 40000, playing: false, ended: true }).ended, false);
});

test('auto-finalize off keeps draft only, and live config updates interval, smart pacing and draft projection', async () => {
  const nowRef = { now: 0 };
  const ai = makeAi();
  const { engine, notes } = await startEngine({ ai, nowRef });
  await engine.updateConfig({ intervalSec: 60, smartPointInterval: false, autoFinalize: false });
  assert.equal(engine.state.config.recordIntervalSec, 60);
  assert.equal(engine.state.config.smartPointInterval, false);
  await engine.markWatched(0, 40000);
  const natural = await engine.handleNaturalEnd({ nowMs: 1000 });
  assert.equal(natural.ok, true);
  assert.equal(natural.autoFinalize, false);
  assert.equal(natural.status.phase, 'stopped');
  assert.equal(natural.status.label, '未开启');
  assert.equal(natural.status.clickable, false);
  assert.equal(ai.calls.writePoint.length, 0);
  assert.doesNotMatch(notes.files.get('Video Notes/反馈.md').raw, /## 全课重点/);
  await engine.updateConfig({ autoFinalize: true, showDraft: false });
  assert.equal(engine.state.config.autoFinalize, true);
  assert.equal(engine.state.config.showDraft, false);
  const finished = await engine.finalize({ trigger: 'manual' });
  assert.equal(finished.ok, true);
});

test('ended at the tail is still natural after a sparse sampling gap', async () => {
  const { engine } = await startEngine({ ai: makeAi(), nowRef: { now: 0 } });
  engine.reportPlayback({ positionMs: 0, durationMs: 20000, playing: true, nowMs: 1000 });
  engine.reportPlayback({ positionMs: 10000, durationMs: 20000, playing: true, nowMs: 11000 });
  const ended = engine.reportPlayback({ positionMs: 20000, durationMs: 20000, playing: false, ended: true, nowMs: 21000 });
  assert.equal(ended.ended, true);
  assert.deepEqual(engine.state.watchedRangesAll, [{ startMs: 0, endMs: 20000 }], 'the final unsampled tail is credited after natural ended');
});

test('rewatching continuously after a drag-back rearms completion, but a fast scrub to the tail is rejected', async () => {
  const first = await startEngine({ ai: makeAi(), nowRef: { now: 0 } });
  first.engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: true });
  for (const position of [5000, 10000, 15000, 20000, 25000, 30000, 35000]) first.engine.reportPlayback({ positionMs: position, durationMs: 40000, playing: true });
  assert.equal(first.engine.reportPlayback({ positionMs: 1000, durationMs: 40000, playing: false, seeking: true }).ended, false);
  for (const position of [5000, 10000, 15000, 20000, 25000, 30000, 35000]) first.engine.reportPlayback({ positionMs: position, durationMs: 40000, playing: true });
  assert.equal(first.engine.reportPlayback({ positionMs: 39500, durationMs: 40000, playing: true }).ended, false);
  assert.equal(first.engine.reportPlayback({ positionMs: 40000, durationMs: 40000, playing: false, ended: true }).ended, true);
  const second = await startEngine({ ai: makeAi(), nowRef: { now: 0 } });
  second.engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: true });
  second.engine.reportPlayback({ positionMs: 2000, durationMs: 40000, playing: true });
  assert.equal(second.engine.reportPlayback({ positionMs: 40000, durationMs: 40000, playing: false, ended: true }).ended, false, 'a missed seek transient must not turn a direct jump to the tail into completion');
  const third = await startEngine({ ai: makeAi(), nowRef: { now: 0 } });
  third.engine.markWatched(0, 15000);
  third.engine.reportPlayback({ positionMs: 39500, durationMs: 40000, playing: false, seeking: true });
  assert.equal(third.engine.reportPlayback({ positionMs: 40000, durationMs: 40000, playing: false, ended: true }).ended, false, 'seek landing near the tail is not forward playback');
  const fourth = await startEngine({ ai: makeAi(), nowRef: { now: 0 } });
  fourth.engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: true, nowMs: 1000 });
  fourth.engine.reportPlayback({ positionMs: 10000, durationMs: 40000, playing: true, nowMs: 11000 });
  assert.equal(fourth.engine.reportPlayback({ positionMs: 40000, durationMs: 40000, playing: false, ended: true, nowMs: 13000 }).ended, false, 'wall time rejects a hidden drag jump to the tail');
});

test('paused or buffering sample before natural ended does not lose completion', async () => {
  const { engine } = await startEngine({ ai: makeAi(), nowRef: { now: 0 } });
  for (const position of [0, 5000, 10000, 15000, 20000, 25000, 30000, 35000, 38500]) {
    engine.reportPlayback({ positionMs: position, durationMs: 40000, playing: true, nowMs: 1000 + position });
  }
  assert.equal(engine.reportPlayback({ positionMs: 38500, durationMs: 40000, playing: false, nowMs: 39500 }).ended, false);
  const ended = engine.reportPlayback({ positionMs: 40000, durationMs: 40000, playing: false, ended: true, nowMs: 40500 });
  assert.equal(ended.ended, true, 'the paused sample is not a seek and playback resumed to the end');
  assert.deepEqual(engine.state.watchedRangesAll, [{ startMs: 0, endMs: 40000 }]);
});

test('hidden fallback samples tolerate tick jitter and credit the final tail', async () => {
  const { engine } = await startEngine({ ai: makeAi(), nowRef: { now: 0 } });
  engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: true, nowMs: 1000 });
  engine.reportPlayback({ positionMs: 16050, durationMs: 40000, playing: true, nowMs: 17050 });
  engine.reportPlayback({ positionMs: 32100, durationMs: 40000, playing: true, nowMs: 33100 });
  const ended = engine.reportPlayback({ positionMs: 40000, durationMs: 40000, playing: false, ended: true, nowMs: 41100 });
  assert.equal(ended.ended, true);
  assert.deepEqual(engine.state.watchedRangesAll, [{ startMs: 0, endMs: 40000 }]);
});

test('native loop-back without an ended event is recognized when the final sampled position is near the end', async () => {
  const { engine } = await startEngine({ ai: makeAi(), nowRef: { now: 0 } });
  for (let position = 0; position <= 38000; position += 2000) {
    engine.reportPlayback({ positionMs: position, durationMs: 40000, playing: true, nowMs: 1000 + position });
  }
  assert.equal(engine.state.session.lastForwardPosition, 38000);
  const loop = engine.reportPlayback({ positionMs: 0, durationMs: 40000, playing: true, nowMs: 41000 });
  assert.equal(loop.ended, true);
});

test('skipped middle ranges remain partial and never claim 全课重点', async () => {
  const ai = makeAi();
  const { engine, notes } = await startEngine({ ai, nowRef: { now: 0 } });
  await engine.markWatched(0, 15000);
  await engine.markWatched(25000, 40000);
  const ended = await engine.handleNaturalEnd({ nowMs: 1000 });
  assert.equal(ended.ok, true, JSON.stringify(ended));
  assert.equal(engine.state.reviewScope.fullWatched, false);
  const raw = notes.files.get('Video Notes/反馈.md').raw;
  assert.match(raw, /## 本轮重点/);
  assert.doesNotMatch(raw, /## 全课重点/);
  assert.match(raw, /跳过 00:15–00:25/);
});

test('natural end with no watched teaching point stops cleanly instead of restoring following', async () => {
  const ai = makeAi();
  const { engine } = await startEngine({ ai, nowRef: { now: 0 } });
  await engine.markWatched(31000, 40000);
  const ended = await engine.handleNaturalEnd({ nowMs: 1000 });
  assert.equal(ended.ok, false);
  assert.equal(ended.reason, 'no-watched-content');
  assert.equal(ended.status.phase, 'stopped');
  assert.equal(ai.calls.writePoint.length, 0);
});
