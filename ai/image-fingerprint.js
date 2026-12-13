'use strict';

/**
 * Image content fingerprint (dHash 8x8) that deduplicates one slide cropped by adjacent segments.
 *
 * Why not a file hash: two captures, or two encodes, differ in JPEG compression noise, so byte hashes
 * always differ. dHash stays stable under scaling, mild compression, and a few handwritten strokes,
 * and the Hamming distance still falls inside the same-page range.
 *
 * Pure computation only: an RGBA raster in, a 64-bit fingerprint out (stored as 16 hex characters).
 * It never touches disk, network, or Obsidian.
 */

const HASH_WIDTH = 9;
const HASH_HEIGHT = 8;

function toGrayGrid(rgba, width, height) {
  const gray = new Float32Array(width * height);
  for (let i = 0; i < gray.length; i += 1) {
    const base = i * 4;
    gray[i] = 0.299 * rgba[base] + 0.587 * rgba[base + 1] + 0.114 * rgba[base + 2];
  }
  return gray;
}

/**
 * Area-averages down to a 9x8 grey thumbnail, which resists compression noise better than
 * nearest-neighbour sampling.
 */
function resizeGray(gray, width, height, targetW, targetH) {
  const out = new Float32Array(targetW * targetH);
  for (let y = 0; y < targetH; y += 1) {
    const y0 = Math.floor((y * height) / targetH);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / targetH));
    for (let x = 0; x < targetW; x += 1) {
      const x0 = Math.floor((x * width) / targetW);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / targetW));
      let sum = 0;
      let count = 0;
      for (let yy = y0; yy < y1 && yy < height; yy += 1) {
        for (let xx = x0; xx < x1 && xx < width; xx += 1) {
          sum += gray[yy * width + xx];
          count += 1;
        }
      }
      out[y * targetW + x] = count ? sum / count : 0;
    }
  }
  return out;
}

/**
 * @param {Uint8ClampedArray|Uint8Array} rgba RGBA raster
 * @param {number} width
 * @param {number} height
 * @returns {string|null} 16 hex characters, or null when the input is invalid
 */
function dhashFromRgba(rgba, width, height) {
  if (!rgba || !Number.isInteger(width) || !Number.isInteger(height) || width < 9 || height < 8) return null;
  if (rgba.length < width * height * 4) return null;
  const gray = resizeGray(toGrayGrid(rgba, width, height), width, height, HASH_WIDTH, HASH_HEIGHT);
  let bits = '';
  for (let y = 0; y < HASH_HEIGHT; y += 1) {
    for (let x = 0; x < HASH_WIDTH - 1; x += 1) {
      bits += gray[y * HASH_WIDTH + x] > gray[y * HASH_WIDTH + x + 1] ? '1' : '0';
    }
  }
  let hex = '';
  for (let i = 0; i < 64; i += 4) hex += Number.parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

/**
 * Hamming distance between two 16-character hex fingerprints; invalid input returns 64 so the pair is
 * treated as different.
 */
function hammingDistance(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (left.length !== 16 || right.length !== 16) return 64;
  let distance = 0;
  for (let i = 0; i < left.length; i += 1) {
    let xor = Number.parseInt(left[i], 16) ^ Number.parseInt(right[i], 16);
    while (xor) { distance += xor & 1; xor >>= 1; }
  }
  return distance;
}

/**
 * Where the threshold 8 comes from: the same slide re-encoded with a few handwritten strokes usually
 * lands at distance 6 or less, while a page change lands at 15 or more, so 8 sits between the two
 * clusters. If a real sample set is distributed differently, change only this constant and not the
 * fingerprint format, because cropCandidateId does not embed the fingerprint and asset ids stay stable.
 */
const NEAR_DUPLICATE_THRESHOLD = 8;

function isNearDuplicate(a, b, threshold = NEAR_DUPLICATE_THRESHOLD) {
  return hammingDistance(a, b) <= threshold;
}

module.exports = {
  HASH_WIDTH,
  HASH_HEIGHT,
  NEAR_DUPLICATE_THRESHOLD,
  dhashFromRgba,
  hammingDistance,
  isNearDuplicate,
};
