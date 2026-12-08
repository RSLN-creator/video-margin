'use strict';

/*
 * Obsidian 帧捕获适配器。
 *
 * 三条取帧路径，按优先级：webview 的 webContents.capturePage()（在线视频，不打断播放）、
 * <video> + canvas（本地文件）、放弃并返回空。
 *
 * 约束：不碰业务状态，只回答"这个视图的 webContents 拿不拿得到"。
 * @electron/remote 在非 Electron 环境不存在，构造时静默置空由调用方判空。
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

  /** 找到当前视图对应的 webview webContents */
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
