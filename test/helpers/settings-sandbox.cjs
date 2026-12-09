'use strict';

/**
 * 设置页沙箱：真实加载 `ui/settings-tab.js` 与 `main.js`，取出设置页与插件类。
 *
 * 为什么需要它（不是"为了复用而抽"）：
 *   断言"设置页里有某个开关"不能用 grep 源码。字符串在、控件没挂上，是这个项目
 *   已经踩过的坑（`allMediaViews()` 被错挂、正则测试一直绿）。唯一可信的判据是
 *   **真跑 `display()`，再看渲染出来的控件表**。
 *
 * 加载方式（Issue #19 后）：模块按职责拆开后，把整份 main.js 丢进 vm 已经不可行——
 *   设置页在 `ui/settings-tab.js`，插件壳在 `main.js`，两者各自 require 自己的依赖。
 *   这里改为真实 `require` 并安装 `obsidian` 替身（test/helpers/obsidian-stub.cjs），
 *   于是测试加载的就是生产加载路径本身。
 *
 * 假 DOM 只实现 Obsidian 设置页真正用到的 API；漏方法会立刻抛错，不会静默放过。
 */

const fs = require('node:fs');
const path = require('node:path');
const { installObsidianStub, purgeRepoModules } = require('./obsidian-stub.cjs');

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
    this.onkeydown = null;
    this.focused = false;
    this.tabIndex = 0;
    this.hidden = false;
    this.id = '';
    this.title = '';
    this.placeholder = '';
    this.style = Object.create(null);
  }

  get cls() { return [...this.classes].join(' '); }
  set cls(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }

  /**
   * 与真实 DOM 一致：自身文本 + 所有后代文本。
   *
   * 为什么必须有：加图标后标签按钮的直接文本为空，文字跑进了子 span。
   * 只实现 `text` 的替身会让 `button.textContent` 恒为 undefined，
   * 于是"主题名"这类断言全部拿到空串——那是替身的缺口，不是产品的缺陷。
   */
  get textContent() {
    const self = this.text || '';
    const kids = this.children.map((child) => child.textContent || '').join('');
    return self + kids;
  }

  set textContent(value) {
    this.text = String(value ?? '');
    this.children = [];
  }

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
  setAttribute(name, value) { this.attrs[name] = String(value); return this; }
  getAttribute(name) { return this.attrs[name] ?? null; }
  focus() { this.focused = true; }
  click() { this.onclick?.({ preventDefault() {} }); }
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
 * 加载设置页类与插件类。
 *
 * 为什么两个类一起返回：设置页的 `display()` 会读 `plugin.settings`、
 * 会调 `plugin.saveData`，而这些成员的定义在插件壳里。分开加载会让测试
 * 自己再造一份"看起来一样"的替身，那正是假绿的来源。
 */
function loadSettingTab() {
  const records = [];
  const notices = [];
  /**
   * 录制器状态：`pendingControl` 是当前正在装配的控件，`lastRead` 是
   * cb 执行期间从 `settings` 上读到的字段名。两者一起决定了"这条设置项绑哪个字段"。
   */
  const state = { lastRead: null, pendingControl: null };

  const Setting = makeSettingRecorder(records, state);
  const menus = [];
  class FakeMenu {
    constructor() {
      this.items = [];
      this.shown = false;
      menus.push(this);
    }
    addItem(build) {
      const item = {
        title: '',
        icon: '',
        callback: null,
        setTitle(value) { this.title = String(value); return this; },
        setIcon(value) { this.icon = String(value); return this; },
        onClick(callback) { this.callback = callback; return this; },
        run() { return this.callback?.(); },
      };
      build(item);
      this.items.push(item);
      return this;
    }
    showAtMouseEvent(event) {
      this.event = event;
      this.shown = true;
      return this;
    }
  }
  const uninstall = installObsidianStub({
    Setting,
    Menu: FakeMenu,
    Notice: class Notice { constructor(message) { notices.push(String(message)); } },
    __notices: () => notices,
  });
  purgeRepoModules(ROOT);

  const PluginClass = require(path.join(ROOT, 'main.js'));
  const { VMSettingTab: SettingTab } = require(path.join(ROOT, 'ui', 'settings-tab.js'));

  if (typeof SettingTab !== 'function') throw new Error('ui/settings-tab.js 里没有 VMSettingTab');
  return { SettingTab, PluginClass, records, notices, menus, state, uninstall, obsidian: null, sandbox: null };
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
    secrets: { available: () => false, encrypted: () => false, storageKind: () => 'settings' },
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
  const { SettingTab, records, notices, obsidian, state, uninstall } = loadSettingTab();
  const { plugin, saved } = makePlugin(overrides, state);
  // VMSettingTab 的构造签名是 constructor(plugin)（它自己从 plugin 取 app，
  // 多传一个 app 会让 this.plugin 绑成 app —— 那正是第一次跑出来的真实崩溃。
  const tab = new SettingTab(plugin);
  tab.display();
  return { tab, plugin, records, notices, saved, obsidian, container: tab.containerEl, uninstall };
}

module.exports = { FakeEl, makeSettingRecorder, loadSettingTab, makePlugin, render, ROOT };
