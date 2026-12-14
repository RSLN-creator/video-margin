'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createNotesPort, ObsidianCourseFlow, safeKey, cleanupLegacyArtifacts } = require('../adapters/obsidian-course-flow');

function fakeVault() {
  const files = new Map();
  const dirs = new Set(['']);
  const adapter = {
    async exists(path) { return files.has(path) || dirs.has(path); },
    async read(path) {
      if (!files.has(path)) throw new Error(`missing ${path}`);
      return files.get(path);
    },
    async write(path, text) {
      const folder = path.split('/').slice(0, -1).join('/');
      if (folder && !dirs.has(folder)) throw new Error(`parent folder missing: ${folder}`);
      files.set(path, text);
    },
    async mkdir(path) { dirs.add(path.replace(/\/+$/, '')); },
    async list(folder) {
      const prefix = `${folder}/`;
      return { files: [...files.keys()].filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/')), folders: [] };
    },
    async remove(path) { files.delete(path); },
  };
  const vault = {
    adapter,
    configDir: '.obsidian',
    getAbstractFileByPath(path) { return files.has(path) && path.endsWith('.md') ? { path, extension: 'md' } : null; },
    async read(file) { return files.get(file.path); },
    async modify(file, text) { files.set(file.path, text); },
    async create(path, text) {
      const folder = path.split('/').slice(0, -1).join('/');
      if (folder && !dirs.has(folder)) throw new Error(`parent folder missing: ${folder}`);
      files.set(path, text);
    },
  };
  return { vault, files, dirs, adapter };
}

test('course-flow notes port creates folders, enforces CAS, and keeps recoverable backups', async () => {
  const { vault, files, adapter } = fakeVault();
  const notes = createNotesPort({ vault, backupDir: '.obsidian/plugins/video-margin/course-flow/backups', backupLimit: 2 });
  assert.deepEqual(await notes.read({ notePath: 'Video Notes/反馈.md' }), { exists: false, raw: '', fileId: null });
  const created = await notes.commit({ notePath: 'Video Notes/反馈.md', expectedRaw: null, exists: false, text: '第一版', reason: 'draft' });
  assert.equal(created.fileId, 'Video Notes/反馈.md');
  assert.equal(files.get('Video Notes/反馈.md'), '第一版');
  await assert.rejects(() => notes.commit({ notePath: 'Video Notes/反馈.md', expectedRaw: '过期快照', exists: true, text: '不应写入', reason: 'draft' }), /changed during commit/);
  assert.equal(files.get('Video Notes/反馈.md'), '第一版');
  const committed = await notes.commit({ notePath: 'Video Notes/反馈.md', expectedRaw: '第一版', exists: true, text: '第二版', reason: 'final' });
  assert.equal(committed.fileId, 'Video Notes/反馈.md');
  const backupDir = `.obsidian/plugins/video-margin/course-flow/backups/${safeKey('Video Notes/反馈.md')}`;
  const entries = (await adapter.list(backupDir)).files;
  assert.equal(entries.length, 1);
  assert.equal(await adapter.read(entries[0]), '第一版');
  // Prune to the configured limit of two.
  const { setImmediate: tick } = require('node:timers/promises');
  await tick();
  await notes.commit({ notePath: 'Video Notes/反馈.md', expectedRaw: '第二版', exists: true, text: '第三版', reason: 'final' });
  await tick();
  await notes.commit({ notePath: 'Video Notes/反馈.md', expectedRaw: '第三版', exists: true, text: '第四版', reason: 'final' });
  assert.equal((await adapter.list(backupDir)).files.length, 2);
});

test('ObsidianCourseFlow namespaces episode state and caches one loaded engine', async () => {
  const { vault, files } = fakeVault();
  const plugin = { app: { vault }, settings: { model: 'deepseek-flash' }, model: {} };
  const flow = new ObsidianCourseFlow(plugin);
  const engine = await flow.engine('bilibili:cheese:ep1658778');
  assert.equal(engine.getStatus().label, '未开启');
  assert.equal(await flow.engine('bilibili:cheese:ep1658778'), engine);
  assert.notEqual(await flow.engine('bilibili:cheese:ep1658779'), engine);
  await engine.markWatched(0, 1000);
  assert.equal(files.size, 0, 'isolated in-memory engine without session does not create state files');
});

test('binding preflight normalizes real subtitle rows without calling the model', async () => {
  const { vault } = fakeVault();
  let modelCalls = 0;
  const plugin = { app: { vault }, settings: { model: 'deepseek-flash' }, model: { async generate() { modelCalls += 1; return { raw: '{}' }; } } };
  const flow = new ObsidianCourseFlow(plugin);
  const binding = {
    key: 'bilibili:cheese:ep1658778',
    meta: { title: '反馈' },
    // Real binding.cues (logic.dedupeCues) store seconds in start/end, not ms.
    cues: [
      { start: 0, end: 12.5, text: '反馈的定义', source: 'subtitle' },
      { start: 12.5, end: 25.2, text: '负反馈的判断', source: 'subtitle' },
      { start: 30, end: 30, text: '空区间应被过滤' },
    ],
  };
  const file = { path: 'Video Notes/反馈.md', basename: '反馈' };
  const preflight = await flow.preflightBinding({ binding, file, intervalSec: 45 });
  assert.equal(preflight.episodeId, 'bilibili:cheese:ep1658778');
  assert.equal(preflight.title, '反馈');
  assert.equal(preflight.cueCount, 2);
  assert.ok(preflight.estimate.low > 0);
  assert.ok(preflight.estimate.high <= preflight.estimate.low * 1.5 + 0.02);
  assert.equal(preflight.existingStatus.label, '未开启');
  assert.equal(modelCalls, 0, 'preflight must not trigger a paid model call');
  (await flow.engine('bilibili:cheese:ep1658778')).state.notePath = 'Video Notes/反馈.md';
  const renamed = await flow.broadcastRename('Video Notes/反馈.md', 'Video Notes/反馈-新版.md');
  assert.deepEqual(renamed, ['bilibili:cheese:ep1658778']);
  assert.equal((await flow.engine('bilibili:cheese:ep1658778')).state.notePath, 'Video Notes/反馈-新版.md');
});

test('rename and delete lifecycle reach persisted episodes after the plugin restarts', async () => {
  const { vault, adapter } = fakeVault();
  const plugin = { app: { vault }, settings: { model: 'deepseek-flash' }, model: {} };
  const first = new ObsidianCourseFlow(plugin);
  const engine = await first.engine('ep-persist');
  engine.state.notePath = 'Video Notes/旧名.md';
  engine.state.phase = 'stopped';
  await engine._save();
  // Simulate a plugin restart: no in-memory engines, only persisted state.
  const second = new ObsidianCourseFlow(plugin);
  assert.equal(second.engines.size, 0);
  const renamed = await second.broadcastRename('Video Notes/旧名.md', 'Video Notes/新名.md');
  assert.deepEqual(renamed, ['ep-persist']);
  const saved = JSON.parse(await adapter.read(`.obsidian/plugins/video-margin/course-flow/episodes/${safeKey('ep-persist')}.json`));
  assert.equal(saved.notePath, 'Video Notes/新名.md');
  const reloaded = new ObsidianCourseFlow(plugin);
  const deleted = await reloaded.broadcastDelete('Video Notes/新名.md');
  assert.deepEqual(deleted, ['ep-persist']);
  const afterDelete = await reloaded.engine('ep-persist');
  assert.equal(afterDelete.state.notePath, '');
  assert.equal(afterDelete.state.fileId, null);
  assert.equal(afterDelete.state.phase, 'stopped');
});

test('playback bridge reports watched intervals, ticks pacing and finalizes only on natural end', async () => {
  const { vault } = fakeVault();
  const plugin = { app: { vault }, settings: { model: 'deepseek-flash' }, model: {} };
  const flow = new ObsidianCourseFlow(plugin);
  const log = [];
  const fakeEngine = {
    state: { session: { id: 's1' }, phase: 'following' },
    getStatus: () => ({ phase: fakeEngine.state.phase, label: '跟随中' }),
    reportPlayback: (sample) => { log.push(['report', sample]); return { ended: Boolean(sample.ended) }; },
    tick: async ({ playing }) => { log.push(['tick', playing]); return { ok: true }; },
    handleNaturalEnd: async () => { log.push(['end']); fakeEngine.state.phase = 'finalized'; return { ok: true }; },
  };
  flow.engines.set('ep-sample', fakeEngine);
  const mid = await flow.onPlaybackSample('ep-sample', { positionMs: 30000, durationMs: 60000, playing: true, nowMs: 1000 });
  assert.equal(mid.ok, true);
  assert.equal(mid.finish, null);
  assert.deepEqual(log, [['report', { positionMs: 30000, durationMs: 60000, playing: true, ended: false, seeking: false, nowMs: 1000 }], ['tick', true]]);
  log.length = 0;
  const ended = await flow.onPlaybackSample('ep-sample', { positionMs: 60000, durationMs: 60000, playing: false, ended: true, nowMs: 2000 });
  assert.equal(ended.finish && typeof ended.finish.then, 'function', 'natural finalize must be backgrounded, not awaited by sampler');
  assert.equal((await ended.finish).ok, true);
  assert.deepEqual(log.map((item) => item[0]), ['report', 'tick', 'end']);
  assert.equal(ended.status.phase, 'finalized');
});

test('playback bridge forwards seeking so drag-back disarms automatic completion', async () => {
  const { vault } = fakeVault();
  const plugin = { app: { vault }, settings: { model: 'deepseek-flash' }, model: {} };
  const flow = new ObsidianCourseFlow(plugin);
  const seen = [];
  const fakeEngine = {
    state: { session: { id: 's' }, phase: 'following' },
    getStatus: () => ({ phase: 'following', label: '跟随中' }),
    reportPlayback: (sample) => { seen.push(sample); return { ended: false }; },
    tick: async () => ({ ok: true }),
  };
  flow.engines.set('ep-seek', fakeEngine);
  await flow.onPlaybackSample('ep-seek', { positionMs: 1000, durationMs: 60000, playing: false, ended: true, seeking: true, nowMs: 1000 });
  assert.equal(seen[0].seeking, true);
  assert.equal(seen[0].ended, true);
});

test('live settings apply record cadence and raise or restore the active session budget', async () => {
  const { vault } = fakeVault();
  const plugin = { app: { vault }, settings: { model: 'deepseek-flash' }, model: {} };
  const flow = new ObsidianCourseFlow(plugin);
  const calls = [];
  const fakeEngine = {
    episodeId: 'ep-live', state: { session: { id: 's' }, budget: { softCap: 0.09 } },
    async updateConfig(config) { calls.push(['config', config]); },
    async updateBudget(patch) { calls.push(['budget', patch]); this.state.budget.softCap = patch.softCap; },
  };
  flow.engines.set('ep-live', fakeEngine);
  flow.autoCaps.set('ep-live', 0.09);
  await flow.applyLiveConfig({ recordIntervalSec: 30, courseFlowSmartPacing: false, courseFlowShowDraft: true, courseFlowAutoFinalize: true, courseFlowSoftCap: 2 });
  assert.equal(calls[0][1].intervalSec, 30);
  assert.equal(calls[0][1].smartPointInterval, false);
  assert.deepEqual(calls[1], ['budget', { softCap: 2 }]);
  calls.length = 0;
  await flow.applyLiveConfig({ recordIntervalSec: 30, courseFlowSoftCap: 0 });
  assert.deepEqual(calls[1], ['budget', { softCap: 0.09 }]);
});

test('concurrent backups keep every note path in the persistent backup index', async () => {
  const { vault, adapter } = fakeVault();
  const notes = createNotesPort({ vault, backupDir: '.obsidian/plugins/video-margin/course-flow/backups', backupLimit: 3 });
  await Promise.all([
    notes.backup({ path: 'Video Notes/反馈.md' }, '版本甲', 'final'),
    notes.backup({ path: 'Video Notes/时序.md' }, '版本乙', 'confirm-replace'),
  ]);
  const index = JSON.parse(await adapter.read('.obsidian/plugins/video-margin/course-flow/backups/notes-index.json'));
  assert.deepEqual(Object.values(index.notes).sort(), ['Video Notes/反馈.md', 'Video Notes/时序.md']);
});

test('legacy cleanup removes retired pipeline state but preserves live stores and user markdown', async () => {
  const { vault, files, adapter } = fakeVault();
  const a = { async write(path, text) { const folder = path.split('/').slice(0, -1).join('/'); let cur = ''; for (const part of folder.split('/')) { cur = cur ? `${cur}/${part}` : part; if (!(await adapter.exists(cur))) await adapter.mkdir(cur); } files.set(path, text); } };
  await a.write('.obsidian/plugins/video-margin/pipeline2/job-store.json', '{}');
  await a.write('.obsidian/plugins/video-margin/note-ledger.json', '{"version":1}');
  await a.write('.obsidian/plugins/video-margin/playback-checkpoint.json', '{"path":"a.mp4"}');
  await a.write('.obsidian/plugins/video-margin/_backup/old.md', 'old');
  await a.write('Video Notes/user.md', 'keep me');
  const removed = await cleanupLegacyArtifacts({ app: { vault } });
  assert.ok(removed.some((path) => path.endsWith('/pipeline2')));
  assert.equal(files.has('.obsidian/plugins/video-margin/pipeline2/job-store.json'), false);
  assert.equal(files.get('.obsidian/plugins/video-margin/note-ledger.json'), '{"version":1}');
  assert.equal(files.get('.obsidian/plugins/video-margin/playback-checkpoint.json'), '{"path":"a.mp4"}');
  assert.equal(files.has('.obsidian/plugins/video-margin/_backup/old.md'), false);
  assert.equal(files.get('Video Notes/user.md'), 'keep me');
});

test('formal vault protection rejects preflight and start until explicitly authorized', async () => {
  const { vault } = fakeVault();
  vault.getName = () => '0-Obsidian';
  const plugin = { app: { vault }, settings: { model: 'deepseek-flash', pipeline2RealVault: '0-Obsidian', pipeline2AllowRealVault: false }, model: {} };
  const flow = new ObsidianCourseFlow(plugin);
  assert.equal(flow.vaultAuthorization().ok, false);
  const binding = { key: 'ep-vault', meta: { title: '反馈' }, cues: [{ start: 0, end: 10, text: '反馈定义' }] };
  const file = { path: 'Video Notes/反馈.md', basename: '反馈' };
  await assert.rejects(() => flow.preflightBinding({ binding, file, intervalSec: 45 }), (error) => error.code === 'vault-unauthorized');
  await assert.rejects(() => flow.startBinding({ binding, file, intervalSec: 45 }), (error) => error.code === 'vault-unauthorized');
  plugin.settings.pipeline2AllowRealVault = true;
  assert.equal(flow.vaultAuthorization().ok, true);
  const preflight = await flow.preflightBinding({ binding, file, intervalSec: 45 });
  assert.equal(preflight.episodeId, 'ep-vault');
});
