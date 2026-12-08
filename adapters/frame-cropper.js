'use strict';

/**
 * 裁剪适配器：把"归一化区域"变成一张真实可落盘的图片字节。
 *
 * 这个模块是什么：`application/visual-asset-coordinator.js` 要的 `cropper.crop()`
 * 的唯一实现。它把「一帧字节 + 像素矩形」变成「裁好的图片字节 + 真实 MIME」。
 *
 * 关键数据流：
 *   {buffer, rect, mime}
 *     → 优先用注入的平台解码能力（Obsidian 的 canvas，能解 JPEG/PNG/WebP）
 *     → 没有注入时走内置纯 JS PNG 解码（Node 侧与测试可用，无第三方依赖）
 *     → 按 rect 取像素 → 编码 PNG → 返回 {buffer, mime:'image/png'}
 *
 * 不可违反的约束：
 *   - **解码失败必须报错，不得返回原图**。返回原图会让"裁剪失败"变成
 *     "裁出来是一整帧"，而调用方无法区分，最终把整屏截图当成示意图写进笔记。
 *   - 矩形必须夹在图片范围内：越界像素在 canvas 上表现为透明/黑边，
 *     在纯 JS 里表现为越界读写。夹取后若已无有效区域，报错而不是裁出 0×0。
 *   - 只支持能被 `asset-store.sniffImageMime` 认出的格式；不产出动图。
 *   - 输出统一为 PNG：裁剪后的图要无损保留细笔划（公式、线稿），
 *     JPEG 在文字边缘会产生振铃，二次压缩后更明显。
 *   - 平台能力只接受**函数注入**，不接受 settings 里的函数引用：
 *     设置对象要能序列化，函数只能由适配器层创建后注入。
 */

const zlib = require('node:zlib');

/** 失败码。调用方据此决定"跳过这张"还是"整段视觉能力不可用"。 */
const CROP_CODE = Object.freeze({
  EMPTY_INPUT: 'EMPTY_INPUT',
  BAD_RECT: 'BAD_RECT',
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
  DECODE_FAILED: 'DECODE_FAILED',
  ENCODE_FAILED: 'ENCODE_FAILED',
});

/* ------------------------------------------------------------------ */
/* PNG 编解码（无第三方依赖）                                          */
/* ------------------------------------------------------------------ */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buffer) {
  // Node ≥ 20.15 自带 zlib.crc32；没有时用查表实现（结果一致）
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

/** 解 PNG 8 位真彩/灰度/VGA 到 RGBA。返回 null 表示不支持或数据损坏。 */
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
  // 只支持 8 位、非隔行：16 位与 Adam7 在帧截图里从不出现，硬支持反而增加出错面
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

/** RGBA → PNG（过滤器全 0，压缩级别 6）。 */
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
/* 裁剪                                                                */
/* ------------------------------------------------------------------ */

/** 把矩形夹进图片范围；夹完没面积就返回 null。 */
function clampRect(rect, width, height) {
  // 起点必须落在图内**且**矩形本身要覆盖到图内。
  // 只夹起点会漏掉"整个矩形都在图片右侧/下方"的情况：起点被夹到边界上，
  // 于是算出一个贴着边界的 1px 条带，调用方会把它当成合法裁剪结果。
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

/** 从 RGBA 里取子矩形，返回新的 RGBA 缓冲。 */
function cropRgba({ width, data }, rect) {
  const out = Buffer.alloc(rect.width * rect.height * 4);
  for (let y = 0; y < rect.height; y += 1) {
    const srcStart = ((rect.y + y) * width + rect.x) * 4;
    data.copy(out, y * rect.width * 4, srcStart, srcStart + rect.width * 4);
  }
  return { width: rect.width, height: rect.height, data: out };
}

/**
 * 创建裁剪器。
 *
 * @param {object} [options]
 * @param {(input:{buffer:Buffer,mime:string,rect:{x,y,width,height}}) => Promise<{width,height,data:Buffer}|null>} [options.decodeCrop]
 *   平台侧"解码并裁剪"能力（Obsidian 用 canvas 一次完成）。给了就走它，
 *   能覆盖 JPEG/WebP；不给就退回内置 PNG 解码。
 * @param {(input:{width,height,data:Buffer}) => Promise<Buffer>} [options.encode]
 *   平台侧编码能力（canvas.toBlob）。不给就用内置 PNG 编码。
 * @param {(error:Error, stage:string) => void} [options.onWarning]
 */
function createFrameCropper({ decodeCrop = null, encode = null, onWarning = null } = {}) {
  const warn = (error, stage) => {
    if (typeof onWarning === 'function') onWarning(error, stage);
  };

  /**
   * @param {object} input
   * @param {Buffer} input.buffer 原帧字节
   * @param {string} [input.mime] 原帧真实 MIME（由魔数嗅探得到）
   * @param {{x:number,y:number,width:number,height:number}} input.rect 像素矩形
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

    // ---- 平台路径：一次完成解码 + 裁剪，能解 JPEG/WebP ----
    if (typeof decodeCrop === 'function') {
      let decoded = null;
      try {
        // 先按原矩形试一次：平台侧拿到的是原图尺寸，越界由它自己夹
        decoded = await decodeCrop({ buffer, mime, rect });
      } catch (error) {
        // 平台能力自己坏了：报出去，然后**不**退回 PNG 解码——
        // 这里回退会让"canvas 不可用"变成"看起来正常但只支持 PNG"，
        // 用户遇到 JPEG 帧时仍然失败，却说不出原因。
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

    // ---- 内置路径：只支持 PNG，明确报不支持而不是猜 ----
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
