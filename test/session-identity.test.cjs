'use strict';

/**
 * Session identity lifecycle tests.
 *
 * Regression background: `capture-bridge` originally used `session:<sourceKey>` as a fallback,
 * but `FollowSession` never set `binding.sessionId`, so every viewing session of the same video
 * shared one `sessionId` (all 11 observed runs were identical). This made a replay indistinguishable from a continuation of the same viewing session
 * and removed the evidence needed for course-coverage deduplication.
 *
 * After the fix, each `FollowSession` receives a unique `sessionId`, which is attached to every segment it produces.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { FollowSession } = require('../follow');
const { toSegment } = require('../adapters/capture-bridge');

function makeFollow(overrides = {}) {
  const pages = [];
  const follow = new FollowSession({
    snapshot: async () => null,
    identify: () => ({ key: 'vault:课程/a.mp4' }),
    bind: async (src) => ({ key: src.key, file: { path: 'a.md' }, cues: [] }),
    audio: async () => null,
    resetAudio: async () => {},
    generate: async () => 'ok',
    report: () => {},
    speechEnabled: () => false,
    intervalSeconds: () => 30,
    ...overrides,
  });
  follow.binding = { key: 'vault:课程/a.mp4', file: { path: 'a.md' }, cues: [] };
  return { follow, pages };
}

test('每次新建 FollowSession 得到不同的 sessionId', () => {
  const a = makeFollow().follow;
  const b = makeFollow().follow;
  const c = makeFollow().follow;
  assert.ok(a.sessionId, 'sessionId 不能为空');
  assert.notEqual(a.sessionId, b.sessionId, '两次观看必须是不同的 Session');
  assert.notEqual(b.sessionId, c.sessionId);
  // Concurrent creation must not generate collisions, even when multiple sessions start in the same millisecond.
  const ids = new Set(Array.from({ length: 20 }, () => makeFollow().follow.sessionId));
  assert.equal(ids.size, 20, '20 次创建必须得到 20 个不同 ID');
});

test('sessionId 格式可辨识且不含课程 key', () => {
  const { follow } = makeFollow();
  assert.match(follow.sessionId, /^sess:/, '应以 sess: 开头，便于日志区分');
  assert.ok(!follow.sessionId.includes('课程'), '不能把 sourceKey 当作 sessionId');
});

test('同一次跟随产出的所有片段共用同一个 sessionId', () => {
  const { follow } = makeFollow();
  follow.enqueue({ first: { t: 0 }, last: { t: 30 }, lastImage: { t: 30, dataUrl: 'data:image/png;base64,A' } }, 'interval');
  const first = follow.binding.sessionId;
  follow.enqueue({ first: { t: 30 }, last: { t: 60 }, lastImage: { t: 60, dataUrl: 'data:image/png;base64,B' } }, 'interval');
  assert.equal(follow.binding.sessionId, first, '同一次观看内 sessionId 必须稳定');
  assert.equal(first, follow.sessionId);
});

test('显式传入 sessionId 时优先使用它', () => {
  const { follow } = makeFollow({ sessionId: 'sess:fixed-001' });
  assert.equal(follow.sessionId, 'sess:fixed-001');
});

test('重开跟随得到新 sessionId，旧片段身份不被改写', () => {
  const one = makeFollow().follow;
  one.enqueue({ first: { t: 0 }, last: { t: 30 }, lastImage: { t: 30, dataUrl: 'data:image/png;base64,A' } }, 'interval');
  const oldSid = one.binding.sessionId;

  // Simulate stopping and restarting follow mode: create a new session and a new binding.
  const two = makeFollow().follow;
  two.enqueue({ first: { t: 0 }, last: { t: 30 }, lastImage: { t: 30, dataUrl: 'data:image/png;base64,A' } }, 'interval');
  assert.notEqual(two.binding.sessionId, oldSid, '重看必须产生新的 Session');
});

test('capture-bridge 使用片段自带的 sessionId，不再回退成课程 key', async () => {
  const binding = {
    key: 'vault:课程/a.mp4',
    file: { path: 'a.md' },
    cues: [],
    sessionId: 'sess:real-001',
  };
  const seg = await toSegment({ binding, from: 0, to: 30, page: { lastImage: { t: 0, dataUrl: 'data:image/png;base64,A' } } });
  assert.equal(seg.sessionId, 'sess:real-001');
  assert.ok(!seg.sessionId.includes('vault:'), '不得回退成 session:<sourceKey>');
});

test('缺少 sessionId 时仍可用，但取值必须可辨识为回退', async () => {
  // Backward compatibility: segments in older ledgers may not have a `sessionId`.
  // The fallback value must be clearly distinct from a real session so it is not mistaken for a separate viewing session.
  const seg = await toSegment({
    binding: { key: 'vault:课程/a.mp4', file: { path: 'a.md' }, cues: [] },
    from: 0,
    to: 30,
    page: { lastImage: { t: 0, dataUrl: 'data:image/png;base64,A' } },
  });
  assert.match(seg.sessionId, /^session:/, '回退值应带 session: 前缀以示区别');
  assert.ok(seg.sessionId.includes('vault:课程/a.mp4'), '回退值保留课程信息便于诊断');
});

test('重开跟随时强制改写旧 sessionId，不沿用上一轮', () => {
  // Real-device reproduction: replayed segments remained attached to the first follow session's `sessionId`
  // because the binding object was reused and the "set only when missing" fallback preserved the old value.
  const { follow } = makeFollow();
  // Simulate a stale binding from an earlier session.
  follow.binding.sessionId = 'sess:stale-old';
  const page = { first: { t: 0 }, last: { t: 30 }, lastImage: { t: 30, dataUrl: 'data:image/png;base64,A' } };
  follow.enqueue(page, 'interval');
  assert.equal(follow.binding.sessionId, follow.sessionId, '必须改写成本次跟随的身份');
  assert.notEqual(follow.binding.sessionId, 'sess:stale-old', '不得沿用旧 sessionId');
});
