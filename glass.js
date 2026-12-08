'use strict';

// A bounded edge profile keeps the live video center transparent while allowing
// the sampled compositor surface to bend at the glass boundary.
function glassRefractionProfile(width, height) {
  const w = Number(width), h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 4 || h < 4) {
    return { band: 0, maxShift: 0 };
  }
  const shortest = Math.min(w, h);
  return {
    band: Math.max(1, Math.min(18, Math.round(shortest * 0.045))),
    maxShift: Math.max(1, Math.min(8, Math.round(shortest * 0.02))),
  };
}

// Electron guests are separate compositor surfaces. Sample only the region
// beneath the glass; the center remains live and transparent.
async function paintGuestEdges(warp, guest, contents, isCurrent) {
  if (!contents || !warp.isConnected) return false;
  const rectBefore = warp.getBoundingClientRect();
  const guestRect = guest.getBoundingClientRect();
  const width = Math.round(rectBefore.width), height = Math.round(rectBefore.height);
  const x = Math.round(rectBefore.left - guestRect.left);
  const y = Math.round(rectBefore.top - guestRect.top);
  if (width < 4 || height < 4 || x < 0 || y < 0
    || x + width > guest.clientWidth || y + height > guest.clientHeight) return false;

  const profile = glassRefractionProfile(width, height);
  if (!profile.band || !profile.maxShift) return false;

  const image = await contents.capturePage({ x, y, width, height });
  if (image.isEmpty() || !warp.isConnected || !isCurrent()) return false;

  const rectAfterCapture = warp.getBoundingClientRect();
  if (Math.abs(rectAfterCapture.x - rectBefore.x) > 2
    || Math.abs(rectAfterCapture.y - rectBefore.y) > 2
    || Math.abs(rectAfterCapture.width - rectBefore.width) > 2
    || Math.abs(rectAfterCapture.height - rectBefore.height) > 2) return false;

  const doc = warp.ownerDocument;
  const view = doc.defaultView;
  if (!view?.Image) return false;
  const bitmap = new view.Image();
  bitmap.src = image.toDataURL();
  await bitmap.decode();
  if (!warp.isConnected || !isCurrent()) return false;

  let canvas = warp.querySelector('canvas');
  if (!canvas) canvas = warp.appendChild(doc.createElement('canvas'));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  // The old image must not survive in pixels that this frame no longer paints.
  ctx.clearRect(0, 0, width, height);
  const sourceWidth = bitmap.naturalWidth;
  const sourceHeight = bitmap.naturalHeight;
  if (!sourceWidth || !sourceHeight) return false;
  const dx = sourceWidth / width;
  const dy = sourceHeight / height;
  const band = Math.min(profile.band, Math.floor(width / 3), Math.floor(height / 3));
  const maxShift = profile.maxShift;

  // Non-linear displacement is strongest at the rim and eases to zero inward.
  // Separate top/bottom and left/right curves preserve the transparent center.
  for (let d = 0; d < band; d += 1) {
    const t = 1 - d / Math.max(1, band);
    const shift = Math.round(maxShift * t * t);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 0.28 + 0.72 * t;
    ctx.drawImage(bitmap, 0, (d + shift) * dy, sourceWidth, dy, 0, d, width, 1);
    ctx.drawImage(bitmap, 0, (height - 1 - d - shift) * dy, sourceWidth, dy, 0, height - 1 - d, width, 1);
    ctx.drawImage(bitmap, (d + shift) * dx, 0, dx, sourceHeight, d, 0, 1, height);
    ctx.drawImage(bitmap, (width - 1 - d - shift) * dx, 0, dx, sourceHeight, width - 1 - d, 0, 1, height);

    // A restrained one-pixel color fringe at the extreme rim suggests glass
    // dispersion without painting or freezing the video area underneath.
    if (d < 2 && width > 8 && height > 8) {
      ctx.globalAlpha = 0.10 * t;
      ctx.drawImage(bitmap, (d + shift + 1) * dx, 0, dx, sourceHeight, d, 0, 1, height);
      ctx.drawImage(bitmap, (width - 1 - d - shift - 1) * dx, 0, dx, sourceHeight, width - 1 - d, 0, 1, height);
    }
  }

  // Specular edge highlights add a light-facing rim; CSS provides the tint,
  // while this sampled gradient tracks the actual page brightness underneath.
  ctx.globalCompositeOperation = 'screen';
  ctx.globalAlpha = 0.22;
  const topGlow = ctx.createLinearGradient(0, 0, 0, Math.max(1, band));
  topGlow.addColorStop(0, 'rgba(255,255,255,0.88)');
  topGlow.addColorStop(0.55, 'rgba(255,255,255,0.18)');
  topGlow.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = topGlow;
  ctx.fillRect(0, 0, width, band);

  const bottomGlow = ctx.createLinearGradient(0, height - band, 0, height);
  bottomGlow.addColorStop(0, 'rgba(255,255,255,0)');
  bottomGlow.addColorStop(0.55, 'rgba(255,255,255,0.12)');
  bottomGlow.addColorStop(1, 'rgba(255,255,255,0.52)');
  ctx.fillStyle = bottomGlow;
  ctx.fillRect(0, height - band, width, band);

  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  bitmap.src = '';
  return true;
}

module.exports = { glassRefractionProfile, paintGuestEdges };
