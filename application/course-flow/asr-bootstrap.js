'use strict';

/**
 * Collect timestamped ASR transcript evidence while a subtitle-less course plays.
 *
 * The session owns no Obsidian state and never fabricates word timings. Every
 * cue range comes from captured PCM sliced to [fromMs, toMs]; unavailable or
 * silent ranges are skipped instead of being misrepresented as transcribed.
 */

const {
  decodePcmBase64,
  hasAudibleSignal,
  slicePcmBase64,
  wavFromPcmBase64,
} = require('../../domain/audio-evidence');
const { speechCost } = require('../../pricing');

const DEFAULT_WINDOW_MS = 20000;
const DEFAULT_MIN_SEGMENT_MS = 600;

class AsrBootstrapSession {
  constructor({ binding, token = 0, getModel, readAudio, now = Date.now, windowMs = DEFAULT_WINDOW_MS, minSegmentMs = DEFAULT_MIN_SEGMENT_MS, budgetCny = null }) {
    if (!binding || !Array.isArray(binding.cues)) throw new TypeError('ASR bootstrap requires a binding with cues');
    if (typeof getModel !== 'function') throw new TypeError('ASR bootstrap requires getModel');
    if (typeof readAudio !== 'function') throw new TypeError('ASR bootstrap requires readAudio');
    this.binding = binding;
    this.token = token;
    this.getModel = getModel;
    this.readAudio = readAudio;
    this.now = now;
    this.windowMs = Math.max(1000, Number(windowMs) || DEFAULT_WINDOW_MS);
    this.minSegmentMs = Math.max(100, Number(minSegmentMs) || DEFAULT_MIN_SEGMENT_MS);
    this.budgetCny = Number.isFinite(Number(budgetCny)) && Number(budgetCny) > 0 ? Number(budgetCny) : null;
    this.estimatedCostCny = 0;
    this.budgetExceeded = false;
    this.active = true;
    this.finishing = false;
    this.startedAt = now();
    this.cues = [];
    this.ranges = [];
    this.attempts = 0;
    this.empty = 0;
    this.failures = [];
    this.lastError = '';
    this.nextStartMs = null;
    this.lastPositionMs = 0;
    this.durationMs = 0;
    this.playing = false;
    this.inflight = null;
    this.abort = new AbortController();
  }

  /** Feed one playback sample and report whether a new transcription window is due. */
  observe({ positionMs = 0, durationMs = 0, playing = false } = {}) {
    const position = Math.max(0, Math.round(Number(positionMs) || 0));
    this.lastPositionMs = position;
    this.durationMs = Math.max(this.durationMs, Math.round(Number(durationMs) || 0));
    if (this.budgetCny === null && this.durationMs > 0) {
      // Automatic mode quotes the upper ASR rate for the full video, with a 25% margin.
      this.budgetCny = Math.max(0.01, (this._costCny(Number(this.durationMs)) * 1.25));
    }
    this.playing = Boolean(playing);
    if (this.playing && this.nextStartMs === null) this.nextStartMs = position;
    return Boolean(this.active && this.playing && this.nextStartMs !== null && position - this.nextStartMs >= this.windowMs);
  }

  /** Transcribe the next window; concurrent requests coalesce onto the in-flight promise. */
  async transcribePending(toMs = this.lastPositionMs) {
    if (this.inflight) return this.inflight;
    if (this.nextStartMs === null || !this.active) return { skipped: true };
    const fromMs = this.nextStartMs;
    const endMs = Math.max(fromMs, Math.round(Number(toMs) || 0));
    this.nextStartMs = endMs;
    if (endMs - fromMs < this.minSegmentMs) return { skipped: true, tooShort: true };
    this.inflight = this._transcribeRange(fromMs, endMs).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async _transcribeRange(fromMs, toMs) {
    let audio;
    try {
      audio = await this.readAudio(fromMs / 1000, toMs / 1000);
    } catch (error) {
      this._recordFailure(error);
      return { skipped: true, failed: true };
    }
    if (!audio || !audio.pcmBase64) return { skipped: true, noAudio: true };
    const slices = slicePcmBase64(audio.pcmBase64, audio.sampleRate, audio.startMs, [{ startMs: fromMs, endMs: toMs }]);
    let transcribed = 0;
    for (const slice of slices) {
      if (!this.active && !this.finishing) break;
      if (slice.endMs - slice.startMs < this.minSegmentMs) continue;
      if (!hasAudibleSignal(decodePcmBase64(slice.pcmBase64))) continue;
      const estimate = this._costCny(slice.endMs - slice.startMs);
      if (this.budgetCny !== null && this.estimatedCostCny + estimate > this.budgetCny + 1e-12) {
        this.budgetExceeded = true;
        this.lastError = '语音转写已达本课预算上限，已停止发送新的音频';
        break;
      }
      this.attempts += 1;
      this.estimatedCostCny += estimate;
      try {
        const wav = wavFromPcmBase64(slice.pcmBase64, slice.sampleRate);
        const blob = new Blob([wav], { type: 'audio/wav' });
        const text = String(await this.getModel().asr(blob, this.abort.signal) || '').trim();
        if (!text) { this.empty += 1; continue; }
        this.cues.push({ start: slice.startMs / 1000, end: slice.endMs / 1000, text, source: 'asr' });
        this.ranges.push({ startMs: slice.startMs, endMs: slice.endMs });
        transcribed += 1;
      } catch (error) {
        if (this.abort.signal.aborted || error?.name === 'AbortError') break;
        this._recordFailure(error);
      }
    }
    return { transcribed, attempts: this.attempts, cues: this.cues.length };
  }

  _recordFailure(error) {
    const reason = String(error?.message || error || '语音转写失败');
    this.lastError = reason;
    this.failures.push(reason);
  }

  _costCny(durationMs) {
    const usd = speechCost('asr', Math.max(0, Number(durationMs) || 0));
    return usd ? usd[1] * 7.1 : 0;
  }

  /** Flush the final short tail and return plain transcript evidence for the engine. */
  async finish(toMs = this.lastPositionMs) {
    if (this.finishing) return this.finishPromise;
    this.finishing = true;
    this.active = false;
    this.finishPromise = (async () => {
      if (this.inflight) await this.inflight.catch((error) => this._recordFailure(error));
      const end = Math.max(this.lastPositionMs, Number(toMs) || 0);
      if (this.nextStartMs !== null && end - this.nextStartMs >= this.minSegmentMs && !this.abort.signal.aborted) {
        const from = this.nextStartMs;
        this.nextStartMs = end;
        await this._transcribeRange(from, end);
      }
      return {
        cues: this.cues.slice(), ranges: this.ranges.slice(), attempts: this.attempts, empty: this.empty,
        failures: this.failures.slice(), lastError: this.lastError, budgetExceeded: this.budgetExceeded,
        costCny: this.estimatedCostCny,
      };
    })();
    return this.finishPromise;
  }

  cancel() {
    this.active = false;
    this.abort.abort();
  }
}

module.exports = { AsrBootstrapSession, DEFAULT_WINDOW_MS, DEFAULT_MIN_SEGMENT_MS };
