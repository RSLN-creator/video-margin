'use strict';
const { ItemView, Modal, Notice, Setting } = require('obsidian');
const { PLAYER_VIEW_TYPE } = require('./contracts');

// 视图类型标识的唯一属主是 contracts.js（本文件要 require('obsidian')，
// 而识别媒体视图的适配器不依赖 Obsidian，不能反过来 require 这里）。
const VIEW_TYPE = PLAYER_VIEW_TYPE;
const VIDEO_EXTENSIONS = /^(mp4|webm|ogv|mov|m4v|mkv)$/i;

function isVideoFile(file) { return VIDEO_EXTENSIONS.test(file?.extension || ''); }

async function openVideo(app, source) {
  const leaf = app.workspace.getLeaf('tab');
  if (source.kind === 'bilibili') {
    try {
      // 不探测 app.internalPlugins 的私有对象结构；直接尝试打开已注册的 Web Viewer。
      // 视图类型是 Obsidian 内部实现，但 setViewState 是当前桌面版可用的宿主入口。
      await leaf.setViewState({ type: 'webviewer', active: true, state: { url: source.url, navigate: true } });
      await app.workspace.revealLeaf(leaf);
      return { kind: 'webviewer' };
    } catch (error) {
      leaf.detach();
      try {
        // Obsidian 会把 window.open 路由到 Web Viewer（若启用），否则交给系统浏览器。
        window.open(source.url);
      } catch (fallbackError) {
        throw new Error(
          `Obsidian Web Viewer 打开失败（${error?.message || error}）；系统浏览器回退也失败（${fallbackError?.message || fallbackError}）`,
        );
      }
      new Notice('已改用系统浏览器打开 B 站。系统浏览器不支持 Video Margin 的跟随工具栏；如需跟随，请启用 Obsidian 核心插件「网页浏览器」。', 9000);
      return { kind: 'external' };
    }
  }

  const file = app.vault.getAbstractFileByPath(source.path);
  if (!source.native && file?.extension && app.viewRegistry?.typeByExtension?.[file.extension] === 'mx-file') {
    await leaf.openFile(file);
  } else {
    await leaf.setViewState({ type: VIEW_TYPE, active: true, state: { source } });
  }
  await app.workspace.revealLeaf(leaf);
  return { kind: 'player' };
}

function biliURL(input) {
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';

    // B 站分享短链：保留在官方短链域名内，让 Web Viewer/浏览器完成跳转。
    if (url.hostname === 'b23.tv') {
      const code = /^\/([a-z0-9_-]{4,32})\/?$/i.exec(url.pathname)?.[1];
      return code ? `https://b23.tv/${code}` : '';
    }

    if (!['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(url.hostname)) return '';
    // 只放行真实播放页；课程详情页不能被当作视频播放器打开。
    const cheese = new RegExp('^/cheese/play/(ss|ep)([0-9]+)', 'i').exec(url.pathname);
    if (cheese && (cheese[0] === url.pathname || cheese[0] + '/' === url.pathname)) {
      return 'https://www.bilibili.com/cheese/play/' + cheese[1].toLowerCase() + cheese[2];
    }
    const bvid = /^\/video\/(BV[a-z0-9]{10})\/?$/i.exec(url.pathname)?.[1];
    if (!bvid) return '';
    const canonical = new URL(`https://www.bilibili.com/video/${bvid}/`);
    for (const key of ['p', 't']) {
      const value = Number(url.searchParams.get(key));
      if (Number.isFinite(value) && value > 0) canonical.searchParams.set(key, String(value));
    }
    return canonical.href;
  } catch (_) {
    return '';
  }
}

class PlayerView extends ItemView {
  constructor(leaf, plugin = null) {
    super(leaf);
    this.plugin = plugin;
    this.videoElement = null;
    this.playbackHandlers = null;
    this.lastPlaybackSaved = null;
    this.pendingPlaybackCheckpoint = null;
    this.playbackCheckpointDrain = null;
    this.playbackEnded = false;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return this.mediaFile?.basename || 'Video Margin'; }
  getIcon() { return 'video'; }

  async setState(state, result) {
    await this.persistPlaybackCheckpoint(true).catch((error) => this.reportPlaybackCheckpointError(error));
    await super.setState(state, result);
    this.source = state?.source || null;
    this.renderPlayer();
  }

  getState() { return { source: this.source || null }; }

  async onOpen() { this.renderPlayer(); }

  async onClose() {
    await this.persistPlaybackCheckpoint(true).catch((error) => this.reportPlaybackCheckpointError(error));
    await this.playbackCheckpointDrain?.catch((error) => this.reportPlaybackCheckpointError(error));
    this.detachVideoListeners();
    this.contentEl.empty();
  }

  detachVideoListeners() {
    if (this.videoElement && this.playbackHandlers) {
      for (const [event, handler] of Object.entries(this.playbackHandlers)) {
        this.videoElement.removeEventListener?.(event, handler);
      }
    }
    this.videoElement = null;
    this.playbackHandlers = null;
  }

  reportPlaybackCheckpointError(error) {
    if (typeof this.plugin?.reportPlaybackCheckpointError === 'function') {
      this.plugin.reportPlaybackCheckpointError(error);
    } else {
      console.warn('[video-margin] 最近播放进度保存失败', error);
    }
  }

  async persistPlaybackCheckpoint(force = false) {
    const video = this.videoElement;
    const file = this.mediaFile;
    if (this.playbackEnded || !video || !isVideoFile(file)
      || typeof this.plugin?.savePlaybackCheckpoint !== 'function') return false;

    const currentTime = Number(video.currentTime);
    if (!Number.isFinite(currentTime) || currentTime < 0) return false;
    const now = Date.now();
    const checkpoint = {
      path: file.path,
      positionMs: Math.max(0, Math.floor(currentTime * 1000)),
      durationMs: Number.isFinite(Number(video.duration)) && Number(video.duration) > 0
        ? Math.floor(Number(video.duration) * 1000)
        : 0,
      updatedAtMs: now,
    };
    const reference = this.pendingPlaybackCheckpoint || this.lastPlaybackSaved;
    const hasUndrainedCheckpoint = Boolean(this.pendingPlaybackCheckpoint && !this.playbackCheckpointDrain);
    if (reference && !hasUndrainedCheckpoint) {
      const distance = Math.abs(checkpoint.positionMs - reference.positionMs);
      const age = Math.max(0, now - reference.updatedAtMs);
      if ((!force && distance < 10000 && age < 15000)
        || (distance === 0 && age < 1500)) {
        return this.playbackCheckpointDrain || false;
      }
    }

    this.pendingPlaybackCheckpoint = checkpoint;
    if (!this.playbackCheckpointDrain) {
      this.playbackCheckpointDrain = (async () => {
        while (this.pendingPlaybackCheckpoint) {
          const next = this.pendingPlaybackCheckpoint;
          this.pendingPlaybackCheckpoint = null;
          try {
            await this.plugin.savePlaybackCheckpoint(next);
            this.lastPlaybackSaved = { positionMs: next.positionMs, updatedAtMs: next.updatedAtMs };
          } catch (error) {
            this.pendingPlaybackCheckpoint = next;
            throw error;
          }
        }
      })().finally(() => {
        this.playbackCheckpointDrain = null;
      });
    }
    return this.playbackCheckpointDrain;
  }

  async onPlaybackEnded() {
    this.playbackEnded = true;
    let failure = null;
    try {
      await this.playbackCheckpointDrain;
    } catch (error) {
      failure = error;
    }
    // An ended video must not leave an old resume point behind merely because
    // the final position write failed; the clear is an independent best effort.
    try {
      await this.plugin?.clearPlaybackCheckpoint?.();
      this.lastPlaybackSaved = null;
      this.pendingPlaybackCheckpoint = null;
    } catch (error) {
      failure ||= error;
    }
    if (failure) this.reportPlaybackCheckpointError(failure);
  }

  renderPlayer() {
    this.detachVideoListeners();
    this.playbackEnded = false;
    this.contentEl.empty();
    this.contentEl.addClass('vm-player');
    const body = this.contentEl.createDiv({ cls: 'vm-player-body' });
    this.mediaFile = null;
    if (this.source?.kind === 'file') {
      const file = this.app.vault.getFileByPath?.(this.source.path) || this.app.vault.getAbstractFileByPath(this.source.path);
      if (file?.extension) {
        this.mediaFile = file;
        const video = body.createEl('video', { attr: { controls: '', playsinline: '', preload: 'metadata' } });
        video.crossOrigin = 'anonymous';
        this.videoElement = video;
        this.playbackHandlers = {
          timeupdate: () => {
            void this.persistPlaybackCheckpoint(false).catch((error) => this.reportPlaybackCheckpointError(error));
          },
          pause: () => {
            void this.persistPlaybackCheckpoint(true).catch((error) => this.reportPlaybackCheckpointError(error));
          },
          ended: () => { void this.onPlaybackEnded(); },
        };
        for (const [event, handler] of Object.entries(this.playbackHandlers)) video.addEventListener(event, handler);
        if (Number.isFinite(this.source.position) && this.source.position > 0) {
          const position = this.source.position;
          const restorePosition = () => {
            const duration = Number(video.duration);
            video.currentTime = Number.isFinite(duration) && duration > 0 ? Math.min(position, duration) : position;
          };
          video.addEventListener('loadedmetadata', restorePosition, { once: true });
          this.playbackHandlers.loadedmetadata = restorePosition;
        }
        video.src = this.app.vault.getResourcePath(file);
        return;
      }
    } else if (this.source?.kind === 'bilibili') {
      const link = biliURL(this.source.url);
      if (link) body.createEl('button', { text: '在 Obsidian 网页浏览器中打开' }).onclick = () => void openVideo(this.app, { kind: 'bilibili', url: link });
    }
    body.createEl('p', { text: '使用「Video Margin：打开视频」选择库内视频或打开 B 站链接。' });
  }
}

class PlayerPicker extends Modal {
  constructor(app, open) {
    super(app);
    this.openPlayer = open;
  }

  onOpen() {
    this.setTitle('打开视频');
    let link = '';
    let path = '';
    const launch = (source) => {
      if (!source) return;
      this.close();
      this.openPlayer(source).catch((error) => new Notice(`无法打开播放器：${error?.message || error}`, 9000));
    };
    new Setting(this.contentEl).setName('B 站视频链接')
      .addText((text) => text.setPlaceholder('https://www.bilibili.com/video/BV… 或 /cheese/play/ss…').onChange((value) => { link = value.trim(); }))
      .addButton((button) => button.setButtonText('打开').onClick(() => {
        const url = biliURL(link);
        if (!url) return new Notice('请输入 B 站视频链接（/video/BV… 或付费课程 /cheese/play/ss…）');
        launch({ kind: 'bilibili', url });
      }));
    new Setting(this.contentEl).setName('库内视频')
      .addDropdown((menu) => {
        menu.addOption('', '选择视频');
        for (const file of this.app.vault.getFiles()) {
          if (isVideoFile(file)) menu.addOption(file.path, file.path);
        }
        menu.onChange((value) => { path = value; });
      })
      .addButton((button) => button.setButtonText('打开').onClick(() => {
        if (path) launch({ kind: 'file', path });
      }))
      .addExtraButton((button) => button.setIcon('audio-lines').setTooltip('以支持取音的库内播放器打开').onClick(() => {
        if (path) launch({ kind: 'file', path, native: true });
      }));
  }
}

module.exports = { VIEW_TYPE, PlayerView, PlayerPicker, openVideo, biliURL, isVideoFile };
, 'i').exec(url.pathname);
    if (cheese) return `https://www.bilibili.com/cheese/play/${cheese[1].toLowerCase()}${cheese[2]}`;
    const bvid = /^\/video\/(BV[a-z0-9]{10})\/?$/i.exec(url.pathname)?.[1];
    if (!bvid) return '';
    const canonical = new URL(`https://www.bilibili.com/video/${bvid}/`);
    for (const key of ['p', 't']) {
      const value = Number(url.searchParams.get(key));
      if (Number.isFinite(value) && value > 0) canonical.searchParams.set(key, String(value));
    }
    return canonical.href;
  } catch (_) {
    return '';
  }
}

class PlayerView extends ItemView {
  constructor(leaf, plugin = null) {
    super(leaf);
    this.plugin = plugin;
    this.videoElement = null;
    this.playbackHandlers = null;
    this.lastPlaybackSaved = null;
    this.pendingPlaybackCheckpoint = null;
    this.playbackCheckpointDrain = null;
    this.playbackEnded = false;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return this.mediaFile?.basename || 'Video Margin'; }
  getIcon() { return 'video'; }

  async setState(state, result) {
    await this.persistPlaybackCheckpoint(true).catch((error) => this.reportPlaybackCheckpointError(error));
    await super.setState(state, result);
    this.source = state?.source || null;
    this.renderPlayer();
  }

  getState() { return { source: this.source || null }; }

  async onOpen() { this.renderPlayer(); }

  async onClose() {
    await this.persistPlaybackCheckpoint(true).catch((error) => this.reportPlaybackCheckpointError(error));
    await this.playbackCheckpointDrain?.catch((error) => this.reportPlaybackCheckpointError(error));
    this.detachVideoListeners();
    this.contentEl.empty();
  }

  detachVideoListeners() {
    if (this.videoElement && this.playbackHandlers) {
      for (const [event, handler] of Object.entries(this.playbackHandlers)) {
        this.videoElement.removeEventListener?.(event, handler);
      }
    }
    this.videoElement = null;
    this.playbackHandlers = null;
  }

  reportPlaybackCheckpointError(error) {
    if (typeof this.plugin?.reportPlaybackCheckpointError === 'function') {
      this.plugin.reportPlaybackCheckpointError(error);
    } else {
      console.warn('[video-margin] 最近播放进度保存失败', error);
    }
  }

  async persistPlaybackCheckpoint(force = false) {
    const video = this.videoElement;
    const file = this.mediaFile;
    if (this.playbackEnded || !video || !isVideoFile(file)
      || typeof this.plugin?.savePlaybackCheckpoint !== 'function') return false;

    const currentTime = Number(video.currentTime);
    if (!Number.isFinite(currentTime) || currentTime < 0) return false;
    const now = Date.now();
    const checkpoint = {
      path: file.path,
      positionMs: Math.max(0, Math.floor(currentTime * 1000)),
      durationMs: Number.isFinite(Number(video.duration)) && Number(video.duration) > 0
        ? Math.floor(Number(video.duration) * 1000)
        : 0,
      updatedAtMs: now,
    };
    const reference = this.pendingPlaybackCheckpoint || this.lastPlaybackSaved;
    const hasUndrainedCheckpoint = Boolean(this.pendingPlaybackCheckpoint && !this.playbackCheckpointDrain);
    if (reference && !hasUndrainedCheckpoint) {
      const distance = Math.abs(checkpoint.positionMs - reference.positionMs);
      const age = Math.max(0, now - reference.updatedAtMs);
      if ((!force && distance < 10000 && age < 15000)
        || (distance === 0 && age < 1500)) {
        return this.playbackCheckpointDrain || false;
      }
    }

    this.pendingPlaybackCheckpoint = checkpoint;
    if (!this.playbackCheckpointDrain) {
      this.playbackCheckpointDrain = (async () => {
        while (this.pendingPlaybackCheckpoint) {
          const next = this.pendingPlaybackCheckpoint;
          this.pendingPlaybackCheckpoint = null;
          try {
            await this.plugin.savePlaybackCheckpoint(next);
            this.lastPlaybackSaved = { positionMs: next.positionMs, updatedAtMs: next.updatedAtMs };
          } catch (error) {
            this.pendingPlaybackCheckpoint = next;
            throw error;
          }
        }
      })().finally(() => {
        this.playbackCheckpointDrain = null;
      });
    }
    return this.playbackCheckpointDrain;
  }

  async onPlaybackEnded() {
    this.playbackEnded = true;
    let failure = null;
    try {
      await this.playbackCheckpointDrain;
    } catch (error) {
      failure = error;
    }
    // An ended video must not leave an old resume point behind merely because
    // the final position write failed; the clear is an independent best effort.
    try {
      await this.plugin?.clearPlaybackCheckpoint?.();
      this.lastPlaybackSaved = null;
      this.pendingPlaybackCheckpoint = null;
    } catch (error) {
      failure ||= error;
    }
    if (failure) this.reportPlaybackCheckpointError(failure);
  }

  renderPlayer() {
    this.detachVideoListeners();
    this.playbackEnded = false;
    this.contentEl.empty();
    this.contentEl.addClass('vm-player');
    const body = this.contentEl.createDiv({ cls: 'vm-player-body' });
    this.mediaFile = null;
    if (this.source?.kind === 'file') {
      const file = this.app.vault.getFileByPath?.(this.source.path) || this.app.vault.getAbstractFileByPath(this.source.path);
      if (file?.extension) {
        this.mediaFile = file;
        const video = body.createEl('video', { attr: { controls: '', playsinline: '', preload: 'metadata' } });
        video.crossOrigin = 'anonymous';
        this.videoElement = video;
        this.playbackHandlers = {
          timeupdate: () => {
            void this.persistPlaybackCheckpoint(false).catch((error) => this.reportPlaybackCheckpointError(error));
          },
          pause: () => {
            void this.persistPlaybackCheckpoint(true).catch((error) => this.reportPlaybackCheckpointError(error));
          },
          ended: () => { void this.onPlaybackEnded(); },
        };
        for (const [event, handler] of Object.entries(this.playbackHandlers)) video.addEventListener(event, handler);
        if (Number.isFinite(this.source.position) && this.source.position > 0) {
          const position = this.source.position;
          const restorePosition = () => {
            const duration = Number(video.duration);
            video.currentTime = Number.isFinite(duration) && duration > 0 ? Math.min(position, duration) : position;
          };
          video.addEventListener('loadedmetadata', restorePosition, { once: true });
          this.playbackHandlers.loadedmetadata = restorePosition;
        }
        video.src = this.app.vault.getResourcePath(file);
        return;
      }
    } else if (this.source?.kind === 'bilibili') {
      const link = biliURL(this.source.url);
      if (link) body.createEl('button', { text: '在 Obsidian 网页浏览器中打开' }).onclick = () => void openVideo(this.app, { kind: 'bilibili', url: link });
    }
    body.createEl('p', { text: '使用「Video Margin：打开视频」选择库内视频或打开 B 站链接。' });
  }
}

class PlayerPicker extends Modal {
  constructor(app, open) {
    super(app);
    this.openPlayer = open;
  }

  onOpen() {
    this.setTitle('打开视频');
    let link = '';
    let path = '';
    const launch = (source) => {
      if (!source) return;
      this.close();
      this.openPlayer(source).catch((error) => new Notice(`无法打开播放器：${error?.message || error}`, 9000));
    };
    new Setting(this.contentEl).setName('B 站视频链接')
      .addText((text) => text.setPlaceholder('https://www.bilibili.com/video/BV… 或 /cheese/play/ss…').onChange((value) => { link = value.trim(); }))
      .addButton((button) => button.setButtonText('打开').onClick(() => {
        const url = biliURL(link);
        if (!url) return new Notice('请输入 B 站视频链接（/video/BV… 或付费课程 /cheese/play/ss…）');
        launch({ kind: 'bilibili', url });
      }));
    new Setting(this.contentEl).setName('库内视频')
      .addDropdown((menu) => {
        menu.addOption('', '选择视频');
        for (const file of this.app.vault.getFiles()) {
          if (isVideoFile(file)) menu.addOption(file.path, file.path);
        }
        menu.onChange((value) => { path = value; });
      })
      .addButton((button) => button.setButtonText('打开').onClick(() => {
        if (path) launch({ kind: 'file', path });
      }))
      .addExtraButton((button) => button.setIcon('audio-lines').setTooltip('以支持取音的库内播放器打开').onClick(() => {
        if (path) launch({ kind: 'file', path, native: true });
      }));
  }
}

module.exports = { VIEW_TYPE, PlayerView, PlayerPicker, openVideo, biliURL, isVideoFile };
