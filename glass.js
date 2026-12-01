'use strict';

// Electron guests are separate compositor surfaces. Sample only the region under
// the glass and draw displaced edge strips, leaving the live center transparent.
async function paintGuestEdges(warp, guest, contents, isCurrent) {
  if (!contents || !warp.isConnected) return false;
  const a = warp.getBoundingClientRect(), b = guest.getBoundingClientRect();
  const width = Math.round(a.width), height = Math.round(a.height);
  const x = Math.round(a.left - b.left), y = Math.round(a.top - b.top);
  if (width < 2 || height < 2 || x < 0 || y < 0 || x + width > guest.clientWidth || y + height > guest.clientHeight) return false;
  const image = await contents.capturePage({ x, y, width, height });
  if (image.isEmpty() || !warp.isConnected) return false;
  const rect = warp.getBoundingClientRect();
  if (Math.abs(rect.x - a.x) > 2 || Math.abs(rect.y - a.y) > 2 || Math.abs(rect.width - a.width) > 2 || Math.abs(rect.height - a.height) > 2) return false;
  const doc = warp.ownerDocument;
  const bitmap = new doc.defaultView.Image();
  bitmap.src = image.toDataURL();
  await bitmap.decode();
  if (!warp.isConnected || !isCurrent()) return false;
  let canvas = warp.querySelector('canvas');
  if (!canvas) canvas = warp.appendChild(doc.createElement('canvas'));
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  const band = Math.min(9, Math.floor(height / 4), Math.floor(width / 4));
  const sourceWidth = bitmap.naturalWidth;
  const sourceHeight = bitmap.naturalHeight;
  const dx = sourceWidth / width;
  const dy = sourceHeight / height;
  for (let d = 0; d < band; d++) {
    const shift = Math.round(5 * (1 - d / band) ** 2);
    ctx.globalAlpha = 1 - d / band;
    ctx.drawImage(bitmap, 0, (d + shift) * dy, sourceWidth, dy, 0, d, width, 1);
    ctx.drawImage(bitmap, 0, (height - 1 - d - shift) * dy, sourceWidth, dy, 0, height - 1 - d, width, 1);
    ctx.drawImage(bitmap, (d + shift) * dx, 0, dx, sourceHeight, d, 0, 1, height);
    ctx.drawImage(bitmap, (width - 1 - d - shift) * dx, 0, dx, sourceHeight, width - 1 - d, 0, 1, height);
  }
  return true;
}
module.exports = { paintGuestEdges };
