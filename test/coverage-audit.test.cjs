'use strict';

/**
 * Coverage reconciliation against the note body: report stale entries only, never auto-clear; clearing removes only jobIds that are still stale.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { auditCoverage, normalizeForCoverage } = require('../domain/coverage-audit');
const { PipelineCoordinator } = require('../application/pipeline-coordinator');
const { createCoverageStore } = require('../infrastructure/coverage-store');

const NOTE = 'Video Notes/模电.md';
const OTHER = 'Video Notes/其他.md';

function record(jobId, startMs, endMs, targetPath = NOTE) {
  return { key: `bilibili:cheese:ep1::${targetPath}`, startMs, endMs, jobId, committedAtMs: 1 };
}

function job(jobId, markdown, targetPath = NOTE) {
  return { jobId, targetPath, promptVersion: '3.8.1', draft: { markdown } };
}

test('归一化忽略图片与空白，但保留公式和正文用词', () => {
  const note = '第一段：$I_{REF}=I_{C1}+2I_B$。\n\n![[Video Notes/_assets/a.png]]\n\n第二段：继续。';
  const draft = '第一段：$I_{REF}=I_{C1}+2I_B$。\n\n第二段：继续。';
  assert.ok(normalizeForCoverage(note).includes(normalizeForCoverage(draft)));
});

test('正文存在 → present；找不到 → missing；缺草稿/草稿过短 → unknown', () => {
  const note = 'A段正文足够长，用于判断这段内容是否还完整地留在当前笔记的正文里。\n\nC段也在这里。';
  const jobs = [
    job('job:a', 'A段正文足够长，用于判断这段内容是否还完整地留在当前笔记的正文里。'),
    job('job:b', 'B段正文足够长，但当前笔记的正文里确实找不到这一段内容。'),
    { jobId: 'job:c', targetPath: NOTE, draft: { markdown: '' } },
    job('job:d', '太短'),
    job('job:e', '这段短草稿确实不在当前正文里'),
  ];
  const records = [
    record('job:a', 0, 1000),
    record('job:b', 1000, 2000),
    record('job:c', 2000, 3000),
    record('job:d', 3000, 4000),
    record('job:e', 5000, 6000),
    record('job:a', 0, 1000, OTHER),
  ];
  const result = auditCoverage({ records, jobs, noteMarkdown: note, targetPath: NOTE });
  assert.equal(result.summary.jobs, 5);
  assert.equal(result.summary.records, 5, '只统计目标笔记的记录');
  assert.equal(result.summary.present, 1);
  assert.equal(result.summary.missing, 2);
  assert.equal(result.summary.unknown, 2);
  assert.deepEqual(result.summary.missingJobIds, ['job:b', 'job:e']);
  assert.deepEqual(result.rows.map((row) => row.status), ['missing', 'missing', 'unknown', 'unknown', 'present']);
  assert.equal(result.rows.find((row) => row.jobId === 'job:e').confidence, 'low');
});

function fakeCoordinator({ note, records, jobs }) {
  const coordinator = Object.create(PipelineCoordinator.prototype);
  coordinator.notes = { read: async (path) => (path === NOTE ? note : null) };
  coordinator.jobStore = { all: async () => jobs.slice() };
  coordinator.coverage = {
    all: async () => records.slice(),
    removeByJobIds: async (ids) => {
      const before = records.length;
      records = records.filter((item) => !ids.includes(item.jobId));
      return { removed: before - records.length, total: records.length };
    },
  };
  return { coordinator, current: () => records };
}

test('协调器只清除仍 missing 的 jobId；present/unknown 不动', async () => {
  const note = 'A段正文足够长，用于判断这段内容是否还完整地留在当前笔记的正文里。';
  const jobs = [
    job('job:a', 'A段正文足够长，用于判断这段内容是否还完整地留在当前笔记的正文里。'),
    job('job:b', 'B段正文足够长，但当前笔记的正文里确实找不到这一段内容。'),
    { jobId: 'job:c', targetPath: NOTE, draft: { markdown: '' } },
  ];
  const records = [record('job:a', 0, 1000), record('job:b', 1000, 2000), record('job:c', 2000, 3000)];
  const { coordinator, current } = fakeCoordinator({ note, records, jobs });

  const audit = await coordinator.auditCoverage(NOTE);
  assert.equal(audit.ok, true);
  assert.deepEqual(audit.summary.missingJobIds, ['job:b']);

  const cleared = await coordinator.clearStaleCoverage(NOTE, ['job:a', 'job:b', 'job:c']);
  assert.equal(cleared.ok, true);
  assert.equal(cleared.removed, 1);
  assert.deepEqual(cleared.jobIds, ['job:b']);
  assert.deepEqual(current().map((item) => item.jobId), ['job:a', 'job:c']);
});

test('清除前重新对账：正文已经补回时不删记录', async () => {
  const note = 'A段正文足够长，用于判断这段内容是否还完整地留在当前笔记的正文里。\n\nB段已经补回当前笔记的正文里，并且长度足够用于核对。';
  const jobs = [job('job:a', 'A段正文足够长，用于判断这段内容是否还完整地留在当前笔记的正文里。'), job('job:b', 'B段已经补回当前笔记的正文里，并且长度足够用于核对。')];
  const records = [record('job:a', 0, 1000), record('job:b', 1000, 2000)];
  const { coordinator, current } = fakeCoordinator({ note, records, jobs });

  const cleared = await coordinator.clearStaleCoverage(NOTE, ['job:b']);
  assert.equal(cleared.ok, false);
  assert.match(cleared.reason, /没有仍处于 stale/);
  assert.equal(current().length, 2);
});

test('coverage store 可按 jobId 选择性删除且不碰其他记录', async () => {
  let disk = null;
  const store = createCoverageStore({ read: async () => disk, write: async (text) => { disk = text; } });
  const media = { sourceKey: 'bilibili:cheese:ep1' };
  await store.appendMany([
    { media, targetPath: NOTE, range: { startMs: 0, endMs: 1000 }, jobId: 'job:a' },
    { media, targetPath: NOTE, range: { startMs: 1000, endMs: 2000 }, jobId: 'job:b' },
  ]);
  const result = await store.removeByJobIds(['job:a']);
  assert.equal(result.removed, 1);
  assert.equal(result.total, 1);
  assert.deepEqual((await store.all()).map((item) => item.jobId), ['job:b']);
  assert.equal(JSON.parse(disk).records.length, 1, '必须落盘');
});
