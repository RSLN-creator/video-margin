'use strict';

/**
 * Frame-cropping adapter: convert a normalized region into image bytes that can be
 * safely persisted.
 *
 * This is the sole implementation of the `cropper.crop()` dependency required by
 * `application/visual-asset-coordinator.js`. It converts frame bytes and a pixel
 * rectangle into cropped image bytes with a verified MIME type.
 *
 * Data flow:
 *   { buffer, rect, mime }
 *     -> use injected platform decoding first (Obsidian canvas supports JPEG/PNG/WebP)
 *     -> otherwise use the built-in pure-JavaScript PNG decoder
 *     -> crop pixels and encode PNG
 *     -> { buffer, mime: 'image/png' }
 *
 * Invariants:
 * - Decoding failures must throw; never return the original frame as a crop. Doing so
 *   would disguise a failed crop as a successful full-frame result.
 * - Clamp rectangles to image bounds. Reject rectangles with no remaining area rather
 *   than returning an empty crop.
 * - Accept only formats recognized by asset-store.sniffImageMime; animated formats
 *   are not produced.
 * - Always encode PNG to preserve fine strokes such as formulas and line art. JPEG
 *   ringing artifacts are especially visible after a second compression.
 * - Inject platform capabilities as functions at runtime. Never store function
 *   references in settings, which must remain serializable.
 */

const zlib = require('node:zlib');

/** Failure codes used by callers to decide whether to skip one image or disable visual processing for the segment. */
const CROP_CODE = Object.freeze({
  EMPTY_INPUT: 'EMPTY_INPUT',
  BAD_RECT: 'BAD_RECT',
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
  DECODE_FAILED: 'DECODE_FAILED',
  ENCODE_FAILED: 'ENCODE_FAILED',
});

/* ------------------------------------------------------------------ */
/* PNG encoding and decoding (no third-party dependencies) */
/* ------------------------------------------------------------------ */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buffer) {
  // Node.js 20.15 and later provide zlib.crc32; use the lookup-table fallback on older versions (same result).
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buffer) >>> 0;
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'latin1');
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crcBuffer]);
}

/** Decode supported 8-bit PNG color types into RGBA; return null for unsupported or corrupt data. */
function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let offset = 8;
  let header = null;
  const idat = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) return null;
    const data = buffer.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (!header || !idat.length) return null;
  // Support only 8-bit, non-interlaced PNGs. 16-bit and Adam7 frames are not expected here.
  if (header.bitDepth !== 8 || header.interlace !== 0) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.colorType];
  if (!channels) return null;

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch (error) {
    return null;
  }
  const { width, height } = header;
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) return null;

  const pixels = Buffer.alloc(width * height * 4);
  const previous = Buffer.alloc(stride);
  const current = Buffer.alloc(stride);
  let cursor = 0;
  for (let y = 0; y < height; y += 1) {
    const filterType = raw[cursor];
    cursor += 1;
    raw.copy(current, 0, cursor, cursor + stride);
    cursor += stride;
    unfilterRow(filterType, current, previous, channels);
    for (let x = 0; x < width; x += 1) {
      const src = x * channels;
      const dst = (y * width + x) * 4;
      if (channels === 1) {
        pixels[dst] = current[src];
        pixels[dst + 1] = current[src];
        pixels[dst + 2] = current[src];
        pixels[dst + 3] = 255;
      } else if (channels === 2) {
        pixels[dst] = current[src];
        pixels[dst + 1] = current[src];
        pixels[dst + 2] = current[src];
        pixels[dst + 3] = current[src + 1];
      } else if (channels === 3) {
        pixels[dst] = current[src];
        pixels[dst + 1] = current[src + 1];
        pixels[dst + 2] = current[src + 2];
        pixels[dst + 3] = 255;
      } else {
        current.copy(pixels, dst, src, src + 4);
      }
    }
    current.copy(previous);
  }
  return { width, height, data: pixels };
}

function unfilterRow(filterType, current, previous, channels) {
  const length = current.length;
  switch (filterType) {
    case 1: // Sub
      for (let i = channels; i < length; i += 1) current[i] = (current[i] + current[i - channels]) & 0xff;
      break;
    case 2: // Up
      for (let i = 0; i < length; i += 1) current[i] = (current[i] + previous[i]) & 0xff;
      break;
    case 3: // Average
      for (let i = 0; i < length; i += 1) {
        const left = i >= channels ? current[i - channels] : 0;
        current[i] = (current[i] + ((left + previous[i]) >> 1)) & 0xff;
      }
      break;
    case 4: // Paeth
      for (let i = 0; i < length; i += 1) {
        const left = i >= channels ? current[i - channels] : 0;
        const up = previous[i];
        const upLeft = i >= channels ? previous[i - channels] : 0;
        current[i] = (current[i] + paeth(left, up, upLeft)) & 0xff;
      }
      break;
    default:
      break;
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Encode RGBA pixels as PNG using filter type 0 and compression level 6. */
function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ------------------------------------------------------------------ */
/* Cropping */
/* ------------------------------------------------------------------ */

/** Clamp a rectangle to the image bounds; return null when no area remains. */
function clampRect(rect, width, height) {
  // Require the original rectangle to overlap the image before clamping its origin.
  // Clamping only the origin would turn a rectangle fully outside the right or bottom
  // edge into a misleading one-pixel strip.
  const rawX = Number(rect?.x) || 0;
  const rawY = Number(rect?.y) || 0;
  const rawW = Number(rect?.width ?? rect?.w) || 0;
  const rawH = Number(rect?.height ?? rect?.h) || 0;
  if (rawX >= width || rawY >= height || rawX + rawW <= 0 || rawY + rawH <= 0) return null;

  const x = Math.max(0, Math.min(width - 1, Math.floor(rawX)));
  const y = Math.max(0, Math.min(height - 1, Math.floor(rawY)));
  const right = Math.min(width, Math.ceil(rawX + rawW));
  const bottom = Math.min(height, Math.ceil(rawY + rawH));
  const w = right - x;
  const h = bottom - y;
  if (w <= 0 || h <= 0) return null;
  return { x, y, width: w, height: h };
}

/** Copy a sub-rectangle from an RGBA image into a new buffer. */
function cropRgba({ width, data }, rect) {
  const out = Buffer.alloc(rect.width * rect.height * 4);
  for (let y = 0; y < rect.height; y += 1) {
    const srcStart = ((rect.y + y) * width + rect.x) * 4;
    data.copy(out, y * rect.width * 4, srcStart, srcStart + rect.width * 4);
  }
  return { width: rect.width, height: rect.height, data: out };
}

/**
 * Create a frame cropper.
 *
 * @param {object} [options]
 * @param {(input:{buffer:Buffer,mime:string,rect:{x,y,width,height}}) => Promise<{width,height,data:Buffer}|null>} [options.decodeCrop]
 *   Platform decode-and-crop capability (Obsidian uses canvas in one pass). When
 *   provided, this path supports JPEG/WebP; otherwise the built-in PNG decoder is used.
 * @param {(input:{width,height,data:Buffer}) => Promise<Buffer>} [options.encode]
 *   Platform encoder (for example, canvas.toBlob); defaults to the built-in PNG encoder.
 * @param {(error:Error, stage:string) => void} [options.onWarning]
 */
function createFrameCropper({ decodeCrop = null, encode = null, onWarning = null } = {}) {
  const warn = (error, stage) => {
    if (typeof onWarning === 'function') onWarning(error, stage);
  };

  /**
   * @param {object} input
   * @param {Buffer} input.buffer Original frame bytes
   * @param {string} [input.mime] Detected MIME type of the original frame
   * @param {{x:number,y:number,width:number,height:number}} input.rect Crop rectangle in pixels
   * @returns {Promise<{buffer:Buffer, mime:'image/png', crop:object}>}
   */
  async function crop({ buffer, mime = null, rect } = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      const error = new Error('帧字节为空，无法裁剪');
      error.code = CROP_CODE.EMPTY_INPUT;
      throw error;
    }
    if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)
      || !(Number(rect.width ?? rect.w) > 0) || !(Number(rect.height ?? rect.h) > 0)) {
      const error = new Error('裁剪矩形非法：需要有限的 x/y 与正的宽高');
      error.code = CROP_CODE.BAD_RECT;
      throw error;
    }

    // ---- Platform path: decode and crop in one pass, including JPEG/WebP ----
    if (typeof decodeCrop === 'function') {
      let decoded = null;
      try {
        // Pass the original rectangle first; the platform decoder knows the source dimensions and clamps internally.
        decoded = await decodeCrop({ buffer, mime, rect });
      } catch (error) {
        // Report platform failures and do not silently fall back to PNG decoding.
        // Such a fallback would hide an unavailable canvas capability and later fail
        // on JPEG frames with a misleadingly narrow format limitation.
        warn(error, 'decode-crop');
        const wrapped = new Error(`平台解码裁剪失败：${error?.message || error}`);
        wrapped.code = CROP_CODE.DECODE_FAILED;
        throw wrapped;
      }
      if (!decoded || !Number.isFinite(decoded.width) || !Number.isFinite(decoded.height)
        || !decoded.data || !decoded.data.length) {
        const error = new Error('平台解码裁剪没有返回有效像素');
        error.code = CROP_CODE.DECODE_FAILED;
        throw error;
      }
      let out;
      if (typeof encode === 'function') {
        try {
          out = await encode({ width: decoded.width, height: decoded.height, data: decoded.data });
        } catch (error) {
          warn(error, 'encode');
          const wrapped = new Error(`平台编码失败：${error?.message || error}`);
          wrapped.code = CROP_CODE.ENCODE_FAILED;
          throw wrapped;
        }
      } else {
        out = encodePng({ width: decoded.width, height: decoded.height, data: decoded.data });
      }
      if (!Buffer.isBuffer(out) || !out.length) {
        const error = new Error('编码结果为空');
        error.code = CROP_CODE.ENCODE_FAILED;
        throw error;
      }
      return { buffer: out, mime: 'image/png', crop: { x: 0, y: 0, width: decoded.width, height: decoded.height } };
    }

    // ---- Built-in path: PNG only; report unsupported formats explicitly ----
    const decoded = decodePng(buffer);
    if (!decoded) {
      const error = new Error(`${mime || '未知格式'} 帧需要平台解码能力才能裁剪（内置解码只支持 PNG）`);
      error.code = CROP_CODE.UNSUPPORTED_FORMAT;
      throw error;
    }
    const clamped = clampRect(rect, decoded.width, decoded.height);
    if (!clamped) {
      const error = new Error('裁剪矩形夹进图片后没有有效区域');
      error.code = CROP_CODE.BAD_RECT;
      throw error;
    }
    const cropped = cropRgba(decoded, clamped);
    return { buffer: encodePng(cropped), mime: 'image/png', crop: clamped };
  }

  return Object.freeze({ crop });
}

module.exports = {
  CROP_CODE,
  createFrameCropper,
  decodePng,
  encodePng,
  clampRect,
  cropRgba,
  crc32,
};
