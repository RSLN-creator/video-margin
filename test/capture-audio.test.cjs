'use strict';

/**
 * Tests for the serializability and behavior of player-side audio capture functions.
 *
 * Why these tests exist: `startAudio` and `readAudio` are not ordinary module functions.
 * They are serialized with `toString()` and sent through `executeJavaScript` to run in
 * the guest context of the Bilibili webview. The outer scope does not exist there, so
 * references to external constants or helpers become `ReferenceError`s. The only visible
 * symptom may be silent audio capture failure while the UI appears normal.
 *
 * These tests reconstruct and execute both functions from their **source text** with
 * `new Function`:
 *   - Passing proves that each function is self-contained, which is stronger than a
 *     source-level assertion that no outer-scope reference exists.
 *   - Failing indicates an outer binding was introduced and causes CI to fail.
 *
 * A mock DOM and AudioContext keep the tests independent of Electron and Obsidian.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'capture.js'), 'utf8');

/** Extract the complete source text of a top-level function by matching braces, not by guessing with a regular expression. */
function extractFunction(name) {
  const start = SOURCE.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`找不到函数 ${name}`);
  let depth = 0;
  let i = SOURCE.indexOf('{', start);
  const bodyStart = i;
  for (; i < SOURCE.length; i += 1) {
    if (SOURCE[i] === '{') depth += 1;
    else if (SOURCE[i] === '}') {
      depth -= 1;
      if (depth === 0) return SOURCE.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${name} 花括号不配对`);
}

/** Rebuild a function in a clean scope so any outer-scope reference fails immediately. */
function rebuild(name) {
  const code = extractFunction(name);
  // Build each function separately; building both together could hide cross-dependencies.
  return new Function(`return (${code});`)();
}

/* ------------------------------------------------------------------ */
/* Mock player environment                                                        */
/* ------------------------------------------------------------------ */

/**
 * Create a video element and AudioContext that can be captured.
 *
 * The mock AudioContext exposes its processor so tests can inject samples directly,
 * without waiting for real timers or depending on audio hardware.
 */
function makePlayer({ seconds = 0, sampleRate = 16000, audible = true } = {}) {
  const chunks = [];
  let processor = null;
  const context = {
    sampleRate,
    state: 'running',
    destination: {},
    resume: async () => {},
    close: async () => {},
    createMediaStreamSource: () => ({ connect: (node) => node }),
    createGain: () => ({ gain: { value: 0 }, connect: (node) => node }),
    createScriptProcessor: () => {
      const node = { onaudioprocess: null, connect: (next) => next };
      processor = node;
      return node;
    },
  };
  const video = {
    paused: false, seeking: false, ended: false,
    currentTime: seconds,
    paused_time: seconds,
    captureStream: () => ({
      getAudioTracks: () => [{ readyState: 'live', stop() {} }],
      getVideoTracks: () => [],
    }),
  };
  const root = {
    // `startAudio` obtains globals through `video.ownerDocument.defaultView`
    ownerDocument: { defaultView: { AudioContext: function () { return context; }, MediaStream: function (tracks) { this.tracks = tracks; } } },
  };
  Object.defineProperty(video, 'ownerDocument', { value: root.ownerDocument });
  return { video, root, context, chunks, get processor() { return processor; }, get chunksRef() { return chunks; } };
}

/** Simulate continuous player audio capture using blocks of `duration` seconds. */
function feed(player, { from = 0, to = 10, blockSeconds = 0.128, amplitude = 0.5 }) {
  const { video, processor } = player;
  for (let t = from + blockSeconds; t <= to + 1e-9; t += blockSeconds) {
    video.currentTime = t;
    const n = Math.round(blockSeconds * 16000);
    const data = new Float32Array(n);
    for (let i = 0; i < n; i += 1) data[i] = i % 2 ? amplitude : -amplitude;
    processor.onaudioprocess({ inputBuffer: { getChannelData: () => data } });
  }
}

/* ------------------------------------------------------------------ */
/* Self-containment: execute the functions instead of inspecting their source                                  */
/* ------------------------------------------------------------------ */

test('startAudio 能在纯净作用域里运行（证明它没有外层依赖）', () => {
  const startAudio = rebuild('startAudio');
  const player = makePlayer({ seconds: 0 });
  const status = startAudio(player.video, player.root);
  assert.equal(status, 'ready');
  assert.ok(player.processor, '必须建立起采样节点');
});

test('readAudio 能在纯净作用域里运行（证明它没有外层依赖）', () => {
  const readAudio = rebuild('readAudio');
  assert.equal(typeof readAudio, 'function');
  // with no buffer it must quietly return null instead of throwing
  assert.equal(readAudio({ defaultView: {} }, 0, 10, false), null);
});

/* ------------------------------------------------------------------ */
/* Behavior: buffering, intervals, and silence                                            */
/* ------------------------------------------------------------------ */

test('采到的音频带上真实播放区间，不是采样请求的窗口', () => {
  const startAudio = rebuild('startAudio');
  const readAudio = rebuild('readAudio');
  const player = makePlayer();
  startAudio(player.video, player.root);
  feed(player, { from: 0, to: 12 });

  // Request [0, 45], although only 12 seconds were actually captured.
  const audio = readAudio(player.root, 0, 45, false);
  assert.ok(audio, '有声音时必须返回音频');
  assert.equal(audio.sampleRate, 16000);
  assert.ok(audio.startMs <= 200, `起点应贴近 0，实得 ${audio.startMs}`);
  assert.ok(audio.endMs >= 11000 && audio.endMs <= 12500, `终点应按真实样本收缩，实得 ${audio.endMs}`);
  assert.ok(audio.pcmBase64.length > 0, 'PCM 必须被编码出来');
  // The sample count must match the interval; this verifies that timestamps are derived from captured samples.
  assert.equal(audio.sampleCount, Math.round((audio.endMs - audio.startMs) / 1000 * 16000));
});

test('缓冲区上限保护：只保留最近 90 秒，不无限增长', () => {
  const startAudio = rebuild('startAudio');
  const readAudio = rebuild('readAudio');
  const player = makePlayer();
  startAudio(player.video, player.root);
  // Inject 120 seconds of samples using virtual time, with no real waiting.
  feed(player, { from: 0, to: 120, blockSeconds: 0.512 });
  const audio = readAudio(player.root, 0, 120, false);
  assert.ok(audio);
  const coveredSeconds = (audio.endMs - audio.startMs) / 1000;
  assert.ok(coveredSeconds <= 91, `最多保留 90 秒，实得 ${coveredSeconds.toFixed(1)} 秒`);
  assert.ok(audio.startMs >= 29000, `早期样本应已被丢弃，起点实得 ${audio.startMs}`);
});

test('全静音不产生音频：避免白付一次 ASR 调用', () => {
  const startAudio = rebuild('startAudio');
  const readAudio = rebuild('readAudio');
  const player = makePlayer();
  startAudio(player.video, player.root);
  feed(player, { from: 0, to: 5, amplitude: 0.001 });
  assert.equal(readAudio(player.root, 0, 5, false), null);
});

test('`reset` must stop capture and clear the buffer when switching parts or seeking.', () => {
  const startAudio = rebuild('startAudio');
  const readAudio = rebuild('readAudio');
  const player = makePlayer();
  startAudio(player.video, player.root);
  feed(player, { from: 0, to: 3 });
  assert.ok(readAudio(player.root, 0, 3, false), '先要有音频');
  assert.equal(readAudio(player.root, 0, 0, true), null, 'reset 返回 null');
  assert.equal(readAudio(player.root, 0, 3, false), null, 'reset 之后不应还有旧音频');
});

test('Blocks captured while paused or seeking must not enter the buffer, or the timeline would drift.', () => {
  const startAudio = rebuild('startAudio');
  const readAudio = rebuild('readAudio');
  const player = makePlayer();
  startAudio(player.video, player.root);
  feed(player, { from: 0, to: 4 });
  const before = readAudio(player.root, 0, 4, false);

  // Continue injecting samples while paused; these blocks must be discarded.
  player.video.paused = true;
  feed(player, { from: 4, to: 20 });
  player.video.paused = false;
  const after = readAudio(player.root, 0, 20, false);

  assert.equal(after.endMs, before.endMs, '暂停期间的块不得进入缓冲区');
});

test('同一 video 重复 startAudio 复用现有采集，不重复建流', () => {
  const startAudio = rebuild('startAudio');
  const player = makePlayer();
  const first = startAudio(player.video, player.root);
  const processor = player.processor;
  const second = startAudio(player.video, player.root);
  assert.equal(first, 'ready');
  assert.equal(second, 'ready');
  assert.equal(player.processor, processor, '不得重建采样节点');
});

test('Return `no-track` explicitly when no audio track exists, rather than silently producing empty audio.', () => {
  const startAudio = rebuild('startAudio');
  const video = {
    paused: false, seeking: false, ended: false, currentTime: 0,
    captureStream: () => ({ getAudioTracks: () => [], getVideoTracks: () => [] }),
  };
  const root = { ownerDocument: { defaultView: {} } };
  Object.defineProperty(video, 'ownerDocument', { value: root.ownerDocument });
  assert.equal(startAudio(video, root), 'no-track');
});

test('Return `unavailable` when `captureStream` is unavailable, an inherent limitation of cross-origin audio capture.', () => {
  const startAudio = rebuild('startAudio');
  const video = { captureStream: undefined };
  const root = { ownerDocument: { defaultView: {} } };
  Object.defineProperty(video, 'ownerDocument', { value: root.ownerDocument });
  assert.equal(startAudio(video, root), 'unavailable');
});
