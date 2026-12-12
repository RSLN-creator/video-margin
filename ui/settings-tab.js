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
const { findModelMetadata, resolveReasoningEffort } = require('../ai/model-capabilities');
const { resolveModelRequestConfig } = require('../ai/model-request-config');
const L = require('../logic');
const { PRICING_URL } = require('../pricing');
const { LINK_KIND, pipelineSettingsView } = require('./settings-pipeline');
const { normalizeContextStrategy } = require('../domain/follow-context');
const { customPromptFrom, CONTEXT_STRATEGIES, DETAILS, MODELS, TTS_VOICES, OUTPUT_LANGUAGES } = require('./settings-schema');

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

    // 每个主题对应独立面板；切换时隐藏其它面板，不让设置页变成无尽长滚动。
    const settingsNav = el.createDiv({ cls: 'vm-settings-nav', attr: { role: 'tablist', 'aria-label': '设置主题' } });
    let sectionContainer = el;
    const settingsPanels = [];
    const settingsTabs = [];
    // 当前主题的内容落点。section() 与 subSection() 都会更新它。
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
      // 换主题时必须重置分组锚点：否则下一个主题的 subSection 会把内容
      // 追加到上一个主题的分组容器里（DOM 上跨面板，肉眼表现为"设置项消失"）。
      sectionHost = sectionContainer;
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
      const h = wrap.createEl('h4', { text: title, cls: 'vm-settings-subtitle' });
      h.setAttribute('role', 'heading');
      h.setAttribute('aria-level', '3');
      sectionContainer = wrap;
      return wrap;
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

    subSection('诊断与费用');
    const usage = new Setting(sectionContainer).setName('本次运行费用估算（USD）');
    const host = usage.descEl.createDiv();
    const rows = [
      ['hit', '模型输入 · 缓存命中'], ['miss', '模型输入 · 缓存未命中'], ['output', '模型输出'],
      ['asr', '语音识别（ASR）'], ['tts', '朗读（TTS）'],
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
    const basis = usage.descEl.createDiv({ text: '按官方峰谷价或限时价至标价估算，实际扣费以 DeepSeek 账单为准。朗读按提交文本字符数估算。' });
    basis.createEl('a', { href: PRICING_URL, text: '官方价目表（2026-12-01 核对）' });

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
    // 跟随自动滚动：只把新写入的末段滚进视野，不切换活动叶子、不抢焦点。
    new Setting(sectionContainer).setName('跟随自动滚动')
      .setDesc('每写下一段，就把课程笔记滚到最新内容。仅当这篇笔记正是当前活动窗口且停在底部时生效，不会把光标从你手上夺走。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.followScroll !== false).onChange(async (value) => {
        this.plugin.settings.followScroll = value;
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

    new Setting(sectionContainer).setName('生成本课程的复习卡')
      .setDesc('按上面两个命令面板项操作（「生成本课程的复习卡」/「打开本课程的复习卡」）。'
        + '卡片只从笔记里已写入的概念、公式、例题生成；提取不到可靠定义时宁可不生成，'
        + '也不产出答非所问的卡。');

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
     *   2. 会不会影响文字笔记（不会：图失败时正文照原样提交，原因只进诊断）；
     *   3. 会不会花钱（本地裁图不发额外请求；联网搜图按次计费，默认关）。
     */
    section('visual', '视觉素材', false, 'image');
    subSection('截图与配图');

    /** 一行实时状态：让用户看得出"开了但没产出图"与"没开"是两件事。 */
    const visualStatus = sectionContainer.createDiv({ cls: 'setting-item-description' });
    const renderVisualStatus = () => {
      const bits = [];
      bits.push(this.plugin.settings.visualAssets ? '本地裁图：已开启' : '本地裁图：未开启');
      const semanticConfigured = this.plugin.settings.visualSemanticSelection === true;
      bits.push(semanticConfigured
        ? (this.plugin.settings.visualAssets ? '语义选框：已开启' : '语义选框：已配置，但本地裁图未开启')
        : '语义选框：未开启');
      const searchConfigured = this.plugin.settings.imageSearchText === true || this.plugin.settings.imageSearchByImage === true;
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
        // 视觉桥在 Pipeline 装配时创建；开启和关闭都要重载才能替换已装配的依赖。
        notifyVisualRuntimeReload();
      }));

    new Setting(sectionContainer)
      .setName('语义选框（实验）')
      .setDesc('开启后，所选视觉模型会读取原始课堂截图，并结合当前主题参与候选区域选择；每段最多额外调用 6 次模型。'
        + '会产生模型费用，需同时开启「保存视频板书与例题截图」。模型失败或裁剪完整性检查不通过时，仍回退到原几何方案。'
        + '尚未通过真实课程 Golden Set 对照评测，默认关闭；启用或关闭后需重载插件。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.visualSemanticSelection === true).onChange(async (value) => {
        this.plugin.settings.visualSemanticSelection = value;
        await this.plugin.saveData(this.plugin.settings);
        renderVisualStatus();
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
      .setName('允许用画面去搜图')
      .setDesc('把当前画面作为检索条件找同类图。按 token 计费但通常比文字检索便宜；同样需要真实网络与许可校验。')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.imageSearchByImage).onChange(async (value) => {
        this.plugin.settings.imageSearchByImage = value;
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
    renderVisualStatus();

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
    section('advanced', '高级', false, 'settings-2');
    subSection('模型');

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

    /* ---- 上下文 ---- */
    subSection('上下文');

    new Setting(sectionContainer)
      .setName('上下文策略')
      .setDesc('默认传整篇目标笔记与标题树；只有预算不足时才自动收缩，实际策略会写入任务账本。')
      .addDropdown((d) => {
        for (const option of CONTEXT_STRATEGIES) d.addOption(option.id, option.label);
        d.setValue(normalizeContextStrategy(this.plugin.settings.contextStrategy));
        d.onChange(async (v) => {
          // 只接受已知策略：拼错的值不应把上下文静默清空。
          this.plugin.settings.contextStrategy = normalizeContextStrategy(v);
          await this.plugin.saveData(this.plugin.settings);
        });
      });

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

    /* ---- 用户写作偏好：输入 + 当前生效预览 ---- */
    subSection('写作偏好');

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
     * 预览区：展示**真正会被注入到 2.0 请求里的那一段**。
     *
     * 为什么必须有它（F-02）：偏好曾经只影响评测链路，生产请求里恒为空。
     * 用户改完设置、重新跟随、输出风格毫无变化，却没有任何手段判断
     * "是偏好没生效，还是模型没照做"。只读预览把这个判断变成可核对的事实：
     * 这里显示的段落就是请求里的段落，哈希与 Job 记录里的 preferenceHash 对得上。
     *
     * 只读：它由输入框推导，不是第二个编辑入口。两处都能写必然漂移。
     */
    const previewBox = sectionContainer.createDiv({ cls: 'vm-preference-preview' });

    const renderPreview = () => {
      previewBox.empty();
      // 与装配层同一判据、同一实现（模块级纯函数，不依赖插件实例）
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
