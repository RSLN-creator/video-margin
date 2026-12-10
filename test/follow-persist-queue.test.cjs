'use strict';

/**
 * 采集队列的**不丢段**契约（P1 · Issue #15）。
 *
 * 真实缺陷：`FollowSession.enqueue()` 曾经在内存队列达到 12 段时直接拒收，
 * 报"生成积压，当前片段未入队"。后果不是"慢"，而是**课堂内容永久消失**：
 * 学生看完整节课，回来发现中间三段没写。模型慢是工程现实，
 * 丢内容却是产品缺陷——两者不能互相抵消。
 *
 * 契约（本文件守的东西）：
 *   1. 任何已结算的片段都必须进入落盘流程，不因队列长度被丢弃；
 *   2. 落盘成功后片段离开内存队列——内容已在磁盘上，重启也拿得回；
 *   3. 落盘失败时片段**留在队列里**等重试，不得静默丢弃；
 *   4. 队列接近水位时做背压（停止取新帧），而不是丢段；
 *   5. 采集不等待模型：persist 完成后即可继续，模型慢不反噬采集。
 *
 * 这里用假对象真跑 FollowSession，不读源码文本——源码里有个方法名不代表
 * 它在真实时序下会走那条路（本项目已经踩过三次"接线正确、调用没到"）。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { FollowSession } = require('../follow');

const frame = (t, color) => ({
  t, dataUrl: String(t), feature: Array(576).fill(color),
  playing: true, rate: 1, duration: 600, src: 'player',
});

/** 造一个能按固定时间步长推进的会话；snapshot 由调用方喂帧。 */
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
    /** 喂一帧。每拍推进 1 秒真实时间，避免被"跳播"判定打断。 */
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
    // 第一次落盘卡住，模拟"磁盘慢"；其余立即完成。
    persist: async (job) => {
      if (!persisted.length) await blocked;
      persisted.push([job.from, job.to]);
      return '字幕';
    },
  });

  // 30 秒间隔太久，用 5 秒间隔推 20 段（旧实现到 12 段就全丢）。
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
  // 不能在一次 drain 里对同一段空转重试：那样会把主线程钉死在失败的磁盘上。
  // 允许"后一段入队时再触发一次 drain、先重试队头"——上限是入队次数。
  assert.ok(
    attempts <= h.follow.jobs.length + 1,
    `同一次 drain 内不得空转重试，实际尝试 ${attempts} 次、队列 ${h.follow.jobs.length} 段`,
  );
  assert.ok(h.follow.jobs.length > 0, `落盘失败的片段必须留在队列里，实际 ${h.follow.jobs.length}`);
  // 用户必须能看见"有段没保存"，否则会以为插件在正常工作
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
  // 背压本身**不能**导致丢段：已结算的段仍在队列里等落盘
  assert.ok(h.follow.jobs.length >= 3, `背压下已结算的片段必须保留，实际 ${h.follow.jobs.length}`);
  release();
  await settleAll();
  h.follow.dispose();
});

test('采集不为模型等待：persist 完成即继续，不阻塞后续采样', async () => {
  // generate 永不返回。旧形态下 drain 会一直挂着这一段，
  // 采集虽然还在跑，但队列只增不减 → 最终撞上限丢段。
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
 * P1 回归：完成通知必须等最后一段**落盘**，不能只等它入队。
 *
 * 缺陷形态（旧实现）：recordTimeline() 用 queueMicrotask 安排 onEnded，
 * 而最后一段的 settle('ended') 只是把它放进内存队列，drain() 里的
 * onBeforeSettle / persist(job) 还是异步的。宿主的完成判定因此可能
 * 在 JobStore 里看不到最后一段——已提交的段足够多时会提前判定完成，
 * 或是 pending === 0 直接退出、之后这一段落盘也不再触发完成。
 *
 * 这里用一个"受控放行"的 persist：在放行之前，onEnded 不许被调用，
 * 账本里也不许出现这一段。放行之后两者都必须出现，且顺序正确。
 */
test('完成通知等到最后一段落盘之后（受控 deferred persist）', async () => {
  // 账本：模拟 JobStore 可被观察的已提交集合。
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
      await blocked; // 第一段一直卡到测试放行；放行后其余照常
      ledger.push([job.from, job.to]);
      return '字幕';
    },
  });
  h.follow.onEnded = (snapshot, outcome) => {
    endedCalls += 1;
    ledgerAtEnded = { entries: ledger.length, outcome };
  };

  // 按 1 秒步进推进（跳步会被跳播检测切断，测的就不是结束路径了）。
  // 走到一段落盘被卡住：此时队列里压着这段，drain 在途。
  for (let t = 0; t <= 10; t += 1) await h.feed(t, t % 2 ? 110 : 10);
  assert.equal(persistStarted, true, '前置条件：已经进入 persist（被 gate 卡住）');

  // 结尾帧走真实 sample() → recordTimeline → settle('ended') 路径。
  await h.feed(11, 130, { ended: true });
  assert.equal(h.follow.timeline.naturallyEnded, true, '前置条件：时间轴判定为自然结束');

  // 给足微任务与宏任务机会：persist 仍被 gate 卡住。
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
 * 落盘失败时屏障必须如实交出 stalled，而不是挂住或谎称完成。
 */
test('落盘失败时完成屏障返回 stalled 并带上队列深度', async () => {
  let endedOutcome = null;
  const h = makeSession({
    persist: async () => { throw new Error('磁盘写入失败'); },
  });
  h.follow.onEnded = (_snapshot, outcome) => { endedOutcome = outcome; };

  // 每一步都走真实 sample()：落盘在第一步就失败，队列压在失败上。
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
 * 屏障本身：队列非空时 whenIdle() 不 resolve；清空后才 resolve。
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
