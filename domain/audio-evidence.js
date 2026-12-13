'use strict';

/**
 * Convert PCM captured from the player into classroom audio evidence that can be persisted, replayed, and sent to ASR.
 *
 * This module contains pure functions for PCM/WAV conversion, interval slicing, and silence detection.
 * It does not access the player, network, or Obsidian, so it can be tested exhaustively offline.
 *
 * Data flow:
 * - capture.js (player layer) returns { pcmBase64, sampleRate, startMs, endMs, seconds }.
 * - decodePcmBase64() produces a Float32Array.
 * - encodeWavPcm16() produces WAV bytes, persisted by AssetStore.saveAudio as bundle.audioPath.
 * - model.asr() returns text stored in EvidenceBundle.transcripts with source and interval metadata.
 *
 * Invariants:
 * - Audio does not necessarily cover the entire segment. The ring buffer retains only the most recent samples,
 *   so transcript coverage must be derived from the actual sample range (startMs/endMs), never the full segment.
 *   Otherwise the note would imply that the entire lecture interval was transcribed when only its final seconds were.
 * - Emit interval-level timestamps only. The ASR API does not return word-level timestamps; inventing them is invalid.
 * - Do not denoise, normalize gain, or resample. Changing the waveform would break alignment with playback time,
 *   which is the sole purpose of this evidence.
 * - Keep WAV encoding centralized here. Legacy logic.encodeWavPcm16 delegates to this implementation so header
 *   differences cannot drift and produce conflicting durations for the same audio.
 */

/** Decode base64 PCM into a Float32Array; truncate incomplete trailing bytes instead of throwing. */
function decodePcmBase64(base64) {
  const text = String(base64 || '');
  if (!text) return new Float32Array(0);
  let bytes;
  if (typeof Buffer === 'function' && typeof Buffer.from === 'function') {
    const buf = Buffer.from(text, 'base64');
    // Copy into an independent ArrayBuffer: Node Buffer instances may reference a shared memory pool,
    // and using buf.buffer directly could expose adjacent data.
    bytes = new Uint8Array(buf.length);
    bytes.set(buf);
  } else {
    const binary = atob(text);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  }
  const samples = Math.floor(bytes.byteLength / 4);
  return new Float32Array(bytes.buffer, 0, samples);
}

/**
 * Encode Float32 PCM channels as a 16-bit PCM WAV.
 *
 * Align multiple channels to the shortest channel. Once a channel is exhausted, stop writing rather than padding
 * with zeros: synthetic silence could be interpreted downstream as an instructor pause.
 *
 * The batch conversion is intentional. A measured 90-second, 16 kHz mono buffer took 24 ms with per-sample
 * DataView.setInt16 calls on the synchronous follow-up path, blocking the Obsidian UI. Quantizing through a
 * TypedArray and copying once reduced that cost to roughly one quarter without changing numeric semantics:
 * clamp to [-1, 1], scale negative samples by 0x8000 and positive samples by 0x7fff, then write little-endian data.
 */
function encodeWavPcm16(channels, sampleRate) {
  const chs = (channels || []).filter((c) => c && c.length);
  if (!chs.length) return new Uint8Array(0);
  const numCh = chs.length;
  const frames = Math.min.apply(null, chs.map((c) => c.length));
  const rate = Math.max(1, Math.round(Number(sampleRate) || 16000));
  const dataBytes = frames * numCh * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buffer);
  const w = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) dv.setUint8(offset + i, str.charCodeAt(i));
  };
  w(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, numCh, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * numCh * 2, true);
  dv.setUint16(32, numCh * 2, true);
  dv.setUint16(34, 16, true);
  w(36, 'data');
  dv.setUint32(40, dataBytes, true);

  // Quantize through Int16Array to avoid one DataView call per sample.
  // Mono data can be copied directly into the WAV data section; multichannel data is interleaved using TypedArray writes.
  const out = new Int16Array(buffer, 44, frames * numCh);
  if (numCh === 1) {
    const src = chs[0];
    for (let i = 0; i < frames; i += 1) {
      const s = src[i];
      const clamped = s > 1 ? 1 : (s < -1 ? -1 : s);
      out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }
    return new Uint8Array(buffer);
  }
  for (let f = 0, o = 0; f < frames; f += 1) {
    for (let c = 0; c < numCh; c += 1) {
      const s = chs[c][f];
      const clamped = s > 1 ? 1 : (s < -1 ? -1 : s);
      out[o] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      o += 1;
    }
  }
  return new Uint8Array(buffer);
}

/** Convert base64 PCM returned by the player into WAV bytes ready for persistence. */
function wavFromPcmBase64(base64, sampleRate) {
  return encodeWavPcm16([decodePcmBase64(base64)], sampleRate);
}

/**
 * Slice raw mono Float32 PCM into multiple uncovered time intervals.
 *
 * Recalculate the exact sample boundaries for every output slice. Do not concatenate disjoint intervals
 * or generate word-level timestamps. Treat each range as half-open `[startMs, endMs)` so adjacent slices
 * cannot both include the same boundary sample.
 */
function slicePcmBase64(base64, sampleRate, audioStartMs, ranges = []) {
  const rate = Math.max(1, Math.round(Number(sampleRate) || 16000));
  const origin = Number(audioStartMs);
  if (!Number.isSafeInteger(origin) || origin < 0 || !Array.isArray(ranges)) return [];
  const pcm = decodePcmBase64(base64);
  if (!pcm.length) return [];

  const actualEndMs = origin + (pcm.length * 1000) / rate;
  const output = [];
  for (const range of ranges) {
    const requestedStart = Number(range?.startMs);
    const requestedEnd = Number(range?.endMs);
    if (!Number.isFinite(requestedStart) || !Number.isFinite(requestedEnd) || requestedEnd <= requestedStart) continue;

    const fromMs = Math.max(origin, requestedStart);
    const toMs = Math.min(actualEndMs, requestedEnd);
    if (toMs <= fromMs) continue;

    // ceil assigns each sample to the half-open interval containing its timestamp; epsilon only removes floating-point boundary noise.
    const epsilon = 1e-9;
    const fromIndex = Math.max(0, Math.min(pcm.length, Math.ceil(((fromMs - origin) * rate) / 1000 - epsilon)));
    const toIndex = Math.max(fromIndex, Math.min(pcm.length, Math.ceil(((toMs - origin) * rate) / 1000 - epsilon)));
    if (toIndex <= fromIndex) continue;

    const slice = pcm.slice(fromIndex, toIndex);
    const startMs = origin + Math.round((fromIndex * 1000) / rate);
    const endMs = origin + Math.round((toIndex * 1000) / rate);
    if (endMs <= startMs) continue;
    const bytes = new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
    output.push({
      pcmBase64: Buffer.from(bytes).toString('base64'),
      sampleRate: rate,
      startMs,
      endMs,
      sampleCount: slice.length,
    });
  }
  return output;
}

/**
 * Determine whether a PCM segment contains enough signal to send for transcription.
 *
 * The 0.012 amplitude threshold matches the legacy capture layer. Lower levels usually indicate player silence
 * or a missing audio track; submitting them would return empty text while still consuming an API request.
 */
function hasAudibleSignal(pcm, threshold = 0.012) {
  if (!pcm || !pcm.length) return false;
  for (let i = 0; i < pcm.length; i += 1) {
    if (Math.abs(pcm[i]) > threshold) return true;
  }
  return false;
}

/**
 * Validate and normalize the audio coverage interval.
 *
 * Derive duration from the sample count rather than trusting upstream metadata:
 * sampleCount / sampleRate is the actual amount of audio available for transcription.
 */
function audioRange({ startMs, endMs, sampleRate, sampleCount }) {
  const rate = Math.max(1, Math.round(Number(sampleRate) || 16000));
  const count = Math.max(0, Math.floor(Number(sampleCount) || 0));
  const derivedSeconds = count / rate;
  const start = Math.max(0, Math.round(Number(startMs) || 0));
  const reported = Math.max(0, Math.round(Number(endMs) || 0));
  // When the upstream interval exceeds the available samples, shrink it to the sample-derived range; never claim coverage that was not captured.
  const end = reported > start ? Math.min(reported, start + Math.round(derivedSeconds * 1000)) : start + Math.round(derivedSeconds * 1000);
  return { startMs: start, endMs: Math.max(start, end), durationMs: Math.max(0, end - start), sampleRate: rate };
}

module.exports = {
  decodePcmBase64,
  encodeWavPcm16,
  wavFromPcmBase64,
  slicePcmBase64,
  hasAudibleSignal,
  audioRange,
};
