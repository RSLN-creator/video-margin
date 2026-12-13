'use strict';

/*
 * Coverage reconciliation modal: shows only records not found in the note body; clearing asks for confirmation again.
 *
 * Boundaries:
 *   - never clear present / unknown;
 *   - clearing removes coverage records only, never note text;
 *   - coordinator.clearStaleCoverage is called only after the user confirms;
 *   - after clearing, that time range must be replayed to restore the body text.
 */

const { Modal, Notice, Setting } = require('obsidian');
const { formatRange, shortText } = require('./task-recovery');

class ConfirmCoverageClearModal extends Modal {
  constructor(app, count, onConfirm) {
    super(app);
    this.count = count;
    this.onConfirm = onConfirm;
  }

  onOpen() {
    this.titleEl.setText('确认清除覆盖记录');
    this.contentEl.createEl('p', {
      text: `将删除 ${this.count} 条 coverage 记录。不会修改笔记正文。`,
    });
    this.contentEl.createEl('p', {
      cls: 'setting-item-description',
      text: '清除后，重播对应时间段才会重新生成；如果这些内容是你手改过的，请不要清除。',
    });
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText('取消').onClick(() => this.close()))
      .addButton((button) => button.setButtonText('确认清除').setWarning().onClick(() => {
        this.close();
        void this.onConfirm();
      }));
  }

  onClose() {
    this.contentEl.empty();
  }
}

class CoverageAuditModal extends Modal {
  constructor(app, audit, handlers = {}) {
    super(app);
    this.audit = audit;
    this.handlers = handlers;
    this.busy = false;
  }

  onOpen() {
    const { rows, summary, targetPath } = this.audit;
    this.titleEl.setText('覆盖索引对账');
    this.contentEl.createEl('p', { cls: 'setting-item-description', text: targetPath });
    this.contentEl.createEl('p', {
      text: `任务 ${summary.jobs} 个 · 记录 ${summary.records} 条 · 正文存在 ${summary.present} · 找不到 ${summary.missing} · 无法确认 ${summary.unknown}`,
    });

    const actionable = rows.filter((row) => row.status !== 'present');
    if (!actionable.length) {
      this.contentEl.createEl('p', { text: '所有覆盖记录都能在正文中找到，无需处理。' });
      return;
    }

    for (const row of actionable) {
      const range = formatRange(row.range) || '时间未知';
      new Setting(this.contentEl)
        .setName(`${row.status === 'missing' ? '找不到正文' : '无法确认'} · ${range}`)
        .setDesc(`${row.reason}${row.draftChars ? ` · 草稿 ${row.draftChars} 字` : ''}`);
    }

    if (summary.missing > 0) {
      new Setting(this.contentEl).addButton((button) => {
        button.setButtonText(`清除 ${summary.missing} 条 stale 记录`).setWarning().onClick(() => {
          if (this.busy) return;
          this.busy = true;
          new ConfirmCoverageClearModal(this.app, summary.missing, async () => {
            try {
              const result = await this.handlers.clear?.(summary.missingJobIds);
              if (result?.ok) {
                new Notice(`已清除 ${result.removed} 条覆盖记录；重播对应时间段可补回`, 6000);
                this.close();
              } else {
                new Notice(`清除失败：${result?.reason || '未知原因'}`, 6000);
              }
            } catch (error) {
              new Notice(`清除失败：${String(error?.message || error).slice(0, 120)}`, 6000);
            } finally {
              this.busy = false;
            }
          }).open();
        });
      });
    }

    this.contentEl.createEl('p', {
      cls: 'setting-item-description',
      text: '只清除 coverage 记录，不改笔记；如果缺失内容是你手改掉的，请保留记录。',
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { CoverageAuditModal, ConfirmCoverageClearModal };
