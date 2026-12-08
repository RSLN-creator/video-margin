'use strict';

const { ItemView, setIcon } = require('obsidian');
const { getRecentMarkdownFiles, isMarkdownVaultChange, relativeTime } = require('../ui/home-model');

const HOME_VIEW_TYPE = 'video-margin-home';

class VideoMarginHomeView extends ItemView {
  constructor(leaf, plugin, viewType) {
    super(leaf);
    this.plugin = plugin;
    this.viewType = viewType;
  }

  getViewType() { return this.viewType; }
  getDisplayText() { return 'Video Margin'; }
  getIcon() { return 'home'; }

  async onOpen() {
    this.render();
    const refreshRecentForMarkdown = (file, oldPath) => {
      if (isMarkdownVaultChange(file, oldPath)) this.renderRecent();
    };
    this.registerEvent(this.app.vault.on('create', refreshRecentForMarkdown));
    this.registerEvent(this.app.vault.on('modify', refreshRecentForMarkdown));
    this.registerEvent(this.app.vault.on('delete', refreshRecentForMarkdown));
    this.registerEvent(this.app.vault.on('rename', refreshRecentForMarkdown));
  }

  async onClose() {
    this.contentEl.empty();
    this.contentEl.removeClass('vm-home');
  }

  // Resolve every quick action against the host at render/click time; unavailable core commands stay hidden.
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
      ['app:open-file', 'folder-open', '打开文件', '使用 Obsidian 原生文件打开器'],
      ['webviewer:open', 'globe', '网页浏览器', '若当前版本提供 Web viewer 命令'],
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
    recent.createEl('h3', { text: '最近更新的笔记' });
    this.recentEl = recent.createDiv({ cls: 'vm-home-recent' });
    this.renderRecent();
  }

  renderRecent() {
    if (!this.recentEl?.isConnected) return;
    this.recentEl.empty();
    const files = getRecentMarkdownFiles(this.app.vault, 8);
    if (!files.length) {
      this.recentEl.createDiv({ cls: 'vm-home-empty', text: '还没有笔记。这里会按 Vault 修改时间列出最近更新的 Markdown 文件。' });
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
