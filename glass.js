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

/**
 * Rectangle occupied by the actual video image, accounting for letterboxing from object-fit: contain.
 *
 * This is the only layout-related function in this file. It belongs here because layout and refraction are coupled:
 * the toolbar must overlap the actual image area for the refraction effect to sample meaningful pixels.
 * Real-device measurement: a 656x680 element displaying a 640x360 source produces a 656x369 image offset 156 px from the top.
 * The toolbar originally occupied y=84..128 while the image occupied y=246..615, so they did not overlap at all.
 *
 * Return null when intrinsic dimensions are unavailable so the caller keeps the existing layout instead of guessing.
 */
function naturalPictureRect(video, rect) {
  if (!video || !rect) return null;
  const vw = Number(video.videoWidth);
  const vh = Number(video.videoHeight);
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return null;
  const fit = video.objectFit || 'contain';
  const boxW = Number(rect.width);
  const boxH = Number(rect.height);
  if (!Number.isFinite(boxW) || !Number.isFinite(boxH) || boxW <= 0 || boxH <= 0) return null;
  if (fit === 'fill' || fit === 'cover') {
    return { top: rect.top, left: rect.left, width: boxW, height: boxH };
  }
  // For contain (including the default), scale proportionally and center the image, leaving letterbox bars on two sides.
  const scale = Math.min(boxW / vw, boxH / vh);
  const w = vw * scale;
  const h = vh * scale;
  return { top: rect.top + (boxH - h) / 2, left: rect.left + (boxW - w) / 2, width: w, height: h };
}

/**
 * Average luminance of the sample region (0-1), weighted using Rec.709.
 *
 * Why this is needed: the toolbar overlays video content, so text color must be chosen from the pixels behind it,
 * not from the Obsidian theme. Dark text over dark footage becomes unreadable;
 * a real-device screenshot showed the "not enabled" label over a dark red gradient.
 *
 * Compute this only when pixels are already available; do not capture another frame, and use a sampling stride to limit cost.
 */
function averageLuminance(pixels, width, height, { step = 7 } = {}) {
  const w = Math.floor(Number(width));
  const h = Math.floor(Number(height));
  if (!pixels || w < 1 || h < 1 || pixels.length < w * h * 4) return null;
  let sum = 0;
  let count = 0;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      if (pixels[i + 3] < 8) continue;
      const l = 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
      sum += l;
      count += 1;
    }
  }
  return count ? Math.round((sum / count) / 255 * 1000) / 1000 : null;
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

/**
 * Refraction for local video: read pixels directly from the video element without Electron capturePage.
 *
 * This path is required because paintGuestEdges depends on the webview's webContents,
 * while local vault videos have no webview. Without this path, local playback would use only CSS
 * backdrop-filter: blur(), which is ordinary frosted glass rather than refraction.
 * The user explicitly required that ordinary translucent blur not be presented as Liquid Glass; this is the scenario that motivated the requirement.
 *
 * Read pixels with drawImage(video): same-origin video elements can be drawn without interrupting playback.
 * If the video is cross-origin or the browser blocks drawing, getImageData throws SecurityError,
 * so return false and let the caller fall back to CSS blur. Preserve this limitation rather than claiming refraction succeeded.
 */
async function paintVideoEdges(warp, video, isCurrent) {
  if (!video || !warp.isConnected) return false;
  const doc = warp.ownerDocument;
  const view = doc.defaultView;
  if (!view || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;

  const before = warp.getBoundingClientRect();
  const videoRect = video.getBoundingClientRect();
  const width = Math.round(before.width);
  const height = Math.round(before.height);
  if (width < 4 || height < 4) return false;

  // Convert the glass layer's position relative to the video into video-pixel coordinates (approximate object-fit: cover).
  //
  // The glass layer often extends beyond the video edge because the toolbar floats above the video and has a smaller top offset.
  // Do not reject a sample just because it is not fully inside the video; that would reject the most common layout,
  // leaving the glass effect permanently at CSS blur. Instead, clip the sample region to the visible video area
  // and draw it into the target canvas at the clipped position.
  const scale = Math.max(videoRect.width / video.videoWidth, videoRect.height / video.videoHeight);
  if (!Number.isFinite(scale) || scale <= 0) return false;
  const offsetX = (videoRect.width - video.videoWidth * scale) / 2;
  const offsetY = (videoRect.height - video.videoHeight * scale) / 2;
  const sx = (before.left - videoRect.left - offsetX) / scale;
  const sy = (before.top - videoRect.top - offsetY) / scale;
  const sw = width / scale;
  const sh = height / scale;

  // Intersect with the valid video-pixel region. An empty intersection means the glass layer is fully outside the video and has nothing to refract.
  const clipX = Math.max(0, sx);
  const clipY = Math.max(0, sy);
  const clipRight = Math.min(video.videoWidth, sx + sw);
  const clipBottom = Math.min(video.videoHeight, sy + sh);
  if (clipRight - clipX < 1 || clipBottom - clipY < 1) return false;

  // Destination position of the intersection on the target canvas (glass-layer coordinates).
  const destX = Math.round((clipX - sx) * scale);
  const destY = Math.round((clipY - sy) * scale);
  const destW = Math.max(1, Math.round((clipRight - clipX) * scale));
  const destH = Math.max(1, Math.round((clipBottom - clipY) * scale));

  let scratch;
  try {
    scratch = doc.createElement('canvas');
    scratch.width = width;
    scratch.height = height;
    const sctx = scratch.getContext('2d', { willReadFrequently: true });
    if (!sctx) return false;
    sctx.drawImage(video, clipX, clipY, clipRight - clipX, clipBottom - clipY,
      destX, destY, Math.min(destW, width - destX), Math.min(destH, height - destY));
    var sample = sctx.getImageData(0, 0, width, height);
  } catch (_) {
    // Cross-origin video triggers SecurityError because it taints the canvas. This is an expected fallback,
    // not successful refraction; return false so the caller continues with CSS blur.
    return false;
  }
  if (!warp.isConnected || !isCurrent()) return false;

  const profile = glassRefractionProfile(width, height);
  const rim = refractRimPixels(sample.data, width, height, profile);
  if (!rim.length) return false;

  let canvas = warp.querySelector('canvas');
  if (!canvas) canvas = warp.appendChild(doc.createElement('canvas'));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  ctx.clearRect(0, 0, width, height);
  // Measure luminance from the original frame; the rim pass clears the center to transparency and would no longer represent the real background.
  const luminance = averageLuminance(sample.data, width, height);
  sample.data.set(rim);
  ctx.putImageData(sample, 0, 0);
  // Return luminance rather than true because the caller uses it to choose text contrast.
  // Return a value object rather than a boolean so the caller can distinguish light and dark backgrounds;
  // failing to expose luminance was the cause of unreadable text over dark footage.
  return { painted: true, luminance };
}

module.exports = { glassRefractionProfile, refractRimPixels, averageLuminance, naturalPictureRect, paintGuestEdges, paintVideoEdges };
