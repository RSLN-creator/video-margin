'use strict';
const L = require('./logic');
const { changedArea } = require('./scene');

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
  constructor({ snapshot, identify, bind, audio, resetAudio, generate, report, speechEnabled, intervalSeconds = () => DEFAULT_INTERVAL_SECONDS, adaptive = () => false, sessionId = null, onBeforeSettle = null, onBeforeSample = null }) {
    Object.assign(this, { snapshot, identify, bind, audio, resetAudio, generate, report, speechEnabled, intervalSeconds, adaptive });
    this.onBeforeSettle = typeof onBeforeSettle === 'function' ? onBeforeSettle : null;
    // 采样前钩子：用于刷新"当前真实播放的是哪一集"这类异步信息。
    // 必须在 identify() 之前跑完，否则本次采样拿到的仍是上一集的身份。
    this.onBeforeSample = typeof onBeforeSample === 'function' ? onBeforeSample : null;
    this.window = null;
    this.sceneOrdinal = 0;
    this.jobs = [];
    this.abort = new AbortController();
    // 一次实际观看 = 一个 Session。必须是"这次跟随"自己的身份，不能拿课程 key 顶替：
    // 用 `session:<sourceKey>` 兜底会让同一视频的每次观看共用同一个 sessionId，
    // 于是"重看"与"同一次观看的续段"在数据上无法区分，覆盖去重也就无从判断。
    this.sessionId = sessionId || makeSessionId();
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
    if (this.jobs.length >= 12) {
      this.report({ error: new Error('生成积压，当前片段未入队') });
      return;
    }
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
    this.jobs.push({ binding, from, to, page, audio });
    void this.drain();
  }

  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.jobs.length && !this.abort.signal.aborted) {
        const job = this.jobs.shift();
        this.report({ generating: true, pending: this.jobs.length });
        try {
          // 处理前补一次字幕：must be await 的，否则字幕还是在"已判定无字幕"
          // 之后才回来，本段照样只剩截图。失败不阻塞——没有字幕也照常记录。
          if (this.onBeforeSettle) {
            await Promise.resolve().then(() => this.onBeforeSettle(job.binding)).catch(() => {});
          }
          const source = await this.generate(job, this.abort.signal);
          if (!this.abort.signal.aborted) this.report({ written: job.from, source });
        } catch (error) {
          if (!this.abort.signal.aborted) this.report({ error });
        }
      }
    } finally {
      this.draining = false;
      this.report({ generating: false });
    }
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
    void this.resetAudio();
  }
}

async function collectEvidence(job, model, signal) {
  const { binding, from, to, page } = job;
  let timer;
  try {
    await Promise.race([binding.subtitles, new Promise((resolve) => { timer = setTimeout(resolve, 1800); })]);
  } finally { clearTimeout(timer); }
  signal.throwIfAborted();
  const subtitle = L.sliceSubtitle(binding.cues, from, to);
  const frames = [...new Set([
    page.firstImage ?? page.first,
    !subtitle && page.middle,
    page.lastImage ?? page.last,
  ].filter((frame) => frame?.dataUrl))];
  let transcript = '';
  let source = subtitle ? '字幕' : '截图';
  if (!subtitle && job.audio) {
    const audio = await job.audio;
    if (audio) {
      const pcm = new Float32Array(audio.chunks.reduce((count, chunk) => count + chunk.length, 0));
      let offset = 0;
      for (const chunk of audio.chunks) {
        pcm.set(chunk, offset);
        offset += chunk.length;
      }
      const wav = new Blob([L.encodeWavPcm16([pcm], audio.sampleRate)], { type: 'audio/wav' });
      try { transcript = await model.asr(wav, signal); } catch (_) { signal.throwIfAborted(); }
    }
    source = transcript ? '截图＋语音' : '截图 · 语音不可用';
  } else if (!subtitle) {
    const status = { login: '字幕需登录', error: '字幕获取失败', empty: '无字幕轨', loading: '字幕未就绪' };
    source = `截图 · ${status[binding.subtitleStatus] || '无重叠字幕'}`;
  }
  return { subtitle, transcript, frames, source };
}

// Both preflight and request construction must agree on what the model receives.
function noteInput(evidence, settings) {
  const frames = settings.withImages && settings.model === 'deepseek-flash' ? evidence.frames : [];
  if (!evidence.subtitle?.trim() && !evidence.transcript?.trim() && !frames.length) {
    throw new Error('本段缺少当前模型可用的证据');
  }
  return frames;
}

module.exports = { FollowSession, collectEvidence, recordInterval, noteInput, MIN_ADAPTIVE_SECONDS };
