'use strict';

/**
 * Pure contract for the manual recovery entry point for `BLOCKED` / `FAILED` jobs.
 *
 * Constraints: expose only `blocked` / `failed` jobs; drain only after `requeue` / `bindTarget` succeeds.
 * Never retry automatically or present failure as success.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { JOB_STATUS, BLOCK_REASON } = require('../contracts');
const {
  buildRecoveryView,
  applyRecoveryAction,
  recoveryAction,
  recoveryReason,
  formatRange,
} = require('../ui/task-recovery');

function job(overrides = {}) {
  return {
    jobId: 'job:1',
    status: JOB_STATUS.BLOCKED,
    targetPath: 'Video Notes/模电.md',
    blockReason: BLOCK_REASON.TRUNCATED,
    attempts: 1,
    updatedAtMs: 10,
    range: { startMs: 0, endMs: 65000 },
    lastError: null,
    ...overrides,
  };
}

test('只有 blocked/failed 可操作；缺目标或 target-missing 走绑定', () => {
  assert.equal(recoveryAction(job()), 'requeue');
  assert.equal(recoveryAction(job({ status: JOB_STATUS.FAILED, blockReason: null })), 'requeue');
  assert.equal(recoveryAction(job({ targetPath: '' })), 'bind-target');
  assert.equal(recoveryAction(job({ status: JOB_STATUS.FAILED, blockReason: null, targetPath: '' })), 'none');
  assert.equal(recoveryAction(job({ blockReason: BLOCK_REASON.TARGET_MISSING })), 'bind-target');
  assert.equal(recoveryAction(job({ status: JOB_STATUS.COMMITTED })), 'none');
  assert.equal(recoveryAction(job({ status: JOB_STATUS.CANCELLED })), 'none');
  assert.equal(recoveryAction(null), 'none');
});

test('恢复原因优先使用 blockReason 的可执行文案', () => {
  assert.match(recoveryReason(job()), /截断/);
  assert.match(recoveryReason(job({ targetPath: '' })), /先绑定笔记/);
  assert.match(recoveryReason(job({ blockReason: null, lastError: { reason: '网络超时' } })), /网络超时/);
});

test('视图过滤不可操作任务、先阻塞后失败、计数不受 limit 影响', () => {
  const jobs = [
    job({ jobId: 'b-old', status: JOB_STATUS.BLOCKED, updatedAtMs: 1 }),
    job({ jobId: 'b-new', status: JOB_STATUS.BLOCKED, updatedAtMs: 3 }),
    job({ jobId: 'f-1', status: JOB_STATUS.FAILED, blockReason: null, updatedAtMs: 4 }),
    job({ jobId: 'done', status: JOB_STATUS.COMMITTED }),
  ];
  const full = buildRecoveryView(jobs);
  assert.equal(full.total, 3);
  assert.equal(full.blocked, 2);
  assert.equal(full.failed, 1);
  assert.deepEqual(full.rows.map((row) => row.jobId), ['b-new', 'b-old', 'f-1']);

  const limited = buildRecoveryView(jobs, { limit: 1 });
  assert.equal(limited.rows.length, 1);
  assert.equal(limited.total, 3);
  assert.equal(limited.hidden, 2);
});

test('媒体时间格式与缺失时间不猜', () => {
  assert.equal(formatRange({ startMs: 45000, endMs: 125000 }), '00:45–02:05');
  assert.equal(formatRange({ startMs: 0, endMs: 3723000 }), '0:00:00–1:02:03');
  assert.equal(formatRange(null), '');
  assert.equal(formatRange({ startMs: 10, endMs: 5 }), '');
});

test('requeue 成功后才 drain；失败不调用 drain，needsTarget 原样透出', async () => {
  const calls = [];
  const ok = await applyRecoveryAction(buildRecoveryView([job()]).rows[0], {
    requeue: async (id) => { calls.push(['requeue', id]); return { ok: true, status: 'queued' }; },
    drain: async () => { calls.push(['drain']); },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls, [['requeue', 'job:1'], ['drain']]);

  const second = [];
  const failed = await applyRecoveryAction(buildRecoveryView([job()]).rows[0], {
    requeue: async () => ({ ok: false, reason: '任务已提交', needsTarget: true }),
    drain: async () => { second.push('drain'); },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.needsTarget, true);
  assert.deepEqual(second, []);
});

test('bind-target 选好路径后才绑定并 drain；未选路径不调用任何入口', async () => {
  const row = buildRecoveryView([job({ targetPath: '', blockReason: BLOCK_REASON.TARGET_MISSING })]).rows[0];
  const calls = [];
  const ok = await applyRecoveryAction({ ...row, targetPath: 'Video Notes/新笔记.md' }, {
    bindTarget: async (id, path) => { calls.push(['bind', id, path]); return { ok: true, status: 'queued' }; },
    drain: async () => { calls.push(['drain']); },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls, [['bind', 'job:1', 'Video Notes/新笔记.md'], ['drain']]);

  const none = await applyRecoveryAction(row, {
    bindTarget: async () => assert.fail('不应绑定'),
    drain: async () => assert.fail('不应排空'),
  });
  assert.equal(none.ok, false);
  assert.match(none.reason, /选择目标笔记/);
});

test('不可操作行不调用任何恢复入口', async () => {
  const result = await applyRecoveryAction(
    { jobId: 'x', action: 'none' },
    {
      requeue: async () => assert.fail('不应排队'),
      bindTarget: async () => assert.fail('不应绑定'),
      drain: async () => assert.fail('不应排空'),
    },
  );
  assert.equal(result.ok, false);
});
