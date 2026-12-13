'use strict';

/**
 * Asset storage: persist screenshots and audio before Markdown is allowed to reference them.
 *
 * This module writes evidence bytes to the vault's attachment directory and returns the path and SHA-256 hash;
 * it also enforces storage quotas.
 *
 * Data flow: EvidenceBundle frame.dataUrl -> save() -> { path, sha256 }
 * -> Markdown link ![[path]]. Do not insert an image link when persistence fails.
 *
 * Invariants:
 * - Return only after a successful write; throw on failure and never let callers use a path that was not persisted.
 * - Deduplicate same-name content by hash; repeated saves must not create copies.
 * - Warn at 80% quota and reject new large files at the hard limit. Report the condition instead of pretending storage is reliable.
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

/**
 * Detect the actual image format from its byte signature.
 *
 * Content-Type for external images is supplied by the server and may be arbitrary (for example, image/png may accompany an HTML body),
 * so format validation must inspect magic bytes rather than trust the header. Return null for an unsupported bitmap format.
 */
function sniffImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  // WebP: RIFF....WEBP
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  // GIF87a/GIF89a signatures are recognized, but GIF is not persisted because EXT_BY_MIME has no mapping;
  // return the format so callers can report "unsupported format" rather than incorrectly reporting file corruption.
  if (buffer.toString('latin1', 0, 6) === 'GIF87a' || buffer.toString('latin1', 0, 6) === 'GIF89a') {
    return 'image/gif';
  }
  return null;
}

class AssetStore {
  /**
   * @param {object} deps
   * @param {(dir:string) => Promise<boolean>} deps.exists
   * @param {(dir:string) => Promise<void>} deps.mkdir
   * @param {(path:string, buffer:Buffer) => Promise<void>} deps.writeBinary
   * @param {() => Promise<number>} deps.usedBytes Callback returning the current number of occupied bytes.
   * @param {string} deps.baseDir Vault-relative attachment root directory.
   * @param {number} [deps.quotaBytes]
   */
  constructor({ exists, mkdir, writeBinary, readBinary = null, usedBytes, baseDir, quotaBytes = DEFAULT_QUOTA_BYTES }) {
    this.exists = exists;
    this.mkdir = mkdir;
    this.writeBinary = writeBinary;
    // Binary reads support transcription: persisted audio must be readable again before it can be sent to ASR.
    // The read function is optional; without it, transcription must report that audio is unavailable rather than pretending it ran.
    this.readBinary = readBinary;
    this.usedBytes = usedBytes;
    this.baseDir = String(baseDir || 'Video Notes/_assets').replace(/\/+$/, '');
    this.quotaBytes = quotaBytes;
    this.written = new Map();
    this.savedAssets = new Set();
  }

  /**
   * Read persisted bytes back using a vault-relative path.
   *
   * Use only for persisted evidence (audio transcription or re-reading a frame during retry); do not synthesize a fallback:
   * return null when the file is absent so the caller can distinguish missing evidence from evidence that has not been generated.
   */
  async readBytes(path) {
    if (typeof this.readBinary !== 'function') return null;
    if (!(await this.exists(path))) return null;
    return this.readBinary(path);
  }

  /** Check whether an evidence file still exists on disk; recovery uses this to confirm that the bundle remains valid. */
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
   * Persist one frame and return its vault-relative path, asset ID, and evidence-event ID.
   *
   * Keep the two identities separate; they must not be merged:
   * - assetId is content-hash based, so the same image reuses one file.
   * - evidenceId is timestamp based; the same image at 02:00 and 02:30 represents two different classroom observations.
   * Merging them would make review links jump to the wrong time and desynchronize timestamps from the images shown to the model.
   */
  async saveFrame({ courseKey, atMs, dataUrl }) {
    const { mime, buffer } = decodeDataUrl(dataUrl);
    const ext = EXT_BY_MIME[mime];
    if (!ext) throw new Error(`不支持的图片格式：${mime}`);

    const digest = sha256(buffer);
    const assetId = `sha256-${digest.slice(0, 16)}`;
    const evidenceId = `evidence-frame-${atMs}`;
    const assetKey = `${courseKey}:${digest}`;
    // Reuse an existing file when course, content, and timestamp are all identical.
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
    // Name files by content hash so the same image at different timestamps reuses one file without creating duplicates.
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
   * Persist one audio segment.
   *
   * Use the time interval rather than the content hash in the filename. Replaying the same segment produces nearly identical audio with slightly different sample boundaries,
   * so hash-based names would accumulate near-duplicate files. Interval-based names preserve the playback location,
   * and let users see which part of the video an attachment belongs to.
   *
   * Skip a repeated write to the same path; retrying after a crash must not create a second audio file for the same interval.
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

  /**
   * Persist an already-cropped image (Q2 video crop or Q3 external image).
   *
   * The difference from saveFrame is the identity model:
   * - saveFrame derives evidenceId from the timestamp, so only one full-frame image exists at a given time.
   * - Multiple crops may exist at the same timestamp, so this method requires visualId,
   *   and filenames cannot use only the timestamp or the crops would overwrite one another.
   *
   * Files are still named by content hash. Identical crop results (for example, the same board region cropped twice) are stored once,
   * but their visualIds and note positions remain distinct, so their asset identities must not be merged.
   *
   * @param {object} input
   * @param {string} input.courseKey Vault-relative subdirectory, using the same scheme as full-frame captures.
   * @param {string} input.visualId Stable identity for the crop or image source.
   * @param {Buffer} input.buffer Cropped image bytes.
   * @param {string} input.mime image/png | image/jpeg | image/webp
   * @returns {Promise<{assetId:string,path:string,sha256:string,bytes:number,reused:boolean}>}
   */
  async saveVisual({ courseKey, visualId, buffer, mime = 'image/png' }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error('视觉资产字节为空，拒绝落盘');
    }
    const ext = EXT_BY_MIME[mime];
    if (!ext) throw new Error(`不支持的图片格式：${mime}`);

    const digest = sha256(buffer);
    const assetId = `sha256-${digest.slice(0, 16)}`;
    const dir = `${this.baseDir}/${courseKey}`;
    const path = `${dir}/${assetId}.${ext}`;
    // Include visualId in the memo key so two candidates referencing identical bytes still receive distinct results.
    const memoKey = `visual:${courseKey}:${visualId}:${digest}`;
    if (this.written.has(memoKey)) return this.written.get(memoKey);

    const used = await this.usedBytes();
    if (used + buffer.length > this.quotaBytes) {
      const err = new Error(`附件存储已达上限（${Math.round(this.quotaBytes / 1048576)} MB），本张图片未保存`);
      err.code = 'QUOTA_EXCEEDED';
      throw err;
    }

    await this.ensureDir(dir);
    const existed = this.savedAssets.has(path);
    if (!existed) {
      await this.writeBinary(path, buffer);
      this.savedAssets.add(path);
    }
    const result = {
      visualId, assetId, path, sha256: digest, bytes: buffer.length, mime, reused: existed,
    };
    this.written.set(memoKey, result);
    return result;
  }

  /** Quota status for the UI: warn at ratio >= 0.8 and reject new writes at ratio >= 1. */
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

module.exports = { AssetStore, decodeDataUrl, sha256, sniffImageMime, DEFAULT_QUOTA_BYTES, WARN_RATIO };
