'use strict';
/*
 * Video Margin 设置页。
 *
 * 职责：把设置 schema 里的字段渲染成控件，并把用户改动写回 data.json。
 * 它**不持有任何业务状态**：链路是否就绪、能否写正式库、当前复习调度器，
 * 全部从宿主（plugin）与设置视图模型（ui/settings-pipeline）读，读不到就如实说读不到。
 *
 * 为什么与插件壳分开：这一层有 600 余行纯 DOM 装配，是宿主文件里最长的一段；
 * 它与采集/生成/账本毫无关系，把它留在装配入口只会让"哪部分是业务"越来越难辨。
 *
 * 不可违反的约束：
 *   - 不改用户数据模型：所有写入都经 plugin.saveData(plugin.settings)；
 *   - 不显示未实测的能力（"已启用"必须有真实装配依据）；
 *   - 高级分区默认折叠，首页只放日常要用的项。
 */

const { PluginSettingTab, Setting, Notice, setIcon } = require('obsidian');
const promptLib = require('../ai/prompts/follow-note');
const L = require('../logic');
const { PRICING_URL } = require('../pricing');
const { LINK_KIND, pipelineSettingsView } = require('./settings-pipeline');
const { customPromptFrom, DETAILS, EFFORTS, MODELS, TTS_VOICES } = require('./settings-schema');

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
    el.createEl('p', {
      cls: 'vm-settings-lead',
      text: '从视频采集、课程笔记到复习卡，把学习流程放在一处。',
    });

    // 每个主题对应独立面板；切换时隐藏其它面板，不让设置页变成无尽长滚动。
    const settingsNav = el.createDiv({ cls: 'vm-settings-nav', attr: { role: 'tablist', 'aria-label': '设置主题' } });
    let sectionContainer = el;
    const settingsPanels = [];
    const settingsTabs = [];
    // 当前主题的内容落点。section() 与 subSection() 都会更新它。
    let sectionHost = null;
    /*
     * 当前主题里的分组是否默认折叠。
     *
     * 用户对「高级」的原始要求是**默认折叠**，PR #69 改成六个主题后只留下
     * "高级只能有一个入口"，折叠这一行为本身失去了保护（Issue #88 点名）。
     * 这里把折叠恢复成真实行为：高级主题的分组渲染成 <details>，默认关闭；
     * 其余主题的分组仍是常显的二级标题。
     */
    let collapsibleGroups = false;
    const section = (id, title, advanced = false, iconId = null, options = {}) => {
      const panel = el.createDiv({ cls: 'vm-settings-panel' });
      panel.id = `vm-settings-panel-${id}`;
      const displayTitle = title;
      let target;
      if (advanced) {
        target = panel.createEl('details', { cls: 'vm-settings-advanced' });
        target.id = `vm-settings-${id}`;
        target.open = false;
        target.createEl('summary', { text: title });
        sectionContainer = target;
      } else {
        target = panel.createEl('h3', { text: title, cls: 'vm-settings-section-title' });
        target.id = `vm-settings-${id}`;
        sectionContainer = panel;
      }
      // 换主题时必须重置分组锚点：否则下一个主题的 subSection 会把内容
      // 追加到上一个主题的分组容器里（DOM 上跨面板，肉眼表现为"设置项消失"）。
      sectionHost = sectionContainer;
      collapsibleGroups = options.collapsibleGroups === true;
      const first = settingsPanels.length === 0;
      panel.style.display = first ? '' : 'none';
      panel.hidden = !first;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-hidden', first ? 'false' : 'true');
      panel.tabIndex = 0;
      /*
       * 标签带图标（与 S2B 一致）。
       *
       * 参考对象是正式库里的 Smart Second Brain 2.8.0：它的设置页是 5 个带图标的
       * 顶级标签（general/search/agents/graph/troubleshooting，图标
       * settings/search/brain/git-fork/wrench），每个标签内部再按主题分块。
       *
       * 图标不是装饰：一排纯文字标签在中文里首字重复度高（"学习…""视觉…"），
       * 扫读时靠图标定位比靠读字快。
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
      return target;
    };

    /*
     * 主题内部的二级分组。
     *
     * 为什么需要它：合并主题后一个面板里会有多组设置（例如"学习笔记"下同时有
     * 笔记命名与复习卡）。没有二级标题时它们会连成一片，用户分不清哪几项是一组。
     *
     * 实现：把 sectionContainer 指向新建的分组容器，后续所有
     * `new Setting(sectionContainer)` 自动落进这个组——不需要改 24 处调用点，
     * 也让分组边界在 DOM 上是真实的，而不是只靠一条视觉分隔线。
     */
    const subSection = (title) => {
      const host = sectionHost || sectionContainer;
      const wrap = host.createDiv({ cls: 'vm-settings-group' });
      // 高级主题里每个分组自带折叠：只有用户主动展开时，里面的控件才出现。
      // 常显的二级标题会把「高级」变成一整页滚动内容，等于没折叠。
      let body = wrap;
      if (collapsibleGroups) {
        const details = wrap.createEl('details', { cls: 'vm-settings-group-collapsible' });
        details.open = false;
        // summary 承担标题语义与键盘焦点，不再叠一个 H4，否则读屏会念两遍。
        details.createEl('summary', { text: title, cls: 'vm-settings-subtitle' });
        body = details.createDiv({ cls: 'vm-settings-group-body' });
      } else {
        const h = wrap.createEl('h4', { text: title, cls: 'vm-settings-subtitle' });
        h.setAttribute('role', 'heading');
        h.setAttribute('aria-level', '3');
      }
      sectionContainer = body;
      return body;
    };

    /* ---- 跟随链路：只读状态 + 真实可用操作 ---- */
    //
    // 这里曾经是一个「启用 2.0 链路」开关，说明写"关闭时完全走旧链路"。
    // 旧链路写入口删除后那句话已经不成立：关掉开关不会回到旧做法，
    // 而是跟随一段都写不进来。产品只有一条写入链路，所以这里不再提供
    // "是否启用"的选择，只如实显示它现在处于什么状态、能做什么。
    const linkView = pipelineSettingsView({
      link: this.plugin.pipelineLink,
      vaultName: this.plugin.app?.vault?.getName?.() ?? '',
      activeFollows: this.plugin.activeFollowCount(),
    });
    section('overview', '概览', false, 'layout-dashboard');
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
      // 授权只在装配时读取，所以必须说清生效时机：否则用户打开开关、
      // 发现跟随还是不写笔记，会以为开关坏了。
      .setDesc('高风险：开启后跟随会直接写你的课程笔记。开启后立即重试装配；关闭需重载插件才停止写入。')
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.pipeline2AllowRealVault === true)
        .onChange(async (value) => {
          this.plugin.settings.pipeline2AllowRealVault = value;
          await this.plugin.saveData(this.plugin.settings);
          // 未装配时才重试：已装配的链路不在这里拆，避免打断在途写入。
          if (value && !this.plugin.pipeline2) await this.plugin.setupPipeline2();
          this.display();
        }));

    /* ---- 密钥：只显示状态，不显示明文 ---- */
    section('ai', 'AI 服务', false, 'bot');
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
          inp.value = ''; // 立刻清掉 DOM 里的明文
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

    subSection('费用统计');
    const usage = new Setting(sectionContainer).setName('本次运行费用估算（USD）');
    usage.settingEl.addClass('vm-setting-fullwidth', 'vm-usage-setting');
    const host = usage.descEl.createDiv({ cls: 'vm-usage' });
    const rows = [
      ['hit', '模型输入 · 缓存命中'], ['miss', '模型输入 · 缓存未命中'], ['output', '模型输出'],
      ['asr', '语音识别（ASR）'], ['tts', '朗读（TTS）'],
    ];
    const renderUsage = () => {
      host.empty();
      const totals = rows.reduce((total, [key]) => {
        const row = this.plugin.usage[key];
        return {
          low: total.low + (Number.isFinite(row?.low) ? row.low : 0),
          high: total.high + (Number.isFinite(row?.high) ? row.high : 0),
          unknown: total.unknown + (Number.isFinite(row?.unknown) ? row.unknown : 0),
          hasEstimate: total.hasEstimate || Number(row?.count || 0) > 0,
        };
      }, { low: 0, high: 0, unknown: 0, hasEstimate: false });
      const format = (amount, digits) => String.fromCharCode(36) + Number(amount || 0).toFixed(digits);
      const table = host.createEl('table', { cls: 'vm-usage-table' });
      const head = table.createEl('thead').createEl('tr');
      head.createEl('th', { text: '项目' });
      head.createEl('th', { text: '估算金额（USD）' });
      const body = table.createEl('tbody');
      for (const [key, label] of rows) {
        const row = this.plugin.usage[key];
        const tr = body.createEl('tr');
        tr.createEl('th', { text: label });
        const amount = tr.createEl('td', { cls: 'vm-usage-amount' });
        amount.setText(Number(row?.count || 0) > 0
          ? `${format(row.low, 6)} – ${format(row.high, 6)}`
          : '—');
        if (Number(row?.unknown || 0) > 0) {
          amount.createDiv({
            cls: 'vm-usage-unpriced',
            text: `未计价 ${row.unknown} 次`,
          });
        }
      }

      const foot = table.createEl('tfoot');
      const totalRow = foot.createEl('tr', { cls: 'vm-usage-total' });
      totalRow.createEl('th', { text: '总计' });
      totalRow.createEl('td', {
        text: totals.hasEstimate
          ? `${format(totals.low, 4)} – ${format(totals.high, 4)}`
          : '$0',
      });
      if (totals.unknown > 0) {
        host.createDiv({
          cls: 'vm-usage-warning',
          text: `另有 ${totals.unknown} 次调用未计价，未计入总计。`,
        });
      }
    };
    this.plugin.usageChanged = renderUsage;
    renderUsage();
    const basis = host.createDiv({
      cls: 'vm-usage-footnote',
      text: '按当前价格估算；实际扣费以 DeepSeek 账单为准。',
    });
    const priceLink = host.createDiv({ cls: 'vm-usage-price-link' }).createEl('a', {
      href: PRICING_URL,
      text: '查看官方价目表',
    });
    priceLink.setAttribute('target', '_blank');
    priceLink.setAttribute('rel', 'noopener noreferrer');
    priceLink.setAttribute('aria-label', '在新窗口打开 DeepSeek 官方价目表');
    const priceIcon = priceLink.createSpan({ cls: 'vm-usage-external-icon' });
    setIcon(priceIcon, 'external-link');

    section('notes', '学习笔记', false, 'book-open');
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
    const folder = new Setting(sectionContainer).setName('笔记目录').setDesc('使用库内相对路径。留空会在库根目录创建。');
    folder.addText((input) => {
      input.setValue(this.plugin.settings.noteFolder);
      folder.addButton((button) => button.setButtonText('保存目录').onClick(async () => {
        try { this.plugin.settings.noteFolder = L.noteFolderPath(input.getValue()); }
        catch (error) { new Notice(error.message); return; }
        input.setValue(this.plugin.settings.noteFolder);
        await this.plugin.saveData(this.plugin.settings);
        new Notice('笔记目录已保存');
      }));
    });

    /* ---- 命名规则与多 P 归属（P1 一键跟随） ---- */

    /**
     * 命名模板与归属策略必须带**实时预览**。
     *
     * 文件名是最容易被误解的一项设置：用户写 `{{titel}}` 拼错占位符时，
     * 如果只显示"已保存"，他会以为规则生效了，实际得到的是按标题兜底的名字。
     * 预览用同一函数（logic.notePathFor）算给用户看，规则只有一处实现。
     */
    const namePreview = sectionContainer.createDiv({ cls: 'setting-item-description' });
    const renderNamePreview = () => {
      const options = { template: this.plugin.settings.noteNameTemplate || '', grouping: this.plugin.settings.noteGrouping };
      const sample = { key: 'bilibili:BV1xx411c7mD#p3', title: '3. 高斯定理与电通量' };
      const samplePath = L.notePathFor({ folder: this.plugin.settings.noteFolder, ...sample }, options);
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
        // 只认已知占位符：拼错的占位符会被原样留在文件名里，
        // 与其让用户拿到 "{{titel}}.md" 再回来查，不如保存时就说清楚。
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

    /* ---- 复习卡（Issue #16） ---- */

    /**
     * 复习卡这一区只放"卡片怎么生成"，**不放调度算法开关**。
     *
     * 为什么：调度归外部复习插件（Spaced Repetition 的 SM-2 / FSRS 由用户自己在
     * 插件设置里选）。Video Margin 只产出卡片，不维护遗忘曲线、排期或复习数据库。
     * 在这里加一个"启用 FSRS"的开关会变成两个调度器抢同一份卡片。
     *
     * 但**必须把实际状态说出来**（issue #16 的明确要求）：
     * 用户最容易被误导的就是"我生成了卡，所以我在用 FSRS"——
     * 实测 SR 1.15.4 的默认算法是 SM-2-OSR，FSRS 要先在它自己的设置里手动打开。
     * 所以这里只读地显示"装了哪个复习插件、它现在用什么算法"，
     * 读不到就如实说读不到，绝不默认写"FSRS 已启用"。
     */
    subSection('复习卡');

    const reviewStatus = sectionContainer.createDiv({ cls: 'setting-item-description' });
    /**
     * 探测当前复习插件的调度算法（只读）。
     *
     * SR 1.15.4 的真实结构：`inst._dataManager._osrCore.settings.algorithm`
     * 取值形如 `SM-2-OSR` 或 `FSRS`；FSRS 相关参数在 `fsrs*` 字段里。
     * 这一层是**别人的内部结构**，所以探测必须容错：
     * 拿不到就说"未检测到"，不能猜、更不能默认填 FSRS。
     */
    const detectScheduler = () => {
      const candidates = [
        { id: 'obsidian-spaced-repetition', label: 'Spaced Repetition' },
        { id: 'obsidian-fsrs', label: 'FSRS for Obsidian' },
      ];
      for (const c of candidates) {
        const inst = this.app.plugins?.plugins?.[c.id];
        if (!inst) continue;
        const settings = inst?._dataManager?._osrCore?.settings
          || inst?._dataManager?.settingsManager?.settings
          || inst?.settings
          || null;
        const algorithm = settings?.algorithm ?? settings?.schedulingAlgorithm ?? null;
        if (algorithm) return { plugin: c.label, algorithm: String(algorithm) };
        // 装上了但读不到算法字段：如实说，不猜
        return { plugin: c.label, algorithm: null };
      }
      return null;
    };
    const renderReviewStatus = () => {
      const found = detectScheduler();
      if (!found) {
        reviewStatus.setText('未检测到复习插件。卡片会生成为独立文件（#flashcards 格式），'
          + '装好 Spaced Repetition 或 FSRS for Obsidian 后即可开始复习。');
        return;
      }
      if (!found.algorithm) {
        reviewStatus.setText(`已检测到 ${found.plugin}，但读不到它的调度算法设置。`
          + '请在该插件自己的设置里确认用的是 SM-2 还是 FSRS。');
        return;
      }
      const isFsrs = /fsrs/i.test(found.algorithm);
      reviewStatus.setText(`复习插件：${found.plugin} · 当前调度算法：${found.algorithm}`
        + (isFsrs
          ? '。复习卡按 FSRS 排期。'
          : '。这是 SM-2 系算法，不是 FSRS——如需 FSRS 请在该插件设置里切换。'));
    };
    renderReviewStatus();

    new Setting(sectionContainer)
      .setName('复习卡存放位置')
      .setDesc('与课程笔记同目录，文件名加「 · 复习卡」后缀。不写进正文——'
        + 'Spaced Repetition 会把正文里孤立的 ? 行当成问答分隔符。')
      .addButton((button) => button.setButtonText('刷新状态').onClick(() => renderReviewStatus()));

    const reviewActions = new Setting(sectionContainer)
      .setName('复习卡')
      .setDesc('根据当前课程笔记生成卡片，或打开已有卡片。请先打开课程笔记，或在视频页绑定目标笔记。');
    const runReviewCommand = (commandId) => {
      const qualifiedId = `video-margin:${commandId}`;
      const command = this.plugin.app?.commands?.findCommand?.(qualifiedId);
      if (!command) {
        new Notice('复习卡操作暂不可用，请重载 Video Margin 后重试。');
        return;
      }
      this.plugin.app.commands.executeCommandById(qualifiedId);
    };
    reviewActions.addButton((button) => button
      .setButtonText('生成 / 更新')
      .setTooltip('使用当前课程笔记生成或更新复习卡')
      .onClick(() => runReviewCommand('make-review-cards')));
    reviewActions.addButton((button) => button
      .setButtonText('打开复习卡')
      .setTooltip('打开当前课程已经生成的复习卡')
      .onClick(() => runReviewCommand('review-cards')));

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
    // 目录或模板改动后预览要跟着变（目录那条保存按钮已改过 settings，这里补一次刷新）。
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

    /* ---- 视觉笔记（Issue #17：能力早就在，长期没有入口） ---- */

    /**
     * 这一段曾经完全没有 UI：`visualAssets` / `imageSearchText` / `imageSearchByImage`
     * 三个设置项在代码里存在、默认 false，却没有任何地方能打开。
     * 结果不是"功能没做"，而是"做了但用户永远用不到"——本轮审查把这条列为一等缺陷。
     *
     * 这一区必须回答三个问题，缺一个用户就不敢开：
     *   1. 开了会得到什么（从视频帧里裁出板书/例题图并嵌进笔记）；
     *   2. 会不会影响文字笔记（不会：图失败时正文照原样提交，只标"待补充图示"）；
     *   3. 会不会花钱（本地裁图不发额外请求；联网搜图按次计费，默认关）。
     */
    section('visual', '视觉素材', false, 'image');
    subSection('截图与配图');

    const visualItems = {};
    const visualCopy = {
      local: '从跟随画面裁出板书与例题并嵌入课程笔记；裁图失败时正文照常写入，段末标记「待补充图示」。',
      text: '用文字检索公开图片补足课堂配图。会调用付费接口，图片来源与许可会一并记录；许可未知时默认不采用。',
      frame: '以当前画面检索相似参考图；按 token 计费，仍需网络与许可校验。',
      personal: '允许把许可尚未确认的图片用于个人复习；每张图仍保留来源链接和待核实标记，不用于对外发表。',
    };
    const renderVisualStatuses = () => {
      visualItems.local?.setDesc(`${visualCopy.local} 当前状态：${this.plugin.settings.visualAssets ? '已开启' : '未开启'}。`);
      visualItems.text?.setDesc(`${visualCopy.text} 当前状态：${this.plugin.settings.imageSearchText ? '已开启' : '未开启'}。`);
      visualItems.frame?.setDesc(`${visualCopy.frame} 当前状态：${this.plugin.settings.imageSearchByImage ? '已开启' : '未开启'}。`);
      visualItems.personal?.setDesc(`${visualCopy.personal} 当前状态：${this.plugin.settings.imageSearchPersonalStudy ? '已开启' : '未开启'}。`);
    };
    const notifyVisualRuntimeReload = () => new Notice(
      '配置已保存，重载插件后生效。',
      7000,
    );

    visualItems.local = new Setting(sectionContainer)
      .setName('保存课堂截图')
      .setDesc(visualCopy.local)
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.visualAssets).onChange(async (value) => {
        this.plugin.settings.visualAssets = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatuses();
        notifyVisualRuntimeReload();
      }));

    visualItems.text = new Setting(sectionContainer)
      .setName('联网补充参考图')
      .setDesc(visualCopy.text)
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.imageSearchText).onChange(async (value) => {
        this.plugin.settings.imageSearchText = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatuses();
        notifyVisualRuntimeReload();
      }));

    visualItems.frame = new Setting(sectionContainer)
      .setName('使用画面检索')
      .setDesc(visualCopy.frame)
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.imageSearchByImage).onChange(async (value) => {
        this.plugin.settings.imageSearchByImage = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatuses();
        notifyVisualRuntimeReload();
      }));

    visualItems.personal = new Setting(sectionContainer)
      .setName('允许使用待核实图片')
      .setDesc(visualCopy.personal)
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.imageSearchPersonalStudy).onChange(async (value) => {
        this.plugin.settings.imageSearchPersonalStudy = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatuses();
        notifyVisualRuntimeReload();
      }));
    renderVisualStatuses();

    section('capture', '播放与采集', false, 'play-circle');
    subSection('采集行为');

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

    /* ---- 模型 ---- */
    // 高级主题的四个分组默认折叠：这里是"很少改、改错代价大"的参数，
    // 日常路径不该被它们挡住。展开状态不持久化——每次进设置都回到折叠，
    // 避免用户上次展开过、下次误以为某项已生效。
    section('advanced', '高级', false, 'settings-2', { collapsibleGroups: true });
    subSection('模型');

    new Setting(sectionContainer)
      .setName('模型')
      .setDesc('只有 deepseek-flash 支持视觉；Pro 不支持图片。')
      .addDropdown((d) => {
        for (const m of MODELS) d.addOption(m.id, m.label);
        d.setValue(this.plugin.settings.model).onChange(async (v) => {
          this.plugin.settings.model = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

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
      .setDesc('官方取值：none（关闭）/ low / high / max。关闭最快，max 最准也最贵。')
      .addDropdown((d) => {
        for (const x of EFFORTS) d.addOption(x.id, x.label);
        d.setValue(this.plugin.settings.effort).onChange(async (v) => {
          this.plugin.settings.effort = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    /* ---- 上下文 ---- */
    subSection('上下文');

    new Setting(sectionContainer)
      .setName('回传上文条目数')
      .setDesc('把最近几条笔记一起发给模型，避免重复。0 = 不回传（最省，但可能重复）。')
      .addSlider((s) =>
        s.setLimits(0, 10, 1).setValue(this.plugin.settings.contextEntries).setDynamicTooltip().onChange(async (v) => {
          this.plugin.settings.contextEntries = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

    new Setting(sectionContainer)
      .setName('读取字幕')
      .setDesc('优先读取 B 站字幕，也支持播放器已加载的字幕轨。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.useSubtitles).onChange(async (v) => {
          this.plugin.settings.useSubtitles = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

    /* ---- 其它 ---- */
    subSection('其他');

    new Setting(sectionContainer)
      .setName('写完朗读')
      .setDesc('用 DeepSeek TTS 念这一条要点。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.ttsEnabled).onChange(async (v) => {
          this.plugin.settings.ttsEnabled = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      )
      .addDropdown((d) => {
        for (const v of TTS_VOICES) d.addOption(v.id, v.label);
        d.setValue(this.plugin.settings.ttsVoice).onChange(async (v) => {
          this.plugin.settings.ttsVoice = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    /* ---- 用户写作偏好：全宽编辑 + 折叠预览 ---- */
    subSection('写作偏好');

    const promptSetting = new Setting(sectionContainer)
      .setName('提示词')
      .setDesc('写下希望笔记遵循的结构、公式和表达习惯。产品的证据与真实性规则始终优先。');
    promptSetting.settingEl.addClass('vm-setting-fullwidth', 'vm-setting-prompt');
    promptSetting.addTextArea((t) => {
      t.inputEl.rows = 8;
      t.inputEl.style.width = '100%';
      t.inputEl.style.minHeight = '220px';
      t.inputEl.style.resize = 'vertical';
      t.inputEl.style.fontFamily = 'var(--font-monospace)';
      t.setValue(this.plugin.settings.prompt).onChange(async (value) => {
        this.plugin.settings.prompt = value;
        await this.plugin.saveData(this.plugin.settings);
        renderPreview();
      });
    });

    const previewBox = promptSetting.settingEl.createDiv({ cls: 'vm-preference-preview' });
    const renderPreview = () => {
      previewBox.empty();
      const custom = customPromptFrom(this.plugin.settings);
      const sectionText = promptLib.buildPreferenceSection(custom);
      const hash = promptLib.preferenceHash(custom);
      const meta = previewBox.createDiv({ cls: 'vm-preference-meta' });
      const addMeta = (label, value) => {
        const item = meta.createDiv({ cls: 'vm-preference-meta-item' });
        item.createDiv({ cls: 'vm-preference-meta-label', text: label });
        item.createDiv({ cls: 'vm-preference-meta-value', text: value });
      };
      addMeta('当前状态', sectionText ? '已应用自定义偏好' : '使用内置默认写法');
      addMeta('提示词版本', String(promptLib.PROMPT_VERSION));
      addMeta('偏好哈希', hash);

      const details = previewBox.createEl('details', { cls: 'vm-preference-details' });
      details.createEl('summary', { text: '查看当前生效的完整提示词' });
      const detailBody = details.createDiv({ cls: 'vm-preference-details-body' });
      if (sectionText) {
        detailBody.createEl('p', {
          cls: 'setting-item-description',
          text: '以下是实际注入每次笔记请求的用户偏好原文；产品硬约束不会被覆盖。',
        });
        detailBody.createEl('pre', { cls: 'vm-preference-text' }).setText(sectionText);
      } else {
        detailBody.createEl('p', {
          cls: 'setting-item-description',
          text: '当前内容与内置默认相同，因此不会额外注入用户偏好。',
        });
      }
    };
    renderPreview();

  }
}

module.exports = { VMSettingTab };
 + Number(amount || 0).toFixed(digits);
      const table = host.createEl('table', { cls: 'vm-usage-table' });
      const head = table.createEl('thead').createEl('tr');
      head.createEl('th', { text: '项目' });
      head.createEl('th', { text: '估算金额（USD）' });
      const body = table.createEl('tbody');
      for (const [key, label] of rows) {
        const row = this.plugin.usage[key];
        const tr = body.createEl('tr');
        tr.createEl('th', { text: label });
        const amount = tr.createEl('td', { cls: 'vm-usage-amount' });
        amount.setText(Number(row?.count || 0) > 0
          ? `${format(row.low, 6)} – ${format(row.high, 6)}`
          : '—');
        if (Number(row?.unknown || 0) > 0) {
          amount.createDiv({
            cls: 'vm-usage-unpriced',
            text: `未计价 ${row.unknown} 次`,
          });
        }
      }

      const foot = table.createEl('tfoot');
      const totalRow = foot.createEl('tr', { cls: 'vm-usage-total' });
      totalRow.createEl('th', { text: '总计' });
      totalRow.createEl('td', {
        text: totals.hasEstimate
          ? `${format(totals.low, 4)} – ${format(totals.high, 4)}`
          : '$0',
      });
      if (totals.unknown > 0) {
        host.createDiv({
          cls: 'vm-usage-warning',
          text: `另有 ${totals.unknown} 次调用未计价，未计入总计。`,
        });
      }
    };
    this.plugin.usageChanged = renderUsage;
    renderUsage();
    const basis = host.createDiv({
      cls: 'vm-usage-footnote',
      text: '按当前价格估算；实际扣费以 DeepSeek 账单为准。',
    });
    const priceLink = host.createDiv({ cls: 'vm-usage-price-link' }).createEl('a', {
      href: PRICING_URL,
      text: '查看官方价目表',
    });
    priceLink.setAttribute('target', '_blank');
    priceLink.setAttribute('rel', 'noopener noreferrer');
    priceLink.setAttribute('aria-label', '在新窗口打开 DeepSeek 官方价目表');
    const priceIcon = priceLink.createSpan({ cls: 'vm-usage-external-icon' });
    setIcon(priceIcon, 'external-link');

    section('notes', '学习笔记', false, 'book-open');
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
    const folder = new Setting(sectionContainer).setName('笔记目录').setDesc('使用库内相对路径。留空会在库根目录创建。');
    folder.addText((input) => {
      input.setValue(this.plugin.settings.noteFolder);
      folder.addButton((button) => button.setButtonText('保存目录').onClick(async () => {
        try { this.plugin.settings.noteFolder = L.noteFolderPath(input.getValue()); }
        catch (error) { new Notice(error.message); return; }
        input.setValue(this.plugin.settings.noteFolder);
        await this.plugin.saveData(this.plugin.settings);
        new Notice('笔记目录已保存');
      }));
    });

    /* ---- 命名规则与多 P 归属（P1 一键跟随） ---- */

    /**
     * 命名模板与归属策略必须带**实时预览**。
     *
     * 文件名是最容易被误解的一项设置：用户写 `{{titel}}` 拼错占位符时，
     * 如果只显示"已保存"，他会以为规则生效了，实际得到的是按标题兜底的名字。
     * 预览用同一函数（logic.notePathFor）算给用户看，规则只有一处实现。
     */
    const namePreview = sectionContainer.createDiv({ cls: 'setting-item-description' });
    const renderNamePreview = () => {
      const options = { template: this.plugin.settings.noteNameTemplate || '', grouping: this.plugin.settings.noteGrouping };
      const sample = { key: 'bilibili:BV1xx411c7mD#p3', title: '3. 高斯定理与电通量' };
      const samplePath = L.notePathFor({ folder: this.plugin.settings.noteFolder, ...sample }, options);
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
        // 只认已知占位符：拼错的占位符会被原样留在文件名里，
        // 与其让用户拿到 "{{titel}}.md" 再回来查，不如保存时就说清楚。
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

    /* ---- 复习卡（Issue #16） ---- */

    /**
     * 复习卡这一区只放"卡片怎么生成"，**不放调度算法开关**。
     *
     * 为什么：调度归外部复习插件（Spaced Repetition 的 SM-2 / FSRS 由用户自己在
     * 插件设置里选）。Video Margin 只产出卡片，不维护遗忘曲线、排期或复习数据库。
     * 在这里加一个"启用 FSRS"的开关会变成两个调度器抢同一份卡片。
     *
     * 但**必须把实际状态说出来**（issue #16 的明确要求）：
     * 用户最容易被误导的就是"我生成了卡，所以我在用 FSRS"——
     * 实测 SR 1.15.4 的默认算法是 SM-2-OSR，FSRS 要先在它自己的设置里手动打开。
     * 所以这里只读地显示"装了哪个复习插件、它现在用什么算法"，
     * 读不到就如实说读不到，绝不默认写"FSRS 已启用"。
     */
    subSection('复习卡');

    const reviewStatus = sectionContainer.createDiv({ cls: 'setting-item-description' });
    /**
     * 探测当前复习插件的调度算法（只读）。
     *
     * SR 1.15.4 的真实结构：`inst._dataManager._osrCore.settings.algorithm`
     * 取值形如 `SM-2-OSR` 或 `FSRS`；FSRS 相关参数在 `fsrs*` 字段里。
     * 这一层是**别人的内部结构**，所以探测必须容错：
     * 拿不到就说"未检测到"，不能猜、更不能默认填 FSRS。
     */
    const detectScheduler = () => {
      const candidates = [
        { id: 'obsidian-spaced-repetition', label: 'Spaced Repetition' },
        { id: 'obsidian-fsrs', label: 'FSRS for Obsidian' },
      ];
      for (const c of candidates) {
        const inst = this.app.plugins?.plugins?.[c.id];
        if (!inst) continue;
        const settings = inst?._dataManager?._osrCore?.settings
          || inst?._dataManager?.settingsManager?.settings
          || inst?.settings
          || null;
        const algorithm = settings?.algorithm ?? settings?.schedulingAlgorithm ?? null;
        if (algorithm) return { plugin: c.label, algorithm: String(algorithm) };
        // 装上了但读不到算法字段：如实说，不猜
        return { plugin: c.label, algorithm: null };
      }
      return null;
    };
    const renderReviewStatus = () => {
      const found = detectScheduler();
      if (!found) {
        reviewStatus.setText('未检测到复习插件。卡片会生成为独立文件（#flashcards 格式），'
          + '装好 Spaced Repetition 或 FSRS for Obsidian 后即可开始复习。');
        return;
      }
      if (!found.algorithm) {
        reviewStatus.setText(`已检测到 ${found.plugin}，但读不到它的调度算法设置。`
          + '请在该插件自己的设置里确认用的是 SM-2 还是 FSRS。');
        return;
      }
      const isFsrs = /fsrs/i.test(found.algorithm);
      reviewStatus.setText(`复习插件：${found.plugin} · 当前调度算法：${found.algorithm}`
        + (isFsrs
          ? '。复习卡按 FSRS 排期。'
          : '。这是 SM-2 系算法，不是 FSRS——如需 FSRS 请在该插件设置里切换。'));
    };
    renderReviewStatus();

    new Setting(sectionContainer)
      .setName('复习卡存放位置')
      .setDesc('与课程笔记同目录，文件名加「 · 复习卡」后缀。不写进正文——'
        + 'Spaced Repetition 会把正文里孤立的 ? 行当成问答分隔符。')
      .addButton((button) => button.setButtonText('刷新状态').onClick(() => renderReviewStatus()));

    const reviewActions = new Setting(sectionContainer)
      .setName('复习卡')
      .setDesc('根据当前课程笔记生成卡片，或打开已有卡片。请先打开课程笔记，或在视频页绑定目标笔记。');
    const runReviewCommand = (commandId) => {
      const qualifiedId = `video-margin:${commandId}`;
      const command = this.plugin.app?.commands?.findCommand?.(qualifiedId);
      if (!command) {
        new Notice('复习卡操作暂不可用，请重载 Video Margin 后重试。');
        return;
      }
      this.plugin.app.commands.executeCommandById(qualifiedId);
    };
    reviewActions.addButton((button) => button
      .setButtonText('生成 / 更新')
      .setTooltip('使用当前课程笔记生成或更新复习卡')
      .onClick(() => runReviewCommand('make-review-cards')));
    reviewActions.addButton((button) => button
      .setButtonText('打开复习卡')
      .setTooltip('打开当前课程已经生成的复习卡')
      .onClick(() => runReviewCommand('review-cards')));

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
    // 目录或模板改动后预览要跟着变（目录那条保存按钮已改过 settings，这里补一次刷新）。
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

    /* ---- 视觉笔记（Issue #17：能力早就在，长期没有入口） ---- */

    /**
     * 这一段曾经完全没有 UI：`visualAssets` / `imageSearchText` / `imageSearchByImage`
     * 三个设置项在代码里存在、默认 false，却没有任何地方能打开。
     * 结果不是"功能没做"，而是"做了但用户永远用不到"——本轮审查把这条列为一等缺陷。
     *
     * 这一区必须回答三个问题，缺一个用户就不敢开：
     *   1. 开了会得到什么（从视频帧里裁出板书/例题图并嵌进笔记）；
     *   2. 会不会影响文字笔记（不会：图失败时正文照原样提交，只标"待补充图示"）；
     *   3. 会不会花钱（本地裁图不发额外请求；联网搜图按次计费，默认关）。
     */
    section('visual', '视觉素材', false, 'image');
    subSection('截图与配图');

    const visualItems = {};
    const visualCopy = {
      local: '从跟随画面裁出板书与例题并嵌入课程笔记；裁图失败时正文照常写入，段末标记「待补充图示」。',
      text: '用文字检索公开图片补足课堂配图。会调用付费接口，图片来源与许可会一并记录；许可未知时默认不采用。',
      frame: '以当前画面检索相似参考图；按 token 计费，仍需网络与许可校验。',
      personal: '允许把许可尚未确认的图片用于个人复习；每张图仍保留来源链接和待核实标记，不用于对外发表。',
    };
    const renderVisualStatuses = () => {
      visualItems.local?.setDesc(`${visualCopy.local} 当前状态：${this.plugin.settings.visualAssets ? '已开启' : '未开启'}。`);
      visualItems.text?.setDesc(`${visualCopy.text} 当前状态：${this.plugin.settings.imageSearchText ? '已开启' : '未开启'}。`);
      visualItems.frame?.setDesc(`${visualCopy.frame} 当前状态：${this.plugin.settings.imageSearchByImage ? '已开启' : '未开启'}。`);
      visualItems.personal?.setDesc(`${visualCopy.personal} 当前状态：${this.plugin.settings.imageSearchPersonalStudy ? '已开启' : '未开启'}。`);
    };
    const notifyVisualRuntimeReload = () => new Notice(
      '配置已保存，重载插件后生效。',
      7000,
    );

    visualItems.local = new Setting(sectionContainer)
      .setName('保存课堂截图')
      .setDesc(visualCopy.local)
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.visualAssets).onChange(async (value) => {
        this.plugin.settings.visualAssets = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatuses();
        notifyVisualRuntimeReload();
      }));

    visualItems.text = new Setting(sectionContainer)
      .setName('联网补充参考图')
      .setDesc(visualCopy.text)
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.imageSearchText).onChange(async (value) => {
        this.plugin.settings.imageSearchText = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatuses();
        notifyVisualRuntimeReload();
      }));

    visualItems.frame = new Setting(sectionContainer)
      .setName('使用画面检索')
      .setDesc(visualCopy.frame)
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.imageSearchByImage).onChange(async (value) => {
        this.plugin.settings.imageSearchByImage = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatuses();
        notifyVisualRuntimeReload();
      }));

    visualItems.personal = new Setting(sectionContainer)
      .setName('允许使用待核实图片')
      .setDesc(visualCopy.personal)
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.imageSearchPersonalStudy).onChange(async (value) => {
        this.plugin.settings.imageSearchPersonalStudy = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatuses();
        notifyVisualRuntimeReload();
      }));
    renderVisualStatuses();

    section('capture', '播放与采集', false, 'play-circle');
    subSection('采集行为');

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

    /* ---- 模型 ---- */
    // 高级主题的四个分组默认折叠：这里是"很少改、改错代价大"的参数，
    // 日常路径不该被它们挡住。展开状态不持久化——每次进设置都回到折叠，
    // 避免用户上次展开过、下次误以为某项已生效。
    section('advanced', '高级', false, 'settings-2', { collapsibleGroups: true });
    subSection('模型');

    new Setting(sectionContainer)
      .setName('模型')
      .setDesc('只有 deepseek-flash 支持视觉；Pro 不支持图片。')
      .addDropdown((d) => {
        for (const m of MODELS) d.addOption(m.id, m.label);
        d.setValue(this.plugin.settings.model).onChange(async (v) => {
          this.plugin.settings.model = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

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
      .setDesc('官方取值：none（关闭）/ low / high / max。关闭最快，max 最准也最贵。')
      .addDropdown((d) => {
        for (const x of EFFORTS) d.addOption(x.id, x.label);
        d.setValue(this.plugin.settings.effort).onChange(async (v) => {
          this.plugin.settings.effort = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    /* ---- 上下文 ---- */
    subSection('上下文');

    new Setting(sectionContainer)
      .setName('回传上文条目数')
      .setDesc('把最近几条笔记一起发给模型，避免重复。0 = 不回传（最省，但可能重复）。')
      .addSlider((s) =>
        s.setLimits(0, 10, 1).setValue(this.plugin.settings.contextEntries).setDynamicTooltip().onChange(async (v) => {
          this.plugin.settings.contextEntries = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

    new Setting(sectionContainer)
      .setName('读取字幕')
      .setDesc('优先读取 B 站字幕，也支持播放器已加载的字幕轨。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.useSubtitles).onChange(async (v) => {
          this.plugin.settings.useSubtitles = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );

    /* ---- 其它 ---- */
    subSection('其他');

    new Setting(sectionContainer)
      .setName('写完朗读')
      .setDesc('用 DeepSeek TTS 念这一条要点。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.ttsEnabled).onChange(async (v) => {
          this.plugin.settings.ttsEnabled = v;
          await this.plugin.saveData(this.plugin.settings);
        }),
      )
      .addDropdown((d) => {
        for (const v of TTS_VOICES) d.addOption(v.id, v.label);
        d.setValue(this.plugin.settings.ttsVoice).onChange(async (v) => {
          this.plugin.settings.ttsVoice = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    /* ---- 用户写作偏好：全宽编辑 + 折叠预览 ---- */
    subSection('写作偏好');

    const promptSetting = new Setting(sectionContainer)
      .setName('提示词')
      .setDesc('写下希望笔记遵循的结构、公式和表达习惯。产品的证据与真实性规则始终优先。');
    promptSetting.settingEl.addClass('vm-setting-fullwidth', 'vm-setting-prompt');
    promptSetting.addTextArea((t) => {
      t.inputEl.rows = 8;
      t.inputEl.style.width = '100%';
      t.inputEl.style.minHeight = '220px';
      t.inputEl.style.resize = 'vertical';
      t.inputEl.style.fontFamily = 'var(--font-monospace)';
      t.setValue(this.plugin.settings.prompt).onChange(async (value) => {
        this.plugin.settings.prompt = value;
        await this.plugin.saveData(this.plugin.settings);
        renderPreview();
      });
    });

    const previewBox = promptSetting.settingEl.createDiv({ cls: 'vm-preference-preview' });
    const renderPreview = () => {
      previewBox.empty();
      const custom = customPromptFrom(this.plugin.settings);
      const sectionText = promptLib.buildPreferenceSection(custom);
      const hash = promptLib.preferenceHash(custom);
      const meta = previewBox.createDiv({ cls: 'vm-preference-meta' });
      const addMeta = (label, value) => {
        const item = meta.createDiv({ cls: 'vm-preference-meta-item' });
        item.createDiv({ cls: 'vm-preference-meta-label', text: label });
        item.createDiv({ cls: 'vm-preference-meta-value', text: value });
      };
      addMeta('当前状态', sectionText ? '已应用自定义偏好' : '使用内置默认写法');
      addMeta('提示词版本', String(promptLib.PROMPT_VERSION));
      addMeta('偏好哈希', hash);

      const details = previewBox.createEl('details', { cls: 'vm-preference-details' });
      details.createEl('summary', { text: '查看当前生效的完整提示词' });
      const detailBody = details.createDiv({ cls: 'vm-preference-details-body' });
      if (sectionText) {
        detailBody.createEl('p', {
          cls: 'setting-item-description',
          text: '以下是实际注入每次笔记请求的用户偏好原文；产品硬约束不会被覆盖。',
        });
        detailBody.createEl('pre', { cls: 'vm-preference-text' }).setText(sectionText);
      } else {
        detailBody.createEl('p', {
          cls: 'setting-item-description',
          text: '当前内容与内置默认相同，因此不会额外注入用户偏好。',
        });
      }
    };
    renderPreview();

  }
}

module.exports = { VMSettingTab };
