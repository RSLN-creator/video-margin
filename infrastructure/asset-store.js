'use strict';

/**
 * 资源存储：截图与音频先落盘，Markdown 才能引用。
 *
 * 这个模块是什么：把证据二进制写入库内附件目录，返回路径与 SHA256；
 * 以及存储配额检查。
 *
 * 关键数据流：EvidenceBundle 的 frame.dataUrl → save() → { path, sha256 }
 * → Markdown 引用 ![[path]]。落盘失败则不允许插入图片链接。
 *
 * 不可违反的约束：
 *   - 先写成功再返回；失败抛错，调用方不得使用未落盘的路径。
 *   - 同名文件按内容哈希去重，重复保存不产生副本。
 *   - 配额达到 80% 警告、达到上限停止新增大文件，明确告知，不假装可靠。
 */

const { createHash } = require('node:crypto');

const DEFAULT_QUOTA_BYTES = 512 * 1024 * 1024;
const WARN_RATIO = 0.8;

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

/** data:image/png;base64,... → { mime, buffer } */
function decodeDataUrl(dataUrl) {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(String(dataUrl || ''));
  if (!match) throw new Error('不是合法的 base64 data URL');
  return { mime: match[1], buffer: Buffer.from(match[2], 'base64') };
}

const EXT_BY_MIME = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
});

class AssetStore {
  /**
   * @param {object} deps
   * @param {(dir:string) => Promise<boolean>} deps.exists
   * @param {(dir:string) => Promise<void>} deps.mkdir
   * @param {(path:string, buffer:Buffer) => Promise<void>} deps.writeBinary
   * @param {() => Promise<number>} deps.usedBytes 当前占用字节数
   * @param {string} deps.baseDir 附件根目录（库内相对路径）
   * @param {number} [deps.quotaBytes]
   */
  constructor({ exists, mkdir, writeBinary, readBinary = null, usedBytes, baseDir, quotaBytes = DEFAULT_QUOTA_BYTES }) {
    this.exists = exists;
    this.mkdir = mkdir;
    this.writeBinary = writeBinary;
    // 读二进制是转写用的：音频落盘之后要能被读回来送去 ASR。
    // 不给也行——那时转写会明确报"读不到音频"，而不是假装转过。
    this.readBinary = readBinary;
    this.usedBytes = usedBytes;
    this.baseDir = String(baseDir || 'Video Notes/_assets').replace(/\/+$/, '');
    this.quotaBytes = quotaBytes;
    this.written = new Map();
    this.savedAssets = new Set();
  }

  /**
   * 按库内路径读回二进制。
   *
   * 只用于"已落盘的证据"（音频转写、重试时回读帧），不做存在性兜底：
   * 文件不在就返回 null，让调用方去判断是"证据缺失"还是"还没生成"。
   */
  async readBytes(path) {
    if (typeof this.readBinary !== 'function') return null;
    if (!(await this.exists(path))) return null;
    return this.readBinary(path);
  }

  /** 证据文件是否仍在磁盘上。恢复流程用它确认 bundle 未失效。 */
  async has(path) {
    return Boolean(await this.exists(path));
  }

  async ensureDir(dir) {
    const parts = String(dir).split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!(await this.exists(current))) await this.mkdir(current);
    }
  }

  /**
   * 写入一帧。返回库内相对路径、资产 ID 与证据事件 ID。
   *
   * 两种身份必须分开（不可合并）：
   *   - assetId 由内容哈希决定，同一画面复用同一个文件；
   *   - evidenceId 由时间点决定，同一画面在 02:00 和 02:30 是两次不同的课堂证据。
   * 合并两者会导致复习时跳到错误时间点、模型看到的时间与图片不对应。
   */
  async saveFrame({ courseKey, atMs, dataUrl }) {
    const { mime, buffer } = decodeDataUrl(dataUrl);
    const ext = EXT_BY_MIME[mime];
    if (!ext) throw new Error(`不支持的图片格式：${mime}`);

    const digest = sha256(buffer);
    const assetId = `sha256-${digest.slice(0, 16)}`;
    const evidenceId = `evidence-frame-${atMs}`;
    const assetKey = `${courseKey}:${digest}`;
    // 同一课程 + 同一内容 + 同一时间点，重复保存直接复用
    const memoKey = `${assetKey}:${atMs}`;
    if (this.written.has(memoKey)) return this.written.get(memoKey);

    const used = await this.usedBytes();
    if (used + buffer.length > this.quotaBytes) {
      const err = new Error(`附件存储已达上限（${Math.round(this.quotaBytes / 1048576)} MB），本段截图未保存`);
      err.code = 'QUOTA_EXCEEDED';
      throw err;
    }

    const dir = `${this.baseDir}/${courseKey}`;
    await this.ensureDir(dir);
    // 文件名按内容哈希命名：同画面不同时间点复用同一文件，不产生副本
    const path = `${dir}/${assetId}.${ext}`;
    if (!this.savedAssets.has(path)) {
      await this.writeBinary(path, buffer);
      this.savedAssets.add(path);
    }

    const result = { evidenceId, assetId, atMs, path, sha256: digest, bytes: buffer.length };
    this.written.set(memoKey, result);
    return result;
  }

  /**
   * 写入一段音频。
   *
   * 命名带时间区间而不是内容哈希：同一段重播会得到几乎相同但毫秒不同的音频，
   * 按哈希命名会堆积几乎一样的文件；按区间命名则天然对齐"这段是哪个播放位置"，
   * 也让用户能一眼看出附件对应视频的哪一分钟。
   *
   * 同一路径重复写入直接跳过：崩溃后重试不该产生第二份同区间音频。
   */
  async saveAudio({ courseKey, startMs, endMs, buffer, mime = 'audio/wav' }) {
    const ext = EXT_BY_MIME[mime] || 'wav';
    const digest = sha256(buffer);
    const dir = `${this.baseDir}/${courseKey}`;
    const path = `${dir}/audio-${startMs}-${endMs}.${ext}`;
    if (this.savedAssets.has(path)) return { path, sha256: digest, bytes: buffer.length, reused: true };

    const used = await this.usedBytes();
    if (used + buffer.length > this.quotaBytes) {
      const err = new Error(`附件存储已达上限（${Math.round(this.quotaBytes / 1048576)} MB），本段音频未保存`);
      err.code = 'QUOTA_EXCEEDED';
      throw err;
    }
    await this.ensureDir(dir);
    await this.writeBinary(path, buffer);
    this.savedAssets.add(path);
    return { path, sha256: digest, bytes: buffer.length };
  }

  /** 配额状态：给 UI 用。ratio >= 0.8 时提示，>= 1 时拒绝新增。 */
  async quotaStatus() {
    const used = await this.usedBytes();
    const ratio = this.quotaBytes > 0 ? used / this.quotaBytes : 0;
    return {
      usedBytes: used,
      quotaBytes: this.quotaBytes,
      ratio,
      level: ratio >= 1 ? 'exceeded' : ratio >= WARN_RATIO ? 'warning' : 'ok',
    };
  }
}

module.exports = { AssetStore, decodeDataUrl, sha256, DEFAULT_QUOTA_BYTES, WARN_RATIO };
