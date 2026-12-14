'use strict';

/**
 * Single-pipeline settings UI. Only controls consumed by the course-flow
 * engine are rendered; the palette intentionally follows Obsidian's theme
 * variables instead of introducing a separate multicolour scheme.
 */

const { PluginSettingTab, Setting, Notice, setIcon } = require('obsidian');
const courseFlowModel = require('./course-flow-model');

const TABS = Object.freeze([
  { id: 'general', label: '通用', icon: 'settings-2' },
  { id: 'ai', label: 'AI 与预算', icon: 'bot' },
  { id: 'notes', label: '笔记', icon: 'book-open' },
  { id: 'visual', label: '视觉', icon: 'image' },
  { id: 'advanced', label: '高级', icon: 'sliders-horizontal' },
]);

class VMSettingTab extends PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
    this.activeTabId = 'general';
    this.focusTarget = null;
  }

  async save() {
    await this.plugin.saveSettings();
  }

  section(parent, title, description = '') {
    const card = parent.createDiv({ cls: 'vm-v2-card' });
    card.createEl('h3', { text: title, cls: 'vm-v2-card-title' });
    if (description) card.createEl('p', { text: description, cls: 'vm-v2-card-desc' });
    return card;
  }

  buttonRow(parent, entries) {
    const row = parent.createDiv({ cls: 'vm-v2-actions' });
    for (const entry of entries) {
      const button = row.createEl('button', { text: entry.label, cls: entry.primary ? 'mod-cta' : '' });
      button.type = 'button';
      button.onclick = entry.onClick;
    }
    return row;
  }

  display() {
    const root = this.containerEl;
    root.empty();
    root.removeClass?.('vm-settings');
    root.addClass('vm-settings-v2');
    root.createEl('h2', { text: 'Video Margin', cls: 'vm-v2-title' });
    root.createEl('p', { text: '新课程知识地图引擎 · 设置只作用于这一条生成路径', cls: 'vm-v2-lead' });
    const nav = root.createDiv({ cls: 'vm-v2-tabs' });
    nav.setAttribute('role', 'tablist');
    for (const tab of TABS) {
      const button = nav.createEl('button', { cls: `vm-v2-tab${this.activeTabId === tab.id ? ' is-active' : ''}` });
      button.type = 'button';
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', this.activeTabId === tab.id ? 'true' : 'false');
      const icon = button.createSpan({ cls: 'vm-v2-tab-icon' });
      setIcon(icon, tab.icon);
      button.createSpan({ text: tab.label });
      button.onclick = () => { this.activeTabId = tab.id; this.display(); };
      nav.appendChild(button);
    }
    const panel = root.createDiv({ cls: 'vm-v2-panel' });
    panel.setAttribute('role', 'tabpanel');
    if (this.activeTabId === 'general') this.renderGeneral(panel);
    else if (this.activeTabId === 'ai') this.renderAi(panel);
    else if (this.activeTabId === 'notes') this.renderNotes(panel);
    else if (this.activeTabId === 'visual') this.renderVisual(panel);
    else this.renderAdvanced(panel);
    const focusTarget = this.focusTarget;
    this.focusTarget = null;
    if (focusTarget) {
      const row = panel.querySelector(`[data-vm-focus="${focusTarget}"]`);
      const control = row?.querySelector('input, select, button, textarea');
      if (control) {
        control.scrollIntoView?.({ block: 'center' });
        control.focus?.();
      }
    }
  }

  renderGeneral(panel) {
    const vaultCard = this.section(panel, '知识库写入授权', '日常笔记库可填写正式库名称，防止误写。');
    const vaultName = new Setting(vaultCard).setName('正式库名称').setDesc('填写后该库默认拒绝自动写入课程笔记；留空表示不标记。').addText((text) => text
      .setPlaceholder('例如 0-Obsidian')
      .setValue(this.plugin.settings.pipeline2RealVault || '')
      .onChange(async (value) => { this.plugin.settings.pipeline2RealVault = value.trim(); await this.save(); }));
    vaultName.settingEl.dataset.vmFocus = 'general-vault';
    new Setting(vaultCard).setName('允许在正式库自动写入').setDesc('高风险：开启后新引擎可在该库创建和更新课程笔记。').addToggle((toggle) => toggle
      .setValue(this.plugin.settings.pipeline2AllowRealVault === true)
      .onChange(async (value) => { this.plugin.settings.pipeline2AllowRealVault = value; await this.save(); }));

    const rhythm = this.section(panel, '跟随节奏', '控制随堂草稿何时整理，不改变知识点的归属。');
    new Setting(rhythm).setName('记录间隔').setDesc('只在视频实际播放时计时；这是连续讲解时最长等待多久整理一次。').addDropdown((dropdown) => {
      for (const seconds of courseFlowModel.RECORD_INTERVAL_PRESETS) dropdown.addOption(String(seconds), `${seconds} 秒`);
      dropdown.setValue(String(courseFlowModel.normalizeRecordInterval(this.plugin.settings.recordIntervalSec)))
        .onChange(async (value) => { this.plugin.settings.recordIntervalSec = courseFlowModel.normalizeRecordInterval(Number(value)); await this.save(); });
    });
    const interval = courseFlowModel.normalizeRecordInterval(this.plugin.settings.recordIntervalSec);
    const early = Math.max(15, Math.floor(interval / 2));
    new Setting(rhythm).setName('智能知识点整理')
      .setDesc(`默认开。换点时可在最早 ${early} 秒提前整理已讲完的点，最长等待 ${interval} 秒；可能增加调用与费用，仍受预算上限保护。关闭后严格按记录间隔。`)
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.courseFlowSmartPacing !== false)
        .onChange(async (value) => { this.plugin.settings.courseFlowSmartPacing = value; await this.save(); }));
    new Setting(rhythm).setName('无字幕时用语音转写（ASR）')
      .setDesc('仅在未读取到平台字幕时启用：边播边把音频片段发送给 DeepSeek ASR，可能按音频时长产生调用费。关闭后无字幕视频不会开始。')
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.asrFallback !== false)
        .onChange(async (value) => { this.plugin.settings.asrFallback = value; await this.save(); }));
  }

  renderAi(panel) {
    const keyCard = this.section(panel, '模型连接', '密钥只保存在本机，用于建图、随堂整理和成稿。');
    let draft = '';
    const keyStatus = !this.plugin.secrets?.current?.()
      ? '尚未保存；未配置时无法开始跟随。'
      : this.plugin.secrets.storageKind?.() === 'settings'
        ? '已保存（当前宿主不支持密钥库，明文保存在本机 data.json）。'
        : '已保存到本机密钥存储。';
    const keySetting = new Setting(keyCard).setName('DeepSeek API Key')
      .setDesc(keyStatus)
      .addText((text) => { text.inputEl.type = 'password'; text.setPlaceholder('输入新的 API Key').onChange((value) => { draft = value.trim(); }); })
      .addButton((button) => button.setButtonText('保存').setCta().onClick(async () => {
        if (!draft) { new Notice('请先输入 API Key'); return; }
        try {
          const result = await this.plugin.saveKey(draft);
          if (!result.ok) throw new Error(result.error || '保存失败');
          new Notice('API Key 已保存'); this.display();
        } catch (error) { new Notice(`保存失败：${error?.message || error}`); }
      }));
    keySetting.settingEl.dataset.vmFocus = 'ai-key';
    if (this.plugin.secrets?.current?.()) {
      new Setting(keyCard).setName('清除已保存的 API Key').setDesc('从本机密钥库移除密钥；之后需要重新填写才能成稿。')
        .addButton((button) => button.setButtonText('清除').onClick(async () => {
          try {
            const result = await this.plugin.clearKey();
            if (!result.ok) { new Notice(`清除失败：${result.error || '未知原因'}`); return; }
            new Notice('API Key 已清除'); this.display();
          } catch (error) { new Notice(`清除后保存设置失败：${error?.message || error}`); }
        }));
    }
    new Setting(keyCard).setName('当前模型').setDesc('用于费用估算与所有新主线请求；默认 deepseek-flash。')
      .addDropdown((dropdown) => dropdown
        .addOption('deepseek-flash', 'deepseek-flash')
        .addOption('deepseek-v4-pro', 'deepseek-v4-pro')
        .setValue(this.plugin.settings.model || 'deepseek-flash')
        .onChange(async (value) => {
          this.plugin.settings.model = value;
          this.plugin.courseFlow?.setModelName?.(value);
          await this.save();
        }));

    const budget = this.section(panel, '本课费用上限', '开始跟随前会在后台估算本课区间，不会弹窗或额外调用模型；ASR 无字幕转写与文本建图/成稿共用本课上限。达到上限会停止发送新的 ASR 音频或生成请求，仍保存已得证据。');
    const lastEstimate = this.plugin.lastPreflight?.estimate;
    budget.createEl('p', {
      cls: 'vm-v2-note',
      text: lastEstimate
        ? `最近一次估算：${courseFlowModel.formatMoney(lastEstimate.low, lastEstimate.currency)}–${courseFlowModel.formatMoney(lastEstimate.high, lastEstimate.currency)}（建图、随堂记录、最终成稿合计）。`
        : '本课估算费用仅在内部用于预算保护，不弹窗提醒；可在下方设置自己的上限。',
    });
    const capSetting = new Setting(budget).setName('本课费用上限（元）').setDesc('填 0 表示采用内部估算上界（智能模式已计入最多约 2 倍随堂请求）；填正数则用该值作为上限。')
      .addText((text) => text.setPlaceholder('0 = 自动取估算上界').setValue(String(Number(this.plugin.settings.courseFlowSoftCap) > 0 ? this.plugin.settings.courseFlowSoftCap : '')).onChange(async (value) => {
        const raw = String(value).trim();
        const numeric = Number(raw);
        if (raw !== '' && (!Number.isFinite(numeric) || numeric < 0)) {
          new Notice('本课费用上限需为不小于 0 的数字；已保留原来的有效值。');
          text.setValue(String(Number(this.plugin.settings.courseFlowSoftCap) > 0 ? this.plugin.settings.courseFlowSoftCap : ''));
          return;
        }
        this.plugin.settings.courseFlowSoftCap = numeric > 0 ? numeric : 0;
        await this.save();
      }));
    capSetting.settingEl.dataset.vmFocus = 'ai-budget';
  }

  renderNotes(panel) {
    const naming = this.section(panel, '保存与命名', '课程 Markdown 属于你的知识库，可直接编辑。');
    new Setting(naming).setName('保存目录').setDesc('新课程笔记的默认文件夹；已有笔记的位置不会改变。').addText((text) => text
      .setPlaceholder('Video Notes')
      .setValue(this.plugin.settings.noteFolder ?? 'Video Notes')
      .onChange(async (value) => { this.plugin.settings.noteFolder = value.trim() || 'Video Notes'; await this.save(); }));
    const draft = this.section(panel, '跟随与成稿', '决定观看时看到什么、结束时自动做什么。');
    new Setting(draft).setName('跟随时在笔记中显示随堂草稿').setDesc('开启：随堂把已听内容整理成草稿写进笔记对应知识点；关闭：草稿只留内部，播完才一次写成稿。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.courseFlowShowDraft !== false).onChange(async (value) => { this.plugin.settings.courseFlowShowDraft = value; await this.save(); }));
    new Setting(draft).setName('完播后自动成稿并总结').setDesc('开启：自然播完或回环结束时自动整理成稿与顶部重点（会调用模型）；关闭：只保存证据和草稿，需要时手动整理。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.courseFlowAutoFinalize !== false).onChange(async (value) => { this.plugin.settings.courseFlowAutoFinalize = value; await this.save(); }));
  }

  renderVisual(panel) {
    const card = this.section(panel, '本版成稿为纯文字', '新主线只生成结构化文字笔记，不自动截图、不搜索外部图片，因此这里不放无效的配图开关。');
    card.createEl('p', { text: '原始字幕、生成记录与备份保存在本地插件数据目录，不会插入笔记正文。', cls: 'vm-v2-note' });
  }

  renderAdvanced(panel) {
    const card = this.section(panel, '备份与恢复', '成稿覆盖草稿或确认替换前会先备份上一版，每篇笔记保留最近 3 版。恢复时新建副本，不覆盖当前笔记。');
    this.buttonRow(card, [{ label: '从备份恢复为副本', onClick: () => { void this.plugin.showBackups(); } }]);
    const info = this.section(panel, '版本', 'Video Margin · 新课程知识地图引擎。');
    new Setting(info).setName('当前版本').setDesc(`manifest ${this.plugin.manifest?.version || 'unknown'} · 单一课程生成路径`);
    const diagnosis = this.section(panel, '运行诊断', '查看新引擎会话状态、预算和媒体诊断；不包含密钥或字幕正文。');
    this.buttonRow(diagnosis, [{ label: '查看运行诊断', onClick: () => { void this.plugin.showDiagnostics(); } }]);
  }
}

module.exports = { VMSettingTab, TABS };
