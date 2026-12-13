'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { dhashFromRgba, hammingDistance, isNearDuplicate } = require('../ai/image-fingerprint');

function sample(seed, width = 32, height = 32) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const value = seed === 'gradient' ? Math.round((x / width) * 255) : 255 - Math.round((x / width) * 255);
      rgba[i] = value;
      rgba[i + 1] = value;
      rgba[i + 2] = value;
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

function verticalBands(inverted = false, width = 32, height = 32) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const row = inverted ? height - 1 - y : y;
      const value = (x * 7 + row * 13) % 256;
      rgba[i] = value;
      rgba[i + 1] = value;
      rgba[i + 2] = value;
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

test('dHash：同一画面轻微噪声仍判近似，不同图案距离明显', () => {
  const a = dhashFromRgba(sample('gradient'), 32, 32);
  const b = dhashFromRgba(sample('gradient'), 32, 32);
  const noise = sample('gradient');
  for (let i = 0; i < noise.length; i += 4) { noise[i] = Math.min(255, noise[i] + 2); }
  const c = dhashFromRgba(noise, 32, 32);
  const checker = dhashFromRgba(sample('checker'), 32, 32);
  assert.ok(a && a.length === 16);
  assert.equal(a, b);
  assert.ok(isNearDuplicate(a, c));
  assert.ok(hammingDistance(a, checker) > 8);
});

test('dHash：输入不合法返回 null', () => {
  assert.equal(dhashFromRgba(null, 32, 32), null);
  assert.equal(dhashFromRgba(new Uint8ClampedArray(4), 1, 1), null);
});

test('dHash：垂直结构必须落入各自的行带，上下翻转不能判成同图', () => {
  const normal = dhashFromRgba(verticalBands(false), 32, 32);
  const inverted = dhashFromRgba(verticalBands(true), 32, 32);
  assert.ok(normal && inverted);
  assert.ok(hammingDistance(normal, inverted) > 8);
});
