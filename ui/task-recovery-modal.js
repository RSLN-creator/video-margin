'use strict';

/*
 * Task-recovery UI: show only BLOCKED and FAILED jobs, and recover them only after an explicit user action.
 *
 * Keep this in a separate file because Modal and SuggestModal depend on Obsidian and cannot belong in
 * the pure mapping module ui/task-recovery.js. The host injects the coordinator's
 * requeue, bindTarget, and drain operations.
 *
 * Invariants:
 * - Do not retry automatically or poll in the background.
 * - If target binding fails, do not drain the queue; display the original error.
 * - Close the dialog only after recovery succeeds.
 */

const { Modal, Notice, SuggestModal, Setting } = require('obsidian');
const { applyRecoveryAction } = require('./task-recovery');

class NotePickerModal extends SuggestModal {
  constructor(app, onChoose) {
    super(app);
    this.onChoose = onChoose;
    this.settled = false;
    this.setPlaceholder('选择要绑定到哪篇笔记');
  }

  getSuggestions(query) {
    const needle = String(query || '').trim().toLowerCase();
    return this.app.vault.getMarkdownFiles()
      .filter((file) => !needle || file.path.toLowerCase().includes(needle))
      .slice(0, 40);
  }

  renderSuggestion(file, el) {
    el.setText(file.path);
  }

  settle(path) {
    if (this.settled) return;
    this.settled = true;
    this.onChoose?.(path);
  }

  onChooseSuggestion(file) {
    this.settle(file.path);
  }

  onClose() {
    // Cancelling the selection must also resolve the caller's pending wait; otherwise the recovery button stays busy.
    this.settle(null);
  }
}

class TaskRecoveryModal extends Modal {
  constructor(app, view, handlers = {}) {
    super(app);
    this.view = view;
    this.handlers = handlers;
    this.busy = false;
  }

  onOpen() {
    this.titleEl.setText('处理阻塞/失败片段');
    const { rows, total, blocked, failed, hidden } = this.view;
    const summary = `共 ${total} 条 · 阻塞 ${blocked} · 失败 ${failed}${hidden > 0 ? `（仅显示前 ${rows.length} 条）` : ''}`;
    this.contentEl.createEl('p', { cls: 'setting-item-description', text: summary });
    this.contentEl.createEl('p', {
      cls: 'setting-item-description',
      text: '只有点击按钮才会重新排队；不会自动重试，也不会自动消耗额度。',
    });

    for (const row of rows) {
      const setting = new Setting(this.contentEl)
        .setName(`[${row.statusLabel}] ${row.rangeText || '时间未知'} · ${row.targetLabel}`)
        .setDesc(`${row.reason}${row.attempts ? ` · 已尝试 ${row.attempts} 次` : ''}`);
      if (row.action === 'none') continue;
      const label = row.action === 'bind-target' ? '选择笔记' : '重新排队';
      setting.addButton((button) => {
        button.setButtonText(label).onClick(() => {
          void this.run(row, button);
        });
      });
    }

    new Setting(this.contentEl).addButton((button) => {
      button.setButtonText('关闭').onClick(() => this.close());
    });
  }

  async run(row, button) {
    if (this.busy) return;
    this.busy = true;
    button?.setDisabled?.(true);
    try {
      let targetPath = row.targetPath;
      if (row.action === 'bind-target') {
        targetPath = await this.handlers.pickTarget?.(row);
        if (!targetPath) return;
      }
      const result = await applyRecoveryAction(
        { ...row, targetPath },
        {
          requeue: this.handlers.requeue,
          bindTarget: this.handlers.bindTarget,
          drain: this.handlers.drain,
        },
      );
      if (result.ok) {
        new Notice(result.action === 'bind-target' ? '已绑定笔记并重新排队' : '已重新排队', 4000);
        this.close();
      } else {
        new Notice(`恢复失败：${result.reason}`, 6000);
      }
    } catch (error) {
      new Notice(`恢复失败：${String(error?.message || error).slice(0, 120)}`, 6000);
    } finally {
      this.busy = false;
      if (button?.buttonEl?.isConnected) button.setDisabled(false);
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { TaskRecoveryModal, NotePickerModal };
