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
 * 视频元素里"真实画面"的矩形（考虑 `object-fit: contain` 的黑边）。
 *
 * 这是本文件里唯一与布局有关的函数，放在这里是因为它和折射是同一件事：
 * 工具栏必须浮在真实画面上，折射才有东西可折。
 * 真机数据：元素 656×680、源 640×360 → 画面 656×369，顶部下移 156px；
 * 工具栏原在 y=84..128，画面在 y=246..615，两者完全不重叠。
 *
 * 拿不到原始尺寸时返回 null，调用方保持原布局（不猜）。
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
  // contain（含未设置）：等比缩放后居中，上下或左右留黑边
  const scale = Math.min(boxW / vw, boxH / vh);
  const w = vw * scale;
  const h = vh * scale;
  return { top: rect.top + (boxH - h) / 2, left: rect.left + (boxW - w) / 2, width: w, height: h };
}

/**
 * 采样区的平均亮度（0–1，按 Rec.709 加权）。
 *
 * 为什么需要：工具栏浮在视频画面上，文字颜色必须按**背后画面**决定，
 * 而不是按 Obsidian 主题。深色画面上用深色文字等于看不见——
 * 真机截图里"未开启"压在深红渐变上就是这样。
 *
 * 只在已经取到像素时算，不额外取帧；跳采样步长以控制成本。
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
 * 本地 <video> 的折射：直接从视频元素取像素，不需要 Electron 的 capturePage。
 *
 * 为什么必须有这条路径：`paintGuestEdges` 依赖 webview 的 webContents，
 * 而库内本地视频根本没有 webview。于是本地播放时玻璃层只剩 CSS 的
 * `backdrop-filter: blur()`——那是普通毛玻璃，不是折射。
 * 用户明确说过"不能把普通半透明模糊称作 Liquid Glass"，指的就是这个场景。
 *
 * 取像素用 drawImage(video)：同源 `<video>` 允许绘制，且不打断播放。
 * 若视频跨域或浏览器拒绝绘制，getImageData 会抛 SecurityError，
 * 这里如实返回 false，由调用方退化到 CSS 模糊（并保留这一事实，不谎称折射）。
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

  // 玻璃层在视频上的相对位置 → 换算到视频像素坐标（object-fit 按 cover 近似）。
  //
  // 注意：玻璃层通常**跨在视频边缘外**（工具栏浮在视频上方，top 比视频更小），
  // 所以不能用"采样区必须完全落在视频内"来否决——那会把最常见的形态全部拒掉，
  // 表现就是玻璃永远是 CSS 模糊。正确做法是把采样区裁到视频可见部分，
  // 再按裁切后的位置绘制到目标画布上。
  const scale = Math.max(videoRect.width / video.videoWidth, videoRect.height / video.videoHeight);
  if (!Number.isFinite(scale) || scale <= 0) return false;
  const offsetX = (videoRect.width - video.videoWidth * scale) / 2;
  const offsetY = (videoRect.height - video.videoHeight * scale) / 2;
  const sx = (before.left - videoRect.left - offsetX) / scale;
  const sy = (before.top - videoRect.top - offsetY) / scale;
  const sw = width / scale;
  const sh = height / scale;

  // 与视频有效像素区求交；交集为空说明玻璃层完全在视频外，没有可折射的内容。
  const clipX = Math.max(0, sx);
  const clipY = Math.max(0, sy);
  const clipRight = Math.min(video.videoWidth, sx + sw);
  const clipBottom = Math.min(video.videoHeight, sy + sh);
  if (clipRight - clipX < 1 || clipBottom - clipY < 1) return false;

  // 交集在目标画布上的落点（玻璃层坐标）。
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
    // 跨域视频会触发 SecurityError（画布被污染）。这是可解释的降级，
    // 不是"折射成功"——返回 false 让上层继续用 CSS 模糊。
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
  // 先用原始画面算亮度（rim 会把中心清透明，算出来就不代表真实背景了）
  const luminance = averageLuminance(sample.data, width, height);
  sample.data.set(rim);
  ctx.putImageData(sample, 0, 0);
  // 返回亮度而不是 true：调用方要用它决定文字深浅。
  // 返回对象而不是布尔值是有意的——布尔 let 调用方无从判断背景明暗，
  // 那正是"文字压在深色画面上看不见"的成因。
  return { painted: true, luminance };
}

module.exports = { glassRefractionProfile, refractRimPixels, averageLuminance, naturalPictureRect, paintGuestEdges, paintVideoEdges };
