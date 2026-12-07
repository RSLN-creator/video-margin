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
    Object.assign(result, options.describe(canvas, options.quality, options.scene));
  } catch (_) {
    // A cross-origin video can taint canvas. The host may capture its visible region.
  }
  return result;
}

function describeFrame(canvas, quality, scene) {
  const result = { dataUrl: canvas.toDataURL('image/jpeg', quality / 100) };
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

// PCM gives independently cuttable chunks in Chromium, including builds without Ogg encoding.
function startAudio(video, root) {
  const win = video.ownerDocument.defaultView;
  const sources = win.__videoMarginAudioSources ||= new WeakMap();
  const source = sources.get(root);
  if (source?.video === video && source.src === video.currentSrc && source.tracks.some((track) => track.readyState === 'live')) {
    return source.context.state === 'running' ? 'ready' : 'waiting';
  }
  source?.close();
  let stream;
  try { stream = video.captureStream?.(); } catch (_) { return 'unavailable'; }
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
      chunks.push({ end: video.currentTime, values });
      while (chunks.length > Math.ceil(18 / duration)) chunks.shift();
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

function readAudio(root, from, end, reset) {
  const audio = (root.defaultView || root.ownerDocument.defaultView).__videoMarginAudioSources?.get(root);
  if (!audio) return null;
  if (reset) {
    audio.close();
    return null;
  }
  const chunks = audio.chunks.filter((chunk) => chunk.end > from && chunk.end <= end + 0.04);
  if (!chunks.length || !chunks.some(({ values }) => values.some((value) => Math.abs(value) > 0.012))) return null;
  return { sampleRate: audio.context.sampleRate, chunks: chunks.map(({ values }) => Array.from(values)) };
}

class PlayerCapture {
  webview(view) { return view.containerEl.querySelector('webview'); }

  trustedGuest(webview) {
    try {
      const url = new URL(webview.getURL());
      return url.protocol === 'https:' && /(^|\.)bilibili\.com$/.test(url.hostname)
        && /^\/video\/(?:BV[0-9a-z]{10}|av\d+)(?:\/|$)/i.test(url.pathname);
    } catch (_) { return false; }
  }

  async snapshot(view, options, contents) {
    const webview = this.webview(view);
    if (webview && !this.trustedGuest(webview)) return null;
    const data = webview
      ? await webview.executeJavaScript(`(${playerSnapshot})(document,{...${JSON.stringify(options)},describe:(${describeFrame}),startAudio:(${startAudio})})`)
      : playerSnapshot(view.containerEl, { ...options, describe: describeFrame, startAudio });
    if (!data || data.dataUrl || !options.frame || (!data.playing && !options.force) || !contents) return data;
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
    return Object.assign(data, describeFrame(canvas, options.quality, options.scene));
  }

  audio(view, from, end, reset = false) {
    const webview = this.webview(view);
    if (webview && !this.trustedGuest(webview)) return Promise.resolve(null);
    return webview
      ? webview.executeJavaScript(`(${readAudio})(document,${Number(from)},${Number(end)},${Boolean(reset)})`)
      : Promise.resolve(readAudio(view.containerEl, from, end, reset));
  }
}

module.exports = { PlayerCapture, playerSnapshot, describeFrame };
