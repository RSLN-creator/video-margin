'use strict';

/**
 * Obsidian frame-capture adapter.
 *
 * Frame sources are tried in priority order:
 * 1. webview webContents.capturePage() for online video without interrupting playback.
 * 2. video element plus canvas for local files.
 * 3. Return null when neither source is available.
 *
 * This adapter does not own business state; it only resolves whether the view's
 * webContents can be accessed. @electron/remote is unavailable outside Electron,
 * so construction leaves the capability unset and callers perform the availability check.
 */


class CaptureAdapter {
  constructor(plugin) {
    this.plugin = plugin;
    this.remote = null;
    try {
      // eslint-disable-next-line global-require
      this.remote = require('@electron/remote');
    } catch (_) {
      this.remote = null;
    }
  }

  /** Return the webContents associated with the current view's webview. */
  contentsForCapture(view) {
    if (view.containerEl?.querySelector('webview')) return this.webContentsFor(view);
    if (view.getViewType() === 'mx-file' && view.containerEl.ownerDocument === document) {
      try { return this.remote?.getCurrentWebContents(); } catch (_) { return null; }
    }
    return null;
  }

  webContentsFor(view) {
    if (!this.remote) return null;
    const root = view && view.containerEl;
    if (!root) return null;
    const wv = root.querySelector('webview');
    if (!wv) return null;
    try {
      const id = wv.getWebContentsId ? wv.getWebContentsId() : null;
      if (id == null) return null;
      return this.remote.webContents.fromId(id) || null;
    } catch (_) {
      return null;
    }
  }

}

module.exports = { CaptureAdapter };
