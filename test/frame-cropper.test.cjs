'use strict';

/**
 * Tests for the crop adapter.
 *
 * The focus is not simply whether an image can be cropped, but three failure semantics:
 *   - Decoding failure must throw instead of returning the original image; otherwise the full frame may be embedded in the note as if it were a diagram.
 *   - When only PNG is supported, report unsupported formats explicitly rather than making callers think the crop succeeded without changing the image.
 *   - Clamp out-of-bounds rectangles and throw if the clamped rectangle has no area.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  CROP_CODE,
  createFrameCropper,
  decodePng,
  encodePng,
  clampRect,
  cropRgba,
} = require('../adapters/frame-cropper');
const { sniffImageMime } = require('../infrastructure/asset-store');

/** Create an 8 × 4 gradient PNG with predictable pixel values for point-by-point verification. */
function samplePng(width = 8, height = 4) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      data[i] = (x * 30) % 256;
      data[i + 1] = (y * 60) % 256;
      data[i + 2] = 200;
      data[i + 3] = 255;
    }
  }
  return { buffer: encodePng({ width, height, data }), width, height, data };
}

test('PNG 编码与解码能往返，像素值逐点一致', () => {
  const { buffer, width, height, data } = samplePng();
  const decoded = decodePng(buffer);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual([...decoded.data], [...data]);
});

test('裁出的图能被 asset-store 的魔数嗅探认成 PNG', async () => {
  const { buffer } = samplePng(16, 8);
  const cropper = createFrameCropper();
  const out = await cropper.crop({ buffer, mime: 'image/png', rect: { x: 2, y: 1, width: 6, height: 4 } });

  assert.equal(out.mime, 'image/png');
  assert.equal(sniffImageMime(out.buffer), 'image/png');
  const decoded = decodePng(out.buffer);
  assert.equal(decoded.width, 6);
  assert.equal(decoded.height, 4);
});

test('裁剪结果取自正确位置（不是左上角复制）', async () => {
  const { buffer, data } = samplePng(8, 4);
  const cropper = createFrameCropper();
  const out = await cropper.crop({ buffer, mime: 'image/png', rect: { x: 4, y: 2, width: 2, height: 2 } });
  const decoded = decodePng(out.buffer);

  // The red channel at source pixel `(4, 2)` is `(4 * 30) % 256 = 120`.
  assert.equal(decoded.data[0], 120);
  assert.equal(decoded.data[0], data[(2 * 8 + 4) * 4]);
});

test('越界矩形被夹进图片范围，不裁出黑边或透明像素', async () => {
  const { buffer } = samplePng(8, 4);
  const cropper = createFrameCropper();
  const out = await cropper.crop({ buffer, mime: 'image/png', rect: { x: 6, y: 3, width: 100, height: 100 } });
  const decoded = decodePng(out.buffer);
  assert.equal(decoded.width, 2, '夹取后宽度应为剩余像素数');
  assert.equal(decoded.height, 1);
});

test('矩形完全在图片之外时报错，不产生 0×0 图片', async () => {
  const { buffer } = samplePng(8, 4);
  const cropper = createFrameCropper();
  await assert.rejects(
    () => cropper.crop({ buffer, mime: 'image/png', rect: { x: 100, y: 100, width: 10, height: 10 } }),
    (error) => error.code === CROP_CODE.BAD_RECT,
  );
});

test('空字节与非法矩形分别给出各自的失败码', async () => {
  const cropper = createFrameCropper();
  await assert.rejects(() => cropper.crop({ buffer: Buffer.alloc(0), rect: { x: 0, y: 0, width: 1, height: 1 } }),
    (error) => error.code === CROP_CODE.EMPTY_INPUT);
  const { buffer } = samplePng();
  await assert.rejects(() => cropper.crop({ buffer, rect: { x: 0, y: 0, width: 0, height: 1 } }),
    (error) => error.code === CROP_CODE.BAD_RECT);
  await assert.rejects(() => cropper.crop({ buffer, rect: { x: NaN, y: 0, width: 1, height: 1 } }),
    (error) => error.code === CROP_CODE.BAD_RECT);
});

test('非 PNG 在缺平台解码能力时明确报不支持，而不是返回原图', async () => {
  // This is a security boundary: returning the original image would disguise a crop failure as a successful full-frame crop,
  // causing a full-screen screenshot to be embedded as a diagram without the caller noticing.
  const jpegish = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
  const cropper = createFrameCropper();
  await assert.rejects(
    () => cropper.crop({ buffer: jpegish, mime: 'image/jpeg', rect: { x: 0, y: 0, width: 1, height: 1 } }),
    (error) => error.code === CROP_CODE.UNSUPPORTED_FORMAT && /平台解码能力/.test(error.message),
  );
});

test('提供平台解码能力时能裁 JPEG，并走平台编码', async () => {
  const decoded = { width: 5, height: 3, data: Buffer.alloc(60, 77) };
  const seen = [];
  const cropper = createFrameCropper({
    decodeCrop: async (input) => { seen.push(input); return decoded; },
    encode: async (input) => { seen.push(input); return encodePng(input); },
  });
  const out = await cropper.crop({
    buffer: Buffer.from('fake-jpeg'),
    mime: 'image/jpeg',
    rect: { x: 1, y: 1, width: 5, height: 3 },
  });
  assert.equal(seen.length, 2, '解码与编码各调用一次');
  assert.equal(seen[0].mime, 'image/jpeg');
  assert.equal(decodePng(out.buffer).width, 5);
});

test('平台解码能力抛错时明确失败，不悄悄退回内置 PNG 解码', async () => {
  // Falling back to built-in decoding would make a broken canvas appear to mean that only PNG is supported; when users encounter JPEG frames,
  // the operation would still fail without a clear explanation. Throw at the point of failure instead.
  const cropper = createFrameCropper({
    decodeCrop: async () => { throw new Error('canvas 不可用'); },
  });
  const { buffer } = samplePng();
  await assert.rejects(
    () => cropper.crop({ buffer, mime: 'image/png', rect: { x: 0, y: 0, width: 2, height: 2 } }),
    (error) => error.code === CROP_CODE.DECODE_FAILED && /canvas 不可用/.test(error.message),
  );
});

test('平台返回空像素时明确失败', async () => {
  const cropper = createFrameCropper({ decodeCrop: async () => null });
  const { buffer } = samplePng();
  await assert.rejects(
    () => cropper.crop({ buffer, mime: 'image/png', rect: { x: 0, y: 0, width: 2, height: 2 } }),
    (error) => error.code === CROP_CODE.DECODE_FAILED,
  );
});

test('clampRect 与 cropRgba 的边界行为', () => {
  // For an 8 × 4 image, clamp left/top overflow to zero and right/bottom overflow to the image boundary.
  assert.deepEqual(clampRect({ x: -5, y: -5, width: 10, height: 10 }, 8, 4), { x: 0, y: 0, width: 5, height: 4 });
  assert.deepEqual(clampRect({ x: 0, y: 0, width: 0, height: 3 }, 8, 4), null);
  assert.deepEqual(clampRect({ x: 7, y: 3, width: 1, height: 1 }, 8, 4), { x: 7, y: 3, width: 1, height: 1 });
  // If the entire rectangle is outside the image, return `null`; do not clamp it into a one-pixel strip along the edge.
  assert.deepEqual(clampRect({ x: 100, y: 100, width: 10, height: 10 }, 8, 4), null);
  assert.deepEqual(clampRect({ x: -100, y: 0, width: 10, height: 4 }, 8, 4), null);
  assert.deepEqual(clampRect({ x: 0, y: 100, width: 8, height: 4 }, 8, 4), null);

  const src = { width: 2, data: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]) };
  const out = cropRgba(src, { x: 1, y: 0, width: 1, height: 1 });
  assert.deepEqual([...out.data], [5, 6, 7, 8]);
  assert.equal(out.width, 1);
});
