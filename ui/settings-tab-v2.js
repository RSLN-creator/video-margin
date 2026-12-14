'use strict';

/**
 * Single-pipeline settings UI. Only controls actually consumed by the new
 * course-flow engine are rendered; legacy pipeline knobs are intentionally gone.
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
    this.active = 'general';
  }

  async save() {
    await this.plugin.saveData(this.plugin.settings);
  }

  section(parent, title, description = '') {
    const card = parent.createDiv({ cls: 'vm-v2-card' });
    card.createEl('h3', { text: title, cls: 'vm-v2-card-title' });
    if (description) card.createEl('p', { text: description, cls: 'vm-v2-card-desc' });
    return card;
  }

  display() {
    const root = this.containerEl;
    root.empty();
    root.addClass('vm-settings');
    root.addClass('vm-settings-v2');
    root.createEl('h2', { text: 'Video Margin', cls: 'vm-v2-title' });
    const nav = root.createDiv({ cls: 'vm-v2-tabs' });
    for (const tab of TABS) {
      const button = nav.createEl('button', { cls: `vm-v2-tab${this.active === tab.id ? ' is-active' : ''}` });
      const icon = button.createSpan({ cls: 'vm-v2-tab-icon' });
      setIcon(icon, tab.icon);
      button.createSpan({ text: tab.label });
      button.onclick = () => { this.active = tab.id; this.display(); };
    }
    const panel = root.createDiv({ cls: 'vm-v2-panel' });
    if (this.active === 'general') this.renderGeneral(panel);
    else if (this.active === 'ai') this.renderAi(panel);
    else if (this.active === 'notes') this.renderNotes(panel);
    else if (this.active === 'visual') this.renderVisual(panel);
    else this.renderAdvanced(panel);
  }

  renderGeneral(panel) {
    const vaultCard = this.section(panel, '知识库写入授权', '日常笔记库可设正式库名称，防止误写。');
    new Setting(vaultCard).setName('正式库名称').setDesc('填写后该库默认拒绝自动写入；留空表示不标记。').addText((text) => text
      .setPlaceholder('例如 0-Obsidian')
      .setValue(this.plugin.settings.pipeline2RealVault || '')
      .onChange(async (value) => { this.plugin.settings.pipeline2RealVault = value.trim(); await this.save(); }));
    new Setting(vaultCard).setName('允许在正式库自动写入').setDesc('高风险：开启后新引擎可在该库创建/更新课程笔记。').addToggle((toggle) => toggle
      .setValue(this.plugin.settings.pipeline2AllowRealVault === true)
      .onChange(async (value) => { this.plugin.settings.pipeline2AllowRealVault = value; await this.save(); }));

    const rhythm = this.section(panel, '跟随节奏', '控制随堂草稿何时整理，不改变知识点的结构归属。');
    new Setting(rhythm).setName('记录间隔').setDesc('连续讲解时最长等待多久整理一次；只在实际播放时计时。').addDropdown((dropdown) => {
      for (const seconds of courseFlowModel.RECORD_INTERVAL_PRESETS) dropdown.addOption(String(seconds), `${seconds} 秒`);
      dropdown.setValue(String(courseFlowModel.normalizeRecordInterval(this.plugin.settings.recordIntervalSec)))
        .onChange(async (value) => { this.plugin.settings.recordIntervalSec = courseFlowModel.normalizeRecordInterval(Number(value)); await this.save(); });
    });
    const interval = courseFlowModel.normalizeRecordInterval(this.plugin.settings.recordIntervalSec);
    const early = Math.max(15, Math.floor(interval / 2));
    new Setting(rhythm).setName('智能知识点整理')
      .setDesc(`默认开。换知识点时提前整理已讲完的点：最早间隔 ${early} 秒、最长等待 ${interval} 秒；可能增加调用与费用，仍受预算上限保护。关闭后严格按记录间隔。`)
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.courseFlowSmartPacing !== false)
        .onChange(async (value) => { this.plugin.settings.courseFlowSmartPacing = value; await this.save(); }));
  }

  renderAi(panel) {
    const keyCard = this.section(panel, '模型连接', '密钥只保存在本机；用于建图、随堂整理和成稿。');
    let draft = '';
    new Setting(keyCard).setName('DeepSeek API Key')
      .setDesc(this.plugin.secrets?.current?.() ? `已保存（${this.plugin.secrets.storageKind?.() || '本机存储'}）` : '尚未保存。未配置时无法开始跟随。')
      .addText((text) => { text.inputEl.type = 'password'; text.setPlaceholder('输入新的 API Key').onChange((value) => { draft = value.trim(); }); })
      .addButton((button) => button.setButtonText('保存').setCta().onClick(async () => {
        if (!draft) { new Notice('请先输入 API Key'); return; }
        try { await this.plugin.secrets.set(draft); new Notice('API Key 已保存'); this.display(); }
        catch (error) { new Notice(`保存失败：${error?.message || error}`); }
      }));
    new Setting(keyCard).setName('当前模型').setDesc('用于费用预估与所有新主线请求；默认 deepseek-flash。')
      .addDropdown((dropdown) => dropdown
        .addOption('deepseek-flash', 'deepseek-flash')
        .addOption('deepseek-v4-pro', 'deepseek-v4-pro')
        .setValue(this.plugin.settings.model || 'deepseek-flash')
        .onChange(async (value) => {
          this.plugin.settings.model = value;
          if (this.plugin.courseFlow?.engines) this.plugin.courseFlow.engines.clear();
          await this.save();
        }));

    const budget = this.section(panel, '本课费用上限', '在每次开始的费用预检卡上展示估算区间；达到上限会停止新的生成请求，但仍保存证据并保留成稿预留。');
    new Setting(budget).setName('本课费用上限（元）').setDesc('填 0 表示每次采用预检估算上界；填正数则使用该值作为上限。')
      .addText((text) => text.setPlaceholder('0 = 自动取预检上限').setValue(String(Number(this.plugin.settings.courseFlowSoftCap) > 0 ? this.plugin.settings.courseFlowSoftCap : '')).onChange(async (value) => {
        const numeric = Number(value);
        this.plugin.settings.courseFlowSoftCap = Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
        await this.save();
      }));
  }

  renderNotes(panel) {
    const naming = this.section(panel, '保存与命名', '课程 Markdown 属于你的知识库，可直接编辑。');
    new Setting(naming).setName('保存目录').setDesc('新课程笔记的默认文件夹；旧笔记位置不改。').addText((text) => text
      .setPlaceholder('Video Notes')
      .setValue(this.plugin.settings.noteFolder || 'Video Notes')
      .onChange(async (value) => { this.plugin.settings.noteFolder = value.trim() || 'Video Notes'; await this.save(); }));
    const draft = this.section(panel, '跟随与成稿', '决定观看时看到什么、结束时自动做什么。');
    new Setting(draft).setName('跟随时在笔记中显示随堂草稿').setDesc('开启：每隔记录间隔把已听内容整理成要点写进笔记对应知识点；关闭：草稿只留内部，播完才一次写成稿。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.courseFlowShowDraft !== false).onChange(async (value) => { this.plugin.settings.courseFlowShowDraft = value; await this.save(); }));
    new Setting(draft).setName('完播后自动成稿并总结').setDesc('开启：自然播完或回环结束时自动整理完整成稿与顶部总结（会调用模型）；关闭：只保存证据和草稿，需要手动点整理图标。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.courseFlowAutoFinalize !== false).onChange(async (value) => { this.plugin.settings.courseFlowAutoFinalize = value; await this.save(); }));
  }

  renderVisual(panel) {
    const card = this.section(panel, '本版成稿为纯文字', '当前单管线版本只生成结构化文字笔记，不自动截图、不搜索外部图片，因此不在这里放无效的配图开关。');
    card.createEl('p', { text: '原始字幕、转写、生成记录与备份保存在本地插件数据目录，不会插入笔记正文。', cls: 'vm-v2-note' });
  }

  renderAdvanced(panel) {
    const card = this.section(panel, '备份与恢复', '成稿覆盖草稿或重做替换前会备份上一版。');
    card.createEl('p', { text: '保留策略：每篇笔记最近 3 版，位于 .obsidian/plugins/video-margin/course-flow/backups/。需要恢复时从该目录复制对应版本即可。', cls: 'vm-v2-note' });
    const info = this.section(panel, '版本', 'Video Margin 单管线版本。');
    new Setting(info).setName('当前版本').setDesc(`manifest ${this.plugin.manifest?.version || 'unknown'} · 新课程知识地图引擎为默认路径`);
  }
}

module.exports = { VMSettingTab, TABS };
