'use strict';
/*
 * Liquid Glass 渲染器（纯逻辑 + DOM，不依赖 Obsidian）
 *
 * 与「毛玻璃」的区别：
 *  毛玻璃     = backdrop-filter: blur()
 *  Liquid Glass = 边缘折射位移 + 镜面高光 + 指针响应 + 按压形变 + 色散
 *
 * 折射实现：为每块玻璃生成一张「圆角矩形位移图」（R 通道存 X 位移，G 通道存 Y 位移），
 * 用 SVG feDisplacementMap 通过 backdrop-filter: url(#id) 作用在背景上。
 * Chromium 150 实测支持 backdrop-filter: url(#svg)，故 Obsidian 内可用。
 *
 * 高度函数的依据（不是随手编的曲线）：
 *  Apple 的玻璃边缘是 squircle，不是圆弧也不是线性渐变。线性 smoothstep 会在
 *  「平板区→弯折区」交界留下硬折痕，看上去像贴了一层灰膜而不是玻璃。
 *  取 kube.io 那篇实测文章用的 convex squircle：y = (1 - (1-x)^4)^(1/4)，
 *  再按表面法线求导得到折射方向。
 */

const GLASS = (() => {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;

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
    const B = Math.max(2, band);

    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        // 圆角矩形内到边界的距离与法线方向
        const dx = Math.max(R - x, 0, x - (W - R));
        const dy = Math.max(R - y, 0, y - (H - R));
        let dist;
        let nx = 0;
        let ny = 0;
        if (dx > 0 && dy > 0) {
          const len = Math.hypot(dx, dy);
          dist = R - len; // 圆角区域（内正外负）
          if (len > 0) {
            nx = dx / len;
            ny = dy / len;
          }
        } else if (dx > 0) {
          dist = R - dx;
          nx = 1;
        } else if (dy > 0) {
          dist = R - dy;
          ny = 1;
        } else {
          dist = Math.min(x + 1, y + 1, W - x, H - y);
        }

        // t=0 在外缘，t=1 在带宽内缘
        const t = clamp(1 - dist / B, 0, 1);
        const mag = profileAt(t) * strength;

        const i = (y * W + x) * 4;
        // 0.5 为中性；feDisplacementMap 用 (channel - 0.5) * scale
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

  /** 是否支持 backdrop-filter 引用 SVG filter（决定要不要开折射） */
  let supportCache = null;
  function supportsFilter() {
    if (supportCache != null) return supportCache;
    try {
      supportCache =
        typeof CSS !== 'undefined' &&
        CSS.supports &&
        (CSS.supports('backdrop-filter', 'url(#x)') || CSS.supports('-webkit-backdrop-filter', 'url(#x)'));
    } catch (_) {
      supportCache = false;
    }
    return supportCache;
  }

  function defs() {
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
    return svg;
  }

  /**
   * 建/更新一个 SVG filter。
   * 色散用三路 feDisplacementMap 做真分离：R/G/B 各用一个略不同的 scale，
   * 再 screen 叠回。之前拿 feFuncB 调斜率是假的——那只是改亮度，不是偏折。
   *
   * @param {string} id filter id（必须字母开头）
   * @param {string} mapUrl 位移图 DataURL
   * @param {number} scale 基础折射强度（px）
   * @param {number} aberration 色散强度（px），0 表示关闭
   */
  function ensureFilter(id, mapUrl, scale, aberration) {
    const svg = defs();
    let f = document.getElementById(id);
    const fresh = !f;
    if (fresh) {
      f = document.createElementNS('http://www.w3.org/2000/svg', 'filter');
      f.id = id;
      f.setAttribute('x', '0');
      f.setAttribute('y', '0');
      f.setAttribute('width', '100%');
      f.setAttribute('height', '100%');
      f.setAttribute('color-interpolation-filters', 'sRGB');
      svg.appendChild(f);
    }
    // 强度没变就不重建 DOM（每帧重建会让滤镜重新栅格化，掉帧）
    const sig = `${mapUrl.length}|${scale}|${aberration}`;
    if (!fresh && f.dataset.sig === sig) return f;
    f.dataset.sig = sig;

    const ab = Math.max(0, Number(aberration) || 0);
    const mk = (suffix, delta, colorMatrix) => `
      <feDisplacementMap in="SourceGraphic" in2="map" scale="${scale + delta}"
        xChannelSelector="R" yChannelSelector="G" result="d${suffix}"/>
      ${colorMatrix}
    `;

    if (ab > 0.001) {
      // 三通道分离：蓝通道偏折最大、红通道最小，形成边缘彩边
      f.innerHTML = `
        <feImage href="${mapUrl}" x="0" y="0" width="100%" height="100%" preserveAspectRatio="none" result="map"/>
        ${mk('R', -ab, '<feColorMatrix in="dR" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="cR"/>')}
        ${mk('G', 0, '<feColorMatrix in="dG" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="cG"/>')}
        ${mk('B', ab, '<feColorMatrix in="dB" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="cB"/>')}
        <feBlend in="cR" in2="cG" mode="screen" result="rg"/>
        <feBlend in="rg" in2="cB" mode="screen" result="rgb"/>
      `;
    } else {
      f.innerHTML = `
        <feImage href="${mapUrl}" x="0" y="0" width="100%" height="100%" preserveAspectRatio="none" result="map"/>
        <feDisplacementMap in="SourceGraphic" in2="map" scale="${scale}"
          xChannelSelector="R" yChannelSelector="G" result="disp"/>
      `;
    }
    return f;
  }

  /**
   * 运行时改变折射强度（交互用：进入变厚 / 按下更厚 / 松开弹回）。
   * 只改 feDisplacementMap 的 scale 属性，不重建滤镜链。
   */
  function setScale(id, scale, aberration) {
    const f = document.getElementById(id);
    if (!f) return false;
    const maps = f.querySelectorAll('feDisplacementMap');
    if (!maps.length) return false;
    const ab = Math.max(0, Number(aberration) || 0);
    const n = maps.length;
    maps.forEach((m, i) => {
      // 单路时直接用 scale；三路时按 -ab / 0 / +ab 分布
      const delta = n === 1 ? 0 : (i - (n - 1) / 2) * (ab / Math.max(1, (n - 1) / 2));
      m.setAttribute('scale', String(Math.max(0, Number(scale) + delta)));
    });
    return true;
  }

  /** 取某个元素背后的平均亮度，判断 overLight（0..1） */
  function luminanceOf(el) {
    let node = el ? el.parentElement : null;
    let guard = 0;
    while (node && guard < 8) {
      try {
        const bg = getComputedStyle(node).backgroundColor;
        const m = /rgba?\(([^)]+)\)/.exec(bg);
        if (m) {
          const p = m[1].split(',').map((x) => parseFloat(x));
          const a = p.length > 3 ? p[3] : 1;
          if (a > 0.5) {
            // sRGB 相对亮度
            const lin = (c) => {
              const v = c / 255;
              return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
            };
            return 0.2126 * lin(p[0]) + 0.7152 * lin(p[1]) + 0.0722 * lin(p[2]);
          }
        }
      } catch (_) {}
      node = node.parentElement;
      guard += 1;
    }
    return 0.5;
  }

  return {
    displacementMap,
    specularMap,
    ensureFilter,
    setScale,
    supportsFilter,
    luminanceOf,
    squircleHeight,
    refine: profileAt,
    clamp,
    lerp,
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = GLASS;
