'use strict';

/**
 * 设置页沙箱：在 vm 里把 `main.js` 真跑一遍，取出 `VMSettingTab`。
 *
 * 为什么需要它（不是"为了复用而抽"）：
 *   断言"设置页里有某个开关"不能用 grep 源码。字符串在、控件没挂上，是这个项目
 *   已经踩过的坑（`allMediaViews()` 被错挂、正则测试一直绿）。唯一可信的判据是
 *   **真跑 `display()`，再看渲染出来的控件表**。
 *
 * 这里只提供两件事：一个够用的假 DOM + 一个能把 main.js 载入 vm 的加载器。
 * 假 DOM 只实现 Obsidian 设置页真正用到的 API；漏方法会立刻抛错，不会静默放过。
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

/** 一个够用的元素：记录子节点、class、文本，支持 Obsidian 的创建/查询习惯。 */
class FakeEl {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.classes = new Set();
    this.text = '';
    this.attrs = Object.create(null);
    this.disabled = false;
    this.onclick = null;
    this.title = '';
    this.placeholder = '';
    this.style = Object.create(null);
  }

  get cls() { return [...this.classes].join(' '); }
  set cls(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }

  addClass(...names) { for (const name of names) this.classes.add(name); return this; }
  hasClass(name) { return this.classes.has(name); }

  empty() { this.children = []; this.text = ''; return this; }

  createEl(tag, opts = {}) {
    const child = new FakeEl(tag);
    if (opts.cls !== undefined) child.cls = opts.cls;
    if (opts.text !== undefined) child.text = String(opts.text);
    if (opts.type) child.attrs.type = opts.type;
    if (opts.href) child.attrs.href = opts.href;
    this.children.push(child);
    return child;
  }

  createDiv(opts = {}) { return this.createEl('div', opts); }
  createSpan(opts = {}) { return this.createEl('span', opts); }

  setText(value) { this.text = String(value); return this; }
  getText() { return this.text; }
  appendChild(child) { this.children.push(child); return child; }

  /** 深度优先收集所有后代里满足条件的元素。 */
  findAll(predicate) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (predicate(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

/**
 * 假 Setting。记录每一条设置项的名字、描述与挂了什么控件。
 *
 * `control.field` 的来历：设置页写的是 `toggle.setValue(this.plugin.settings.visualAssets)`，
 * 录制器看不到"这是哪个字段"。做法是把 settings 包成 Proxy 记录属性读取，
 * 在 `cb` 执行期间抓到的那个字段名就是这条设置项绑定的字段。
 * 这比在测试里按中文标题猜字段可靠——标题可以改，绑定关系不能。
 */
function makeSettingRecorder(records, state) {
  /** 跑一次 cb，返回它在 settings 上读到的字段名。 */
  const track = (cb) => {
    state.lastRead = null;
    if (typeof cb === 'function') cb(state.pendingControl);
    return state.lastRead;
  };
  return class FakeSetting {
    constructor(containerEl) {
      this.settingEl = new FakeEl('div');
      this.settingEl.addClass('setting-item');
      containerEl.children.push(this.settingEl);
      // Obsidian 真实结构里 descEl / controlEl 是 Setting 自带的容器，
      // 设置页会往 descEl 里塞动态内容（费用估算、视觉状态）。缺了它 display() 就崩。
      this.descEl = this.settingEl.createDiv({ cls: 'setting-item-description' });
      this.controlEl = this.settingEl.createDiv({ cls: 'setting-item-control' });
      this.record = { name: '', desc: '', controls: [], containerEl };
      records.push(this.record);
      this.current = this.record;
    }

    setName(name) { this.current.name = String(name); return this; }
    setDesc(desc) {
      this.current.desc = String(desc);
      this.descEl.setText(String(desc));
      return this;
    }

    /** 统一的控件装配：先建控件、登记、再跑 cb 并记录字段绑定。 */
    bind(kind, control, cb) {
      this.current.controls.push(control);
      state.pendingControl = control;
      const field = track(cb);
      if (field) control.field = field;
      return this;
    }

    addToggle(cb) {
      const control = {
        kind: 'toggle',
        value: false,
        setValue(value) { this.value = value; return this; },
        onChange(fn) { this.onChange = fn; return this; },
      };
      return this.bind('toggle', control, cb);
    }

    addText(cb) {
      const control = {
        kind: 'text',
        value: '',
        inputEl: new FakeEl('input'),
        getValue() { return this.value; },
        setPlaceholder(v) { this.placeholder = v; return this; },
        setValue(v) { this.value = v; return this; },
        onChange(fn) { this.onChange = fn; return this; },
      };
      return this.bind('text', control, cb);
    }

    addTextArea(cb) {
      const control = {
        kind: 'textarea',
        value: '',
        inputEl: new FakeEl('textarea'),
        getValue() { return this.value; },
        setValue(v) { this.value = v; return this; },
        onChange(fn) { this.onChange = fn; return this; },
      };
      return this.bind('textarea', control, cb);
    }

    addDropdown(cb) {
      const control = {
        kind: 'dropdown',
        value: '',
        options: [],
        addOption(value, label) { this.options.push([value, label]); return this; },
        setValue(v) { this.value = v; return this; },
        onChange(fn) { this.onChange = fn; return this; },
      };
      return this.bind('dropdown', control, cb);
    }

    addButton(cb) {
      const control = {
        kind: 'button',
        text: '',
        disabled: false,
        title: '',
        setButtonText(v) { this.text = String(v); return this; },
        setDisabled(v) { this.disabled = Boolean(v); return this; },
        setTooltip(v) { this.title = String(v); return this; },
        onClick(fn) { this.onClick = fn; this.onclick = fn; return this; },
      };
      return this.bind('button', control, cb);
    }

    addSlider(cb) {
      const control = {
        kind: 'slider',
        value: 0,
        setLimits() { return this; },
        setValue(v) { this.value = v; return this; },
        setDynamicTooltip() { return this; },
        onChange(fn) { this.onChange = fn; return this; },
      };
      return this.bind('slider', control, cb);
    }
  };
}

/**
 * 把 main.js 当脚本跑进 vm 上下文，再取出设置页类与插件类。
 *
 * 为什么整份加载而不是切片：`display()` 用到 L / PRICING_URL / MODELS 等十余个
 * 模块级绑定，切片重建就得手工补齐依赖，补错会得到假绿。
 */
function loadSettingTab() {
  const records = [];
  const notices = [];
  /**
   * 录制器状态：`pendingControl` 是当前正在装配的控件，`lastRead` 是
   * cb 执行期间从 `settings` 上读到的字段名。两者一起决定了"这条设置项绑哪个字段"。
   */
  const state = { lastRead: null, pendingControl: null };

  const obsidian = {
    Plugin: class Plugin {},
    PluginSettingTab: class PluginSettingTab {
      constructor(app, plugin) {
        this.app = app;
        this.plugin = plugin;
        this.containerEl = new FakeEl('div');
      }
    },
    Setting: null, // 在 contexts 之后注入：它闭包捕获 records
    Notice: class Notice { constructor(message) { notices.push(String(message)); } },
    MarkdownView: class MarkdownView {},
    MarkdownRenderer: { render: async () => {} },
    Modal: class Modal {},
    Component: class Component {
      registerDomEvent() {}
      register() {}
      load() {}
      unload() {}
    },
    FuzzySuggestModal: class FuzzySuggestModal {},
  };

  const sandbox = {
    // Obsidian 的 main.js 同时跑 Node 与浏览器全局，两套都要给
    console,
    Buffer,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextEncoder,
    TextDecoder,
    process,
    document: {
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: () => new FakeEl(),
      body: { classList: { add() {}, remove() {} } },
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
    },
    window: {
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      navigator: { clipboard: { writeText: async () => {} } },
    },
    navigator: { clipboard: { writeText: async () => {} } },
    module: { exports: {} },
    require(id) {
      if (id === 'obsidian') return obsidian;
      if (id === 'electron' || id === '@electron/remote') return {};
      // player.js 是唯一在模块顶层 require('obsidian') 的本地模块（它要继承 ItemView），
      // 而设置页完全用不到播放器。按最小替身给它，避免把整条 Electron 视图链拖进测试。
      if (id === './player') return { VIEW_TYPE: 'video-margin-player' };
      if (id === './views/home-view') return { HOME_VIEW_TYPE: 'video-margin-home', VideoMarginHomeView: class VideoMarginHomeView {} };
      if (id.startsWith('./')) {
        const rel = id.slice(2);
        const target = path.join(ROOT, rel);
        return require(target.endsWith('.js') ? target : `${target}.js`);
      }
      return require(id);
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  obsidian.Setting = makeSettingRecorder(records, state);

  // 末尾导出两个类：main.js 默认导出插件类，设置页类不在 module.exports 上
  vm.runInContext(
    `${MAIN_SOURCE}\n;globalThis.__VMSettingTab = VMSettingTab;globalThis.__VMPlugin = VideoMarginPlugin;`,
    sandbox,
    { filename: 'main.js' },
  );

  const SettingTab = sandbox.__VMSettingTab;
  if (typeof SettingTab !== 'function') throw new Error('main.js 里没有 VMSettingTab');
  return { SettingTab, PluginClass: sandbox.__VMPlugin, records, notices, obsidian, state };
}

/** 造一个够 display() 跑完的插件替身。 */
function makePlugin(overrides = {}, state = null) {
  const saved = [];
  const baseSettings = {
    pipeline2: true,
    pipeline2RealVault: '',
    pipeline2AllowRealVault: false,
    autoCreateNotes: false,
    linkDailyNotes: false,
    noteFolder: 'Video Notes',
    noteNameTemplate: '',
    noteGrouping: 'per-part',
    timestampTemplate: '**{{time}}** {{url}}',
    asrFallback: false,
    withImages: true,
    model: 'deepseek-flash',
    detail: 'high',
    effort: 'none',
    contextEntries: 3,
    useSubtitles: true,
    ttsEnabled: false,
    ttsVoice: 'stella',
    prompt: '',
    style: 'liquid',
    visualAssets: false,
    visualMaxAttempts: 3,
    visualGridWidth: 640,
    imageSearchText: false,
    imageSearchByImage: false,
    imageSearchPersonalStudy: false,
    ...(overrides.settings || {}),
  };
  // settings 包一层 Proxy：只为记录"控件装配时读了哪个字段"，
  // 读写行为与普通对象完全一致（get 返回原值，set 落回原对象）。
  const settings = state
    ? new Proxy(baseSettings, {
      get(target, key) {
        if (typeof key === 'string' && state.lastRead === null && state.pendingControl) state.lastRead = key;
        return target[key];
      },
    })
    : baseSettings;
  const plugin = {
    app: { vault: { getName: () => 'test-vault', configDir: '.obsidian', adapter: {} } },
    settings,
    pipelineLink: { kind: 'ready', scope: 'isolated' },
    pipeline2: { dispose() {} },
    usage: Object.create(null),
    sessions: new Map(),
    model: { key: () => 'sk-test' },
    secrets: { encrypted: () => false, available: () => false },
    saveData: async (data) => { saved.push(data); },
    activeFollowCount: () => 0,
    stopAllFollows: () => 0,
    drainPipeline2: async () => {},
    setupPipeline2: async () => {},
    ...(overrides.plugin || {}),
  };
  return { plugin, saved };
}

/** 真跑一遍 display()，返回设置项表与容器。 */
function render(overrides) {
  const { SettingTab, records, notices, obsidian, state } = loadSettingTab();
  const { plugin, saved } = makePlugin(overrides, state);
  // VMSettingTab 的构造签名是 constructor(plugin)（它自己从 plugin 取 app，
  // 多传一个 app 会让 this.plugin 绑成 app —— 那正是第一次跑出来的真实崩溃。
  const tab = new SettingTab(plugin);
  tab.display();
  return { tab, plugin, records, notices, saved, obsidian, container: tab.containerEl };
}

module.exports = { FakeEl, makeSettingRecorder, loadSettingTab, makePlugin, render, ROOT };
