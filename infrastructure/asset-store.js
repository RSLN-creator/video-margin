'use strict';

/**
 * Asset store: screenshots and audio land on disk first so Markdown can reference them.
 *
 * What this module is: writes evidence binaries into the vault attachment
 * directory and returns paths and SHA256; it also checks the storage quota.
 *
 * Key data flow: EvidenceBundle frame.dataUrl → save() → { path, sha256 }
 * → Markdown reference ![[path]]. If persistence fails, no image link may be inserted.
 *
 * Inviolable constraints:
 *   - Return only after a successful write; on failure throw, and callers must
 *     not use an unpersisted path.
 *   - Deduplicate same-name files by content hash; repeated saves produce no copies.
 *   - Warn at 80% of quota and stop adding large files at the limit; say so
 *     plainly instead of pretending reliability.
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
 * Determine the real image format from the byte header.
 *
 * A remote image's Content-Type comes from the server and can be anything
 * (including HTML served as image/png), so format validation must inspect magic
 * bytes and not trust the header. Null means "not a bitmap format we recognize".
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
  // GIF: GIF87a / GIF89a - recognized but not persistable (absent from
  // EXT_BY_MIME); return it so the caller can say "unsupported format" rather
  // than the inaccurate "corrupt file".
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
   * @param {() => Promise<number>} deps.usedBytes current used bytes
   * @param {string} deps.baseDir attachment root (vault-relative path)
   * @param {number} [deps.quotaBytes]
   */
  constructor({
    exists, mkdir, writeBinary, readBinary = null, listFiles = null, deleteFile = null,
    listDir = null, removePath = null, removeEmptyDir = null, usedBytes, baseDir, quotaBytes = DEFAULT_QUOTA_BYTES,
  }) {
    this.exists = exists;
    this.mkdir = mkdir;
    this.writeBinary = writeBinary;
    // Binary reads serve transcription: persisted audio must be readable again
    // for ASR. Optional - without it transcription reports "audio unreadable"
    // instead of pretending it was transcribed.
    this.readBinary = readBinary;
    this.listFiles = listFiles || listDir;
    this.deleteFile = deleteFile || removePath;
    this.removeEmptyDir = removeEmptyDir;
    this.pruneWarnings = [];
    this.usedBytes = usedBytes;
    this.baseDir = String(baseDir || 'Video Notes/_assets').replace(/\/+$/, '');
    this.quotaBytes = quotaBytes;
    this.written = new Map();
    this.savedAssets = new Set();
  }

  /**
   * Read binary content back by vault-relative path.
   *
   * Only for already-persisted evidence (audio transcription, frame re-reads on
   * retry); it does not paper over existence: a missing file returns null,
   * leaving the caller to decide between "evidence missing" and "not generated yet".
   */
  async readBytes(path) {
    if (typeof this.readBinary !== 'function') return null;
    if (!(await this.exists(path))) return null;
    return this.readBinary(path);
  }

  /** Whether the evidence file is still on disk. Recovery uses this to confirm a bundle is still valid. */
  async has(path) {
    return Boolean(await this.exists(path));
  }

  async listCourseAssets(courseKey) {
    const courseDir = this.courseDirectory(courseKey);
    if (typeof this.listFiles !== 'function') return [];
    const files = await this.listFiles(courseDir);
    const list = Array.isArray(files) ? files : (Array.isArray(files?.files) ? files.files : []);
    return list.map((file) => String(file || '').replace(/\\/g, '/'))
      .filter((file) => file.startsWith(`${courseDir}/`));
  }

  async removeAssets(paths, courseKey) {
    const courseDir = this.courseDirectory(courseKey);
    if (typeof this.deleteFile !== 'function') throw new Error('附件存储不支持删除课程文件');
    const removed = [];
    const failed = [];
    for (const candidate of [...new Set(Array.isArray(paths) ? paths : [])]) {
      const normalized = String(candidate || '').replace(/\\/g, '/');
      const relative = normalized.startsWith(`${courseDir}/`) ? normalized.slice(courseDir.length + 1) : '';
      if (!relative || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
        failed.push({ path: candidate, reason: '路径不属于当前课程附件目录' });
        continue;
      }
      try {
        if (await this.exists(normalized)) await this.deleteFile(normalized);
        this.savedAssets.delete(normalized);
        for (const [memoKey, asset] of this.written) {
          if (asset?.path === normalized) this.written.delete(memoKey);
        }
        removed.push(normalized);
      } catch (error) {
        failed.push({ path: normalized, reason: error?.message || String(error) });
      }
    }
    return { removed, failed };
  }

  /** Best-effort removal of an empty course directory and an empty asset root. */
  async pruneEmptyCourseDir(courseKey) {
    if (typeof this.removeEmptyDir !== 'function') return false;
    try {
      const removed = await this.removeEmptyDir(this.courseDirectory(courseKey));
      if (!removed) return false;
      if (await this.exists(this.baseDir)) await this.removeEmptyDir(this.baseDir);
      return true;
    } catch (error) {
      this.pruneWarnings.push({ courseKey, reason: error?.message || String(error) });
      if (this.pruneWarnings.length > 20) this.pruneWarnings.shift();
      return false;
    }
  }

  courseDirectory(courseKey) {
    const key = String(courseKey || '');
    if (!key || key === '.' || key === '..' || /[\\/]/.test(key)) {
      throw new Error('课程附件身份必须是单层目录名');
    }
    return `${this.baseDir}/${key}`;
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
   * Write one frame. Returns the vault-relative path, asset ID, and evidence event ID.
   *
   * The two identities must stay separate (never merged):
   *   - assetId comes from the content hash, so the same frame reuses one file;
   *   - evidenceId comes from the timestamp, so the same frame at 02:00 and
   *     02:30 is two distinct pieces of classroom evidence.
   * Merging them makes review jump to the wrong timestamp and shows the model a
   * time that does not match the image.
   */
  async saveFrame({ courseKey, atMs, dataUrl }) {
    const { mime, buffer } = decodeDataUrl(dataUrl);
    const ext = EXT_BY_MIME[mime];
    if (!ext) throw new Error(`不支持的图片格式：${mime}`);

    const digest = sha256(buffer);
    const assetId = `sha256-${digest.slice(0, 16)}`;
    const evidenceId = `evidence-frame-${atMs}`;
    const assetKey = `${courseKey}:${digest}`;
    // Same course + same content + same timestamp: a repeat save reuses the result directly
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
    // Name files by content hash: the same frame at different timestamps reuses one file, with no copies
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
   * Write one audio segment.
   *
   * The name carries the time range instead of a content hash: replaying the
   * same segment yields nearly identical audio with different milliseconds, so
   * hash-based names would pile up near-duplicates; range-based names line up
   * with "which playback position this segment is", and let users see at a
   * glance which minute of the video an attachment corresponds to.
   *
   * The path includes the content hash: a retry of the same capture reuses the
   * file, and different captures of the same range do not overwrite each other.
   */
  async saveAudio({ courseKey, startMs, endMs, buffer, mime = 'audio/wav' }) {
    const ext = EXT_BY_MIME[mime] || 'wav';
    const digest = sha256(buffer);
    const dir = `${this.baseDir}/${courseKey}`;
    const path = `${dir}/audio-${startMs}-${endMs}-${digest}.${ext}`;
    if (await this.exists(path)) {
      const existing = typeof this.readBinary === 'function' ? await this.readBinary(path) : null;
      if (existing && sha256(existing) === digest) {
        this.savedAssets.add(path);
        return { path, sha256: digest, bytes: existing.length, reused: true };
      }
      await this.writeBinary(path, buffer);
      this.savedAssets.add(path);
      return { path, sha256: digest, bytes: buffer.length, reused: true };
    }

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
   * Write one "already cropped image" (Q2 video crop / Q3 external image).
   *
   * The only difference from saveFrame is identity:
   *   - saveFrame derives evidenceId from the timestamp, and one timestamp can
   *     hold only one image (the full frame);
   *   - here one timestamp can hold several images (different crops of the same
   *     frame), so visualId is required and the asset name cannot be time-only,
   *     or the images overwrite each other.
   *
   * Files are still named by content hash: two crops that happen to be identical
   * (for example the same board captured twice) are stored once, but their
   * visualIds and note positions differ, so their identities must not be merged.
   *
   * @param {object} input
   * @param {string} input.courseKey vault subdirectory, same scheme as full-frame screenshots
   * @param {string} input.visualId stable identity of the crop/image source
   * @param {Buffer} input.buffer bytes of the already cropped image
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
    // The memo key must include visualId: when two candidates reference the same
    // bytes, each must get its own result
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

  /** Quota status for the UI. Warn when ratio >= 0.8; reject new writes when ratio >= 1. */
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
