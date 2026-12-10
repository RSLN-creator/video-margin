'use strict';
const L = require('./logic');
const { changedArea } = require('./scene');
const { MediaTimeline } = require('./domain/media-timeline');

const MIN_ADAPTIVE_SECONDS = 5;
// The sampled slide change covers 9 of 144 cells. Require a sharp onset to reject gradual board changes.
const NEW_SCENE_AREA = 0.055;
const STABLE_SCENE_AREA = 0.025;
// Allow the observed intermediate transition frame to settle.
const SCENE_TRANSITION_SECONDS = 1.5;

const DEFAULT_INTERVAL_SECONDS = 45;
function recordInterval(value) {
  return Number.isFinite(value) && value > 0 ? Math.max(5, Math.min(300, Math.round(value))) : DEFAULT_INTERVAL_SECONDS;
}

/**
 * 未落盘片段的内存上限（采集侧积压水位）。
 *
 * 为什么要有水位：每个待落盘片段都揣着若干帧 dataURL 与一段音频，无上限堆积就是 OOM。
 *
 * 为什么**不是**丢段：旧实现到 12 段直接拒收并报"生成积压，当前片段未入队"，
 * 把模型的吞吐转嫁成课堂证据的永久损失——学生看完了课，回来发现少了三段。
 * 模型慢是工程现实，丢内容是产品缺陷，两者不能互相抵消。
 *
 * 现在超过水位只做**背压**：停止取新帧（画面采样让位），已经结算的片段照常入队落盘；
 * 落盘成功后即离开内存队列，交由 job-store 持久账本接管，重启后仍能继续处理。
 */
const DEFAULT_MAX_PENDING = 24;

/**
 * 生成一次观看会话的身份。
 *
 * 为什么不能复用 sourceKey：同一视频的每次观看都应该是一个独立 Session。
 * 若用 `session:<sourceKey>` 兜底，重看与同一次观看的续段在数据上无法区分，
 * 课程覆盖去重就失去了判断依据。
 *
 * 用时间戳 + 随机串，保证同一进程内多次跟随不会撞号，也不需要持久化计数器。
 */
function makeSessionId() {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `sess:${stamp}-${rand}`;
}

class FollowSession {
  constructor({ snapshot, identify, bind, audio, resetAudio, persist, generate, report, speechEnabled, intervalSeconds = () => DEFAULT_INTERVAL_SECONDS, adaptive = () => false, sessionId = null, onBeforeSettle = null, onBeforeSample = null, onEnded = null, maxPending = DEFAULT_MAX_PENDING }) {
    Object.assign(this, { snapshot, identify, bind, audio, resetAudio, report, speechEnabled, intervalSeconds, adaptive });
    // 观看时间轴：只记录"播放中连续推进"的区间。拖到结尾不算自然结束，
    // 由 MediaTimeline 的 seekPending/settleMs 判定，不在这里重新发明。
    this.timeline = new MediaTimeline();
    this.onEnded = typeof onEnded === 'function' ? onEnded : null;
    this.endedNotified = false;
    // persist：把片段变成**已落盘任务**（证据先持久化），不做模型请求。
    // generate：旧形态（采集即生成）。有 persist 时 generate 不再由本类调用——
    // 生成改由持久账本驱动的后台泵负责，这样模型慢不会反噬采集。
    this.persist = typeof persist === 'function' ? persist : null;
    this.generate = generate;
    this.maxPending = Number.isFinite(maxPending) && maxPending > 0 ? Math.trunc(maxPending) : DEFAULT_MAX_PENDING;
    this.onBeforeSettle = typeof onBeforeSettle === 'function' ? onBeforeSettle : null;
    // 采样前钩子：用于刷新"当前真实播放的是哪一集"这类异步信息。
    // 必须在 identify() 之前跑完，否则本次采样拿到的仍是上一集的身份。
    this.onBeforeSample = typeof onBeforeSample === 'function' ? onBeforeSample : null;
    this.window = null;
    this.sceneOrdinal = 0;
    this.jobs = [];
    this.abort = new AbortController();
    // 持久化屏障的等待者。见 whenIdle()：完成判定必须等在途的 persist 落定，
    // 不能只读 JobStore 的瞬时快照。
    this.idleWaiters = [];
    this.drainingRun = null;
    // 上次 drain 因落盘失败停住的原因。null 表示没停；有值时队列里还压着段。
    this.stallError = null;
    // 一次实际观看 = 一个 Session。必须是"这次跟随"自己的身份，不能拿课程 key 顶替：
    // 用 `session:<sourceKey>` 兜底会让同一视频的每次观看共用同一个 sessionId，
    // 于是"重看"与"同一次观看的续段"在数据上无法区分，覆盖去重也就无从判断。
    this.sessionId = sessionId || makeSessionId();
  }

  /** 采集侧是否已经压到水位：是则暂停取新帧，但时钟继续走。 */
  get backpressured() {
    return this.jobs.length >= this.maxPending;
  }

  /**
   * 把一帧喂给观看时间轴。
   *
   * 与采集窗口分开：时间轴只回答"这节课看了多少、是不是自然播完"，
   * 不参与截图/分段；因此即使背压停止取帧，时钟仍应继续记录。
   */
  recordTimeline(frame) {
    if (!frame || !Number.isFinite(frame.t)) return null;
    if (this.binding?.key && this.timeline.fingerprint !== this.binding.key) {
      this.timeline.setFingerprint(this.binding.key);
      // 新分P/新视频是另一门课，上一段已经通知过结束，不能把标志带过去。
      this.endedNotified = false;
    }
    if (Number.isFinite(frame.duration) && frame.duration > 0) {
      this.timeline.durationMs = Math.round(frame.duration * 1000);
    }
    const step = this.timeline.push({
      tMs: Math.max(0, Math.round(frame.t * 1000)),
      playing: Boolean(frame.playing),
      seeking: Boolean(frame.seeking),
      ended: Boolean(frame.ended),
      rate: frame.rate,
      wallClockMs: Number.isFinite(frame.wallClockMs) ? frame.wallClockMs : Date.now(),
    });
    if (step.ended && this.timeline.naturallyEnded && !this.endedNotified) {
      this.endedNotified = true;
      // 等最后一个片段**真正落盘**后再通知宿主。
      //
      // 这里曾经是 queueMicrotask：它只保证排在当前 sample() 的同步部分之后，
      // 而最后一段的 settle('ended') 只是把它放进内存队列；随后 drain() 里
      // 的 onBeforeSettle 与 persist(job) 还是异步的，微任务跑完时磁盘上什么都没有。
      // 宿主 handleFollowEnded() 立刻读 JobStore，于是可能提前判定完成，
      // 或看到 pending === 0 直接退出、最后一段随后才提交也不再触发。
      //
      // 改为等 whenIdle()：它同时等 drain 结束与内存队列清空。落盘失败不是
      // "完成"，此时把 stallError 一起交出去，让宿主说"还有段没保存"。
      //
      // 必须再让出一拍才问屏障：recordTimeline() 早于同一拍 sample() 里的
      // settle('ended')，此刻队列还是空的，直接调 whenIdle() 会立刻返回
      // "已经空闲"，屏障等于没等。让出到微任务后 settle 已入队、drain 已在跑。
      queueMicrotask(() => {
        void this.whenIdle().then((outcome) => {
          try {
            this.onEnded?.(this.completionSnapshot(), outcome);
          } catch (_) {
            // 完成回调失败不能反向影响采集；宿主会把自己的异常写进诊断。
          }
        });
      });
    }
    return step;
  }

  /** 当前观看会话的快照，供完成判定使用。 */
  completionSnapshot() {
    return this.timeline.snapshot();
  }


  async sample(force = false) {
    if (this.sampling || this.stopped || this.abort.signal.aborted) return;
    this.sampling = true;
    try {
      // 先刷新"当前真实播放内容"，再 identify()。
      // B 站自动跳集时 URL 比播放器滞后约 1.5 秒；不在这里刷新，
      // identify() 读到的就是旧分P，新分P的采样会被记到旧身份下。
      // 失败不阻塞采样——拿不到就退回只看 URL 的旧行为。
      if (this.onBeforeSample) {
        await Promise.resolve().then(() => this.onBeforeSample()).catch(() => {});
      }
      const source = this.identify();
      if (!source.key) {
        if (this.binding) {
          this.settle('navigation', false);
          this.binding = null;
          this.previous = null;
          await this.resetAudio();
        }
        return;
      }
      // 身份不可信时**不采样**：B 站跳集存在约 1.5 秒窗口，视频已换但页面
      // 状态未跟。此时记下这一拍，证据会落进错的分P。宁可少一拍，
      // 也不要一份归属错误的证据——截图缺一张可以补，写错笔记要人工分辨。
      if (source.meta?.partUnstable) {
        this.report({ unstablePart: true });
        return;
      }
      if (source.key !== this.binding?.key) {
        this.settle('navigation', false);
        this.previous = null;
        await this.resetAudio();
        this.binding = await this.bind(source);
      }
      if (!this.binding || this.stopped || this.abort.signal.aborted) return;
      const frame = await this.snapshot(force);
      if (!frame || this.stopped || this.identify().key !== source.key) {
        if (this.window) {
          this.window.candidate = null;
          this.window.transitionAt = undefined;
          this.window.lastSceneFeature = undefined;
        }
        return;
      }
      this.report({ position: frame.t, duration: frame.duration, playing: frame.playing });
      this.recordTimeline(frame);
      const previous = this.previous;
      this.previous = { t: frame.t, src: frame.src, wall: performance.now() };
      const elapsed = previous ? (this.previous.wall - previous.wall) / 1000 : 0;
      if (frame.seeking || (previous && (frame.src !== previous.src || frame.t < previous.t - 0.2 || frame.t - previous.t > elapsed * Math.max(1, frame.rate) + 1.25))) {
        this.settle('seek', false);
        await this.resetAudio();
        if (frame.seeking || this.stopped) return;
      }
      if (!frame.playing && !frame.ended && !force) {
        if (this.window) {
          this.window.candidate = null;
          this.window.transitionAt = undefined;
          this.window.lastSceneFeature = undefined;
        }
        return;
      }
      if (!this.window) {
        if (frame.ended && !force) return;
        this.window = { first: frame, last: frame, firstImage: frame.dataUrl ? frame : undefined };
      }
      const window = this.window;
      window.last = frame;
      if (!force && frame.playing && this.adaptive() && frame.dataUrl && frame.feature?.length) {
        window.reference ??= frame.feature;
        if (changedArea(window.reference, frame.feature) >= NEW_SCENE_AREA) {
          if (window.candidate && changedArea(window.candidate.feature, frame.feature) < STABLE_SCENE_AREA
            && window.candidate.t - window.first.t >= MIN_ADAPTIVE_SECONDS) {
            const boundary = window.candidate;
            window.sceneOrdinal = ++this.sceneOrdinal;
            this.enqueue(window, 'scene', true, null, boundary.t);
            this.window = { first: boundary, last: frame, firstImage: boundary, lastImage: frame, reference: frame.feature };
            return;
          }
          if (window.lastSceneFeature && changedArea(window.lastSceneFeature, frame.feature) >= NEW_SCENE_AREA) {
            window.transitionAt = frame.t;
          }
          const inTransition = frame.t - (window.transitionAt ?? -Infinity) <= SCENE_TRANSITION_SECONDS;
          window.candidate = inTransition ? frame : null;
          window.lastSceneFeature = frame.feature;
          // Avoid giving the previous page an unconfirmed image. The fixed limit still applies.
          if (frame.t - window.first.t < recordInterval(this.intervalSeconds())) return;
          this.enqueue(window, 'interval', true, null, frame.t);
          this.window = { first: frame, last: frame, firstImage: frame, lastImage: frame, reference: frame.feature, sceneOrdinal: ++this.sceneOrdinal };
          return;
        }
      }
      window.candidate = null;
      window.transitionAt = undefined;
      window.lastSceneFeature = frame.feature;
      if (!window.middle && frame.dataUrl && frame.t - window.first.t >= recordInterval(this.intervalSeconds()) / 2) {
        window.middle = frame;
      }
      // Clock-only samples (including ended) advance the window without erasing its images.
      if (frame.dataUrl) {
        window.firstImage ??= frame;
        window.lastImage = frame;
      }
      if (force || frame.ended) this.settle(force ? 'manual' : 'ended');
      else if (frame.t - window.first.t >= recordInterval(this.intervalSeconds())) {
        this.settle('interval');
        this.window = { first: frame, last: frame, firstImage: frame.dataUrl ? frame : undefined };
      }
    } catch (error) {
      if (!this.stopped && !this.abort.signal.aborted) this.report({ error });
    } finally {
      this.sampling = false;
      if (this.forcePending && !this.stopped) {
        this.forcePending = false;
        void this.sample(true);
      }
    }
  }

  captureNow() {
    if (this.sampling) this.forcePending = true;
    else void this.sample(true);
  }

  /**
   * 取本段的音频。
   *
   * 旧实现只取 `[to-15, to]`——因为环形缓冲只有 18 秒，取多了也拿不到。
   * 缓冲扩到 90 秒之后，这个窗口成了真正的浪费：一次 45 秒的记录间隔里，
   * 前 30 秒的讲解被主动丢掉了，用户看到的是"这段只有末尾说了话"。
   *
   * 现在按整段要。真实能拿到多少由环形缓冲决定，采集侧会如实返回
   * startMs/endMs，下游按那个区间标注证据，不按这里请求的窗口。
   */
  segmentAudio(from, to) {
    return this.audio(from, to).catch(() => null);
  }

  settle(reason, includeAudio = true) {
    const page = this.window;
    this.window = null;
    if (page) this.enqueue(page, reason, includeAudio);
  }

  enqueue(page, reason, includeAudio = true, recorded = null, boundary = page.last.t) {
    const binding = this.binding;
    if (!binding || this.abort.signal.aborted) return;
    const from = page.first.t;
    const to = boundary;
    if (to - from < 0.5 && reason !== 'manual') return;
    // 本次片段属于"这次观看"。
    //
    // 必须强制改写而不是"没有才写"：binding 是复用对象，重开跟随时可能带着
    // 上一轮的 sessionId（真机复现：重播的片段仍挂在第一次的 session 上）。
    // 一次 FollowSession 产出的所有片段都应是同一个 sessionId，这就是 Session 的语义。
    binding.sessionId = this.sessionId;
    // 采集条件：开启语音补充 且 本段没有字幕。
    //
    // 这里**不看当前走的是哪条链路**。音频是课堂原件，采集与否属于"证据获取"，
    // 不该由"由谁来写笔记"决定——之前按链路关掉采集，等于把证据先丢掉，
    // 之后无论换什么模型都补不回来。
    const audio = recorded || (includeAudio && this.speechEnabled() && !L.sliceSubtitle(binding.cues, from, to)
      ? this.segmentAudio(from, to) : null);
    // 已结算的片段一律进队列，不再按长度拒收。
    // 水位只影响"是否继续取新帧"（见 backpressured），不影响已经拿到的内容。
    this.jobs.push({ binding, from, to, page, audio });
    if (this.backpressured) this.report({ backpressure: this.jobs.length });
    void this.drain();
  }

  /**
   * 排空队列。
   *
   * 两种形态，由构造参数决定，不按开关切换：
   *   - 有 persist：只**落盘**（证据先入账），随后立刻让出队列位。
   *     真正的模型生成由持久账本驱动的后台泵负责，因此模型再慢也不会把内存队列顶满，
   *     更不会因此丢段。落盘成功即从内存移除——内容已经在磁盘上，重启也拿得回。
   *   - 无 persist：保持旧行为的"入队即生成"，供纯逻辑测试与旧装配使用。
   */
  async drain() {
    // 已经有一轮在跑：返回同一个 Promise，调用方 await 到的就是那一轮的结束。
    // 旧实现直接 `return`（undefined），于是"落盘完成"对调用方不可观测。
    if (this.draining) return this.drainingRun;
    this.draining = true;
    const run = (async () => {
      try {
        while (this.jobs.length && !this.abort.signal.aborted) {
          const job = this.jobs[0];
          this.report({ generating: true, pending: this.jobs.length });
          try {
            // 处理前补一次字幕：must be await 的，否则字幕还是在"已判定无字幕"
            // 之后才回来，本段照样只剩截图。失败不阻塞——没有字幕也照常记录。
            if (this.onBeforeSettle) {
              await Promise.resolve().then(() => this.onBeforeSettle(job.binding)).catch(() => {});
            }
            if (this.persist) {
              // 先落盘再出队。落盘失败必须留在队列里重试，
              // 否则这一段的截图与音频只存在于内存，崩溃即永久消失。
              const persisted = await this.persist(job);
              this.jobs.shift();
              if (!this.abort.signal.aborted) this.report({ persisted: job.from, source: persisted });
            } else {
              this.jobs.shift();
              const source = await this.generate(job, this.abort.signal);
              if (!this.abort.signal.aborted) this.report({ written: job.from, source });
            }
          } catch (error) {
            if (this.abort.signal.aborted) break;
            // 落盘路径的失败是可重试的：不弹出队列，等一下再试，并把积压量告诉用户。
            if (this.persist) {
              this.stallError = error;
              this.report({ error, backpressure: this.jobs.length });
              break;
            }
            this.jobs.shift();
            this.report({ error });
          }
        }
      } finally {
        this.draining = false;
        this.drainingRun = null;
        // 队列真清空了才算"没有卡住的段"；失败的段还在队列里，stallError 继续有效。
        if (this.jobs.length === 0) this.stallError = null;
        this.report({ generating: this.jobs.length > 0 });
        this.settleIdleWaiters();
      }
    })();
    this.drainingRun = run;
    return run;
  }
  /**
   * 持久化屏障：等到"没有在途 drain，且队列要么清空、要么停在一个确定的失败上"。
   *
   * 完成判定需要这个屏障，而不是只读 JobStore：最后一段在 persist() 成功
   * 之后才进账本，读账本的瞬时快照可能看不到它。等这个 Promise 之后的
   * 快照才反映"本次会话采到的内容是否都已落盘"。
   *
   * 两种返回都是确定的，绝不无限等：
   *   - 队列清空 → stalled:false；
   *   - 落盘失败且队列还压着段 → stalled:true + error，调用方据此说"还有段没保存"。
   *     后续一次成功的 drain 会清掉 stallError，再排队等一次就能拿到失败后的结果。
   */
  whenIdle() {
    if (!this.draining && this.jobs.length === 0) {
      return Promise.resolve({ idle: true, stalled: false, pending: 0, error: null });
    }
    if (!this.draining && this.stallError) {
      return Promise.resolve(this.stalledOutcome());
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  stalledOutcome() {
    return {
      idle: true,
      stalled: true,
      pending: this.jobs.length,
      error: this.stallError ? { message: this.stallError.message || String(this.stallError) } : null,
    };
  }

  /**
   * 在 drain 收尾 / dispose 时唤醒等待者。
   *
   * 队列非空且有 stallError 时必须照样唤醒：否则落盘失败会让完成判定
   * 挂在一个永远不会 resolve 的 Promise 上，用户看不到任何结论。
   */
  settleIdleWaiters() {
    if (this.draining) return;
    const waiters = this.idleWaiters;
    if (waiters.length === 0) return;
    if (this.jobs.length > 0 && !this.stallError) return;
    const outcome = this.jobs.length === 0
      ? { idle: true, stalled: false, pending: 0, error: null }
      : this.stalledOutcome();
    this.idleWaiters = [];
    for (const resolve of waiters) resolve(outcome);
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.settle('stop');
    void this.resetAudio();
  }

  dispose() {
    this.stopped = true;
    this.abort.abort();
    this.jobs.length = 0;
    this.window = null;
    // 会话被销毁时不能留下永远不 resolve 的完成等待者。
    this.draining = false;
    this.drainingRun = null;
    this.stallError = null;
    this.settleIdleWaiters();
    void this.resetAudio();
  }
}

/**
 * 本文件只导出 FollowSession 与录制定时。
 *
 * 这里曾有 `collectEvidence` / `noteInput`：把"取字幕/截图/音频 → 组证据 →
 * 决定发给模型什么"塞在一个函数里。2.0 链路把这件事拆到了
 * `adapters/capture-bridge.js`（形状转换）与 `ai/evidence-builder.js`（证据选择与预算），
 * 那两处才是生产路径。旧版只剩下测试在调，属于"代码没了价值、测试还在保它"。
 * 这两个只在测试里活着的函数已退休；它们的判据搬到真实行为上：
 *   - 字幕/截图/音频的取舍 → capture-bridge 与 evidence-builder 的用例；
 *   - "模型不支持图片就不发图" → logic.preflightReason（启动时唯一拦截点）。
 */
module.exports = { FollowSession, recordInterval, MIN_ADAPTIVE_SECONDS };
