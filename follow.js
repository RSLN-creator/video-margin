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
 * Maximum number of captured segments that may wait in memory before persistence.
 *
 * Each unpersisted segment retains several frame data URLs and an audio buffer. An unbounded queue can exhaust memory.
 *
 * Do not drop segments at the limit. The previous implementation rejected new segments after 12 queued items and
 * reported generation backlog, permanently losing classroom evidence. Slow model throughput is an engineering
 * constraint; losing lesson content is a product defect and cannot be treated as an acceptable trade-off.
 *
 * Apply backpressure instead: stop sampling new frames while allowing already-settled segments to enter the queue
 * and persist normally. Once saved, a segment leaves the in-memory queue and is managed by the durable job ledger,
 * so processing can resume after a restart.
 */
const DEFAULT_MAX_PENDING = 24;

/**
 * Create the identity for one viewing session.
 *
 * Do not reuse sourceKey: each viewing of the same video is a distinct session. Falling back to
 * `session:<sourceKey>` makes a replay indistinguishable from a continuation of the original viewing, removing
 * the information required for course-coverage deduplication.
 *
 * Combine a timestamp and random suffix so multiple follow sessions in one process do not collide and no
 * persisted counter is required.
 */
function makeSessionId() {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `sess:${stamp}-${rand}`;
}

class FollowSession {
  constructor({ snapshot, identify, bind, audio, resetAudio, persist, generate, report, speechEnabled, intervalSeconds = () => DEFAULT_INTERVAL_SECONDS, adaptive = () => false, sessionId = null, onBeforeSettle = null, onBeforeSample = null, onEnded = null, maxPending = DEFAULT_MAX_PENDING }) {
    Object.assign(this, { snapshot, identify, bind, audio, resetAudio, report, speechEnabled, intervalSeconds, adaptive });
    // persist converts a settled segment into a durable job by saving its evidence; it does not call the model.
    // generate is the legacy capture-and-generate path. When persist is available, this class no longer calls
    // generate; a background pump driven by the durable job ledger performs generation so model latency cannot
    // block capture.
    this.persist = typeof persist === 'function' ? persist : null;
    this.generate = generate;
    this.maxPending = Number.isFinite(maxPending) && maxPending > 0 ? Math.trunc(maxPending) : DEFAULT_MAX_PENDING;
    this.onBeforeSettle = typeof onBeforeSettle === 'function' ? onBeforeSettle : null;
    // Run this hook before sampling to refresh asynchronous state such as the media item currently playing.
    // It must complete before identify(), or the sample may be assigned to the previously playing item.
    this.onBeforeSample = typeof onBeforeSample === 'function' ? onBeforeSample : null;
    this.timeline = new MediaTimeline();
    this.onEnded = typeof onEnded === 'function' ? onEnded : null;
    this.endedNotified = false;
    this.idleWaiters = [];
    this.stallError = null;
    this.disposed = false;
    this.window = null;
    this.sceneOrdinal = 0;
    this.jobs = [];
    this.abort = new AbortController();
    // One real viewing equals one Session. Use the identity of this follow operation, not the course key.
    // Falling back to `session:<sourceKey>` would give every viewing of the same video the same sessionId,
    // making a replay indistinguishable from a continuation and preventing reliable coverage deduplication.
    this.sessionId = sessionId || makeSessionId();
  }

/** Whether capture has reached its queue watermark. When true, pause new frame sampling but keep the clock running. */
  get backpressured() {
    return this.jobs.length >= this.maxPending;
  }


  recordTimeline(frame) {
    if (!frame || !Number.isFinite(frame.t)) return null;
    if (this.binding?.key && this.timeline.fingerprint !== this.binding.key) {
      this.timeline.setFingerprint(this.binding.key);
      // A new video part or video is a different course. The previous segment already notified completion, so reset the flag.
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
      // The previous queueMicrotask ran only after the synchronous part of sample(). The final settle('ended')
      // merely placed the segment in the in-memory queue; onBeforeSettle and persist(job) inside drain() were
      // still asynchronous, so nothing had reached disk when the microtask ran.
      //
      // The host's handleFollowEnded() then read JobStore immediately and could mark the session complete too early,
      // or exit after seeing pending === 0. The final segment could be committed afterwards without another callback.
      //
      // Wait for whenIdle() instead. It waits for drain() to finish and for the in-memory queue to become empty.
      // A persistence failure is not completion; pass stallError to the host so it can report the unsaved segment.
      //
      // Yield one more microtask before checking the barrier. recordTimeline() runs before settle('ended') in the
      // same sample() turn, so calling whenIdle() immediately would observe an empty queue and return too early.
      // After yielding, settle() has enqueued the job and drain() is running.
      queueMicrotask(() => {
        void this.whenIdle()
          .then((outcome) => this.onEnded?.(this.completionSnapshot(), outcome))
          .catch((error) => this.report({ error }));
      });
    }
    return step;
  }

/** Snapshot the current viewing session for completion checks. */
  completionSnapshot() {
    return this.timeline.snapshot();
  }


  async sample(force = false) {
    if (this.sampling || this.stopped || this.abort.signal.aborted) return;
    this.sampling = true;
    try {
      // Refresh the actual playing media identity before calling identify().
      // During Bilibili automatic part changes, the URL may lag behind the player by about 1.5 seconds.
      // Without this refresh, identify() may read the old part and assign new-part samples to the wrong identity.
      // A refresh failure must not block sampling; fall back to the previous URL-only behavior.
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
      // Do not sample while media identity is uncertain. During a Bilibili part switch, the player may have
      // changed while the page state is still stale for roughly 1.5 seconds. Recording now would attach evidence
      // to the wrong part. Missing one frame is recoverable; evidence assigned to the wrong note requires manual review.
      if (source.meta?.partUnstable) {
        this.report({ unstablePart: true });
        return;
      }
      if (!this.binding) {
        // The first binding needs no confirmation because there is no previous identity that could be stale.
        this.binding = await this.bind(source);
      } else if (source.key !== this.binding.key) {
        // Close out the old identity first; the segment belongs to it and must not be lost during navigation.
        this.settle('navigation', false);
        this.previous = null;
        await this.resetAudio();
        // Require the new identity to appear twice consecutively before binding it. During in-site navigation,
        // reads may alternate between the old and new videos; rebinding on the first observation could split
        // one continuous viewing session across two notes.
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
 * Retrieve audio for the entire segment.
 *
 * The previous implementation requested only `[to - 15, to]` because the ring buffer retained 18 seconds.
 * After the buffer grew to 90 seconds, this window discarded the first 30 seconds of a 45-second recording
 * interval and made the note appear to contain speech only at the end.
 *
 * Request the complete segment instead. The ring buffer determines how much audio is actually available and
 * capture returns the real startMs/endMs interval. Downstream evidence must use that interval rather than the
 * requested window.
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
    // This segment belongs to the current viewing session.
    //
    // Always overwrite the sessionId instead of setting it only when absent. `binding` is a reused object and
    // may retain the previous sessionId when follow starts again. A real-device reproduction showed replayed
    // segments still attached to the first session.
    // Every segment emitted by one FollowSession must share one sessionId; that is the session's identity contract.
    binding.sessionId = this.sessionId;
    // Do not condition audio capture on the active note-writing pipeline. Audio is original classroom evidence,
    // so capture belongs to evidence acquisition, not to the component that later writes the note.
    // Disabling capture for one pipeline would discard evidence that cannot be recovered by switching models later.
    const audio = recorded || (includeAudio && this.speechEnabled() && !L.sliceSubtitle(binding.cues, from, to)
      ? this.segmentAudio(from, to) : null);
    // Enqueue every settled segment; do not reject it based on queue length.
    // The watermark controls only whether new frames are sampled (see backpressured), not whether captured content is kept.
    this.jobs.push({ binding, from, to, page, audio });
    if (this.backpressured) this.report({ backpressure: this.jobs.length });
    void this.drain();
  }

/**
 * Drain the pending segment queue.
 *
 * The behavior is selected by constructor dependencies, not by a runtime toggle:
 * - With persist: save evidence only, then release the queue slot. Model generation is handled by a background
 *   pump driven by the durable job ledger, so model latency cannot fill the in-memory queue or drop segments.
 *   Once persistence succeeds, the segment can be removed from memory because the durable evidence survives restart.
 * - Without persist: retain the legacy enqueue-and-generate behavior for pure logic tests and older assemblies.
 */
  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.jobs.length && !this.abort.signal.aborted) {
        const job = this.jobs[0];
        this.report({ generating: true, pending: this.jobs.length });
        try {
          // Await subtitle retrieval before processing. Otherwise subtitles may arrive only after the segment was
          // classified as subtitle-free, leaving the note with screenshots alone. A retrieval failure is nonfatal;
          // record the segment normally even when no subtitles are available.
          if (this.onBeforeSettle) {
            await Promise.resolve().then(() => this.onBeforeSettle(job.binding)).catch(() => {});
          }
          if (this.persist) {
            // Persist before dequeuing. On failure, keep the segment queued for retry; otherwise its screenshots
            // and audio exist only in memory and would be permanently lost if the plugin crashes.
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
          // Persistence failures are retryable: keep the item queued, wait briefly, and report the backlog to the user.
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
      if (this.jobs.length === 0) this.stallError = null;
      this.report({ generating: this.jobs.length > 0 });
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
      pending: this.jobs.length,
      error: this.stallError ? { message: this.stallError.message || String(this.stallError) } : null,
    };
  }

  disposedOutcome() {
    return { idle: true, stalled: true, cancelled: true, pending: 0, error: { message: 'Follow session disposed' } };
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

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopped = true;
    this.abort.abort();
    this.jobs.length = 0;
    this.window = null;
    this.settleIdleWaiters();
    void this.resetAudio();
  }
}

/**
 * This module exports only FollowSession and recording timing.
 *
 * The former collectEvidence and noteInput helpers combined subtitle/frame/audio retrieval, evidence assembly,
 * and model-input selection in one function. The 2.0 pipeline moved these responsibilities to
 * adapters/capture-bridge.js (shape conversion) and ai/evidence-builder.js (evidence selection and budgeting).
 * Those modules are the production path; the retired helpers survived only because tests still called them.
 * Their acceptance criteria now test real behavior:
 * - Subtitle, frame, and audio selection is covered by capture-bridge and evidence-builder tests.
 * - The rule "do not send images when the model does not support them" is enforced by logic.preflightReason,
 *   the single preflight gate at startup.
 */
module.exports = { FollowSession, recordInterval, MIN_ADAPTIVE_SECONDS };
