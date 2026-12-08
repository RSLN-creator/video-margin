'use strict';
/*
 * 笔记预览 Modal：渲染 Markdown，并把 obsidian://video-margin?t=… 链接交接回宿主。
 *
 * 为什么独立：它是纯展示组件，和插件装配无关；把它留在入口文件里
 * 会让 host 文件同时承担"生命周期"和"渲染视图"两种职责。
 *
 * 约束：渲染失败只提示、不抛；预览是只读视图，绝不写回笔记。
 */

const { Modal, Component, MarkdownRenderer, Notice } = require('obsidian');

class NotePreview extends Modal {
  constructor(app, file, markdown, openLocalTimestamp) {
    super(app);
    this.file = file;
    this.markdown = markdown;
    this.openLocalTimestamp = openLocalTimestamp;
    this.renderScope = new Component();
  }

  onOpen() {
    this.setTitle(this.file.basename);
    this.contentEl.addClass('markdown-rendered', 'vm-note-preview');
    this.renderScope.registerDomEvent(this.contentEl, 'click', (event) => {
      const href = event.target.closest?.('a')?.getAttribute('href');
      if (!href?.startsWith('obsidian://video-margin?')) return;
      event.preventDefault();
      event.stopPropagation();
      this.close();
      void this.openLocalTimestamp(Object.fromEntries(new URL(href).searchParams));
    }, { capture: true });
    this.renderScope.load();
    void MarkdownRenderer.render(this.app, this.markdown, this.contentEl, this.file.path, this.renderScope)
      .catch(() => { if (this.contentEl.isConnected) new Notice('笔记预览渲染失败'); });
  }

  onClose() {
    this.renderScope.unload();
    this.contentEl.empty();
  }
}

module.exports = { NotePreview };
