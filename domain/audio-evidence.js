'use strict';

/**
 * 音频证据：把播放器采集到的 PCM 变成可落盘、可重放、可交给 ASR 的课堂证据。
 *
 * 这个模块是什么：纯函数集合——PCM 与 WAV 的相互转换、覆盖区间计算、静音判定。
 * 不碰播放器、不碰网络、不碰 Obsidian，因此可以离线穷举测试。
 *
 * 关键数据流：
 *   capture.js（播放器侧）→ { pcmBase64, sampleRate, startMs, endMs, seconds }
 *     ↓ decodePcmBase64()      Float32Array
 *     ↓ encodeWavPcm16()       WAV 字节 → AssetStore.saveAudio → bundle.audioPath
 *     ↓ model.asr()            文本 → EvidenceBundle.transcripts（带来源与区间）
 *
 * 不可违反的约束：
 *   - 音频**不是**"整段都录下来了"。环形缓冲只保留最近若干秒，所以转写覆盖的区间
 *     必须由实际样本推算（startMs / endMs），不得拿片段区间顶替——否则用户会以为
 *     整段讲解都被转写过，而实际只有末尾十几秒。
 *   - 只输出**区间级**时间戳。ASR 接口不返回词级时间，任何"逐词时间"都是编造的。
 *   - 不做降噪、增益、重采样：改变波形会让转写结果无法与播放位置对应，
 *     而"对应得上"正是这份证据唯一的用途。
 *   - WAV 编码全局只有这一份实现。legacy `logic.encodeWavPcm16` 也委托到这里，
 *     否则两套头部写法迟早漂移，并出现"同一段音频两个时长"的鬼故事。
 */

/** base64 → Float32Array。字节数不是 4 的倍数时截断到整样本，不抛错。 */
function decodePcmBase64(base64) {
  const text = String(base64 || '');
  if (!text) return new Float32Array(0);
  let bytes;
  if (typeof Buffer === 'function' && typeof Buffer.from === 'function') {
    const buf = Buffer.from(text, 'base64');
    // 复制到独立 ArrayBuffer：Node 的 Buffer 可能来自共享内存池，
    // 直接拿 buf.buffer 会连带邻接数据一起读进来。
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
 * Float32 声道 → 16bit PCM WAV。
 *
 * 多声道按最短的那一路对齐：短的那路被读完后停止写入，宁可少几毫秒，
 * 也不用补零造出一段"静音"——静音会被下游当成老师停顿。
 */
function encodeWavPcm16(channels, sampleRate) {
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

/** 播放器侧传回来的 base64 PCM → 可直接落盘的 WAV 字节。 */
function wavFromPcmBase64(base64, sampleRate) {
  return encodeWavPcm16([decodePcmBase64(base64)], sampleRate);
}

/**
 * 一段 PCM 是否值得送去转写。
 *
 * 阈值与 legacy 采集层一致（|x| > 0.012）：低于它基本是播放器静音或
 * 根本没接上音轨，送去只会拿到空文本并白付一次调用费。
 */
function hasAudibleSignal(pcm, threshold = 0.012) {
  if (!pcm || !pcm.length) return false;
  for (let i = 0; i < pcm.length; i += 1) {
    if (Math.abs(pcm[i]) > threshold) return true;
  }
  return false;
}

/**
 * 校验并规范化"音频覆盖区间"。
 *
 * 时长必须由样本数推算得出，不能相信上游报的数字：
 * 样本数 / 采样率才是这段音频**真实**能转写的时长。
 */
function audioRange({ startMs, endMs, sampleRate, sampleCount }) {
  const rate = Math.max(1, Math.round(Number(sampleRate) || 16000));
  const count = Math.max(0, Math.floor(Number(sampleCount) || 0));
  const derivedSeconds = count / rate;
  const start = Math.max(0, Math.round(Number(startMs) || 0));
  const reported = Math.max(0, Math.round(Number(endMs) || 0));
  // 上游区间与实际样本长度不一致时，以样本为准收缩：少说不如说错。
  const end = reported > start ? Math.min(reported, start + Math.round(derivedSeconds * 1000)) : start + Math.round(derivedSeconds * 1000);
  return { startMs: start, endMs: Math.max(start, end), durationMs: Math.max(0, end - start), sampleRate: rate };
}

module.exports = {
  decodePcmBase64,
  encodeWavPcm16,
  wavFromPcmBase64,
  hasAudibleSignal,
  audioRange,
};
