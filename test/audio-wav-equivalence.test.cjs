'use strict';

/**
 * WAV 编码的**字节级等价**（Issue #18 的性能改动护栏）。
 *
 * 背景：`encodeWavPcm16` 曾用 `DataView.setInt16` 逐样本写入。
 * 实测 90 秒 16kHz 单声道要 24ms，而它在跟随结算的同步路径上，
 * 期间整个 Obsidian UI 都在等。改为在 Int16Array 上批量量化后，
 * 同一负载降到 3ms。
 *
 * 优化可以变快，但**不能变结果**：音频是课堂证据，字节一旦漂移，
 * 落盘的 WAV 与当时听到的就对不上，而"对应得上"是这份证据唯一的用途。
 * 因此这里保留一份逐样本参考实现，对多组输入逐字节比对。
 *
 * 参考实现刻意写成"最直白的那一版"，包括 `Math.max/Math.min` clamp。
 * 它不是被测代码的复制，而是规格：负样本 ×0x8000、正样本 ×0x7fff、
 * 先 clamp 到 [-1,1]、小端、多声道按最短对齐。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { encodeWavPcm16 } = require('../domain/audio-evidence');

/** 规格参考实现：逐样本 DataView 写入。只在测试里存在。 */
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

/** 覆盖真实会出现的极端值：满幅、超范围、零、极小。 */
function signal(length, offset = 0) {
  return Float32Array.from({ length }, (_, i) => {
    const v = Math.sin((i + offset) / 3) * 1.4; // 故意超范围，测 clamp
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

  // 帧数应由较短的那一路决定：40 帧 × 2 声道 × 2 字节 + 44 头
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
  // 这一条同时是"优化不能改结果"的最终关口：用真实会处理的长度跑一遍。
  const rate = 16000;
  const seconds = 90;
  const pcm = new Float32Array(seconds * rate);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.sin(i / 20) * 0.3;

  const actual = encodeWavPcm16([pcm], rate);
  const expected = referenceEncode([pcm], rate);
  assert.equal(actual.length, 44 + seconds * rate * 2);
  assertSameBytes(actual, expected, '90 秒单声道');
});
