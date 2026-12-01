'use strict';
/*
 * Liquid Glass 渲染器（纯逻辑 + DOM，不依赖 Obsidian）
 *
 * 在插件自有的背景像素上执行边缘位移，内容和镜面高光独立绘制。
 * 播放器视图内的第三方网页和视频像素不进入材质。
 *
 * 高度函数的依据（不是随手编的曲线）：
 *  Apple 的玻璃边缘是 squircle，不是圆弧也不是线性渐变。线性 smoothstep 会在
 *  「平板区→弯折区」交界留下硬折痕，看上去像贴了一层灰膜而不是玻璃。
 *  取 kube.io 那篇实测文章用的 convex squircle：y = (1 - (1-x)^4)^(1/4)，
 *  再按表面法线求导得到折射方向。
 */

const GLASS = (() => {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  /*
   * 边缘高度剖面：x ∈ [0,1]，0 = 外缘，1 = 平板起点；返回 0..1 的厚度。
   * squircle 让外缘斜率大（弯折强）、向内迅速变平（过渡柔和）。
   */
  function squircleHeight(x) {
    const t = clamp(1 - clamp(x, 0, 1), 0, 1);
    return Math.pow(1 - Math.pow(t, 4), 0.25);
  }

  /*
   * 由高度剖面求折射位移比例：法线角度越大，光线偏折越大。
   * 用中心差分求导，避免解析式写死的误差。
   */
  function refractProfile(samples) {
    const n = Math.max(8, samples | 0);
    const out = new Float32Array(n);
    const d = 1 / n;
    for (let i = 0; i < n; i += 1) {
      const x = (i + 0.5) * d;
      const y1 = squircleHeight(x - d * 0.5);
      const y2 = squircleHeight(x + d * 0.5);
      const slope = (y2 - y1) / d; // 上升为正
      // 表面法线的水平分量：斜率越陡，法线越偏离竖直
      const angle = Math.atan(Math.abs(slope));
      out[i] = Math.sin(angle);
    }
    // 归一化到 0..1，让 strength 有可预期的物理含义
    let max = 0;
    for (let i = 0; i < n; i += 1) if (out[i] > max) max = out[i];
    if (max > 1e-6) for (let i = 0; i < n; i += 1) out[i] /= max;
    return out;
  }

  const PROFILE = refractProfile(256);

  /** 取归一化距离对应的折射强度（0..1） */
  function profileAt(t) {
    const x = clamp(t, 0, 1);
    const i = Math.min(PROFILE.length - 1, Math.round(x * (PROFILE.length - 1)));
    return PROFILE[i];
  }

  // The top margin and its refraction use the exact same source pixels.
  function paintSurfaceGlass(surface, warp, radius, band, light, panel = false) {
    const w = surface.clientWidth, h = surface.clientHeight;
    const width = warp.clientWidth, height = warp.clientHeight;
    if (!w || !h || !width || !height) return false;
    const doc = surface.ownerDocument;
    const backdropClass = panel ? 'vm-panel-backdrop' : 'vm-toolbar-backdrop';
    let backdrop = surface.querySelector(`:scope > .${backdropClass}`);
    if (!backdrop) {
      backdrop = doc.createElement('canvas');
      backdrop.className = backdropClass;
      backdrop.setAttribute('aria-hidden', 'true');
      surface.prepend(backdrop);
    }
    let lens = warp.querySelector('canvas');
    if (!lens) { lens = doc.createElement('canvas'); warp.append(lens); }
    backdrop.width = w;
    backdrop.height = h;
    lens.width = width;
    lens.height = height;
    const source = backdrop.getContext('2d', { willReadFrequently: true });
    const target = lens.getContext('2d');
    if (!source || !target) return false;
    const gradient = source.createLinearGradient(0, 0, w, h);
    const color = (alpha) => light ? `rgba(78,96,122,${alpha})` : `rgba(134,159,185,${alpha})`;
    gradient.addColorStop(0, color(0.02));
    gradient.addColorStop(0.32, color(0.15));
    gradient.addColorStop(0.53, color(0.04));
    gradient.addColorStop(0.71, color(0.17));
    gradient.addColorStop(1, color(0.02));
    source.fillStyle = gradient;
    source.fillRect(0, 0, w, h);
    source.strokeStyle = color(0.30);
    source.lineWidth = 1;
    source.beginPath();
    source.moveTo(w * 0.20, 0);
    source.bezierCurveTo(w * 0.38, h * 0.9, w * 0.62, h * 0.1, w * 0.80, h);
    source.stroke();
    const pixels = source.getImageData(0, 0, w, h).data;
    const image = target.createImageData(width, height);
    const originX = Math.round((w - width) / 2);
    const originY = Math.round((h - height) / 2);
    const r = Math.min(radius, width / 2, height / 2);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dx = x + 0.5 - clamp(x + 0.5, r, width - r);
        const dy = y + 0.5 - clamp(y + 0.5, r, height - r);
        const length = Math.hypot(dx, dy);
        const depth = r - length;
        const shift = length && depth >= 0 && depth <= band ? 12 * profileAt(depth / band) / length : 0;
        const sx = clamp(Math.round(originX + x - dx * shift), 0, w - 1);
        const sy = clamp(Math.round(originY + y - dy * shift), 0, h - 1);
        const from = (sy * w + sx) * 4;
        const to = (y * width + x) * 4;
        image.data.set(pixels.subarray(from, from + 4), to);
      }
    }
    target.putImageData(image, 0, 0);
    return true;
  }

  /**
   * 镜面高光贴图：上缘亮线 + 左上柔光斑 + 下缘反射 + 发丝描边。
   * @param {boolean} overLight 背景偏亮时极性反转（否则浅色主题下高光被吃掉）
   */
  function specularMap(w, h, radius, overLight) {
    const W = Math.max(8, Math.round(w));
    const H = Math.max(8, Math.round(h));
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    const R = Math.max(0, Math.min(radius, Math.min(W, H) / 2));

    ctx.clearRect(0, 0, W, H);

    // 亮背景上，白色高光等于失效 → 改用暗色描边制造边界感
    const rim = overLight ? 'rgba(0,0,0,0.30)' : 'rgba(255,255,255,0.85)';
    const halo = overLight ? 'rgba(0,0,0,0.10)' : 'rgba(255,255,255,0.16)';
    const bottom = overLight ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.14)';
    const hair = overLight ? 'rgba(0,0,0,0.22)' : 'rgba(255,255,255,0.34)';

    /*
     * 上缘高光只做成 3px 细线。
     * 之前带宽 18px，等于把整块玻璃上半部刷白，暗玻璃看起来像浅灰塑料。
     * 真玻璃的高光是一道边缘反光，不是一层白雾。
     */
    const band = Math.min(H * 0.16, 3);
    const g1 = ctx.createLinearGradient(0, 0, 0, band);
    g1.addColorStop(0, rim);
    g1.addColorStop(0.5, overLight ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.22)');
    g1.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g1;
    ctx.fillRect(0, 0, W, band);

    // 左上柔光（很淡，只制造方向感）
    const g2 = ctx.createRadialGradient(W * 0.22, 0, 0, W * 0.22, 0, Math.max(W * 0.34, 40));
    g2.addColorStop(0, halo);
    g2.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g2;
    ctx.fillRect(0, 0, W, H);

    // 下缘反射
    const bh = Math.min(H * 0.18, 4);
    const g3 = ctx.createLinearGradient(0, H - bh, 0, H);
    g3.addColorStop(0, 'rgba(255,255,255,0)');
    g3.addColorStop(1, bottom);
    ctx.fillStyle = g3;
    ctx.fillRect(0, H - bh, W, bh);

    // 发丝描边
    ctx.strokeStyle = hair;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const rr = Math.max(0, R - 0.5);
    if (ctx.roundRect) ctx.roundRect(0.5, 0.5, W - 1, H - 1, rr);
    else ctx.rect(0.5, 0.5, W - 1, H - 1);
    ctx.stroke();

    return cv.toDataURL('image/png');
  }

  return {
    paintSurfaceGlass,
    specularMap,
    clamp,
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = GLASS;
