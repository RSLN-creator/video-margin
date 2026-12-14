'use strict';

/**
 * Detect a visible HTML5 video inside a Web Viewer guest and cache its picture rectangle.
 *
 * Bilibili playback pages are not assumed to show a toolbar: the overlay mounts only while
 * a visible video element exists, and the same probe lets non-Bilibili pages participate.
 * Probes are throttled and deduplicated; geometry alone never proves playback success.
 */

const GUEST_VIDEO_PROBE = `(function(){
  function shown(el) {
    if (!el) return null;
    if (typeof el.checkVisibility === 'function') {
      var visible = false;
      try { visible = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); }
      catch (_) {
        try { visible = el.checkVisibility(); } catch (__) { visible = true; }
      }
      if (!visible) return null;
    }
    var style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return null;
    var r = el.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    var visibleW = Math.min(r.right, vw) - Math.max(r.left, 0);
    var visibleH = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    if (!(r.width > 0 && r.height > 0)) return null;
    return { el: el, rect: r, style: style, onScreen: visibleW > 0 && visibleH > 0 };
  }
  var roots = [document];
  var candidates = [];
  for (var i = 0; i < roots.length; i += 1) {
    var root = roots[i];
    var list = root.querySelectorAll ? root.querySelectorAll('video') : [];
    for (var j = 0; j < list.length; j += 1) candidates.push(list[j]);
    var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (var k = 0; k < all.length; k += 1) if (all[k].shadowRoot) roots.push(all[k].shadowRoot);
  }
  var visible = [];
  for (var n = 0; n < candidates.length; n += 1) {
    var hit = shown(candidates[n]);
    if (hit) visible.push(hit);
  }
  if (!visible.length) return { visible: false };
  var chosen = visible.find(function(item){ return item.onScreen && !item.el.paused && !item.el.ended; })
    || visible.find(function(item){ return item.onScreen; })
    || visible.find(function(item){ return !item.el.paused && !item.el.ended; })
    || visible[0];
  var rect = chosen.rect;
  var vw = window.innerWidth || document.documentElement.clientWidth || 0;
  var vh = window.innerHeight || document.documentElement.clientHeight || 0;
  var vwN = Number(chosen.el.videoWidth) || 0;
  var vhN = Number(chosen.el.videoHeight) || 0;
  var fit = chosen.style.objectFit || 'contain';
  var picture = { top: rect.top, left: rect.left, width: rect.width, height: rect.height };
  if ((fit === 'contain' || !fit) && vwN > 0 && vhN > 0) {
    var scale = Math.min(rect.width / vwN, rect.height / vhN);
    var pw = vwN * scale;
    var ph = vhN * scale;
    picture = { top: rect.top + (rect.height - ph) / 2, left: rect.left + (rect.width - pw) / 2, width: pw, height: ph };
  }
  return {
    visible: true,
    onScreen: chosen.onScreen,
    playing: !chosen.el.paused && !chosen.el.ended,
    rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    picture: picture,
    viewport: { width: vw, height: vh },
    videoWidth: vwN,
    videoHeight: vhN,
    fit: fit
  };
})`;

function validRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = Number(rect.left);
  const top = Number(rect.top);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { left, top, width, height };
}

function normalizeSurface(raw) {
  if (!raw || raw.visible !== true) return { visible: false, picture: null, rect: null, playing: false };
  const picture = validRect(raw.picture);
  const rect = validRect(raw.rect);
  if (!picture || !rect) return { visible: false, picture: null, rect: null, playing: false };
  const viewport = raw.viewport && Number(raw.viewport.width) > 0 && Number(raw.viewport.height) > 0
    ? { width: Number(raw.viewport.width), height: Number(raw.viewport.height) }
    : null;
  return {
    visible: true,
    onScreen: raw.onScreen !== false,
    playing: raw.playing === true,
    rect,
    picture,
    viewport,
    videoWidth: Number(raw.videoWidth) || 0,
    videoHeight: Number(raw.videoHeight) || 0,
    fit: String(raw.fit || 'contain'),
  };
}

function sameSurface(a, b) {
  if (!a || !b) return false;
  if (a.visible !== b.visible || a.playing !== b.playing || a.onScreen !== b.onScreen) return false;
  if (!a.visible) return true;
  const rectA = a.picture;
  const rectB = b.picture;
  if (!rectA || !rectB) return false;
  return ['left', 'top', 'width', 'height'].every((key) => Math.round(rectA[key]) === Math.round(rectB[key]));
}

class WebviewSurfaceTracker {
  constructor({ intervalMs = 700, now = () => Date.now() } = {}) {
    this.intervalMs = Math.max(100, Number(intervalMs) || 700);
    this.now = now;
    this.states = new WeakMap();
    this.lastProbeAt = new WeakMap();
    this.pending = new WeakMap();
  }

  state(guest) {
    return guest ? this.states.get(guest) || null : null;
  }

  isVisible(guest) {
    return this.state(guest)?.visible === true;
  }

  invalidate(guest) {
    if (!guest) return;
    const previous = this.states.get(guest) || null;
    this.states.delete(guest);
    this.lastProbeAt.delete(guest);
    return previous;
  }

  async probe(guest, { force = false } = {}) {
    if (!guest || typeof guest.executeJavaScript !== 'function') {
      const state = { visible: false, picture: null, rect: null, playing: false, unsupported: true, atMs: this.now() };
      if (guest) this.states.set(guest, state);
      return state;
    }
    const pending = this.pending.get(guest);
    if (pending) return pending;
    const previous = this.states.get(guest) || null;
    const last = this.lastProbeAt.get(guest) || 0;
    if (!force && previous && this.now() - last < this.intervalMs) return previous;
    const startedAt = this.now();
    const task = Promise.resolve()
      .then(() => guest.executeJavaScript(`(${GUEST_VIDEO_PROBE})()`))
      .then((raw) => ({ ...normalizeSurface(raw), error: null, atMs: this.now() }))
      .catch((error) => ({
        visible: false, picture: null, rect: null, playing: false,
        error: String(error?.message || error).slice(0, 160), atMs: this.now(),
      }))
      .then((state) => {
        this.states.set(guest, state);
        this.lastProbeAt.set(guest, startedAt);
        return state;
      })
      .finally(() => { this.pending.delete(guest); });
    this.pending.set(guest, task);
    return task;
  }
}

module.exports = {
  GUEST_VIDEO_PROBE,
  normalizeSurface,
  sameSurface,
  WebviewSurfaceTracker,
};
