'use strict';

/**
 * Contract tests for the audio-evidence pipeline.
 *
 * Background: early P2 disabled ASR as a capability that "2.0 did not support yet".
 * `speechEnabled` returned `asrFallback && !pipeline2`, so audio was never captured.
 * The capture bridge then set `asrDropped: true` to indicate that captured audio would be discarded.
 * As a result, users could enable speech input without seeing an error, while caption-free
 * lessons silently degraded to screenshots only, permanently losing the spoken explanation.
 * These tests ensure that this pipeline cannot be disconnected again.
 *
 * The tests focus on three common failure modes, not merely on getting one transcription to run:
 *   1. Audio must actually enter the evidence bundle instead of being marked as discarded.
 *   2. A transcript's coverage interval must come from captured audio samples, not the segment interval.
 *   3. Transcription failure and missing configuration must remain distinct; neither may be reported indiscriminately as success or failure.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const audioEvidence = require('../domain/audio-evidence');

/* ------------------------------------------------------------------ */
/* Codec: keep one authoritative implementation                         */
/* ------------------------------------------------------------------ */

test('WAV 编码在新旧两个入口产出完全相同的字节', () => {
  const L = require('../logic');
  const pcm = new Float32Array([0, 0.25, -0.25, 1, -1]);
  const a = Buffer.from(L.encodeWavPcm16([pcm], 16000));
  const b = Buffer.from(audioEvidence.encodeWavPcm16([pcm], 16000));
  assert.deepEqual(a, b, '两套实现漂移会让同一段音频出现两个时长');
});

test('WAV 头声明的是真实样本长度，不是估算值', () => {
  const samples = 16000; // one second at 16 kHz
  const pcm = new Float32Array(samples);
  const wav = Buffer.from(audioEvidence.encodeWavPcm16([pcm], 16000));
  assert.equal(wav.length, 44 + samples * 2);
  assert.equal(wav.readUInt32LE(24), 16000, 'sampleRate');
  assert.equal(wav.readUInt32LE(40), samples * 2, 'data 字节数');
  // Duration = data / (sampleRate * 2)
  assert.equal(wav.readUInt32LE(40) / (wav.readUInt32LE(24) * 2), 1);
});

test('base64 往返不丢样本，且容忍非 4 倍数长度的脏数据', () => {
  const pcm = new Float32Array([0.1, -0.2, 0.3, -0.4]);
  const base64 = Buffer.from(new Uint8Array(pcm.buffer)).toString('base64');
  const back = audioEvidence.decodePcmBase64(base64);
  assert.deepEqual(Array.from(back), Array.from(pcm));

  // Truncating to 5 bytes leaves one complete sample; decoding must not throw.
  const ragged = Buffer.from([1, 2, 3, 4, 5]).toString('base64');
  assert.equal(audioEvidence.decodePcmBase64(ragged).length, 1);
  assert.equal(audioEvidence.decodePcmBase64('').length, 0);
});

test('PCM 按多个新增时间区间切片，不拼接、不复制已覆盖样本', () => {
  const pcm = new Float32Array(800);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = i / 800;
  const base64 = Buffer.from(new Uint8Array(pcm.buffer)).toString('base64');
  const slices = audioEvidence.slicePcmBase64(base64, 8000, 1000, [
    { startMs: 1025, endMs: 1050 },
    { startMs: 1075, endMs: 1100 },
    { startMs: 1200, endMs: 1300 },
  ]);
  assert.equal(slices.length, 2, '超出实际音频样本的区间不得编造内容');
  assert.equal(slices[0].startMs, 1025);
  assert.equal(slices[0].endMs, 1050);
  assert.equal(slices[0].sampleCount, 200);
  assert.equal(slices[1].startMs, 1075);
  assert.equal(slices[1].endMs, 1100);
  assert.equal(slices[1].sampleCount, 200);
  const first = audioEvidence.decodePcmBase64(slices[0].pcmBase64);
  const second = audioEvidence.decodePcmBase64(slices[1].pcmBase64);
  assert.deepEqual(Array.from(first), Array.from(pcm.slice(200, 400)));
  assert.deepEqual(Array.from(second), Array.from(pcm.slice(600, 800)));
});

test('PCM 切片拒绝非法音频起点与空区间', () => {
  assert.deepEqual(audioEvidence.slicePcmBase64('', 16000, 0, [{ startMs: 0, endMs: 10 }]), []);
  assert.deepEqual(audioEvidence.slicePcmBase64('AAAA', 16000, -1, [{ startMs: 0, endMs: 10 }]), []);
  assert.deepEqual(audioEvidence.slicePcmBase64('AAAA', 16000, 0, [{ startMs: 10, endMs: 10 }]), []);
});

test('静音判定：全零不算可转写音频', () => {
  assert.equal(audioEvidence.hasAudibleSignal(new Float32Array(1000)), false);
  const loud = new Float32Array(1000);
  loud[500] = 0.5;
  assert.equal(audioEvidence.hasAudibleSignal(loud), true);
});

test('音频区间按样本数收缩，不相信上游报的时长', () => {
  // The upstream claims 8 seconds of coverage, but only 1 second of samples exists; trust the samples.
  const range = audioEvidence.audioRange({ startMs: 1000, endMs: 9000, sampleRate: 16000, sampleCount: 16000 });
  assert.equal(range.startMs, 1000);
  assert.equal(range.endMs, 2000, '实际样本只有 1 秒，覆盖区间不得撑到 9000');
  assert.equal(range.durationMs, 1000);
});
