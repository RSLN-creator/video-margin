'use strict';

// A small, bounded edge band is sampled and displaced. The live center remains
// transparent, so the video is never replaced by a frozen screenshot.
function glassRefractionProfile(width, height) {
  const w = Number(width), h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 4 || h < 4) {
    return { band: 0, maxShift: 0 };
  }
  const shortest = Math.min(w, h);
  return {
    band: Math.max(1, Math.min(18, Math.round(shortest * 0.18))),
    maxShift: Math.max(1, Math.min(8, Math.round(shortest * 0.11))),
  };
}

/**
 * Refract only the rim of a sampled surface. The inner area is left transparent
 * so the Electron guest keeps compositing live video beneath the overlay.
 */
function refractRimPixels(source, width, height, profile = glassRefractionProfile(width, height)) {
  const w = Math.floor(Number(width)), h = Math.floor(Number(height));
  if (!source || !Number.isInteger(w) || !Number.isInteger(h) || w < 4 || h < 4
    || source.length !== w * h * 4 || !profile?.band || !profile?.maxShift) {
    return new Uint8ClampedArray(0);
  }
  const output = new Uint8ClampedArray(source.length);
  const band = Math.max(1, Math.min(Math.floor(profile.band), Math.floor(Math.min(w, h) / 3)));
  const maxShift = Math.max(1, Math.min(8, Math.floor(profile.maxShift)));
  const clamp = (value, max) => Math.max(0, Math.min(max - 1, value));

  for (let y = 0; y < h; y += 1) {
    const top = y;
    const bottom = h - 1 - y;
    const verticalDistance = Math.min(top, bottom);
    const verticalStrength = verticalDistance < band ? 1 - verticalDistance / band : 0;
    for (let x = 0; x < w; x += 1) {
      const left = x;
      const right = w - 1 - x;
      const horizontalDistance = Math.min(left, right);
      const horizontalStrength = horizontalDistance < band ? 1 - horizontalDistance / band : 0;
      const strength = Math.max(verticalStrength, horizontalStrength);
      if (strength <= 0) continue;

      const shiftX = horizontalStrength
        ? Math.round(maxShift * horizontalStrength * horizontalStrength) * (left <= right ? 1 : -1)
        : 0;
      const shiftY = verticalStrength
        ? Math.round(maxShift * verticalStrength * verticalStrength) * (top <= bottom ? 1 : -1)
        : 0;
      const sx = clamp(x + shiftX, w);
      const sy = clamp(y + shiftY, h);
      const sourceIndex = (sy * w + sx) * 4;
      const targetIndex = (y * w + x) * 4;

      // Tiny one-pixel channel separation at the outermost rim gives a restrained
      // chromatic edge without tinting the live center or the text/buttons.
      const fringe = strength > 0.82 ? 1 : 0;
      const redIndex = (sy * w + clamp(sx + fringe, w)) * 4;
      const blueIndex = (sy * w + clamp(sx - fringe, w)) * 4;
      output[targetIndex] = source[redIndex];
      output[targetIndex + 1] = source[sourceIndex + 1];
      output[targetIndex + 2] = source[blueIndex + 2];
      output[targetIndex + 3] = Math.round(224 * (0.42 + 0.58 * strength));
    }
  }
  return output;
}

// Electron guests are separate compositor surfaces. Capture only the patch
// beneath the glass, then map that sample into a transparent edge-only canvas.
async function paintGuestEdges(warp, guest, contents, isCurrent) {
  if (!contents || !warp.isConnected) return false;
  const before = warp.getBoundingClientRect();
  const guestRect = guest.getBoundingClientRect();
  const width = Math.round(before.width), height = Math.round(before.height);
  const x = Math.round(before.left - guestRect.left);
  const y = Math.round(before.top - guestRect.top);
  if (width < 4 || height < 4 || x < 0 || y < 0
    || x + width > guest.clientWidth || y + height > guest.clientHeight) return false;

  const profile = glassRefractionProfile(width, height);
  const image = await contents.capturePage({ x, y, width, height });
  if (image.isEmpty() || !warp.isConnected || !isCurrent()) return false;

  const after = warp.getBoundingClientRect();
  if (Math.abs(after.x - before.x) > 2 || Math.abs(after.y - before.y) > 2
    || Math.abs(after.width - before.width) > 2 || Math.abs(after.height - before.height) > 2) return false;

  const doc = warp.ownerDocument;
  const ImageCtor = doc.defaultView?.Image;
  if (!ImageCtor) return false;
  const bitmap = new ImageCtor();
  bitmap.src = image.toDataURL();
  await bitmap.decode();
  if (!warp.isConnected || !isCurrent()) return false;

  let canvas = warp.querySelector('canvas');
  if (!canvas) canvas = warp.appendChild(doc.createElement('canvas'));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;

  // Clear old samples first; otherwise newly transparent center pixels can show
  // stale displaced strips after the underlying video/scroll position changes.
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  const sample = ctx.getImageData(0, 0, width, height);
  const rim = refractRimPixels(sample.data, width, height, profile);
  if (!rim.length) return false;
  sample.data.set(rim);
  ctx.clearRect(0, 0, width, height);
  ctx.putImageData(sample, 0, 0);
  bitmap.src = '';
  return true;
}

module.exports = { glassRefractionProfile, refractRimPixels, paintGuestEdges };
