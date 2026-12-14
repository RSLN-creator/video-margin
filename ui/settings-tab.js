'use strict';
/*
 * Video Margin settings tab.
 *
 * Responsibility: render fields from the settings schema as controls and persist user changes to data.json.
 * This class owns no business state. Pipeline readiness, production-vault write eligibility, and the active
 * review scheduler are read from the host plugin and the settings view model (ui/settings-pipeline). If a value
 * cannot be read, the UI must say so rather than inventing a status.
 *
 * This view is separate from the plugin shell because it contains more than 600 lines of DOM assembly and is
 * the shell's largest UI section. Keeping it in the entry point would blur the boundary between setup and product logic.
 *
 * Invariants:
 * - Do not change the user's data model; all writes go through plugin.saveData(plugin.settings).
 * - Do not display capabilities as enabled unless the corresponding integration is actually assembled.
 * - Advanced groups are collapsed by default; the landing view contains only frequently used settings.
 */

const { PluginSettingTab, Setting, Notice, setIcon } = require('obsidian');
const { modelCost } = require('../pricing');
const promptLib = require('../ai/prompts/follow-note');
const { findModelMetadata, resolveReasoningEffort } = require('../ai/model-capabilities');
const { resolveModelRequestConfig } = require('../ai/model-request-config');
const L = require('../logic');
const { PRICING_URL } = require('../pricing');
const { LINK_KIND, pipelineSettingsView } = require('./settings-pipeline');
const { normalizeContextStrategy } = require('../domain/follow-context');
const { customPromptFrom, CONTEXT_STRATEGIES, DETAILS, MODELS, OUTPUT_LANGUAGES } = require('./settings-schema');

class VMSettingTab extends PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  display() {
    const el = this.containerEl;
    el.empty();
    el.addClass('vm-settings');
    el.createEl('h2', { text: 'Video Margin' });
    el.createEl('p', { cls: 'vm-settings-lead', text: '把采集、课程笔记、视觉、复习与 AI 服务集中管理。常用设置在前，高级参数按需展开。' });
    el.createEl('p', {
      cls: 'setting-item-description',
      text: '截图走 webview 的 capturePage（应用内、不暂停播放）；正文由 DeepSeek 官方接口生成。',
    });

    // Each topic owns a panel. Hide inactive panels on tab changes so the settings view does not become one continuously growing page.
    const settingsNav = el.createDiv({ cls: 'vm-settings-nav', attr: { role: 'tablist', 'aria-label': '设置主题' } });
    let sectionContainer = el;
    const settingsPanels = [];
    const settingsTabs = [];
    const settingsPanelById = new Map();
    // Current content target. section() and subSection() both update this reference.
    let sectionHost = null;
    const section = (id, title, advanced = false, iconId = null) => {
      const panel = el.createDiv({ cls: 'vm-settings-panel' });
      panel.id = `vm-settings-panel-${id}`;
      const displayTitle = title;
      let target;
      if (advanced) {
        target = panel.createEl('details', { cls: 'vm-settings-advanced' });
        target.id = `vm-settings-${id}`;
        target.createEl('summary', { text: title });
        sectionContainer = target;
      } else {
        target = panel.createEl('h3', { text: title, cls: 'vm-settings-section-title' });
        target.id = `vm-settings-${id}`;
        sectionContainer = panel;
      }
      // Reset the group anchor when switching topics. Otherwise the next subSection would append to the
      // previous topic's container, making settings appear to disappear across panels.
      sectionHost = sectionContainer;
      const first = settingsPanels.length === 0;
      panel.style.display = first ? '' : 'none';
      panel.hidden = !first;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-hidden', first ? 'false' : 'true');
      panel.tabIndex = 0;
      /**
       * Use icon-bearing top-level tabs, consistent with the S2B settings design.
       *
       * The reference is Smart Second Brain 2.8.0 in the production vault: five icon-bearing tabs organize
       * general, search, agents, graph, and troubleshooting settings, with topic groups inside each tab.
       *
       * Icons are functional rather than decorative. Text-only labels are difficult to scan when several
       * Chinese labels share the same initial characters; icons provide a faster visual anchor.
       */
      const tab = settingsNav.createEl('button', {
        cls: `vm-settings-nav-link${first ? ' is-active' : ''}`,
      });
      if (iconId) {
        const iconEl = tab.createSpan({ cls: 'vm-settings-nav-icon' });
        setIcon(iconEl, iconId);
        iconEl.setAttribute('aria-hidden', 'true');
      }
      tab.createSpan({ cls: 'vm-settings-nav-text', text: displayTitle });
      tab.id = `vm-settings-tab-${id}`;
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-label', displayTitle);
      tab.setAttribute('aria-controls', panel.id);
      tab.setAttribute('aria-selected', first ? 'true' : 'false');
      tab.tabIndex = first ? 0 : -1;
      panel.setAttribute('aria-labelledby', tab.id);
      tab.onclick = () => {
        settingsPanels.forEach((item, index) => {
          const active = settingsTabs[index] === tab;
          item.style.display = active ? '' : 'none';
          item.hidden = !active;
          item.setAttribute('aria-hidden', active ? 'false' : 'true');
        });
        settingsTabs.forEach((item) => {
          const active = item === tab;
          if (active) item.addClass?.('is-active');
          else if (typeof item.removeClass === 'function') item.removeClass('is-active');
          else item.classes?.delete('is-active');
          item.setAttribute('aria-selected', active ? 'true' : 'false');
          item.tabIndex = active ? 0 : -1;
        });
        if (advanced) target.open = true;
      };
      tab.onkeydown = (event) => {
        const currentIndex = settingsTabs.indexOf(tab);
        let nextIndex = currentIndex;
        if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % settingsTabs.length;
        else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + settingsTabs.length) % settingsTabs.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = settingsTabs.length - 1;
        else return;
        event.preventDefault();
        const nextTab = settingsTabs[nextIndex];
        nextTab.focus();
        nextTab.click();
      };
      settingsPanels.push(panel);
      settingsTabs.push(tab);
      settingsPanelById.set(id, panel);
      return target;
    };

     /**
     * Group related settings inside a top-level topic.
     *
     * This is needed after topics are consolidated: one panel may contain several distinct groups, such as
     * note naming and review cards under learning notes. Without subheadings, users cannot tell which controls
     * belong together.
     *
     * Point sectionContainer at the new group container so subsequent `new Setting(sectionContainer)` calls
     * automatically render inside it. This avoids changing dozens of call sites and makes group boundaries
     * real DOM structure rather than a visual divider only.
     */
    const subSection = (title) => {
      const host = sectionHost || sectionContainer;
      const wrap = host.createDiv({ cls: 'vm-settings-group' });
      const h = wrap.createEl('h4', { text: title, cls: 'vm-settings-subtitle' });
      h.setAttribute('role', 'heading');
      h.setAttribute('aria-level', '3');
      sectionContainer = wrap;
      return wrap;
    };

    const groupIn = (id, title) => {
      const panel = settingsPanelById.get(id);
      if (!panel) throw new Error(`设置主题不存在：${id}`);
      sectionHost = panel;
      sectionContainer = panel;
      return subSection(title);
    };

/* ---- Follow pipeline: read-only status and actionable controls ---- */
    // This used to be an "enable 2.0 pipeline" switch whose description promised that disabling it would
    // restore the legacy pipeline. That is no longer true because the legacy write entry point was removed:
    // disabling the feature now prevents follow-mode writes entirely. There is only one production write path,
    // so show its actual status and capabilities instead of offering a misleading enable/disable choice.
    const linkView = pipelineSettingsView({
      link: this.plugin.pipelineLink,
      vaultName: this.plugin.app?.vault?.getName?.() ?? '',
      activeFollows: this.plugin.activeFollowCount(),
    });
    section('general', '通用', false, 'layout-dashboard');
    subSection('链路状态');

    const linkBox = sectionContainer.createDiv({ cls: `vm-linkbox vm-link-${linkView.status.tone}` });
    linkBox.createDiv({ cls: 'vm-link-label', text: linkView.statusLabel });
    const linkLine = linkBox.createDiv({ cls: 'vm-link-line' });
    linkLine.createSpan({ cls: 'vm-link-dot' });
    linkLine.createSpan({ cls: 'vm-link-title', text: linkView.status.title });
    linkBox.createDiv({ cls: 'vm-link-detail', text: linkView.status.detail });

    const linkButtons = linkBox.createDiv({ cls: 'vm-link-btns' });
    for (const action of linkView.actions) {
      const button = linkButtons.createEl('button', { text: action.label, cls: 'vm-btn' });
      button.disabled = !action.enabled;
      button.title = action.hint;
      button.onclick = async (event) => {
        event.preventDefault();
        if (!action.enabled) {
          new Notice(action.hint);
          return;
        }
        if (action.effect === 'drain') await this.plugin.drainPipeline2();
        else if (action.effect === 'stop-follows') this.plugin.stopAllFollows();
        this.display();
      };
    }

    subSection('库授权');
    new Setting(sectionContainer)
      .setName('正式库名称')
      .setDesc('填你日常笔记库的名字（如 0-Obsidian）。填写后该库默认拒绝自动写入。')
      .addText((text) => text
        .setPlaceholder('留空表示不标记')
        .setValue(this.plugin.settings.pipeline2RealVault || '')
        .onChange(async (value) => {
          this.plugin.settings.pipeline2RealVault = value.trim();
          await this.plugin.saveData(this.plugin.settings);
        }));

    new Setting(sectionContainer)
      .setName('允许在正式库自动写入')
      // Authorization is read only during assembly. Explain when it takes effect so users do not assume
      // the setting is broken when enabling it does not immediately change an already assembled pipeline.
      .setDesc('高风险：开启后跟随会直接写你的课程笔记。开启后立即重试装配；关闭需重载插件才停止写入。')
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.pipeline2AllowRealVault === true)
        .onChange(async (value) => {
          this.plugin.settings.pipeline2AllowRealVault = value;
          await this.plugin.saveData(this.plugin.settings);
          // Retry only when the integration is not assembled. Do not tear down a live pipeline or interrupt writes in progress.
          if (value && !this.plugin.pipeline2) await this.plugin.setupPipeline2();
          this.display();
        }));

/* ---- Secrets: show status only, never plaintext ---- */
    section('ai', 'AI 与预算', false, 'bot');
    subSection('访问密钥');

    const keyBox = sectionContainer.createDiv({ cls: 'vm-keybox' });
    const renderKey = () => {
      keyBox.empty();
      const cur = this.plugin.model.key();
      const encrypted = this.plugin.secrets.encrypted();
      const available = this.plugin.secrets.available();
      const storageKind = this.plugin.secrets.storageKind();

      const line = keyBox.createDiv({ cls: 'vm-key-line' });
      if (cur) {
        line.createSpan({ cls: 'vm-key-dot vm-key-ok' });
        line.createSpan({ text: '已保存 · ' });
        line.createSpan({ cls: 'vm-key-mask', text: L.maskKey(cur) });
        const location = storageKind === 'secret-storage'
          ? (encrypted ? 'Obsidian SecretStorage（系统加密可用）' : 'Obsidian SecretStorage（系统加密不可用/未确认）')
          : 'data.json 明文保存';
        line.createSpan({ cls: 'vm-key-where', text: location });
      } else {
        line.createSpan({ cls: 'vm-key-dot vm-key-bad' });
        line.createSpan({ text: '未配置 —— 没有密钥无法生成笔记' });
      }

      if (cur && storageKind === 'secret-storage' && !encrypted) {
        keyBox.createDiv({
          cls: 'vm-key-warn',
          text: 'SecretStorage 可用，但当前系统未确认提供静态加密；请确认本机密钥库后端。',
        });
      } else if (cur && storageKind === 'settings') {
        keyBox.createDiv({
          cls: 'vm-key-warn',
          text: available
            ? '当前密钥仍来自 data.json（明文）。SecretStorage 未能完成迁移，请检查密钥库后重试保存。'
            : '当前 Obsidian 未提供 SecretStorage，密钥将以明文保存在 data.json。请自行确认备份与同步范围。',
        });
      }

      const btns = keyBox.createDiv({ cls: 'vm-key-btns' });
      const mkBtn = (label, fn, cls) => {
        const b = btns.createEl('button', { text: label, cls: `vm-btn ${cls || ''}`.trim() });
        b.onclick = async (e) => {
          e.preventDefault();
          await fn(b);
        };
        return b;
      };

      mkBtn(cur ? '更换' : '填写密钥', async () => {
        keyBox.empty();
        const editor = keyBox.createDiv({ cls: 'vm-key-editor' });
        const inp = editor.createEl('input', { type: 'password', cls: 'vm-key-input' });
        inp.placeholder = 'sk-...';
        inp.style.width = '100%';
        const row = editor.createDiv({ cls: 'vm-key-btns' });
        const save = row.createEl('button', { text: '保存', cls: 'vm-btn vm-btn-primary' });
        const cancel = row.createEl('button', { text: '取消', cls: 'vm-btn' });
        cancel.onclick = (e) => {
          e.preventDefault();
          renderKey();
        };
        save.onclick = async (e) => {
          e.preventDefault();
          const v = inp.value.trim();
          if (!v) {
            new Notice('密钥为空');
            return;
          }
          const r = await this.plugin.saveKey(v);
          inp.value = ''; // wipe the plaintext from the DOM immediately
          if (r.ok) {
            new Notice(`密钥已保存 · ${L.maskKey(v)}`, 4000);
            renderKey();
          } else {
            new Notice(`保存失败：${r.error}`, 9000);
          }
        };
        inp.focus();
      });

      if (cur) {
        mkBtn('测试', async () => {
          await this.plugin.ping();
        });
        mkBtn(
          '清除',
          async () => {
            const result = await this.plugin.clearKey();
            if (result.ok) {
              new Notice('密钥已清除');
              renderKey();
            } else {
              new Notice(`清除失败：${result.error}`, 9000);
            }
          },
          'vm-btn-danger',
        );
      }
    };
    renderKey();

    sectionContainer.createEl('p', {
      cls: 'setting-item-description',
      text: '连接 DeepSeek 官方 API。视觉、语音识别和朗读共用同一密钥，密钥由 Obsidian Secret Storage 管理。',
    });

    subSection('诊断与费用');
    const usage = new Setting(sectionContainer).setName('本次运行费用估算（USD）');
    const host = usage.descEl.createDiv();
    const rows = [
      ['hit', '模型输入 · 缓存命中'], ['miss', '模型输入 · 缓存未命中'], ['output', '模型输出'],
      ['asr', '语音识别（ASR）'],
    ];
    const renderUsage = () => {
      host.empty();
      for (const [key, label] of rows) {
        const row = this.plugin.usage[key];
        const format = (amount) => `$${amount.toFixed(8)}`;
        const estimate = row?.count ? `${format(row.low)} – ${format(row.high)}` : '暂无已计量用量';
        const unknown = row?.unknown ? ` · ${row.unknown} 次未计价` : '';
        host.createDiv({ text: `${label}：${estimate}${unknown}` });
      }
    };
    this.plugin.usageChanged = renderUsage;
    renderUsage();
    // Context cache hit rate: read the real usage recorded in the Job ledger instead of estimating it.
    const cacheLine = usage.descEl.createDiv({ text: '上下文缓存命中率：读取中…' });
    void (async () => {
      try {
        const jobs = await this.plugin.pipeline2?.jobStore?.all?.() || [];
        let hit = 0;
        let total = 0;
        let segments = 0;
        for (const job of jobs) {
          const row = job?.actualUsage;
          const prompt = Number(row?.promptTokens);
          if (!Number.isFinite(prompt) || prompt <= 0) continue;
          const cached = Number(row?.promptCacheHitTokens) || 0;
          hit += cached;
          total += prompt;
          segments += 1;
        }
        cacheLine.setText(total > 0
          ? `上下文缓存命中率：${((hit / total) * 100).toFixed(1)}%（${segments} 段，命中 ${hit} / 输入 ${total} tokens）`
          : '上下文缓存命中率：暂无数据（跑过一次跟随后再看）');
      } catch (error) {
        cacheLine.setText(`上下文缓存命中率：读取失败（${error?.message ?? error}）`);
      }
    })();
    // Per-course stats: segment count, input tokens, cache hit rate, and estimated cost.
    // This is a view over the ledger, not a second ledger: every value comes from jobStore actualUsage.
    const statsBox = usage.descEl.createDiv();
    const statsBar = statsBox.createDiv({ cls: 'vm-usage-sort' });
    let statsSort = 'cost';
    let renderStats = () => {};
    const statsTable = statsBox.createDiv();
    const sortButton = (label, value) => {
      const button = statsBar.createEl('button', { text: label });
      button.onclick = () => { statsSort = value; renderStats(); };
    };
    sortButton('按费用', 'cost');
    sortButton('按课程 ID', 'course');
    renderStats = async () => {
      try {
        const jobs = await this.plugin.pipeline2?.jobStore?.all?.() || [];
        const byCourse = new Map();
        for (const job of jobs) {
          const usageRow = job?.actualUsage;
          const prompt = Number(usageRow?.promptTokens);
          if (!Number.isFinite(prompt) || prompt <= 0) continue;
          const course = String(job.courseId || job.targetPath || 'unknown').replace(/#p\d+$/i, '');
          const row = byCourse.get(course) || { course, segments: 0, prompt: 0, hit: 0, low: 0, high: 0 };
          const cost = modelCost(job.model || 'deepseek-flash', usageRow);
          row.segments += 1;
          row.prompt += prompt;
          row.hit += Number(usageRow.promptCacheHitTokens) || 0;
          if (cost) {
            row.low += (cost.hit?.[0] || 0) + (cost.miss?.[0] || 0) + (cost.output?.[0] || 0);
            row.high += (cost.hit?.[1] || 0) + (cost.miss?.[1] || 0) + (cost.output?.[1] || 0);
          }
          byCourse.set(course, row);
        }
        const rows = [...byCourse.values()];
        if (statsSort === 'course') rows.sort((a, b) => a.course.localeCompare(b.course));
        else rows.sort((a, b) => b.high - a.high || b.prompt - a.prompt);
        statsTable.empty();
        if (!rows.length) { statsTable.createDiv({ text: '暂无账本数据' }); return; }
        const table = statsTable.createEl('table');
        const head = table.createEl('thead').createEl('tr');
        for (const label of ['课程', '段数', '输入 tokens', '缓存命中', '费用估算（¥）']) head.createEl('th', { text: label });
        const body = table.createEl('tbody');
        for (const row of rows) {
          const tr = body.createEl('tr');
          tr.createEl('td', { text: row.course });
          tr.createEl('td', { text: String(row.segments) });
          tr.createEl('td', { text: row.prompt.toLocaleString('zh-CN') });
          tr.createEl('td', { text: `${((row.hit / row.prompt) * 100).toFixed(1)}%` });
          tr.createEl('td', { text: `${(row.low * 7.1).toFixed(3)} – ${(row.high * 7.1).toFixed(3)}` });
        }
      } catch (error) {
        statsTable.setText(`账本读取失败：${error?.message ?? error}`);
      }
    };
    void renderStats();
    const basis = usage.descEl.createDiv({ text: '按官方峰谷价或限时价至标价估算，实际扣费以 DeepSeek 账单为准。' });
    basis.createEl('a', { href: PRICING_URL, text: '官方价目表（2026-12-01 核对）' });

    section('notes', '笔记', false, 'book-open');
    subSection('笔记与命名');
    new Setting(sectionContainer).setName('自动创建笔记')
      .setDesc('开启后，点到「开始跟随」就会按下面的目录与命名规则自动建立并绑定笔记，不需要每节课手选。'
        + '同一个视频出现多篇候选、或目标文件名已被别的文件占用时，仍会问你。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.autoCreateNotes).onChange(async (value) => {
        this.plugin.settings.autoCreateNotes = value;
        await this.plugin.saveData(this.plugin.settings);
      }));
    new Setting(sectionContainer).setName('关联每日笔记').setDesc('每次开始跟随后，在首次写入课程笔记时，为今天的每日笔记添加一条课程链接。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.linkDailyNotes).onChange(async (value) => {
        this.plugin.settings.linkDailyNotes = value;
        await this.plugin.saveData(this.plugin.settings);
      }));
    // Auto-scroll only the newly written tail into view; do not change the active leaf or steal focus.
    new Setting(sectionContainer).setName('跟随自动滚动')
      .setDesc('每写下一段，就把课程笔记滚到最新内容。仅当这篇笔记正是当前活动窗口且停在底部时生效，不会把光标从你手上夺走。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.followScroll !== false).onChange(async (value) => {
        this.plugin.settings.followScroll = value;
        await this.plugin.saveData(this.plugin.settings);
      }));
    const folder = new Setting(sectionContainer).setName('笔记目录')
      .setDesc('库内相对路径。可用 {{course}} 按课程建子目录，例如 Video Notes/{{course}}。留空会在库根目录创建。');
    folder.addText((input) => {
      input.setValue(this.plugin.settings.noteFolder);
      folder.addButton((button) => button.setButtonText('保存目录').onClick(async () => {
        try { L.resolveNoteFolderPath(input.getValue(), '示例课程'); this.plugin.settings.noteFolder = String(input.getValue() || '').trim(); }
        catch (error) { new Notice(error.message); return; }
        input.setValue(this.plugin.settings.noteFolder);
        await this.plugin.saveData(this.plugin.settings);
        new Notice('笔记目录已保存');
      }));
    });

/* ---- Note naming and multi-part ownership (P1 follow action) ---- */

    /**
     * Naming templates and note-destination rules require a live preview.
     *
     * File naming is easy to misunderstand. If a user mistypes a placeholder such as `{{titel}}`, showing only
     * "saved" would imply that the rule worked, while the path builder actually falls back to the note title.
     * Use the same function (logic.notePathFor) for both preview and production so the rule has one implementation.
     */
    const namePreview = sectionContainer.createDiv({ cls: 'setting-item-description' });
    const renderNamePreview = () => {
      const options = { template: this.plugin.settings.noteNameTemplate || '', grouping: this.plugin.settings.noteGrouping };
      const sample = { key: 'bilibili:BV1xx411c7mD#p3', title: '3. 高斯定理与电通量', courseTitle: '模电' };
      const folderPath = L.resolveNoteFolderPath(this.plugin.settings.noteFolder, sample.courseTitle);
      const samplePath = L.notePathFor({ folder: folderPath, ...sample }, options);
      namePreview.setText(`示例：${samplePath}.md`);
    };

    const nameTemplate = new Setting(sectionContainer).setName('文件名模板')
      .setDesc('可留空（用视频标题）。可用占位符：{{title}} 视频标题、{{part}} 分P（如 P3）、{{course}} 课程号。');
    nameTemplate.addText((input) => {
      input.setPlaceholder('如 {{title}}');
      input.setValue(this.plugin.settings.noteNameTemplate || '');
      input.onChange((value) => {
        this.plugin.settings.noteNameTemplate = String(value || '').trim();
        renderNamePreview();
      });
      nameTemplate.addButton((button) => button.setButtonText('保存').onClick(async () => {
        const raw = String(input.getValue() || '').trim();
        // Recognize only supported placeholders. A misspelled token would otherwise remain literal in the filename;
        // show the resulting path before saving instead of making the user discover it after file creation.
        const unknown = [...raw.matchAll(/\{\{\s*([^}]*)\s*\}\}/g)]
          .map((m) => m[1].trim())
          .filter((name) => !L.NOTE_NAME_PLACEHOLDERS.includes(name));
        if (unknown.length) {
          new Notice(`未知占位符：${unknown.join('、')}；可用 ${L.NOTE_NAME_PLACEHOLDERS.map((n) => `{{${n}}}`).join(' ')}`, 8000);
          return;
        }
        this.plugin.settings.noteNameTemplate = raw;
        await this.plugin.saveData(this.plugin.settings);
        renderNamePreview();
        new Notice(raw ? '文件名模板已保存' : '已恢复为「用视频标题」');
      }));
    });

    new Setting(sectionContainer).setName('多 P 课程的笔记归属')
      .setDesc('「每集一篇」：P3、P4 各建一篇，互不影响。「整门课一篇」：同一课程的各集续写进同一个文件。'
        + '改动只影响之后新建的笔记，已绑定关系不会被改写。')
      .addDropdown((dropdown) => {
        dropdown.addOption(L.NOTE_GROUPING.PER_PART, '每集一篇（默认）');
        dropdown.addOption(L.NOTE_GROUPING.PER_COURSE, '整门课一篇');
        dropdown.setValue(this.plugin.settings.noteGrouping || L.NOTE_GROUPING.PER_PART);
        dropdown.onChange(async (value) => {
          this.plugin.settings.noteGrouping = value === L.NOTE_GROUPING.PER_COURSE ? L.NOTE_GROUPING.PER_COURSE : L.NOTE_GROUPING.PER_PART;
          await this.plugin.saveData(this.plugin.settings);
          renderNamePreview();
          new Notice(this.plugin.settings.noteGrouping === L.NOTE_GROUPING.PER_COURSE
            ? '之后新建的课程会按「同一课程一篇」写入'
            : '之后新建的课程会按「每集一篇」写入');
        });
      });
    renderNamePreview();
    // Refresh the preview whenever the directory or template changes; the directory control already saves separately.
    folder.addButton((button) => button.setButtonText('刷新预览').onClick(() => renderNamePreview()));

    const timestamp = new Setting(sectionContainer).setName('时间插入模板').setDesc('以 **{{time}}** 开头，可插入 {{url}} 和 {{seconds}}。');
    timestamp.addText((input) => {
      input.setValue(this.plugin.settings.timestampTemplate);
      timestamp.addButton((button) => button.setButtonText('保存').onClick(async () => {
        const value = input.getValue().trim() || L.DEFAULT_TIMESTAMP_TEMPLATE;
        try { L.timestampHead(value, 63, 'https://example.com/video?t=63'); }
        catch (error) { new Notice(error.message); return; }
        this.plugin.settings.timestampTemplate = value;
        await this.plugin.saveData(this.plugin.settings);
        new Notice('时间模板已保存');
      }));
    });

/* ---- Visual notes (Issue #17: existing capability lacked a user-facing entry point) ---- */

    /**
     * Previously, the visual-assets settings had no UI even though visualAssets, imageSearchText, and
     * imageSearchByImage existed in the schema and defaulted to false. The result was not a missing capability
     * but a capability that users could never enable; this review treats that as a first-class product defect.
     *
     * This section must answer three questions before users can enable it:
     * 1. What it produces: crops of board work and example images from video frames, embedded in the note.
     * 2. Whether text notes change: no; text is submitted unchanged and image failures are retained in diagnostics.
     * 3. Whether it costs money: local cropping makes no extra request; external image search is billed per request
     *    and remains disabled by default.
     */
    section('visual', '视觉', false, 'image');
    subSection('截图与配图');

/** One-line live status distinguishes "enabled but no image was produced" from "disabled". */
    const visualStatus = sectionContainer.createDiv({ cls: 'setting-item-description' });
    const renderVisualStatus = () => {
      const bits = [];
      bits.push(this.plugin.settings.visualAssets ? '本地裁图：已开启' : '本地裁图：未开启');
      const searchConfigured = this.plugin.settings.imageSearchText === true;
      bits.push(searchConfigured
        ? '外部搜图配置：已打开（真实 Provider 网络可用性未验证）'
        : '外部搜图配置：未打开');
      if (this.plugin.pipelineLink?.kind === LINK_KIND.UNAUTHORIZED) bits.push('链路未授权，跟随不会写入');
      visualStatus.setText(bits.join(' · '));
    };
    const notifyVisualRuntimeReload = () => new Notice(
      '视觉与外部搜图配置已保存；运行时在插件装配时读取，启用或关闭后都需重载插件后生效。Provider 真实网络可用性尚未验证。',
      9000,
    );

    new Setting(sectionContainer)
      .setName('保存视频板书与例题截图')
      .setDesc('从跟随中的画面里裁出板书、板图、例题区域并嵌入笔记。图裁不出来时正文照常写入，'
        + '原因只写入诊断，不会因为配图失败而改动或丢掉这一段的笔记。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.visualAssets).onChange(async (value) => {
        this.plugin.settings.visualAssets = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatus();
        // The visual bridge is created during pipeline assembly. Enabling or disabling it requires a reload to replace the assembled dependency.
        notifyVisualRuntimeReload();
      }));

    new Setting(sectionContainer)
      .setName('联网补充参考图（按次计费）')
      .setDesc('本地截图不足时，用文字检索公开图片补进笔记。会调用付费接口，且每张图都带来源与许可标记；'
        + '许可未知的图默认不采用。不确定就先关着——本地裁图不额外计费。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.imageSearchText).onChange(async (value) => {
        this.plugin.settings.imageSearchText = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatus();
        notifyVisualRuntimeReload();
      }));

    new Setting(sectionContainer)
      .setName('个人学习：允许来源不明的图')
      .setDesc('打开后，许可未知的外部图片也会写入笔记，但强制带上来源链接与「许可待核实」标记。'
        + '默认关闭；当前计划只自动采用许可白名单站点。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.imageSearchPersonalStudy).onChange(async (value) => {
        this.plugin.settings.imageSearchPersonalStudy = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatus();
        notifyVisualRuntimeReload();
      }));

    new Setting(sectionContainer)
      .setName('外部图片策略')
      .setDesc('白名单模式只自动采用 Wikimedia Commons、OpenStax、NASA/NOAA 等可核验来源；'
        + '个人学习模式才允许未知许可图片，关闭则完全不用外网图。')
      .addDropdown((d) => d
        .addOption('whitelist', '许可白名单（推荐）')
        .addOption('personal-study', '个人学习放宽')
        .addOption('off', '关闭外部图片')
        .setValue(this.plugin.settings.externalImagePolicy || 'whitelist')
        .onChange(async (value) => {
          this.plugin.settings.externalImagePolicy = value;
          await this.plugin.saveData(this.plugin.settings);
          renderVisualStatus();
          notifyVisualRuntimeReload();
        }));

    const whitelistSetting = new Setting(sectionContainer)
      .setClass('vm-setting-wide')
      .setName('许可站点白名单')
      .setDesc('每行一个主机名。只自动采用这些来源页上的可核验许可图片；关闭外网图时此列表不生效。');
    whitelistSetting.addTextArea((input) => {
      input.inputEl.rows = 5;
      input.inputEl.style.width = '100%';
      input.setValue((this.plugin.settings.externalImageWhitelist || []).join('\n'));
      whitelistSetting.addButton((button) => button.setButtonText('保存白名单').onClick(async () => {
        const hosts = String(input.getValue() || '')
          .split(/\r?\n|,/)
          .map((host) => host.trim().toLowerCase())
          .filter((host) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host));
        this.plugin.settings.externalImageWhitelist = [...new Set(hosts)];
        input.setValue(this.plugin.settings.externalImageWhitelist.join('\n'));
        await this.plugin.saveData(this.plugin.settings);
        notifyVisualRuntimeReload();
      }));
    });
    renderVisualStatus();

    subSection('课后附件');
    new Setting(sectionContainer)
      .setName('课程完成后的附件')
      .setDesc('清理会移除未引用素材与插件生成的附件索引；正文引用的图片保留。')
      .addDropdown((dropdown) => dropdown
        .addOption('cleanup', '清理附件（保留引用，默认）')
        .addOption('retain-index', '保留附件并生成索引')
        .setValue(this.plugin.settings.courseAssetRetention === 'retain-index' ? 'retain-index' : 'cleanup')
        .onChange(async (value) => {
          this.plugin.settings.courseAssetRetention = value === 'retain-index' ? 'retain-index' : 'cleanup';
          await this.plugin.saveData(this.plugin.settings);
        }));

    groupIn('general', '采集行为');

    new Setting(sectionContainer).setName('缺字幕时用语音补充')
      .setDesc('只在当前片段没有字幕时，将目标视频末尾约 15 秒发送给 DeepSeek ASR。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.asrFallback).onChange(async (value) => {
        this.plugin.settings.asrFallback = value;
        if (!value) for (const s of this.plugin.sessions.values()) await s.follow?.resetAudio();
        await this.plugin.saveData(this.plugin.settings);
      }));

    new Setting(sectionContainer)
      .setName('发送图片')
      .setDesc('关闭后只用字幕或已启用的语音转写生成。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.withImages).onChange(async (v) => {
          this.plugin.settings.withImages = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

    /* ---- Model and budget ---- */
    section('advanced', '高级', false, 'settings-2');
    new Setting(sectionContainer)
      .setName('按知识点成稿主线（实验）')
      .setDesc('开启后，新开始的跟随使用课程知识地图与自动成稿；旧笔记不会被自动改写。')
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.courseFlowV3 === true)
        .onChange(async (value) => {
          this.plugin.settings.courseFlowV3 = value;
          await this.plugin.saveData(this.plugin.settings);
        }));
    groupIn('ai', '模型与预算');

    const cachedModels = this.plugin.settings.modelCatalogCache?.models || [];
    const modelOptions = cachedModels.length
      ? cachedModels.map((model) => ({
        id: model.id,
        label: `${model.name || model.id} · ${model.id}${model.inputModalities?.includes('image') ? ' · 视觉' : ''}`,
      }))
      : MODELS;
    if (!modelOptions.some((item) => item.id === this.plugin.settings.model)) {
      modelOptions.push({ id: this.plugin.settings.model, label: `${this.plugin.settings.model} · 当前配置（未出现在缓存列表）` });
    }

    const reasoningState = () => resolveReasoningEffort(
      findModelMetadata(this.plugin.settings.modelCatalogCache?.models, this.plugin.settings.model),
      this.plugin.settings.effort,
    );
    let reasoningDropdown = null;
    const refreshReasoningDropdown = () => {
      const state = normalizeEffortForCurrentModel();
      if (!reasoningDropdown) return state;
      // Rebuild the live native select when the selected model or official cache changes.
      const selectEl = reasoningDropdown.selectEl;
      if (selectEl) {
        while (selectEl.firstChild) selectEl.removeChild(selectEl.firstChild);
      }
      if (Array.isArray(reasoningDropdown.options)) reasoningDropdown.options.length = 0;
      for (const option of state.options) reasoningDropdown.addOption(option.id, option.label);
      reasoningDropdown.setValue(state.value);
      return state;
    };
    const normalizeEffortForCurrentModel = () => {
      const state = reasoningState();
      if (state.corrected) this.plugin.settings.effort = state.value;
      return state;
    };

    // A cached official catalog is authoritative. Correct an incompatible legacy
    // setting before a request can be made; unknown metadata preserves the saved
    // value but the UI labels it as unverified instead of guessing.
    const initialEffortState = normalizeEffortForCurrentModel();
    if (initialEffortState.corrected) {
      void this.plugin.saveData(this.plugin.settings);
      new Notice(`当前模型不支持已保存的 reasoning 档位，已调整为 ${initialEffortState.value}。`);
    }

    new Setting(sectionContainer)
      .setName('模型')
      .setDesc('从上次成功获取的官方模型目录中选择；首次刷新后重新打开设置页以更新下拉列表。视觉能力以模型元数据为准。')
      .addDropdown((d) => {
        for (const item of modelOptions) d.addOption(item.id, item.label);
        d.setValue(this.plugin.settings.model).onChange(async (v) => {
          this.plugin.settings.model = v;
          const effortState = refreshReasoningDropdown();
          await this.plugin.saveData(this.plugin.settings);
          if (effortState.corrected) {
            new Notice(`模型 ${v} 不支持原 reasoning 档位，已调整为 ${effortState.value}。`);
          }
          renderModelCapability();
          renderTokenBudget();
        });
      });

    const capabilityHost = sectionContainer.createDiv({ cls: 'setting-item-description vm-model-capability' });
    const formatTokens = (value) => Number.isFinite(value) ? `${value.toLocaleString('en-US')} tokens` : '官方未提供';
    const renderModelCapability = () => {
      capabilityHost.empty();
      const cache = this.plugin.settings.modelCatalogCache;
      const metadata = findModelMetadata(cache?.models, this.plugin.settings.model);
      if (!metadata) {
        capabilityHost.setText('尚无当前模型的官方能力缓存。刷新后会显示模型上下文总窗口、单次输出上限、输入/输出模态和 reasoning 支持档位；读取失败时不会编造默认数值。');
        return;
      }
      const lines = [
        `模型：${metadata.name || metadata.id}（${metadata.id}）`,
        `上下文总窗口（输入 + 输出）：${formatTokens(metadata.contextWindow)}`,
        `单次回复输出上限 max_tokens：${formatTokens(metadata.maxOutputTokens)}`,
        `本次输出预算预留后可分配输入容量：${formatTokens(metadata.contextWindow && metadata.maxOutputTokens ? Math.max(0, metadata.contextWindow - resolveModelRequestConfig({ task: 'follow', settings: this.plugin.settings }).maxTokens) : null)}`,
        `输入模态：${metadata.inputModalities?.join(', ') || '官方未提供'}；输出模态：${metadata.outputModalities?.join(', ') || '官方未提供'}`,
        (() => {
          const state = reasoningState();
          return state.known
            ? `Reasoning 官方支持档位：${state.supportedLevels.join(', ') || '无'}；默认 ${metadata.defaultEffortLevel || '未提供'}；当前 ${state.value}：${state.value === 'none' ? '关闭思考' : '官方支持'}`
            : `Reasoning 档位：官方未提供；当前保存值 ${state.value}（未验证），不会据此推断模型能力`;
        })(),
        `来源：${cache.source || 'https://api.deepseek.com/models'}；刷新时间：${cache.fetchedAt || '未知'}`,
      ];
      for (const line of lines) capabilityHost.createDiv({ text: line });
    };
    let refreshingModelCatalog = false;
    const refreshModelCatalog = async ({ silent = false } = {}) => {
      if (refreshingModelCatalog || !this.plugin.model?.fetchModelCatalog) return;
      if (!this.plugin.model.key?.()) {
        if (!silent) new Notice('请先配置 DeepSeek API Key，再刷新官方模型能力。');
        return;
      }
      refreshingModelCatalog = true;
      try {
        const result = await this.plugin.model.fetchModelCatalog();
        this.plugin.settings.modelCatalogCache = result;
        const effortState = refreshReasoningDropdown();
        await this.plugin.saveData(this.plugin.settings);
        if (effortState.corrected && !silent) {
          new Notice(`当前模型不支持原 reasoning 档位，已调整为 ${effortState.value}。`);
        }
        renderModelCapability();
        renderTokenBudget();
        if (!silent) new Notice(`已获取 ${result.models.length} 个官方模型的能力信息；reasoning 选项已按当前模型更新。`);
      } catch (error) {
        if (!silent) new Notice(`官方模型能力刷新失败：${error.message}。保留上次成功缓存。`, 8000);
      } finally {
        refreshingModelCatalog = false;
      }
    };
    new Setting(sectionContainer)
      .setName('官方模型能力')
      .setDesc('默认读取 DeepSeek GET /models。模型元数据会缓存并显示更新时间；网络或权限失败时保留上次成功缓存。')
      .addButton((button) => button.setButtonText('刷新官方信息').onClick(() => refreshModelCatalog()));
    renderModelCapability();
    const cacheAgeMs = Date.now() - Date.parse(this.plugin.settings.modelCatalogCache?.fetchedAt || '');
    if (!Number.isFinite(cacheAgeMs) || cacheAgeMs > 24 * 60 * 60 * 1000) {
      void refreshModelCatalog({ silent: true });
    }

    new Setting(sectionContainer)
      .setName('视觉精度 detail')
      .setDesc('官方取值：low（缩到 512×512）/ high / original / auto。')
      .addDropdown((d) => {
        for (const x of DETAILS) d.addOption(x.id, x.label);
        d.setValue(this.plugin.settings.detail).onChange(async (v) => {
          this.plugin.settings.detail = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    new Setting(sectionContainer)
      .setName('思考强度 reasoning_effort')
      .setDesc('下拉选项按当前模型的官方 effort.supported_levels 动态生成；none 始终可选。若官方元数据缺失，仅保留当前保存值并标记未验证，不猜测其他档位。切换模型或刷新目录会立即重建选项。')
      .addDropdown((d) => {
        reasoningDropdown = d;
        // Keep the settings sandbox and production control bound to the persisted effort field.
        d.setValue(this.plugin.settings.effort);
        refreshReasoningDropdown();
        d.onChange(async (v) => {
          const metadata = findModelMetadata(this.plugin.settings.modelCatalogCache?.models, this.plugin.settings.model);
          const resolved = resolveReasoningEffort(metadata, v);
          this.plugin.settings.effort = resolved.value;
          await this.plugin.saveData(this.plugin.settings);
          if (resolved.corrected) {
            new Notice(`当前模型不支持 ${v}，已调整为 ${resolved.value}。`);
          }
          refreshReasoningDropdown();
          renderModelCapability();
        });
      });

/* ---- Context ---- */
    groupIn('notes', '上下文与篇幅');

    new Setting(sectionContainer)
      .setName('上下文策略')
      .setDesc('默认传整篇目标笔记与标题树；只有预算不足时才自动收缩，实际策略会写入任务账本。')
      .addDropdown((d) => {
        for (const option of CONTEXT_STRATEGIES) d.addOption(option.id, option.label);
        d.setValue(normalizeContextStrategy(this.plugin.settings.contextStrategy));
        d.onChange(async (v) => {
          // Accept only recognized strategies; an invalid value must not silently clear the context.
          this.plugin.settings.contextStrategy = normalizeContextStrategy(v);
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    groupIn('advanced', '整理与恢复');
    new Setting(sectionContainer)
      .setName('检查点整理段数')
      .setDesc('累计达到该段数后，只用已有段落做整篇分组和排序；发现手写或来源不明内容时自动跳过。')
      .addSlider((slider) => slider
        .setLimits(0, 20, 1)
        .setValue(Number(this.plugin.settings.autoRollupEverySegments) || 0)
        .setDynamicTooltip()
        .onChange(async (value) => {
          this.plugin.settings.autoRollupEverySegments = value;
          await this.plugin.saveData(this.plugin.settings);
        }));

    new Setting(sectionContainer)
      .setName('章节边界提前整理')
      .setDesc('新章节出现且距上次整理已有若干段时允许提前整理；整理仍只移动插件生成的已有段落。')
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.autoRollupAtSection === true)
        .onChange(async (value) => {
          this.plugin.settings.autoRollupAtSection = value;
          await this.plugin.saveData(this.plugin.settings);
        }));

    groupIn('ai', '输入输出预算');
    const budgetHost = sectionContainer.createDiv({ cls: 'setting-item-description vm-token-budget' });
    const renderTokenBudget = () => {
      budgetHost.empty();
      const settings = this.plugin.settings;
      const config = resolveModelRequestConfig({ task: 'follow', settings });
      if (Number.isFinite(config.modelContextWindow) && Number.isFinite(config.inputBudgetTokens)) {
        budgetHost.setText(
          `当前模型上下文 ${config.modelContextWindow.toLocaleString('en-US')} tokens；输入预算上限约 ${config.inputBudgetTokens.toLocaleString('en-US')} tokens（${config.inputBudgetPercent}%）；`
          + `本次输出 max_tokens 硬上限 ${config.maxTokens.toLocaleString('en-US')}（${config.outputBudgetPercent}%）；模型根据内容自行决定实际输出长度，不要求用满预算。`
          + '输入估算是保守启发式，不是官方 tokenizer；服务器返回的 usage 才是实际计量。',
        );
      } else {
        budgetHost.setText(
          `尚未读取所选模型的官方上下文长度。当前使用保守回退 max_tokens 上限 ${config.maxTokens.toLocaleString('en-US')}；刷新官方模型信息后即可按模型能力计算输入与输出预算。`,
        );
      }
    };

    new Setting(sectionContainer)
      .setName('输入预算比例')
      .setDesc('相对于当前输出预算预留后剩余的可用输入容量；降低输出比例会释放更多上下文给输入使用。100% 表示使用该剩余容量，80%/90% 为保守留量。')
      .addSlider((s) => s
        .setLimits(10, 100, 1)
        .setValue(this.plugin.settings.inputBudgetPercent ?? 100)
        .setDynamicTooltip()
        .onChange(async (v) => {
          this.plugin.settings.inputBudgetPercent = v;
          await this.plugin.saveData(this.plugin.settings);
          renderTokenBudget();
        }),
      );

    new Setting(sectionContainer)
      .setName('输出预算比例')
      .setDesc('相对于模型官方单次输出上限，直接调整请求 max_tokens 硬上限；任务档位只作为模型的常规篇幅参考，不会把官方预算再次锁死。')
      .addSlider((s) => s
        .setLimits(10, 100, 1)
        .setValue(this.plugin.settings.outputBudgetPercent ?? 100)
        .setDynamicTooltip()
        .onChange(async (v) => {
          this.plugin.settings.outputBudgetPercent = v;
          await this.plugin.saveData(this.plugin.settings);
          renderTokenBudget();
        }),
      );
    renderTokenBudget();

    groupIn('general', '字幕来源');
    new Setting(sectionContainer)
      .setName('读取字幕')
      .setDesc('优先读取 B 站字幕，也支持播放器已加载的字幕轨。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.useSubtitles).onChange(async (v) => {
          this.plugin.settings.useSubtitles = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

/* ---- Writing preferences: input and active-request preview ---- */
    groupIn('notes', '语言与写作偏好');

    new Setting(sectionContainer)
      .setName('输出语言')
      .setDesc('控制新生成笔记的标题、正文和待核实内容。默认简体中文；“跟随视频原语言”根据素材中的主要口语判断，不直接把可能经过翻译的字幕语言当成原语言。')
      .addDropdown((dropdown) => {
        for (const option of OUTPUT_LANGUAGES) dropdown.addOption(option.id, option.label);
        dropdown
          .setValue(promptLib.normalizeOutputLanguage(this.plugin.settings.outputLanguage))
          .onChange(async (value) => {
            this.plugin.settings.outputLanguage = promptLib.normalizeOutputLanguage(value);
            await this.plugin.saveData(this.plugin.settings);
            renderPreview();
          });
      });

    /**
     * Preview the exact preference text injected into a production 2.0 request.
     *
     * This closes the F-02 acceptance gap: preferences previously affected evaluation runs but were empty in
     * production requests. Users could change a setting and regenerate notes without seeing a style change,
     * with no way to tell whether the preference was ignored or the model failed to follow it.
     * The read-only preview makes this inspectable: it is the exact text sent in the request, and its hash must
     * match preferenceHash in the corresponding Job record.
     *
     * This is read-only and derived from the input controls, not a second editing surface. Two write paths would drift.
     */
    const previewBox = sectionContainer.createDiv({ cls: 'vm-preference-preview' });

    const renderPreview = () => {
      previewBox.empty();
      // Use the same predicate and implementation as the assembly layer; this module-level pure function is plugin-independent.
      const custom = customPromptFrom(this.plugin.settings);
      const section = promptLib.buildPreferenceSection(custom);
      const hash = promptLib.preferenceHash(custom);
      const outputLanguage = promptLib.normalizeOutputLanguage(this.plugin.settings.outputLanguage);
      const outputLanguageSection = promptLib.buildOutputLanguageSection(outputLanguage);

      const line = previewBox.createDiv({ cls: 'vm-key-line' });
      if (section) {
        line.createSpan({ cls: 'vm-key-dot vm-key-ok' });
        line.createSpan({ text: '已生效 · ' });
      } else {
        line.createSpan({ cls: 'vm-key-dot' });
        line.createSpan({ text: '当前使用内置默认写法 · ' });
      }
      line.createSpan({ cls: 'vm-key-where', text: `提示词版本 ${promptLib.PROMPT_VERSION} · 偏好哈希 ${hash}` });
      line.createSpan({ cls: 'vm-key-where', text: `输出语言：${promptLib.outputLanguageLabel(outputLanguage)}` });
      previewBox.createEl('p', {
        cls: 'setting-item-description',
        text: '本次生成会额外注入以下独立语言契约（与用户偏好分开，且不可被偏好覆盖）：',
      });
      previewBox.createEl('pre', { cls: 'vm-preference-text' }).setText(outputLanguageSection);
      if (!section) {
        previewBox.createEl('p', {
          cls: 'setting-item-description',
          text: '下面这一栏等于插件出厂默认，因此不会额外注入偏好段落；笔记按内置规则生成。'
            + '在这里改动任意一个字，就会作为"用户偏好"注入（优先级低于产品硬约束）。',
        });
        return;
      }
      previewBox.createEl('p', {
        cls: 'setting-item-description',
        text: '下面是本段会注入到每一条笔记请求里的原文（只读）。它写在用户消息里、system 提示词不变，'
          + '因此改偏好不会让上下文缓存整段失效。',
      });
      const pre = previewBox.createEl('pre', { cls: 'vm-preference-text' });
      pre.setText(section);
    };

    new Setting(sectionContainer)
      .setClass('vm-setting-wide')
      .setName('提示词')
      .setDesc('决定笔记结构与公式/表格格式。改动会作为"用户写作偏好"注入 2.0 生产请求；'
        + '它低于产品硬约束（证据边界、禁止补造、公式证据标准），冲突时以硬约束为准。')
      .addTextArea((t) => {
        t.inputEl.rows = 14;
        t.inputEl.style.width = '100%';
        t.inputEl.style.fontFamily = 'var(--font-monospace)';
        t.setValue(this.plugin.settings.prompt).onChange(async (v) => {
          this.plugin.settings.prompt = v;
          await this.plugin.saveData(this.plugin.settings);
          renderPreview();
        });
      });

    renderPreview();

    sectionContainer.createEl('p', {
      cls: 'setting-item-description',
      text: '用法：在 MX 里打开视频 → 底部胶囊点开关 → 播放。「整理本篇」不会自动跑，只在点按钮时执行。',
    });
  }
}

module.exports = { VMSettingTab };
