'use strict';

/**
 * The **no-segment-loss** contract of the capture queue (P1 · Issue #15).
 *
 * Real defect: `FollowSession.enqueue()` used to reject outright once the
 * in-memory queue reached 12 segments, reporting "generation backlog, current
 * segment not enqueued". The consequence was not "slow" but **permanent loss of
 * classroom content**: a student finishes the lecture and finds three middle
 * segments unwritten. A slow model is an engineering reality; losing content is
 * a product defect - the two cannot cancel each other out.
 *
 * The contract this file guards:
 *   1. Every settled segment must enter the persistence path and must not be
 *      dropped because of queue length;
 *   2. After a successful persist the segment leaves the in-memory queue - the
 *      content is on disk and survives a restart;
 *   3. On persist failure the segment **stays in the queue** for retry and is
 *      never silently dropped;
 *   4. Near the watermark the queue applies back-pressure (stops taking new
 *      frames) instead of dropping segments;
 *   5. Capture does not wait on the model: it continues once persist completes,
 *      so a slow model cannot back-pressure capture.
 *
 * These tests run FollowSession with fake objects instead of reading source
 * text - a method name in the source does not mean it takes that path under
 * real timing (this project has hit "wiring correct, call never reached" three times).
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { FollowSession } = require('../follow');
const { flushFollowersBeforeDispose } = require('../application/follow-shutdown');

const frame = (t, color) => ({
  t, dataUrl: String(t), feature: Array(576).fill(color),
  playing: true, rate: 1, duration: 600, src: 'player',
});

/** Build a session that advances in fixed time steps; the caller feeds frames to snapshot. */
function makeSession({ persist, generate, maxPending, intervalSeconds = 5 } = {}) {
  let current = null;
  const reports = [];
  const follow = new FollowSession({
    identify: () => ({ key: 'vault:课程/a.mp4' }),
    snapshot: async () => current,
    bind: async (src) => ({ key: src.key, file: { path: '课程/a.md' }, cues: [] }),
    audio: async () => null,
    resetAudio: async () => {},
    persist,
    generate,
    report: (state) => reports.push(state),
    speechEnabled: () => false,
    intervalSeconds: () => intervalSeconds,
    maxPending,
  });
  return {
    follow,
    reports,
    /** Feed one frame. Each tick advances 1 second of wall time to avoid tripping seek detection. */
    async feed(t, color = 10, overrides = {}) {
      current = { ...frame(t, color), ...overrides };
      if (follow.previous) follow.previous.wall -= 1000;
      await follow.sample();
    },
  };
}

const settleAll = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
};

test('远超旧 12 段上限时，每个片段都进入落盘而不是被拒收', async () => {
  const persisted = [];
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const h = makeSession({
    // Block the first persist to simulate a slow disk; the rest complete immediately.
    persist: async (job) => {
      if (!persisted.length) await blocked;
      persisted.push([job.from, job.to]);
      return '字幕';
    },
  });

  // A 30-second interval is too long; push 20 segments at 5-second intervals
  // (the old implementation lost everything at 12).
  for (let t = 0; t <= 100; t += 1) await h.feed(t, t % 2 ? 110 : 10);
  release();
  await settleAll();
  h.follow.dispose();

  const unique = new Set(persisted.map(([a, b]) => `${a}-${b}`));
  assert.ok(
    unique.size >= 15,
    `已结算的片段必须全部落盘，实际只落了 ${unique.size} 段：${JSON.stringify([...unique])}`,
  );
});

test('落盘成功后片段离开内存队列（内容已在磁盘，不靠内存保命）', async () => {
  const seen = [];
  const h = makeSession({ persist: async (job) => { seen.push(job.from); return '字幕'; } });
  for (let t = 0; t <= 12; t += 1) await h.feed(t, t % 2 ? 110 : 10);
  h.follow.stop();
  await settleAll();

  assert.ok(seen.length >= 2, `应当有片段被落盘，实际 ${seen.length}`);
  assert.equal(h.follow.jobs.length, 0, '落盘完成后队列必须清空，不能继续占内存');
  h.follow.dispose();
});

test('落盘失败时片段留在队列里重试，不静默丢弃', async () => {
  let attempts = 0;
  const h = makeSession({
    persist: async () => {
      attempts += 1;
      throw new Error('磁盘写入失败');
    },
  });
  for (let t = 0; t <= 6; t += 1) await h.feed(t, t % 2 ? 110 : 10);
  h.follow.stop();
  await settleAll();

  assert.ok(attempts >= 1, '必须真的尝试过落盘');
  // Do not spin-retry the same segment inside one drain: that would pin the main
  // thread on the failing disk. It is acceptable to trigger one more drain when a
  // later segment is enqueued and retry the head - the bound is the enqueue count.
  assert.ok(
    attempts <= h.follow.jobs.length + 1,
    `同一次 drain 内不得空转重试，实际尝试 ${attempts} 次、队列 ${h.follow.jobs.length} 段`,
  );
  assert.ok(h.follow.jobs.length > 0, `落盘失败的片段必须留在队列里，实际 ${h.follow.jobs.length}`);
  // Users must see "some segments were not saved"; otherwise they assume the plugin is working
  const errors = h.reports.filter((r) => r.error);
  assert.ok(errors.length > 0, '落盘失败必须通过 report 上报，不能被吞掉');
  assert.ok(errors.some((state) => state.storageStalled && state.pending > 0), '失败时必须立即报告未保存数量并提示背压');
  h.follow.dispose();
});

test('待落盘队列与当前窗口达到硬上限时暂停采样并保留证据', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const h = makeSession({
    maxPending: 3,
    persist: async () => { await blocked; return '字幕'; },
  });

  for (let t = 0; t <= 20; t += 1) await h.feed(t, t % 2 ? 110 : 10);

  assert.equal(h.follow.backpressured, true, '达到内存预算后必须对外声明背压');
  assert.ok(h.follow.pendingCount <= 3, `队列与当前窗口不能突破上限，实际 ${h.follow.pendingCount}`);
  assert.ok(h.follow.window, '队列满时保留当前未结算窗口');
  assert.ok(h.reports.some((state) => state.storageStalled), '达到上限时必须报告存储停滞');
  release();
  const outcome = await h.follow.flushAndDispose({ timeoutMs: 500 });
  assert.equal(outcome.pending, 0, '恢复写入后刷盘应排空队列和当前窗口');
  assert.equal(outcome.stalled, false);
});

test('采集不为模型等待：persist 完成即继续，不阻塞后续采样', async () => {
  // generate never resolves. In the legacy shape drain would hang on this
  // segment forever, and although capture kept running, the queue only grew →
  // it eventually hit the limit and dropped segments.
  const persisted = [];
  const h = makeSession({
    persist: async (job) => { persisted.push(job.from); return '字幕'; },
    generate: () => new Promise(() => {}),
  });

  for (let t = 0; t <= 30; t += 1) await h.feed(t, t % 2 ? 110 : 10);
  h.follow.stop();
  await settleAll();

  assert.ok(persisted.length >= 4, `应有多段落盘，实际 ${persisted.length}`);
  assert.equal(h.follow.jobs.length, 0, '内存队列必须保持清空：生成慢不该堆积到采集侧');
  h.follow.dispose();
});

test('无 persist 时保持旧形态（纯逻辑测试与旧装配仍可用）', async () => {
  const generated = [];
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const h = makeSession({
    generate: async (job) => { generated.push(job.from); await waiting; return '字幕'; },
  });
  h.follow.binding = { key: 'vault:a', file: { path: 'a.md' }, cues: [] };
  h.follow.enqueue({ first: frame(0, 10), last: frame(6, 120) }, 'interval', false);
  await settleAll();
  release();
  await settleAll();
  assert.deepEqual(generated, [0], '无 persist 时应走 generate，且不带音频参数');
  h.follow.dispose();
});

/**
 * P1 regression: the completion notification must wait for the last segment to
 * be **persisted**, not merely enqueued.
 *
 * Defect shape (old implementation): recordTimeline() scheduled onEnded with
 * queueMicrotask, while settle('ended') for the last segment only placed it in
 * the in-memory queue, and drain()'s onBeforeSettle / persist(job) were still
 * async. The host's completion check could therefore miss the last segment in
 * JobStore - with enough segments already committed it declared completion
 * early, or saw pending === 0 and exited, after which this segment's persist no
 * longer triggered completion.
 *
 * This uses a persist with a controlled release: before release, onEnded must
 * not be called and this segment must not appear in the ledger. After release
 * both must appear, in the correct order.
 */
test('完成通知等到最后一段落盘之后（受控 deferred persist）', async () => {
  // Ledger: simulates the observable committed set in JobStore.
  const ledger = [];
  let gate = null;
  const blocked = new Promise((resolve) => { gate = resolve; });
  let persistStarted = false;
  let persistAttempts = 0;
  let endedCalls = 0;
  let ledgerAtEnded = null;

  const h = makeSession({
    persist: async (job) => {
      persistAttempts += 1;
      persistStarted = true;
      await blocked; // The first segment stays blocked until the test releases; the rest proceed normally afterwards
      ledger.push([job.from, job.to]);
      return '字幕';
    },
  });
  h.follow.onEnded = (snapshot, outcome) => {
    endedCalls += 1;
    ledgerAtEnded = { entries: ledger.length, outcome };
  };

  // Advance in 1-second steps (a jump would be cut off by seek detection, and
  // the test would leave the end path). Advance until one persist blocks: that
  // segment now sits in the queue and drain is in flight.
  for (let t = 0; t <= 10; t += 1) await h.feed(t, t % 2 ? 110 : 10);
  assert.equal(persistStarted, true, '前置条件：已经进入 persist（被 gate 卡住）');

  // Feed the ending frame through the real sample() → recordTimeline → settle('ended') path.
  await h.feed(11, 130, { ended: true });
  assert.equal(h.follow.timeline.naturallyEnded, true, '前置条件：时间轴判定为自然结束');

  // Give microtasks and macrotasks plenty of chances: persist is still held by the gate.
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(endedCalls, 0, '落盘未完成时绝不能通知完成——否则完成检查看不到最后一段');
  assert.equal(ledger.length, 0, '前置条件：账本此刻确实还是空的');

  gate();
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));

  assert.ok(ledger.length >= 1, `最后一段必须落盘，实际 ${ledger.length}`);
  assert.equal(endedCalls, 1, '落盘完成后必须只通知一次');
  assert.equal(
    ledgerAtEnded.entries,
    ledger.length,
    '通知完成时账本里必须已包含全部已落盘段（不能更早）',
  );
  assert.equal(ledgerAtEnded.outcome?.stalled, false, '正常落盘时屏障不应报 stalled');
  assert.ok(persistAttempts >= 1);
  h.follow.dispose();
});

/**
 * On persist failure the barrier must report stalled honestly, not hang or
 * claim completion.
 */
test('落盘失败时完成屏障返回 stalled 并带上队列深度', async () => {
  let endedOutcome = null;
  const h = makeSession({
    persist: async () => { throw new Error('磁盘写入失败'); },
  });
  h.follow.onEnded = (_snapshot, outcome) => { endedOutcome = outcome; };

  // Every step goes through the real sample(): persist fails on the first step
  // and the queue rests on that failure.
  for (let t = 0; t <= 11; t += 1) {
    await h.feed(t, t % 2 ? 110 : 10, t === 11 ? { ended: true } : null);
  }

  for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r));

  assert.ok(endedOutcome, '落盘失败也必须给出结论，不能永远不回调');
  assert.equal(endedOutcome.stalled, true, '落盘失败必须报 stalled');
  assert.ok(endedOutcome.pending > 0, `stalled 时必须带上还压着几段，实际 ${endedOutcome.pending}`);
  assert.match(String(endedOutcome.error?.message), /磁盘写入失败/);
  h.follow.dispose();
});

/**
 * The barrier itself: whenIdle() does not resolve while the queue is non-empty;
 * it resolves only after the queue empties.
 */
test('whenIdle 在队列清空前不 resolve，清空后 resolve 为未卡住', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const persisted = [];
  const h = makeSession({
    persist: async (job) => { await blocked; persisted.push(job.from); return '字幕'; },
  });

  for (let t = 0; t <= 14; t += 1) await h.feed(t, t % 2 ? 110 : 10);
  let settled = false;
  const waiting = h.follow.whenIdle().then((outcome) => { settled = true; return outcome; });
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, '落盘还在途时 whenIdle 不能提前 resolve');

  release();
  const outcome = await waiting;
  assert.equal(settled, true);
  assert.equal(outcome.stalled, false);
  assert.equal(outcome.pending, 0);
  assert.equal(h.follow.jobs.length, 0);
  assert.ok(persisted.length >= 1);
  h.follow.dispose();
});


test('dispose 会取消尚未完成的持久化等待者', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const h = makeSession({ persist: async () => { await blocked; return '字幕'; } });
  for (let t = 0; t <= 6; t += 1) await h.feed(t, t % 2 ? 110 : 10);
  const waiting = h.follow.whenIdle();
  h.follow.dispose();
  const outcome = await waiting;
  assert.equal(outcome.cancelled, true);
  assert.equal(outcome.stalled, true);
  release();
});

test('持久化失败时队列遵守硬上限并保留未结算窗口，卸载返回未保存数', async () => {
  const h = makeSession({
    maxPending: 2,
    intervalSeconds: 5,
    persist: async () => { throw new Error('磁盘写入失败'); },
  });

  for (let t = 0; t <= 12; t += 1) {
    await h.feed(t, 10);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(h.follow.jobs.length <= 2, '持久化队列必须遵守 maxPending');
    assert.ok(h.follow.pendingCount <= 3, `队列和当前窗口是有界的，实际 ${h.follow.pendingCount}`);
  }

  assert.equal(h.follow.jobs.length, 2);
  assert.ok(h.follow.window, '采样暂停时保留尚未结算的当前窗口');
  assert.ok(h.reports.some((state) => state.storageStalled), '达到硬上限时必须报告存储停滞');

  const outcome = await h.follow.flushAndDispose({ timeoutMs: 100 });
  assert.equal(outcome.stalled, true);
  assert.equal(outcome.pending, 2, '卸载结果必须返回两个未落盘任务');
  assert.equal(outcome.failed, 2);
});

test('卸载刷盘先补偿暂时失败的队首，再持久化被硬上限保留的窗口', async () => {
  let attempts = 0;
  const persisted = [];
  const h = makeSession({
    maxPending: 1,
    intervalSeconds: 5,
    persist: async (job) => {
      attempts += 1;
      if (attempts === 1) throw new Error('临时磁盘错误');
      persisted.push(job.from);
      return '字幕';
    },
  });

  for (let t = 0; t <= 12; t += 1) {
    await h.feed(t, 10);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(h.follow.jobs.length <= 1, '持久化队列必须遵守 maxPending');
    assert.ok(h.follow.pendingCount <= 2, '正在采集的当前窗口最多额外占一个有界槽');
  }

  const outcome = await h.follow.flushAndDispose({ timeoutMs: 500 });
  assert.equal(outcome.stalled, false);
  assert.equal(outcome.pending, 0);
  assert.ok(persisted.length >= 2, '队列头和保留窗口都必须入账');
});

test('存储背压期间发生视频身份切换时，旧窗口仍归属原课程', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const savedBindings = [];
  let current = frame(0, 10);
  let sourceKey = 'vault:课程/旧课.mp4';
  const follow = new FollowSession({
    identify: () => ({ key: sourceKey }),
    snapshot: async () => current,
    bind: async (source) => ({ key: source.key, file: { path: `${source.key}.md` }, cues: [] }),
    audio: async () => null,
    resetAudio: async () => {},
    persist: async (job) => {
      savedBindings.push(job.binding.key);
      if (savedBindings.length === 1) await gate;
      return 'saved';
    },
    report: () => {},
    speechEnabled: () => false,
    intervalSeconds: () => 5,
    maxPending: 1,
  });

  for (let t = 0; t <= 5; t += 1) {
    current = { ...frame(t, 10), playing: true };
    if (follow.previous) follow.previous.wall -= 1000;
    await follow.sample();
  }
  assert.equal(follow.jobs.length, 1);
  sourceKey = 'vault:课程/新课.mp4';
  current = { ...frame(6, 20), playing: true };
  await follow.sample();
  assert.equal(follow.binding.key, 'vault:课程/旧课.mp4', '未能结算旧窗口前不能绑定新课程');

  release();
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const outcome = await follow.flushAndDispose({ timeoutMs: 500 });
  assert.equal(outcome.stalled, false);
  assert.ok(savedBindings.every((key) => key === 'vault:课程/旧课.mp4'));
});

test('卸载刷盘等待 FollowSession 后才释放共享 pipeline', async () => {
  const events = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const shutdown = flushFollowersBeforeDispose({
    followers: [{
      async flushAndDispose() {
        events.push('flush-start');
        await gate;
        events.push('flush-complete');
        return { pending: 0, stalled: false };
      },
    }],
    pipeline: { dispose: () => events.push('pipeline-dispose') },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['flush-start']);
  release();
  const result = await shutdown;
  assert.deepEqual(events, ['flush-start', 'flush-complete', 'pipeline-dispose']);
  assert.equal(result.pending, 0);
});

test('卸载限时结束时将取消信号传给仍在执行的持久化回调', async () => {
  let releasePersist;
  let persistSignal;
  const blocked = new Promise((resolve) => { releasePersist = resolve; });
  const h = makeSession({
    persist: async (_job, signal) => {
      persistSignal = signal;
      await blocked;
      return 'saved';
    },
  });

  for (let t = 0; t <= 5; t += 1) await h.feed(t, 10);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(persistSignal instanceof AbortSignal);
  assert.equal(persistSignal.aborted, false);

  const outcome = await h.follow.flushAndDispose({ timeoutMs: 1 });
  assert.equal(outcome.timedOut, true);
  assert.equal(persistSignal.aborted, true);
  releasePersist();
});
