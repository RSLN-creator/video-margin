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
/** Players may pause just before duration without emitting HTMLMediaElement.ended; two consecutive samples confirm it. */
const END_FALLBACK_TOLERANCE_MS = 1500;
const END_FALLBACK_SAMPLES = 2;


const DEFAULT_INTERVAL_SECONDS = 45;
function recordInterval(value) {
  return Number.isFinite(value) && value > 0 ? Math.max(5, Math.min(300, Math.round(value))) : DEFAULT_INTERVAL_SECONDS;
}

/**
 * In-memory cap for unpersisted segments (capture-side backlog watermark).
 *
 * Why a watermark: every segment waiting to be persisted carries several frame
 * dataURLs plus an audio clip; unbounded accumulation is OOM.
 *
 * Why **not** drop segments: the old implementation rejected new segments at 12
 * and reported "generation backlog, current segment not enqueued", converting
 * model throughput into permanent loss of classroom evidence - a student
 * finishes the lecture and finds three segments missing. A slow model is an
 * engineering reality; losing content is a product defect, and neither cancels
 * the other out.
 *
 * On persist failure, sampling pauses once the queue hits its hard limit and the
 * current window is kept; the window adds at most one bounded slot. Sampling
 * resumes after persistence recovers, and unload reports the combined unsaved
 * count of the queue and window to the host.
 */
const DEFAULT_MAX_PENDING = 24;

/**
 * Generate the identity for one viewing session.
 *
 * Why sourceKey cannot be reused: every viewing of the same video must be a
 * separate Session. Falling back to `session:<sourceKey>` would make a rewatch
 * indistinguishable from a continuation of the same viewing, leaving course
 * coverage deduplication without a basis for its decision.
 *
 * A timestamp plus a random suffix keeps follow sessions in one process from
 * colliding and needs no persisted counter.
 */
function makeSessionId() {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `sess:${stamp}-${rand}`;
}

class FollowSession {
  constructor({ snapshot, identify, bind, audio, resetAudio, persist, generate, report, speechEnabled, intervalSeconds = () => DEFAULT_INTERVAL_SECONDS, adaptive = () => false, sessionId = null, onBeforeSettle = null, onBeforeSample = null, onEnded = null, maxPending = DEFAULT_MAX_PENDING }) {
    Object.assign(this, { snapshot, identify, bind, audio, resetAudio, report, speechEnabled, intervalSeconds, adaptive });
    // persist: turns a segment into a **persisted job** (evidence saved first);
    // it issues no model request.
    // generate: the legacy shape (generate on capture). When persist is present
    // this class no longer calls generate - generation moves to a background
    // pump driven by the persistent ledger, so a slow model cannot back-pressure
    // capture.
    this.persist = typeof persist === 'function' ? persist : null;
    this.generate = generate;
    this.maxPending = Number.isFinite(maxPending) && maxPending > 0 ? Math.trunc(maxPending) : DEFAULT_MAX_PENDING;
    this.onBeforeSettle = typeof onBeforeSettle === 'function' ? onBeforeSettle : null;
    // Pre-sample hook: refreshes async facts such as "which episode is actually
    // playing now". It must finish before identify(); otherwise this sample
    // still sees the previous episode identity.
    this.onBeforeSample = typeof onBeforeSample === 'function' ? onBeforeSample : null;
    this.timeline = new MediaTimeline();
    this.onEnded = typeof onEnded === 'function' ? onEnded : null;
    this.endedNotified = false;
    this.endFallbackStreak = 0;
    this.idleWaiters = [];
    this.stallError = null;
    this.disposed = false;
    this.window = null;
    this.sceneOrdinal = 0;
    this.jobs = [];
    this.abort = new AbortController();
    // One actual viewing = one Session. It must be this follow's own identity,
    // not the course key: falling back to `session:<sourceKey>` would make every
    // viewing of the same video share one sessionId, so a rewatch and a
    // continuation of the same viewing become indistinguishable in the data,
    // leaving coverage deduplication no basis.
    this.sessionId = sessionId || makeSessionId();
  }

  /** Sampling pauses when persisted jobs fill the queue budget; the active window is kept in its own bounded slot. */
  get pendingCount() {
    const windowDuration = this.window
      ? Number(this.window.last?.t) - Number(this.window.first?.t)
      : 0;
    return this.jobs.length + (windowDuration >= 0.5 ? 1 : 0);
  }

  get backpressured() {
    return this.jobs.length >= this.maxPending;
  }


  recordTimeline(frame) {
    if (!frame || !Number.isFinite(frame.t)) return null;
    if (this.binding?.key && this.timeline.fingerprint !== this.binding.key) {
      this.timeline.setFingerprint(this.binding.key);
      // A new part or video is another course; the previous segment already
      // notified ended, so the flag must not carry over.
      this.endedNotified = false;
      this.endFallbackStreak = 0;
    }
    if (Number.isFinite(frame.duration) && frame.duration > 0) {
      this.timeline.durationMs = Math.round(frame.duration * 1000);
    }
    const tMs = Math.max(0, Math.round(frame.t * 1000));
    const nearEnd = this.timeline.durationMs > 0 && tMs >= this.timeline.durationMs - END_FALLBACK_TOLERANCE_MS;
    const fallbackEligible = !frame.ended && !frame.playing && !frame.seeking
      && !this.timeline.seekPending && nearEnd;
    this.endFallbackStreak = fallbackEligible ? (this.endFallbackStreak || 0) + 1 : 0;
    const fallbackEnded = !frame.ended && this.endFallbackStreak >= END_FALLBACK_SAMPLES;
    const effectiveEnded = Boolean(frame.ended || fallbackEnded);
    const step = this.timeline.push({
      tMs,
      playing: Boolean(frame.playing),
      seeking: Boolean(frame.seeking),
      ended: effectiveEnded,
      rate: frame.rate,
      wallClockMs: Number.isFinite(frame.wallClockMs) ? frame.wallClockMs : Date.now(),
    });
    step.ended = Boolean(step.ended || fallbackEnded);
    step.endedByFallback = fallbackEnded;
    if (step.ended && this.timeline.naturallyEnded && !this.endedNotified) {
      this.endedNotified = true;
      // Capture now: if the next episode autoplays before persistence finishes, the
      // timeline fingerprint reset would otherwise erase this finished episode's snapshot.
      const completedSnapshot = this.completionSnapshot();
      // Wait until the last segment is **actually persisted** before notifying the host.
      //
      // This used to be queueMicrotask: that only guarantees ordering after the
      // synchronous part of the current sample(), while settle('ended') for the
      // last segment merely puts it in the in-memory queue; the following
      // drain() onBeforeSettle and persist(job) steps are still async, so when
      // the microtask runs nothing is on disk yet. The host's
      // handleFollowEnded() reads JobStore immediately, so it can declare
      // completion too early, or see pending === 0 and exit, after which the
      // late commit of the last segment no longer triggers anything.
      //
      // Now it waits on whenIdle(), which waits for drain to finish and the
      // in-memory queue to empty. A persist failure is not "done": that case
      // hands out stallError too, so the host can say "some segments were not
      // saved".
      //
      // The barrier must be queried one tick later: recordTimeline() runs before
      // settle('ended') in the sample() call for the same tick, so the queue is
      // still empty and calling whenIdle() directly would return "already idle"
      // - the barrier would wait for nothing. After yielding to a microtask,
      // settle is enqueued and drain is running.
      queueMicrotask(() => {
        void this.whenIdle()
          .then((outcome) => this.onEnded?.(completedSnapshot, outcome))
          .catch((error) => this.report({ error }));
      });
    }
    return step;
  }

  /** Snapshot of the current viewing session, used for completion decisions. */
  completionSnapshot() {
    return this.timeline.snapshot();
  }


  async sample(force = false) {
    if (this.sampling || this.stopped || this.abort.signal.aborted) return;
    if (this.stallError && !this.draining) void this.drain();
    if (this.backpressured) {
      this.report({ storageStalled: true, backpressure: this.pendingCount, pending: this.pendingCount });
      return;
    }
    this.sampling = true;
    try {
      // Refresh player identity before identify(); Bilibili URL can lag a part switch.
      // A failed refresh falls back to the URL identity.
      if (this.onBeforeSample) {
        await Promise.resolve().then(() => this.onBeforeSample()).catch(() => {});
      }
      const source = this.identify();
      if (!source.key) {
        if (this.binding) {
          if (this.window && !this.settle('navigation', false)) return;
          this.binding = null;
          this.previous = null;
          await this.resetAudio();
        }
        return;
      }
      // Do not capture while the player reports an unstable part identity.
      if (source.meta?.partUnstable) {
        this.report({ unstablePart: true });
        return;
      }
      if (this.window?.binding?.key && this.window.binding.key !== source.key) {
        if (!this.settle('navigation', false)) return;
      }
      if (!this.binding) {
        // The first bind needs no confirmation: there is no old identity to flap.
        this.binding = await this.bind(source);
      } else if (source.key !== this.binding.key) {
        // Settle the old window first: this segment belongs to the original
        // identity and its boundary must not be lost to a navigation.
        if (this.window && !this.settle('navigation', false)) return;
        this.previous = null;
        await this.resetAudio();
        // A new identity must appear twice in a row before binding: during
        // in-site navigation the old and new videos alternate, and rebinding on
        // first sight would split one continuous playback into two notes.
        if (this.candidateKey !== source.key) {
          this.candidateKey = source.key;
          this.candidateStreak = 1;
          this.report({ identityChanging: source.key });
          return;
        }
        this.candidateStreak = (this.candidateStreak || 0) + 1;
        if (this.candidateStreak < 2) return;
        this.candidateKey = null;
        this.candidateStreak = 0;
        this.binding = await this.bind(source);
      } else {
        if (this.candidateKey) this.report({ identityFlapping: this.candidateKey });
        this.candidateKey = null;
        this.candidateStreak = 0;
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
      const timelineStep = this.recordTimeline(frame);
      const endedNow = Boolean(frame.ended || timelineStep?.ended);
      const previous = this.previous;
      this.previous = { t: frame.t, src: frame.src, wall: performance.now() };
      const elapsed = previous ? (this.previous.wall - previous.wall) / 1000 : 0;
      if (frame.seeking || (previous && (frame.src !== previous.src || frame.t < previous.t - 0.2 || frame.t - previous.t > elapsed * Math.max(1, frame.rate) + 1.25))) {
        if (this.window && !this.settle('seek', false)) return;
        await this.resetAudio();
        if (frame.seeking || this.stopped) return;
      }
      if (!frame.playing && !endedNow && !force) {
        if (this.window) {
          this.window.candidate = null;
          this.window.transitionAt = undefined;
          this.window.lastSceneFeature = undefined;
        }
        return;
      }
      if (!this.window) {
        if (endedNow && !force) return;
        this.window = { binding: this.binding, first: frame, last: frame, firstImage: frame.dataUrl ? frame : undefined };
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
            if (!this.enqueue(window, 'scene', true, null, boundary.t, window.binding)) return;
            this.window = { binding: this.binding, first: boundary, last: frame, firstImage: boundary, lastImage: frame, reference: frame.feature };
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
          if (!this.enqueue(window, 'interval', true, null, frame.t, window.binding)) return;
          this.window = { binding: this.binding, first: frame, last: frame, firstImage: frame, lastImage: frame, reference: frame.feature, sceneOrdinal: ++this.sceneOrdinal };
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
      if (force || endedNow) this.settle(force ? 'manual' : 'ended');
      else if (frame.t - window.first.t >= recordInterval(this.intervalSeconds())) {
        if (!this.settle('interval')) return;
        this.window = { binding: this.binding, first: frame, last: frame, firstImage: frame.dataUrl ? frame : undefined };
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
   * Capture audio for this segment.
   *
   * The old implementation asked only for `[to-15, to]` because the ring buffer
   * held 18 seconds; asking for more got nothing. Once the buffer grew to 90
   * seconds that window became a real waste: in a 45-second recording interval,
   * the first 30 seconds of explanation were dropped on purpose, and users saw
   * "only the end of this segment has speech".
   *
   * Now the whole segment is requested. How much is actually available is
   * decided by the ring buffer; capture returns startMs/endMs faithfully, and
   * downstream labels evidence with that range, not the window requested here.
   */
  segmentAudio(from, to) {
    return this.audio(from, to).catch(() => null);
  }

  settle(reason, includeAudio = true) {
    const page = this.window;
    this.window = null;
    if (!page) return false;
    const enqueued = this.enqueue(page, reason, includeAudio, null, page.last.t, page.binding || this.binding);
    if (!enqueued) this.window = page;
    return enqueued;
  }

  enqueue(page, reason, includeAudio = true, recorded = null, boundary = page.last.t, binding = this.binding) {
    if (!binding || this.abort.signal.aborted) return false;
    const from = page.first.t;
    const to = boundary;
    if (to - from < 0.5 && reason !== 'manual') return true;
    if (this.jobs.length >= this.maxPending) {
      this.report({ storageStalled: true, backpressure: this.pendingCount + 1, pending: this.pendingCount + 1 });
      return false;
    }
    // This segment belongs to "this viewing".
    //
    // Overwrite unconditionally rather than only when absent: binding is a
    // reused object, and a restarted follow can still carry the previous
    // sessionId (device repro: replay segments stayed attached to the first
    // session). Every segment produced by one FollowSession must share one
    // sessionId; that is what Session means.
    binding.sessionId = this.sessionId;
    // Capture condition: speech supplement is on and this segment has no subtitles.
    //
    // This deliberately **ignores which pipeline is active**. Audio is primary
    // classroom material; capturing it is evidence acquisition, not something
    // "who writes the notes" may decide - gating capture on the pipeline meant
    // discarding evidence up front, which no later model swap can recover.
    const audio = recorded || (includeAudio && this.speechEnabled() && !L.sliceSubtitle(binding.cues, from, to)
      ? this.segmentAudio(from, to) : null);
    this.jobs.push({ binding, from, to, page, audio });
    if (this.backpressured) {
      this.report({ storageStalled: true, backpressure: this.pendingCount, pending: this.pendingCount });
    }
    void this.drain();
    return true;
  }

  /**
   * Drain the queue.
   *
   * Two shapes, chosen by constructor arguments rather than a runtime switch:
   *   - With persist: **persist only** (evidence is booked first), then release
   *     the queue slot immediately. Actual model generation is handled by the
   *     background pump driven by the persistent ledger, so no model slowdown
   *     fills the in-memory queue, and no segment is lost to it. A successful
   *     persist removes the segment from memory - the content is on disk and
   *     survives a restart.
   *   - Without persist: keeps the legacy "generate on enqueue" behavior for
   *     pure logic tests and older wiring.
   */
  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.jobs.length && !this.abort.signal.aborted) {
        const job = this.jobs[0];
        this.report({ generating: true, pending: this.pendingCount });
        try {
          // Fetch subtitles once more before processing: this must be awaited,
          // otherwise the subtitles still arrive after "no subtitles" was
          // decided and the segment ends up with screenshots only. Failure is
          // not blocking: record without subtitles.
          if (this.onBeforeSettle) {
            await Promise.resolve().then(() => this.onBeforeSettle(job.binding)).catch(() => {});
          }
          if (this.persist) {
            // Persist before dequeue. A failed persist must leave the job in the
            // queue for retry, otherwise this segment's screenshots and audio
            // exist only in memory and vanish permanently on a crash.
            const persisted = await this.persist(job, this.abort.signal);
            this.jobs.shift();
            if (!this.abort.signal.aborted) this.report({ persisted: job.from, source: persisted });
          } else {
            this.jobs.shift();
            const source = await this.generate(job, this.abort.signal);
            if (!this.abort.signal.aborted) this.report({ written: job.from, source });
          }
        } catch (error) {
          if (this.abort.signal.aborted) break;
          // Persistence failures are retryable: do not dequeue, back off and
          // retry, and report the backlog to the user.
          if (this.persist) {
            this.stallError = error;
            this.report({
              error,
              storageStalled: true,
              backpressure: this.pendingCount,
              pending: this.pendingCount,
            });
            break;
          }
          this.jobs.shift();
          this.report({ error });
        }
      }
    } finally {
      this.draining = false;
      if (this.jobs.length === 0) this.stallError = null;
      if (this.stopped && this.window && !this.abort.signal.aborted
        && this.jobs.length < this.maxPending && !this.stallError) {
        this.settle('unload');
        if (this.jobs.length) queueMicrotask(() => { void this.drain(); });
      }
      this.report({
        generating: this.jobs.length > 0,
        pending: this.pendingCount,
        storageStalled: Boolean(this.stallError) || this.backpressured,
        backpressure: this.pendingCount,
      });
      this.settleIdleWaiters();
    }
  }

  whenIdle() {
    if (this.disposed) return Promise.resolve(this.disposedOutcome());
    if (!this.draining && this.jobs.length === 0) {
      return Promise.resolve({ idle: true, stalled: false, pending: 0, error: null });
    }
    if (!this.draining && this.stallError) return Promise.resolve(this.stalledOutcome());
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  stalledOutcome() {
    return {
      idle: true,
      stalled: true,
      pending: this.pendingCount,
      error: this.stallError ? { message: this.stallError.message || String(this.stallError) } : null,
    };
  }

  disposedOutcome() {
    return {
      idle: true,
      stalled: this.pendingCount > 0,
      cancelled: true,
      pending: this.pendingCount,
      error: { message: 'Follow session disposed' },
    };
  }

  settleIdleWaiters() {
    const waiters = this.idleWaiters;
    if (waiters.length === 0) return;
    if (this.draining && !this.disposed) return;
    if (!this.disposed && this.jobs.length > 0 && !this.stallError) return;
    const outcome = this.disposed
      ? this.disposedOutcome()
      : this.jobs.length === 0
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

  /**
   * Stop sampling and make a bounded final attempt to persist the current window and queue.
   * The host may not await onunload, so the caller must keep the pipeline alive until this settles.
   */
  async flushAndDispose({ timeoutMs = 1500 } = {}) {
    if (this.disposed) return this.disposedOutcome();
    this.stopped = true;
    const pendingBefore = this.pendingCount;
    this.settle('unload');
    this.stallError = null;

    const timeout = Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 1500);
    let timer;
    const outcome = await Promise.race([
      (async () => {
        if (!this.draining && this.jobs.length) void this.drain();
        if (!this.draining && this.jobs.length === 0 && this.window) {
          this.settle('unload');
          if (this.jobs.length) void this.drain();
        }
        return this.whenIdle();
      })(),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ idle: false, stalled: true, timedOut: true }), timeout);
      }),
    ]);
    if (timer) clearTimeout(timer);

    const pending = outcome.pending ?? this.pendingCount;
    this.disposed = true;
    this.stopped = true;
    this.abort.abort();
    this.settleIdleWaiters();
    void this.resetAudio();
    return {
      ...outcome,
      persisted: Math.max(0, pendingBefore - pending),
      pending,
      timedOut: Boolean(outcome.timedOut),
      failed: outcome.stalled ? pending : 0,
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopped = true;
    this.abort.abort();
    this.settleIdleWaiters();
    void this.resetAudio();
  }
}

/**
 * This file exports only FollowSession and the recording interval helper.
 *
 * It once held `collectEvidence` / `noteInput`, which packed "fetch subtitles /
 * screenshots / audio → assemble evidence → decide what to send the model" into
 * one function. The 2.0 pipeline split this across
 * `adapters/capture-bridge.js` (shape conversion) and `ai/evidence-builder.js`
 * (evidence selection and budget); those two are the production path. Only tests
 * still called the old version - "the code lost its value, but the tests still
 * guard it". Those two test-only functions are retired; their criteria moved to
 * real behavior:
 *   - subtitle/screenshot/audio trade-offs → capture-bridge and evidence-builder cases;
 *   - "do not send images when the model does not support them" → logic.preflightReason
 *     (the single startup gate).
 */
module.exports = { FollowSession, recordInterval, MIN_ADAPTIVE_SECONDS };
