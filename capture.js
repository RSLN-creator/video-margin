'use strict';

// Self-contained so the same sampler runs in the host and in the isolated player.
function playerSnapshot(root, options) {
  const videos = [...root.querySelectorAll('video')];
  // Media Extended places its native media inside an open shadow root.
  if (!videos.length && root.nodeType !== 9) {
    const roots = [root];
    for (let index = 0; index < roots.length; index += 1) {
      for (const element of roots[index].querySelectorAll('*')) {
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
      if (index) videos.push(...roots[index].querySelectorAll('video'));
    }
  }
  // 选择优先级（后续条件一律不得越过前面的）：
  //   1. 可见且在播；
  //   2. 可见且有画面；
  //   3. 在播；
  //   4. 任意有画面的。
  // 不能只写"未暂停优先，否则取第一个"：同时开两个播放器标签时，隐藏的那个
  // 可能是 all[0]，于是时钟读到 0 而不是用户正在看的位置——这会让时间戳与截图错位。
  const drawable = videos.filter((element) => element.videoWidth);
  const shown = (element) => {
    // "有布局矩形"不等于"看得见"：visibility:hidden 与 opacity:0 仍可能有矩形，
    // 而 Obsidian 切走的非活动 Leaf 正是这种状态。浏览器给了 checkVisibility 就用它，
    // 它同时把 display:none、visibility:hidden、content-visibility 一并算进去。
    if (typeof element.checkVisibility === 'function') {
      try {
        if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      } catch (_) {
        // 老版本只接受零参：退化为基本判据，不因参数不支持而整体失效
        if (!element.checkVisibility()) return false;
      }
    }
    const rect = element.getBoundingClientRect?.();
    if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    return element.offsetParent !== null || element.getClientRects().length > 0;
  };
  const video = drawable.find((el) => !el.paused && shown(el))
    || drawable.find((el) => shown(el))
    || drawable.find((el) => !el.paused)
    || drawable[0]
    || videos[0];
  if (!video || !video.videoWidth) return null;
  const rect = video.getBoundingClientRect();
  const result = {
    t: video.currentTime, duration: Number.isFinite(video.duration) ? video.duration : 0,
    playing: !video.paused && !video.ended && !video.seeking, ended: video.ended,
    seeking: video.seeking, rate: video.playbackRate, src: video.currentSrc,
    rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
  };
  if (!options.frame && (!options.audio || !result.playing)) return result;
  if (options.audio && result.playing) result.audioStatus = options.startAudio(video, root);
  if (!options.frame || (!result.playing && !options.force)) return result;
  const canvas = video.ownerDocument.createElement('canvas');
  const scale = Math.min(1, options.maxWidth / video.videoWidth);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const context = canvas.getContext('2d');
  try {
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    Object.assign(result, options.describe(canvas, options.quality, options.scene, options.isBlankCanvas));
  } catch (_) {
    // A cross-origin video can taint canvas. The host may capture its visible region.
  }
  return result;
}

function describeFrame(canvas, quality, scene, blankDetector = null) {
  const result = { dataUrl: canvas.toDataURL('image/jpeg', quality / 100) };
  result.blank = typeof blankDetector === 'function' ? blankDetector(canvas) : false;
  if (scene) {
    const sample = canvas.ownerDocument.createElement('canvas');
    sample.width = 16;
    sample.height = 9;
    const ctx = sample.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, canvas.width * .10, canvas.height * .10, canvas.width * .80, canvas.height * .68, 0, 0, 16, 9);
    const pixels = ctx.getImageData(0, 0, 16, 9).data;
    result.feature = Array.from({ length: 144 }, (_, i) =>
      (pixels[i * 4] * 77 + pixels[i * 4 + 1] * 150 + pixels[i * 4 + 2] * 29) >> 8);
  }
  return result;
}

/**
 * Detect a near-uniform black frame. Sampling failure is treated as non-blank
 * so a canvas read error cannot discard a potentially valid frame.
 */
function isBlankCanvas(canvas) {
  try {
    const n = 24;
    const probe = canvas.ownerDocument.createElement('canvas');
    probe.width = n;
    probe.height = n;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, n, n);
    const data = ctx.getImageData(0, 0, n, n).data;
    let sum = 0;
    let min = 255;
    let max = 0;
    for (let i = 0; i < data.length; i += 4) {
      const luminance = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
      sum += luminance;
      if (luminance < min) min = luminance;
      if (luminance > max) max = luminance;
    }
    return sum / (data.length / 4) < 12 && max - min < 10;
  } catch (_) {
    return false;
  }
}

// PCM gives independently cuttable chunks in Chromium, including builds without Ogg encoding.
//
// 缓冲区长度决定"一次能补回多少语音"。旧实现只留 18 秒，于是无字幕片段
// 实际只能转写末尾约 15 秒——一节课的大部分讲解直接消失，用户看到的却是
// 一篇格式正常的笔记。这里留 90 秒，足以覆盖一次 45 秒记录间隔再加前一段的尾巴；
// 内存代价是 90s × 16kHz × 4B ≈ 5.8 MB，对桌面 Electron 可忽略。
const AUDIO_BUFFER_SECONDS = 90;

/**
 * B 站走 webview 时，本函数会被 toString() 送进 guest 执行——
 * 因此它**不能引用任何外层绑定**（常量、工具函数都在 guest 里不存在，
 * 引用即 ReferenceError，而报错只会表现为"没有声音"）。
 * 常量与 base64 编码都必须内联在函数体里。
 */
function startAudio(video, root) {
  const BUFFER_SECONDS = 90;
  const win = video.ownerDocument.defaultView;
  const sources = win.__videoMarginAudioSources ||= new WeakMap();
  const source = sources.get(root);
  if (source?.video === video && source.src === video.currentSrc && source.tracks.some((track) => track.readyState === 'live')) {
    return source.context.state === 'running' ? 'ready' : 'waiting';
  }
  source?.close();
  // captureStream 不存在 = 这个宿主根本不能取音（跨源、老 Chromium），
  // 与"视频本身没有音轨"是两回事：前者要换播放器，后者换什么都没用。
  // 混成同一个返回值会让界面给出错误的建议。
  if (typeof video.captureStream !== 'function') return 'unavailable';
  let stream;
  try { stream = video.captureStream(); } catch (_) { return 'unavailable'; }
  const tracks = stream?.getAudioTracks() || [];
  for (const track of stream?.getVideoTracks() || []) track.stop();
  if (!tracks.length) return 'no-track';
  let context;
  try {
    context = new win.AudioContext({ sampleRate: 16000 });
    const input = context.createMediaStreamSource(new win.MediaStream(tracks));
    const processor = context.createScriptProcessor(2048, 1, 1);
    const gain = context.createGain();
    gain.gain.value = 0;
    const chunks = [];
    processor.onaudioprocess = (event) => {
      if (video.paused || video.seeking || video.ended) return;
      const values = new Float32Array(event.inputBuffer.getChannelData(0));
      const duration = values.length / context.sampleRate;
      // end 是该块结束时的播放位置，start 由样本数反推——
      // 不猜、不复用上一次的 currentTime，否则样本与时间轴会缓慢错位。
      chunks.push({ end: video.currentTime, start: video.currentTime - duration, values });
      while (chunks.length && chunks[0].start < video.currentTime - BUFFER_SECONDS) chunks.shift();
    };
    input.connect(processor).connect(gain).connect(context.destination);
    const close = () => {
      processor.onaudioprocess = null;
      tracks.forEach((track) => track.stop());
      context.close().catch(() => {});
      if (sources.get(root)?.context === context) sources.delete(root);
    };
    sources.set(root, { video, src: video.currentSrc, context, tracks, chunks, close });
    context.resume().catch(() => {});
    return context.state === 'running' ? 'ready' : 'waiting';
  } catch (_) {
    tracks.forEach((track) => track.stop());
    context?.close().catch(() => {});
    return 'unavailable';
  }
}

/**
 * 取 [from, end] 窗口内的 PCM。
 *
 * 返回的 startMs/endMs 是**这段音频实际覆盖的播放区间**，不是调用方请求的窗口。
 * 环形缓冲可能不足 90 秒，或片段开头本就没采到——调用方必须按这里的区间
 * 去标注证据，否则会把"只转了末尾 15 秒"写成"整段都转写过"。
 *
 * 与 startAudio 同理：本函数会被 toString() 送进 guest，不得引用外层绑定。
 */
function readAudio(root, from, end, reset) {
  const audio = (root.defaultView || root.ownerDocument.defaultView).__videoMarginAudioSources?.get(root);
  if (!audio) return null;
  if (reset) {
    audio.close();
    return null;
  }
  // 区间重叠即取：用 start < end 而不是 end <= end，否则跨窗口边界的那一块会被丢掉，
  // 表现为每段音频都短一截、句子开头缺字。
  const chunks = audio.chunks.filter((chunk) => chunk.end > from && chunk.start < end + 0.04);
  if (!chunks.length) return null;
  const sampleRate = audio.context.sampleRate;
  const total = chunks.reduce((sum, chunk) => sum + chunk.values.length, 0);
  const pcm = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    pcm.set(chunk.values, offset);
    offset += chunk.values.length;
  }
  let audible = false;
  for (let i = 0; i < pcm.length; i += 1) {
    if (Math.abs(pcm[i]) > 0.012) { audible = true; break; }
  }
  if (!audible) return null;
  // base64 内联编码：guest 侧拿不到外层函数；数字数组会让消息体积膨胀 4 倍以上。
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
  }
  const startMs = Math.max(0, Math.round(chunks[0].start * 1000));
  const endMs = Math.round(chunks[chunks.length - 1].end * 1000);
  return {
    sampleRate,
    sampleCount: pcm.length,
    startMs,
    endMs,
    seconds: pcm.length / sampleRate,
    pcmBase64: btoa(binary),
  };
}

/** 音频能力探测：给界面和诊断用，不触发采集。 */
function audioCapability() {
  const types = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus'];
  return {
    oggOpus: types.some((type) => {
      try { return MediaRecorder.isTypeSupported(type); } catch (_) { return false; }
    }),
    bufferSeconds: AUDIO_BUFFER_SECONDS,
  };
}

class PlayerCapture {
  webview(view) { return view.containerEl.querySelector('webview'); }

  trustedGuest(webview) {
    try {
      const url = new URL(webview.getURL());
      if (url.protocol !== 'https:' || !['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(url.hostname)) return false;
      const video = new RegExp('^/video/(?:BV[0-9a-z]{10}|av[0-9]+)(?:/|$)', 'i').test(url.pathname);
      if (video) return true;
      const cheese = new RegExp('^/cheese/play/(?:ep|ss)[0-9]+', 'i').exec(url.pathname);
      return Boolean(cheese && (cheese[0] === url.pathname || cheese[0] + '/' === url.pathname));
    } catch (_) { return false; }
  }
  async snapshot(view, options, contents) {
    const webview = this.webview(view);
    if (webview && !this.trustedGuest(webview)) return null;
    const data = webview
      ? await webview.executeJavaScript(`(${playerSnapshot})(document,{...${JSON.stringify(options)},describe:(${describeFrame}),isBlankCanvas:(${isBlankCanvas}),startAudio:(${startAudio})})`)
      : playerSnapshot(view.containerEl, { ...options, describe: describeFrame, isBlankCanvas, startAudio });
    if (!data) return data;

    if (!options.frame) return data;
    const shouldFallback = Boolean(data.blank) || !data.dataUrl;
    if (!shouldFallback) return data;
    const failed = () => Object.assign(data, { dataUrl: null, blank: true, captureFailed: true });
    if (!data.playing && !options.force) return data.blank ? failed() : data;
    if (!contents) return failed();

    try {
      const { x, y, width, height } = data.rect || {};
      const extent = webview ? { width: webview.clientWidth, height: webview.clientHeight }
        : { width: view.containerEl.ownerDocument.defaultView.innerWidth, height: view.containerEl.ownerDocument.defaultView.innerHeight };
      const captureWidth = Math.floor(Math.min(width + Math.min(x, 0), extent.width - Math.max(0, x)));
      const captureHeight = Math.floor(Math.min(height + Math.min(y, 0), extent.height - Math.max(0, y)));
      if (!Number.isFinite(captureWidth) || !Number.isFinite(captureHeight) || captureWidth < 2 || captureHeight < 2) return failed();
      const image = await contents.capturePage({
        x: Math.max(0, Math.floor(x)),
        y: Math.max(0, Math.floor(y)),
        width: captureWidth,
        height: captureHeight,
      });
      if (!image || image.isEmpty()) return failed();
      const size = image.getSize();
      const scaled = size.width > options.maxWidth ? image.resize({ width: options.maxWidth }) : image;
      const decoded = new Image();
      decoded.src = scaled.toDataURL();
      await decoded.decode();
      const canvas = view.containerEl.ownerDocument.createElement('canvas');
      canvas.width = decoded.naturalWidth;
      canvas.height = decoded.naturalHeight;
      canvas.getContext('2d').drawImage(decoded, 0, 0);
      const described = describeFrame(canvas, options.quality, options.scene, isBlankCanvas);
      if (described.blank || !described.dataUrl) return failed();
      return Object.assign(data, described, { captureFailed: false });
    } catch (_) {
      return failed();
    }
  }

  audio(view, from, end, reset = false) {
    const webview = this.webview(view);
    if (webview && !this.trustedGuest(webview)) return Promise.resolve(null);
    return webview
      ? webview.executeJavaScript(`(${readAudio})(document,${Number(from)},${Number(end)},${Boolean(reset)})`)
      : Promise.resolve(readAudio(view.containerEl, from, end, reset));
  }
}

module.exports = { PlayerCapture, playerSnapshot, describeFrame, isBlankCanvas, audioCapability, AUDIO_BUFFER_SECONDS };
, 'i').test(url.pathname);
    } catch (_) { return false; }
  }
  async snapshot(view, options, contents) {
    const webview = this.webview(view);
    if (webview && !this.trustedGuest(webview)) return null;
    const data = webview
      ? await webview.executeJavaScript(`(${playerSnapshot})(document,{...${JSON.stringify(options)},describe:(${describeFrame}),isBlankCanvas:(${isBlankCanvas}),startAudio:(${startAudio})})`)
      : playerSnapshot(view.containerEl, { ...options, describe: describeFrame, isBlankCanvas, startAudio });
    if (!data || (data.dataUrl && !data.blank) || !options.frame || (!data.playing && !options.force) || !contents) return data;
    const { x, y, width, height } = data.rect;
    const extent = webview ? { width: webview.clientWidth, height: webview.clientHeight }
      : { width: view.containerEl.ownerDocument.defaultView.innerWidth, height: view.containerEl.ownerDocument.defaultView.innerHeight };
    const captureWidth = Math.floor(Math.min(width + Math.min(x, 0), extent.width - Math.max(0, x)));
    const captureHeight = Math.floor(Math.min(height + Math.min(y, 0), extent.height - Math.max(0, y)));
    if (captureWidth < 2 || captureHeight < 2) return data;
    const image = await contents.capturePage({ x: Math.max(0, Math.floor(x)), y: Math.max(0, Math.floor(y)), width: captureWidth, height: captureHeight });
    if (image.isEmpty()) return data;
    const size = image.getSize();
    const scaled = size.width > options.maxWidth ? image.resize({ width: options.maxWidth }) : image;
    const decoded = new Image();
    decoded.src = scaled.toDataURL();
    await decoded.decode();
    const canvas = view.containerEl.ownerDocument.createElement('canvas');
    canvas.width = decoded.naturalWidth;
    canvas.height = decoded.naturalHeight;
    canvas.getContext('2d').drawImage(decoded, 0, 0);
    const described = describeFrame(canvas, options.quality, options.scene, isBlankCanvas);
    if (described.blank) return Object.assign(data, { dataUrl: null, blank: true, captureFailed: true });
    return Object.assign(data, described);
  }

  audio(view, from, end, reset = false) {
    const webview = this.webview(view);
    if (webview && !this.trustedGuest(webview)) return Promise.resolve(null);
    return webview
      ? webview.executeJavaScript(`(${readAudio})(document,${Number(from)},${Number(end)},${Boolean(reset)})`)
      : Promise.resolve(readAudio(view.containerEl, from, end, reset));
  }
}

module.exports = { PlayerCapture, playerSnapshot, describeFrame, isBlankCanvas, audioCapability, AUDIO_BUFFER_SECONDS };
, 'i').test(url.pathname);
    } catch (_) { return false; }
  }
  async snapshot(view, options, contents) {
    const webview = this.webview(view);
    if (webview && !this.trustedGuest(webview)) return null;
    const data = webview
      ? await webview.executeJavaScript(`(${playerSnapshot})(document,{...${JSON.stringify(options)},describe:(${describeFrame}),isBlankCanvas:(${isBlankCanvas}),startAudio:(${startAudio})})`)
      : playerSnapshot(view.containerEl, { ...options, describe: describeFrame, isBlankCanvas, startAudio });
    if (!data || (data.dataUrl && !data.blank) || !options.frame || (!data.playing && !options.force) || !contents) return data;
    const { x, y, width, height } = data.rect;
    const extent = webview ? { width: webview.clientWidth, height: webview.clientHeight }
      : { width: view.containerEl.ownerDocument.defaultView.innerWidth, height: view.containerEl.ownerDocument.defaultView.innerHeight };
    const captureWidth = Math.floor(Math.min(width + Math.min(x, 0), extent.width - Math.max(0, x)));
    const captureHeight = Math.floor(Math.min(height + Math.min(y, 0), extent.height - Math.max(0, y)));
    if (captureWidth < 2 || captureHeight < 2) return data;
    const image = await contents.capturePage({ x: Math.max(0, Math.floor(x)), y: Math.max(0, Math.floor(y)), width: captureWidth, height: captureHeight });
    if (image.isEmpty()) return data;
    const size = image.getSize();
    const scaled = size.width > options.maxWidth ? image.resize({ width: options.maxWidth }) : image;
    const decoded = new Image();
    decoded.src = scaled.toDataURL();
    await decoded.decode();
    const canvas = view.containerEl.ownerDocument.createElement('canvas');
    canvas.width = decoded.naturalWidth;
    canvas.height = decoded.naturalHeight;
    canvas.getContext('2d').drawImage(decoded, 0, 0);
    const described = describeFrame(canvas, options.quality, options.scene, isBlankCanvas);
    if (described.blank) return Object.assign(data, { dataUrl: null, blank: true, captureFailed: true });
    return Object.assign(data, described);
  }

  audio(view, from, end, reset = false) {
    const webview = this.webview(view);
    if (webview && !this.trustedGuest(webview)) return Promise.resolve(null);
    return webview
      ? webview.executeJavaScript(`(${readAudio})(document,${Number(from)},${Number(end)},${Boolean(reset)})`)
      : Promise.resolve(readAudio(view.containerEl, from, end, reset));
  }
}

module.exports = { PlayerCapture, playerSnapshot, describeFrame, isBlankCanvas, audioCapability, AUDIO_BUFFER_SECONDS };
, 'i').test(url.pathname);
    } catch (_) { return false; }
  }
  async snapshot(view, options, contents) {
    const webview = this.webview(view);
    if (webview && !this.trustedGuest(webview)) return null;
    const data = webview
      ? await webview.executeJavaScript(`(${playerSnapshot})(document,{...${JSON.stringify(options)},describe:(${describeFrame}),isBlankCanvas:(${isBlankCanvas}),startAudio:(${startAudio})})`)
      : playerSnapshot(view.containerEl, { ...options, describe: describeFrame, isBlankCanvas, startAudio });
    if (!data || (data.dataUrl && !data.blank) || !options.frame || (!data.playing && !options.force) || !contents) return data;
    const { x, y, width, height } = data.rect;
    const extent = webview ? { width: webview.clientWidth, height: webview.clientHeight }
      : { width: view.containerEl.ownerDocument.defaultView.innerWidth, height: view.containerEl.ownerDocument.defaultView.innerHeight };
    const captureWidth = Math.floor(Math.min(width + Math.min(x, 0), extent.width - Math.max(0, x)));
    const captureHeight = Math.floor(Math.min(height + Math.min(y, 0), extent.height - Math.max(0, y)));
    if (captureWidth < 2 || captureHeight < 2) return data;
    const image = await contents.capturePage({ x: Math.max(0, Math.floor(x)), y: Math.max(0, Math.floor(y)), width: captureWidth, height: captureHeight });
    if (image.isEmpty()) return data;
    const size = image.getSize();
    const scaled = size.width > options.maxWidth ? image.resize({ width: options.maxWidth }) : image;
    const decoded = new Image();
    decoded.src = scaled.toDataURL();
    await decoded.decode();
    const canvas = view.containerEl.ownerDocument.createElement('canvas');
    canvas.width = decoded.naturalWidth;
    canvas.height = decoded.naturalHeight;
    canvas.getContext('2d').drawImage(decoded, 0, 0);
    const described = describeFrame(canvas, options.quality, options.scene, isBlankCanvas);
    if (described.blank) return Object.assign(data, { dataUrl: null, blank: true, captureFailed: true });
    return Object.assign(data, described);
  }

  audio(view, from, end, reset = false) {
    const webview = this.webview(view);
    if (webview && !this.trustedGuest(webview)) return Promise.resolve(null);
    return webview
      ? webview.executeJavaScript(`(${readAudio})(document,${Number(from)},${Number(end)},${Boolean(reset)})`)
      : Promise.resolve(readAudio(view.containerEl, from, end, reset));
  }
}

module.exports = { PlayerCapture, playerSnapshot, describeFrame, isBlankCanvas, audioCapability, AUDIO_BUFFER_SECONDS };
