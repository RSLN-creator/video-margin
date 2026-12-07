'use strict';

/**
 * 播放器侧取音函数的可序列化性与行为测试。
 *
 * 为什么需要这一组：`startAudio` 与 `readAudio` 不是普通模块函数，它们会被
 * `toString()` 序列化后通过 executeJavaScript 送进 B 站 webview 的 guest 上下文执行。
 * 在那一边，外层作用域**完全不存在**——任何对外部常量、外部辅助函数的引用
 * 都会变成 ReferenceError，而报错只会表现为"没有声音"，界面看起来一切正常。
 *
 * 因此这里用 `new Function` 从**源码文本**重建这两个函数并真实执行：
 *   - 能跑通 → 证明函数自包含（这比读代码断言"没有外层引用"更可靠）
 *   - 跑不通 → 说明有人引用了外层绑定，CI 立刻红灯
 *
 * 用假 DOM 与假 AudioContext，不依赖 Electron/Obsidian。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'capture.js'), 'utf8');

/** 从源码里切出某个顶层函数的完整文本。按花括号配对，不靠正则猜。 */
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

/** 在纯净作用域里重建函数：任何外层引用都会在这里立刻炸掉。 */
function rebuild(name) {
  const code = extractFunction(name);
  // 逐个建：一次建两个会让"互相依赖"也蒙混过关
  return new Function(`return (${code});`)();
}

/* ------------------------------------------------------------------ */
/* 假播放器环境                                                        */
/* ------------------------------------------------------------------ */

/**
 * 造一个可采集的 video + AudioContext。
 *
 * 假 AudioContext 直接暴露 processor，让测试能手动灌样本——
 * 这样不必等真实定时器，也不必依赖音频硬件。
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
    // startAudio 用 video.ownerDocument.defaultView 拿全局
    ownerDocument: { defaultView: { AudioContext: function () { return context; }, MediaStream: function (tracks) { this.tracks = tracks; } } },
  };
  Object.defineProperty(video, 'ownerDocument', { value: root.ownerDocument });
  return { video, root, context, chunks, get processor() { return processor; }, get chunksRef() { return chunks; } };
}

/** 模拟播放器持续采音：每块 duration 秒。 */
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
/* 自包含性：真正跑一遍，而不是读代码                                  */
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
  // 没有缓冲区时必须安静返回 null，而不是抛错
  assert.equal(readAudio({ defaultView: {} }, 0, 10, false), null);
});

/* ------------------------------------------------------------------ */
/* 行为：缓冲区、区间、静音                                            */
/* ------------------------------------------------------------------ */

test('采到的音频带上真实播放区间，不是采样请求的窗口', () => {
  const startAudio = rebuild('startAudio');
  const readAudio = rebuild('readAudio');
  const player = makePlayer();
  startAudio(player.video, player.root);
  feed(player, { from: 0, to: 12 });

  // 请求 [0, 45]，但实际只采到 12 秒
  const audio = readAudio(player.root, 0, 45, false);
  assert.ok(audio, '有声音时必须返回音频');
  assert.equal(audio.sampleRate, 16000);
  assert.ok(audio.startMs <= 200, `起点应贴近 0，实得 ${audio.startMs}`);
  assert.ok(audio.endMs >= 11000 && audio.endMs <= 12500, `终点应按真实样本收缩，实得 ${audio.endMs}`);
  assert.ok(audio.pcmBase64.length > 0, 'PCM 必须被编码出来');
  // 样本数必须与区间一致：这是"区间来自样本"的硬证据
  assert.equal(audio.sampleCount, Math.round((audio.endMs - audio.startMs) / 1000 * 16000));
});

test('缓冲区上限保护：只保留最近 90 秒，不无限增长', () => {
  const startAudio = rebuild('startAudio');
  const readAudio = rebuild('readAudio');
  const player = makePlayer();
  startAudio(player.video, player.root);
  // 灌 120 秒（虚拟时间，无真实等待）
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

test('reset 会关闭采集并清空缓冲区（换分P/跳播时必须这样做）', () => {
  const startAudio = rebuild('startAudio');
  const readAudio = rebuild('readAudio');
  const player = makePlayer();
  startAudio(player.video, player.root);
  feed(player, { from: 0, to: 3 });
  assert.ok(readAudio(player.root, 0, 3, false), '先要有音频');
  assert.equal(readAudio(player.root, 0, 0, true), null, 'reset 返回 null');
  assert.equal(readAudio(player.root, 0, 3, false), null, 'reset 之后不应还有旧音频');
});

test('暂停/跳播期间的块不入缓冲（否则时间轴会被拉长）', () => {
  const startAudio = rebuild('startAudio');
  const readAudio = rebuild('readAudio');
  const player = makePlayer();
  startAudio(player.video, player.root);
  feed(player, { from: 0, to: 4 });
  const before = readAudio(player.root, 0, 4, false);

  // 暂停后继续灌：这些块应被丢弃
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

test('没有音轨时明确返回 no-track，而不是静默空音频', () => {
  const startAudio = rebuild('startAudio');
  const video = {
    paused: false, seeking: false, ended: false, currentTime: 0,
    captureStream: () => ({ getAudioTracks: () => [], getVideoTracks: () => [] }),
  };
  const root = { ownerDocument: { defaultView: {} } };
  Object.defineProperty(video, 'ownerDocument', { value: root.ownerDocument });
  assert.equal(startAudio(video, root), 'no-track');
});

test('captureStream 不可用时返回 unavailable（跨源取音的固有限制）', () => {
  const startAudio = rebuild('startAudio');
  const video = { captureStream: undefined };
  const root = { ownerDocument: { defaultView: {} } };
  Object.defineProperty(video, 'ownerDocument', { value: root.ownerDocument });
  assert.equal(startAudio(video, root), 'unavailable');
});
