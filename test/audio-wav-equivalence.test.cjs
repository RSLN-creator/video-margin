'use strict';

/**
 * **Byte-for-byte equivalence** of WAV encoding (a guardrail for the performance change in Issue #18).
 *
 * Background: `encodeWavPcm16` previously wrote each sample using `DataView.setInt16`.
 * A measured 90-second, 16 kHz mono recording took 24 ms to encode on the synchronous follow-settlement path,
 * blocking the entire Obsidian UI. After switching to batch quantization into an `Int16Array`,
 * the same workload took 3 ms.
 *
 * The optimization may be faster, but **must not change the output**. Audio is classroom evidence; if even one byte changes,
 * the persisted WAV no longer matches what was heard. Matching the original audio is the sole purpose of this evidence.
 * Keep a sample-by-sample reference implementation here and compare multiple inputs byte for byte.
 *
 * The reference implementation is deliberately written in the most straightforward form, including the `Math.max`/`Math.min` clamp.
 * It is a specification, not a copy of the implementation under test: negative samples multiply by `0x8000`, positive samples by `0x7fff`,
 * values are clamped to `[-1, 1]`, values are written little-endian, and multichannel data is aligned to the shortest channel.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { encodeWavPcm16 } = require('../domain/audio-evidence');

/** Reference implementation of the specification: write samples one at a time with `DataView`. Test-only. */
function referenceEncode(channels, sampleRate) {
  const chs = (channels || []).filter((c) => c && c.length);
  if (!chs.length) return new Uint8Array(0);
  const numCh = chs.length;
  const frames = Math.min.apply(null, chs.map((c) => c.length));
  const rate = Math.max(1, Math.round(Number(sampleRate) || 16000));
  const dataBytes = frames * numCh * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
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
  let offset = 44;
  for (let f = 0; f < frames; f += 1) {
    for (let c = 0; c < numCh; c += 1) {
      const sample = Math.max(-1, Math.min(1, chs[c][f]));
      dv.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return new Uint8Array(buf);
}

function assertSameBytes(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}：字节数不同`);
  for (let i = 0; i < expected.length; i += 1) {
    if (actual[i] !== expected[i]) {
      assert.fail(`${label}：第 ${i} 字节不同（期望 ${expected[i]}，实际 ${actual[i]}）`);
    }
  }
}

/** Cover realistic edge values: full scale, out of range, zero, and near-zero. */
function signal(length, offset = 0) {
  return Float32Array.from({ length }, (_, i) => {
    const v = Math.sin((i + offset) / 3) * 1.4; // deliberately out of range to exercise clamping
    if (i % 13 === 0) return 1.5;
    if (i % 17 === 0) return -1.5;
    if (i % 19 === 0) return 0;
    return v;
  });
}

test('单声道：批量量化与逐样本写入字节完全一致', () => {
  for (const length of [1, 7, 100, 1000, 16000]) {
    const chans = [signal(length)];
    assertSameBytes(
      encodeWavPcm16(chans, 16000),
      referenceEncode(chans, 16000),
      `单声道 ${length} 样本`,
    );
  }
});

test('双声道：交织顺序与字节完全一致', () => {
  for (const length of [1, 9, 500]) {
    const chans = [signal(length, 0), signal(length, 5)];
    assertSameBytes(
      encodeWavPcm16(chans, 44100),
      referenceEncode(chans, 44100),
      `双声道 ${length} 样本`,
    );
  }
});

test('多声道按最短对齐：短的读完后停止，不补零造静音', () => {
  const long = signal(100);
  const short = signal(40);
  const chans = [long, short];
  const actual = encodeWavPcm16(chans, 16000);
  assertSameBytes(actual, referenceEncode(chans, 16000), '长短不一的双声道');

  // The shorter channel determines the frame count: 40 frames × 2 channels × 2 bytes + a 44-byte header.
  assert.equal(actual.length, 44 + 40 * 2 * 2, '帧数必须按最短声道算');
});

test('WAV 头部字段与规格一致（采样率、声道数、字节数）', () => {
  const channels = 2;
  const frames = 123;
  const rate = 48000;
  const wav = encodeWavPcm16([signal(frames), signal(frames)], rate);
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

  assert.equal(String.fromCharCode(...wav.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...wav.slice(8, 12)), 'WAVE');
  assert.equal(dv.getUint16(20, true), 1, '必须是 PCM');
  assert.equal(dv.getUint16(22, true), channels);
  assert.equal(dv.getUint32(24, true), rate);
  assert.equal(dv.getUint16(34, true), 16, '必须是 16 bit');
  assert.equal(dv.getUint32(40, true), frames * channels * 2, 'data 区字节数必须自洽');
  assert.equal(dv.getUint32(4, true), 36 + frames * channels * 2, 'RIFF 长度必须自洽');
});

test('clamp 边界：超过 ±1 的样本不溢出，正负分别用 0x7fff / 0x8000', () => {
  const chans = [Float32Array.from([1.5, -1.5, 1, -1, 0])];
  const wav = encodeWavPcm16(chans, 16000);
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const at = (i) => dv.getInt16(44 + i * 2, true);

  assert.equal(at(0), 0x7fff, '+1.5 必须 clamp 到 +1 再量化');
  assert.equal(at(1), -0x8000, '-1.5 必须 clamp 到 -1 再量化');
  assert.equal(at(2), 0x7fff, '正好 +1');
  assert.equal(at(3), -0x8000, '正好 -1');
  assert.equal(at(4), 0, '零样本必须是 0');
});

test('空输入返回空数组，不产出只有头部的坏文件', () => {
  assert.equal(encodeWavPcm16([], 16000).length, 0);
  assert.equal(encodeWavPcm16(null, 16000).length, 0);
  assert.equal(encodeWavPcm16([new Float32Array(0)], 16000).length, 0);
});

test('90 秒真实负载：编码结果与参考实现一致（同时是性能用例的输入）', () => {
  // This is the final guard that the optimization does not change output: run it at a realistic processing length.
  const rate = 16000;
  const seconds = 90;
  const pcm = new Float32Array(seconds * rate);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.sin(i / 20) * 0.3;

  const actual = encodeWavPcm16([pcm], rate);
  const expected = referenceEncode([pcm], rate);
  assert.equal(actual.length, 44 + seconds * rate * 2);
  assertSameBytes(actual, expected, '90 秒单声道');
});
