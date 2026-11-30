'use strict';
/*
 * Liquid Glass 渲染器（纯逻辑 + DOM，不依赖 Obsidian）
 *
 * 与「毛玻璃」的区别：
 *  毛玻璃 = backdrop-filter: blur()
 *  Liquid Glass = 边缘折射位移 + 镜面高光 + 动态光响应 + 按压形变
 *
 * 折射实现：为每块玻璃生成一张「圆角矩形位移图」（R 通道存 X 位移，G 通道存 Y 位移），
 * 用 SVG feDisplacementMap 通过 backdrop-filter: url(#id) 作用在背景上。
 * Chromium 150 实测支持 backdrop-filter: url(#svg)，故 Obsidian 内可用。
 */

const GLASS = (() => {
  /** 数值缓动 */
  const lerp = (a, b, t) => a + (b - a) * t;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  /**
   * 生成圆角矩形的折射位移图（DataURL）。
   * @param {number} w 宽（px）
   * @param {number} h 高（px）
   * @param {number} radius 圆角
   * @param {number} strength 位移强度（px），越大边缘弯折越明显
   * @param {number} band 边缘影响带宽（px）
   */
  function displacementMap(w, h, radius, strength, band) {
    const W = Math.max(8, Math.round(w));
    const H = Math.max(8, Math.round(h));
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(W, H);
    const d = img.data;
    const R = Math.max(0, Math.min(radius, Math.min(W, H) / 2));

    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        // 圆角矩形的带符号距离
        const dx = Math.max(R - x, 0, x - (W - R));
        const dy = Math.max(R - y, 0, y - (H - R));
        let dist;
        let nx;
        let ny;
        if (dx > 0 && dy > 0) {
          const len = Math.hypot(dx, dy);
          dist = R - len; // 圆角区域
          nx = len > 0 ? dx / len : 0;
          ny = len > 0 ? dy / len : 0;
        } else if (dx > 0) {
          dist = R - dx;
          nx = 1;
          ny = 0;
        } else if (dy > 0) {
          dist = R - dy;
          nx = 0;
          ny = 1;
        } else {
          dist = Math.min(x, y, W - 1 - x, H - 1 - y);
          nx = 0;
          ny = 0;
        }

        // 只让边缘一圈产生位移，中心保持不动
        const t = clamp(1 - dist / band, 0, 1);
        const falloff = t * t * (3 - 2 * t); // smoothstep
        const mag = falloff * strength;

        const i = (y * W + x) * 4;
        // 0.5 为中性，偏移量编码到 R/G
        d[i] = Math.round(clamp(0.5 + (nx * mag) / 255, 0, 1) * 255);
        d[i + 1] = Math.round(clamp(0.5 + (ny * mag) / 255, 0, 1) * 255);
        d[i + 2] = 128;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv.toDataURL('image/png');
  }

  /**
   * 生成镜面高光贴图：上缘一道亮线 + 左上角柔光斑。
   */
  function specularMap(w, h, radius) {
    const W = Math.max(8, Math.round(w));
    const H = Math.max(8, Math.round(h));
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    const R = Math.max(0, Math.min(radius, Math.min(W, H) / 2));

    ctx.clearRect(0, 0, W, H);

    // 上缘高光
    const g1 = ctx.createLinearGradient(0, 0, 0, Math.min(H * 0.5, 18));
    g1.addColorStop(0, 'rgba(255,255,255,0.95)');
    g1.addColorStop(0.45, 'rgba(255,255,255,0.35)');
    g1.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g1;
    ctx.fillRect(0, 0, W, Math.min(H * 0.5, 18));

    // 左上柔光
    const g2 = ctx.createRadialGradient(W * 0.22, 0, 0, W * 0.22, 0, Math.max(W * 0.5, 60));
    g2.addColorStop(0, 'rgba(255,255,255,0.55)');
    g2.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g2;
    ctx.fillRect(0, 0, W, H);

    // 下缘反射
    const g3 = ctx.createLinearGradient(0, H - Math.min(H * 0.35, 10), 0, H);
    g3.addColorStop(0, 'rgba(255,255,255,0)');
    g3.addColorStop(1, 'rgba(255,255,255,0.22)');
    ctx.fillStyle = g3;
    ctx.fillRect(0, H - Math.min(H * 0.35, 10), W, Math.min(H * 0.35, 10));

    // 描边
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const rr = Math.max(0, R - 0.5);
    if (ctx.roundRect) ctx.roundRect(0.5, 0.5, W - 1, H - 1, rr);
    else ctx.rect(0.5, 0.5, W - 1, H - 1);
    ctx.stroke();

    return cv.toDataURL('image/png');
  }

  /** 建/更新一个 SVG filter（含折射 + 可选色散） */
  function ensureFilter(id, mapUrl, scale, aberration) {
    let svg = document.getElementById('vm-glass-defs');
    if (!svg) {
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.id = 'vm-glass-defs';
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('width', '0');
      svg.setAttribute('height', '0');
      svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
      document.body.appendChild(svg);
    }
    let f = document.getElementById(id);
    if (!f) {
      f = document.createElementNS('http://www.w3.org/2000/svg', 'filter');
      f.id = id;
      f.setAttribute('x', '0');
      f.setAttribute('y', '0');
      f.setAttribute('width', '100%');
      f.setAttribute('height', '100%');
      f.setAttribute('color-interpolation-filters', 'sRGB');
      svg.appendChild(f);
    }
    // 用 feImage + feDisplacementMap；色散用三通道轻微偏移模拟
    f.innerHTML = `
      <feImage href="${mapUrl}" x="0" y="0" width="100%" height="100%" preserveAspectRatio="none" result="map"/>
      <feDisplacementMap in="SourceGraphic" in2="map" scale="${scale}"
        xChannelSelector="R" yChannelSelector="G" result="disp"/>
      <feColorMatrix in="disp" type="saturate" values="1.15" result="sat"/>
      <feComponentTransfer in="sat" result="ab">
        <feFuncR type="linear" slope="1" intercept="0"/>
        <feFuncG type="linear" slope="1" intercept="0"/>
        <feFuncB type="linear" slope="${1 + (aberration || 0)}" intercept="${-(aberration || 0) / 2}"/>
      </feComponentTransfer>
      <feBlend in="ab" in2="disp" mode="normal"/>
    `;
    return f;
  }

  return { displacementMap, specularMap, ensureFilter, clamp, lerp };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = GLASS;
