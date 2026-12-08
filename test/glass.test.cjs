'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { glassRefractionProfile, refractRimPixels } = require('../glass');

test('glass refraction stays within a bounded rim for toolbar and panel geometry', () => {
  const toolbar = glassRefractionProfile(420, 56);
  const panel = glassRefractionProfile(320, 220);
  assert.ok(toolbar.band >= 1 && toolbar.band <= 18);
  assert.ok(toolbar.maxShift >= 1 && toolbar.maxShift <= 8);
  assert.ok(panel.band >= toolbar.band);
  assert.ok(panel.maxShift >= toolbar.maxShift);
});

test('glass refraction scales with the shortest side rather than the long side', () => {
  const wide = glassRefractionProfile(1000, 60);
  const narrower = glassRefractionProfile(1000, 30);
  assert.ok(narrower.band <= wide.band);
  assert.ok(narrower.maxShift <= wide.maxShift);
});

test('invalid or tiny glass geometry returns an empty refraction profile', () => {
  assert.deepEqual(glassRefractionProfile(0, 40), { band: 0, maxShift: 0 });
  assert.deepEqual(glassRefractionProfile(Number.NaN, 40), { band: 0, maxShift: 0 });
  assert.deepEqual(glassRefractionProfile(3, 100), { band: 0, maxShift: 0 });
});

test('rim refraction modifies edge pixels while leaving the live center transparent', () => {
  const width = 20, height = 12;
  const source = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < source.length; i += 4) {
    source[i] = 40;
    source[i + 1] = 80;
    source[i + 2] = 120;
    source[i + 3] = 255;
  }
  const output = refractRimPixels(source, width, height, { band: 3, maxShift: 2 });
  const edge = 0;
  const center = ((height >> 1) * width + (width >> 1)) * 4;
  assert.ok(output[edge + 3] > 0, 'the edge has refracted pixels');
  assert.equal(output[center + 3], 0, 'the center stays transparent');
});

test('invalid pixel buffers are rejected without allocating a malformed output', () => {
  assert.equal(refractRimPixels(new Uint8ClampedArray(4), 20, 20, { band: 2, maxShift: 1 }).length, 0);
});
