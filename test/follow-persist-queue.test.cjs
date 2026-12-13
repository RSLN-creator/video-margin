'use strict';

/**
 * Capture-queue no-drop contract (P1, issue #15).
 *
 * Production defect: FollowSession.enqueue() previously rejected new segments when the in-memory queue reached 12 items,
 * reporting a generation backlog and leaving the current segment out of the queue. The consequence was not slower processing but permanent loss of lesson content:
 * a student could finish a lecture and later discover that three middle segments had never been written. Model latency is an engineering constraint,
 * but losing content is a product defect; one cannot justify the other.
 *
 * Contract protected by this test:
 * 1. Every settled segment must enter persistence and must not be dropped because of queue length.
 * 2. After persistence succeeds, the segment leaves the in-memory queue because its content is durable and survives restart.
 * 3. When persistence fails, keep the segment in the queue for retry; never discard it silently.
 * 4. Apply backpressure near the queue watermark by stopping new frame sampling rather than dropping settled segments.
 * 5. Capture must not wait for the model. Resume capture as soon as persist completes so model latency cannot block it.
 *
 * Exercise FollowSession with controlled objects rather than source-text assertions; a method name in the source does not prove
 * that the path executes under real timing. This project has already encountered multiple cases where wiring existed but was never reached.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { FollowSession } = require('../follow');

const frame = (t, color) => ({
  t, dataUrl: String(t), feature: Array(576).fill(color),
  playing: true, rate: 1, duration: 600, src: 'player',
});

/** Create a session that advances in fixed time steps; the caller supplies each snapshot frame. */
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
    /** Feed one frame. Advance one second per tick to avoid triggering the seek detector. */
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
    // Hold the first persistence operation to simulate a slow disk; complete all subsequent writes immediately.
    persist: async (job) => {
      if (!persisted.length) await blocked;
      persisted.push([job.from, job.to]);
      return '字幕';
    },
  });

  // A 30-second interval is too long for this test; use a five-second interval to enqueue 20 segments (the old implementation dropped them after 12).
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
  // Do not busy-retry the same segment inside one drain call; that would pin the main thread to a failing disk.
  // A later enqueue may trigger another drain that retries the queue head first; retry opportunities are therefore bounded by enqueue events.
  assert.ok(
    attempts <= h.follow.jobs.length + 1,
    `同一次 drain 内不得空转重试，实际尝试 ${attempts} 次、队列 ${h.follow.jobs.length} 段`,
  );
  assert.ok(h.follow.jobs.length > 0, `落盘失败的片段必须留在队列里，实际 ${h.follow.jobs.length}`);
  // Users must be able to see that a segment was not saved; otherwise they may assume the plugin is working normally.
  const errors = h.reports.filter((r) => r.error);
  assert.ok(errors.length > 0, '落盘失败必须通过 report 上报，不能被吞掉');
  h.follow.dispose();
});

test('队列到达水位时进入背压状态，供采集侧停止取新帧', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const h = makeSession({
    maxPending: 3,
    persist: async () => { await blocked; return '字幕'; },
  });

  for (let t = 0; t <= 20; t += 1) await h.feed(t, t % 2 ? 110 : 10);

  assert.equal(h.follow.backpressured, true, '队列到水位后必须对外声明背压，采集侧据此停止取帧');
  // Backpressure itself must never drop a segment; settled segments remain queued until persisted.
  assert.ok(h.follow.jobs.length >= 3, `背压下已结算的片段必须保留，实际 ${h.follow.jobs.length}`);
  release();
  await settleAll();
  h.follow.dispose();
});

test('采集不为模型等待：persist 完成即继续，不阻塞后续采样', async () => {
  // Simulate a generate call that never resolves. Under the legacy design, drain would remain stuck on this segment,
  // allowing capture to continue while the queue only grows until it reaches the limit and loses segments.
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
 * P1 regression: completion notification must wait for the final segment to be persisted, not merely enqueued.
 *
 * Previous defect: recordTimeline() scheduled onEnded with queueMicrotask,
 * but the final settle('ended') only placed the segment in the in-memory queue while
 * onBeforeSettle and persist(job) inside drain() were still asynchronous. The host could therefore check completion
 * before the final segment appeared in JobStore and mark the session complete once enough earlier segments had been committed,
 * or exit when pending === 0 without receiving another completion signal after the final segment was persisted.
 *
 * Use a controlled persist gate: before the gate is released, onEnded must not be called
 * and the segment must not appear in the ledger. After release, both must occur in the correct order.
 */
test('完成通知等到最后一段落盘之后（受控 deferred persist）', async () => {
  // Ledger: model the committed-job set observable through JobStore.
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
      await blocked; // the first segment stays blocked until the test releases it; the rest then proceed normally
      ledger.push([job.from, job.to]);
      return '字幕';
    },
  });
  h.follow.onEnded = (snapshot, outcome) => {
    endedCalls += 1;
    ledgerAtEnded = { entries: ledger.length, outcome };
  };

  // Advance in one-second steps; larger jumps would be classified as seeks and would not exercise the natural-end path.
  // Hold one segment's persistence so the queue contains that segment while drain is still in progress.
  for (let t = 0; t <= 10; t += 1) await h.feed(t, t % 2 ? 110 : 10);
  assert.equal(persistStarted, true, '前置条件：已经进入 persist（被 gate 卡住）');

  // Send the ending frame through the real sample() -> recordTimeline() -> settle('ended') path.
  await h.feed(11, 130, { ended: true });
  assert.equal(h.follow.timeline.naturallyEnded, true, '前置条件：时间轴判定为自然结束');

  // Allow both microtasks and macrotasks to run while persist remains blocked by the gate.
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
 * When persistence fails, the completion barrier must report stalled instead of hanging or claiming success.
 */
test('落盘失败时完成屏障返回 stalled 并带上队列深度', async () => {
  let endedOutcome = null;
  const h = makeSession({
    persist: async () => { throw new Error('磁盘写入失败'); },
  });
  h.follow.onEnded = (_snapshot, outcome) => { endedOutcome = outcome; };

  // Use the real sample() path for every step. Persistence fails on the first attempt and the queue remains blocked by that failure.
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
 * Barrier contract: whenIdle() must not resolve while the queue is non-empty; it resolves only after the queue is drained.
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
