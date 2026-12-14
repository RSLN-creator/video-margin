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
  // Selection priority; later criteria must never outrank earlier ones:
  // 1. Visible and playing.
  // 2. Visible and displaying a frame.
  // 3. Playing.
  // 4. Any view with a frame.
  // Do not use the rule "prefer anything not paused, otherwise take the first result". When two player tabs are open, the hidden one may be all[0],
  // causing the clock to read 0 instead of the position the user is watching and desynchronizing timestamps from screenshots.
  const drawable = videos.filter((element) => element.videoWidth);
  const shown = (element) => {
    // Having a layout rectangle does not mean an element is visible: visibility:hidden and opacity:0 may still produce a rectangle.
    // An inactive Obsidian leaf can be in exactly this state. Use checkVisibility when the browser provides it;
    // it also accounts for display:none, visibility:hidden, and content-visibility.
    if (typeof element.checkVisibility === 'function') {
      try {
        if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      } catch (_) {
        // Older implementations accept no arguments; fall back to the basic check rather than failing because options are unsupported.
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

function isBlankCanvas(canvas) {
  try {
    const size = 24;
    const probe = canvas.ownerDocument.createElement('canvas');
    probe.width = size;
    probe.height = size;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;
    let sum = 0;
    let min = 255;
    let max = 0;
    for (let i = 0; i < data.length; i += 4) {
      const luminance = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
      sum += luminance;
      min = Math.min(min, luminance);
      max = Math.max(max, luminance);
    }
    const mean = sum / (data.length / 4);
    return mean < 12 && max - min < 10;
  } catch (_) {
    // Sampling failure must not discard a potentially valid classroom frame.
    return false;
  }
}

function describeFrame(canvas, quality, scene) {
  const result = { dataUrl: canvas.toDataURL('image/jpeg', quality / 100) };
  result.blank = isBlankCanvas(canvas);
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
//
// Buffer length determines how much speech can be recovered in one request. The previous implementation retained only 18 seconds, so subtitle-free segments
// could transcribe only roughly the final 15 seconds. Most of the lesson explanation disappeared even though the resulting note
// still looked structurally valid. Retain 90 seconds to cover a 45-second capture interval plus the tail of the preceding segment.
// The memory cost is 90 s x 16 kHz x 4 bytes, approximately 5.8 MB, which is negligible for desktop Electron.
const AUDIO_BUFFER_SECONDS = 90;

/**
 * When Bilibili playback uses a webview, this function is serialized with toString() and executed in the guest process.
 * It therefore cannot reference any outer-scope binding; constants and helper functions do not exist in the guest,
 * and a ReferenceError would surface only as missing audio.
 * Constants and base64 encoding must be defined inline in the function body.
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
  // If captureStream is unavailable, the host cannot capture audio at all (for example, because of cross-origin restrictions or an older Chromium version).
  // This is different from a video with no audio track: the former may require another player, while the latter cannot be fixed by changing players.
  // Combining these outcomes would cause the UI to show the wrong recommendation.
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
      // end is the playback position at the end of this chunk; derive start from the sample count.
      // Do not guess or reuse the previous currentTime, or audio samples will gradually drift from the media timeline.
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
 * Read PCM samples for the [from, end] interval.
 *
 * The returned startMs/endMs describe the playback interval actually covered by the audio, not the window requested by the caller.
 * The ring buffer may contain less than 90 seconds, or capture may have started after the segment began. Callers must use this interval
 * when labeling evidence; otherwise, transcribing only the last 15 seconds could be misrepresented as transcription of the entire segment.
 *
 * As with startAudio, this function is serialized with toString() and executed in the guest; it must not reference outer-scope bindings.
 */
function readAudio(root, from, end, reset) {
  const audio = (root.defaultView || root.ownerDocument.defaultView).__videoMarginAudioSources?.get(root);
  if (!audio) return null;
  if (reset) {
    audio.close();
    return null;
  }
  // Include overlapping intervals using start < end rather than end <= end; otherwise a chunk crossing the window boundary would be dropped,
  // making each audio segment slightly shorter and cutting off sentence beginnings.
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
  // Inline base64 encoding because the guest cannot access outer-scope functions; a numeric array would increase message size by more than four times.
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

/** Detect audio-capture capabilities for the UI and diagnostics without starting capture. */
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
      if (url.protocol !== 'https:' || !/(^|\.)bilibili\.com$/.test(url.hostname)) return false;
      if (/^\/video\/(?:BV[0-9a-z]{10}|av\d+)(?:\/|$)/i.test(url.pathname)) return true;
      return /^\/cheese\/play\/(?:ep|ss)\d+\/?$/i.test(url.pathname);
    } catch (_) { return false; }
  }

  async snapshot(view, options, contents) {
    const webview = this.webview(view);
    // The media-view layer only mounts a toolbar for a visible HTML5 video. Do not
    // gate capture on the Bilibili hostname: the same sampler works in other guests.
    const data = webview
      ? await webview.executeJavaScript(`(${playerSnapshot})(document,{...${JSON.stringify(options)},describe:(function(){const isBlankCanvas=(${isBlankCanvas});return (${describeFrame});})(),startAudio:(${startAudio})})`)
      : playerSnapshot(view.containerEl, { ...options, describe: describeFrame, startAudio });
    if (!data) return data;
    const captureFailed = () => Object.assign(data, { dataUrl: null, blank: true, captureFailed: true });
    if (data.blank && (!options.frame || (!data.playing && !options.force) || !contents)) return captureFailed();
    if (!data.blank && (data.dataUrl || !options.frame || (!data.playing && !options.force) || !contents)) return data;
    const { x, y, width, height } = data.rect;
    const extent = webview ? { width: webview.clientWidth, height: webview.clientHeight }
      : { width: view.containerEl.ownerDocument.defaultView.innerWidth, height: view.containerEl.ownerDocument.defaultView.innerHeight };
    const captureWidth = Math.floor(Math.min(width + Math.min(x, 0), extent.width - Math.max(0, x)));
    const captureHeight = Math.floor(Math.min(height + Math.min(y, 0), extent.height - Math.max(0, y)));
    if (captureWidth < 2 || captureHeight < 2) return data.blank ? captureFailed() : data;
    const image = await contents.capturePage({ x: Math.max(0, Math.floor(x)), y: Math.max(0, Math.floor(y)), width: captureWidth, height: captureHeight });
    if (image.isEmpty()) return data.blank ? captureFailed() : data;
    const size = image.getSize();
    const scaled = size.width > options.maxWidth ? image.resize({ width: options.maxWidth }) : image;
    const decoded = new Image();
    decoded.src = scaled.toDataURL();
    await decoded.decode();
    const canvas = view.containerEl.ownerDocument.createElement('canvas');
    canvas.width = decoded.naturalWidth;
    canvas.height = decoded.naturalHeight;
    canvas.getContext('2d').drawImage(decoded, 0, 0);
    const described = describeFrame(canvas, options.quality, options.scene);
    if (described.blank) return captureFailed();
    return Object.assign(data, described);
  }

  audio(view, from, end, reset = false) {
    const webview = this.webview(view);
    return webview
      ? webview.executeJavaScript(`(${readAudio})(document,${Number(from)},${Number(end)},${Boolean(reset)})`)
      : Promise.resolve(readAudio(view.containerEl, from, end, reset));
  }
}

module.exports = { PlayerCapture, playerSnapshot, describeFrame, isBlankCanvas, audioCapability, AUDIO_BUFFER_SECONDS };
