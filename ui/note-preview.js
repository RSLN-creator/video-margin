'use strict';
/*
 * Note preview modal: render Markdown and hand obsidian://video-margin?t=... links back to the host.
 *
 * Why it is separate: it is a pure presentation component with no wiring concerns; keeping it in
 * the entry file would make the host file own both "lifecycle" and "rendering view" duties.
 *
 * Constraint: render failures only notify, never throw; the preview is read-only and never writes to the note.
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
