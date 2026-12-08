'use strict';

const { ItemView, setIcon } = require('obsidian');

const HOME_VIEW_TYPE = 'video-margin-home';

function getRecentMarkdownFiles(vault, limit = 8) {
  return (vault?.getMarkdownFiles?.() || [])
    .filter((file) => Number.isFinite(file?.stat?.mtime))
    .sort((a, b) => b.stat.mtime - a.stat.mtime)
    .slice(0, Math.max(0, limit));
}

function relativeTime(timestamp, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return days < 30 ? `${days} 天前` : new Date(timestamp).toLocaleDateString();
}

class VideoMarginHomeView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return HOME_VIEW_TYPE; }
  getDisplayText() { return 'Video Margin'; }
  getIcon() { return 'home'; }

  async onOpen() {
    this.render();
    this.registerEvent(this.app.vault.on('create', () => this.renderRecent()));
    this.registerEvent(this.app.vault.on('modify', () => this.renderRecent()));
    this.registerEvent(this.app.vault.on('delete', () => this.renderRecent()));
    this.registerEvent(this.app.vault.on('rename', () => this.renderRecent()));
  }

  async onClose() {
    this.contentEl.empty();
  }

  runCommand(id) {
    const command = this.app.commands?.findCommand?.(id);
    if (!command) return false;
    return this.app.commands.executeCommandById(id);
  }

  action(parent, icon, title, description, callback) {
    const button = parent.createEl('button', { cls: 'vm-home-action', attr: { type: 'button' } });
    const iconEl = button.createSpan({ cls: 'vm-home-action-icon' });
    setIcon(iconEl, icon);
    const copy = button.createDiv({ cls: 'vm-home-action-copy' });
    copy.createDiv({ cls: 'vm-home-action-title', text: title });
    copy.createDiv({ cls: 'vm-home-action-desc', text: description });
    button.addEventListener('click', callback);
    return button;
  }

  render() {
    const root = this.contentEl;
    root.empty();
    root.addClass('vm-home');
    const header = root.createDiv({ cls: 'vm-home-header' });
    const heading = header.createDiv();
    heading.createDiv({ cls: 'vm-home-eyebrow', text: 'VIDEO MARGIN / STUDY WORKSPACE' });
    heading.createEl('h1', { cls: 'vm-home-title', text: '把课堂变成可复习的知识' });
    heading.createDiv({ cls: 'vm-home-subtitle', text: '从视频采集、课程笔记到复习入口，在同一个工作台继续学习。' });

    const quick = root.createDiv({ cls: 'vm-home-section' });
    quick.createEl('h3', { text: '快速操作' });
    const actions = quick.createDiv({ cls: 'vm-home-actions' });
    const candidates = [
      ['file-explorer:new-file', 'file-plus', '新建笔记', '使用 Obsidian 原生命令'],
      ['canvas:new-file', 'layout-dashboard', '新建白板', '使用 Obsidian Canvas'],
      ['bases:create-new-base', 'database', '新建数据库', '若当前 Obsidian 版本提供 Bases 命令'],
      ['video-margin:open-player', 'play-square', '打开媒体', '选择本地或网页视频'],
    ];
    let available = 0;
    for (const [id, icon, title, desc] of candidates) {
      if (!this.app.commands?.findCommand?.(id)) continue;
      available += 1;
      this.action(actions, icon, title, desc, () => this.runCommand(id));
    }
    if (!available) actions.createDiv({ cls: 'vm-home-empty', text: '当前版本未发现可用的快速操作命令。可通过命令面板执行 Obsidian 原生命令。' });

    const recent = root.createDiv({ cls: 'vm-home-section' });
    recent.createEl('h3', { text: '最近学习' });
    this.recentEl = recent.createDiv({ cls: 'vm-home-recent' });
    this.renderRecent();
  }

  renderRecent() {
    if (!this.recentEl?.isConnected) return;
    this.recentEl.empty();
    const files = getRecentMarkdownFiles(this.app.vault, 8);
    if (!files.length) {
      this.recentEl.createDiv({ cls: 'vm-home-empty', text: '还没有课程笔记。开始跟随视频后，最近打开的学习笔记会出现在这里。' });
      return;
    }
    for (const file of files) {
      const row = this.recentEl.createEl('button', { attr: { type: 'button' } });
      row.createSpan({ cls: 'vm-home-recent-name', text: file.basename || file.path });
      row.createSpan({ cls: 'vm-home-recent-time', text: relativeTime(file.stat.mtime) });
      row.addEventListener('click', () => {
        const leaf = this.app.workspace.getLeaf(false);
        void leaf.openFile(file);
      });
    }
  }
}

module.exports = { HOME_VIEW_TYPE, VideoMarginHomeView, getRecentMarkdownFiles, relativeTime };
